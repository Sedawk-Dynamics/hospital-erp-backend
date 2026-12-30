import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/modules/billing/billing.service', () => ({ billOtRequest: vi.fn() }));

import { prisma } from '../../../../src/config/database';
import { findOtConflicts, roomAvailabilityProblems } from '../../../../src/modules/compliance/ot-rules';
import { approveOTRequest, createOTRequest } from '../../../../src/modules/compliance/compliance.service';
import {
  createOtRoomBlock,
  getOtRoomCalendar,
  removeOtRoomBlock,
  setOtRoomHours,
} from '../../../../src/modules/compliance/ot-calendar.service';
import { createOtBlockSchema, otRoomHoursSchema } from '../../../../src/modules/compliance/compliance.validation';

const TENANT = 'tenant-1';
// 20 Nov 2026 is a Friday (day 5), 22 Nov 2026 a Sunday (day 0).
const FRIDAY = '2026-11-20';
const SUNDAY = '2026-11-22';
const WEEK = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: day !== 0, start: '09:00', end: '17:00' }));
const ROOM = { id: 'room-1', name: 'OT-1', status: 'available', weeklyHours: WEEK };

beforeEach(() => {
  vi.resetAllMocks();
  (prisma.notification.create as any).mockResolvedValue({ id: 'n-1' });
  (prisma.auditLog.create as any).mockResolvedValue({ id: 'a-1' });
  (prisma.$transaction as any).mockImplementation((fn: any) => fn(prisma));
  for (const m of [prisma.otRequest, prisma.otRoomBlock, prisma.doctorProfile, prisma.doctorSchedule, prisma.doctorLeave]) {
    (m.findMany as any).mockResolvedValue([]);
  }
  (prisma.operatingTheater.findFirst as any).mockResolvedValue(ROOM);
});

describe('OT room availability', () => {
  const at = (start: number, end: number) => ({ start: start * 60, end: end * 60 });

  it('allows a slot inside the working hours', () => {
    expect(roomAvailabilityProblems(ROOM, FRIDAY, at(9, 10), [])).toEqual([]);
  });

  it('refuses closed days, out-of-hours slots and rooms under maintenance', () => {
    expect(roomAvailabilityProblems(ROOM, SUNDAY, at(9, 10), [])[0]).toMatch(/closed on Sundays/);
    expect(roomAvailabilityProblems(ROOM, FRIDAY, at(16, 18), [])[0]).toMatch(/outside OT-1's working hours/);
    expect(roomAvailabilityProblems({ ...ROOM, status: 'maintenance' }, FRIDAY, at(9, 10), [])[0]).toMatch(/maintenance/);
  });

  it('keeps a room with no hours set open at any time', () => {
    expect(roomAvailabilityProblems({ name: 'OT-2', weeklyHours: null }, SUNDAY, at(2, 3), [])).toEqual([]);
  });

  it('refuses blocked time but allows the time right after it', () => {
    const block = { startTime: '10:00', endTime: '11:00', reason: 'Cleaning' };
    expect(roomAvailabilityProblems(ROOM, FRIDAY, at(10, 12), [block])[0]).toMatch(/blocked 10:00–11:00.*Cleaning/);
    expect(roomAvailabilityProblems(ROOM, FRIDAY, at(11, 12), [block])).toEqual([]);
    expect(
      roomAvailabilityProblems(ROOM, FRIDAY, at(15, 16), [{ startTime: null, endTime: null, reason: 'Repair' }])[0],
    ).toMatch(/blocked all day/);
  });
});

describe('Booking into a busy OT room', () => {
  const booked = {
    id: 'ot-2', status: 'scheduled', procedureName: 'Hernia repair', patientId: 'pat-2', otId: 'room-1',
    doctorId: 'doc-9', surgeonId: 'doc-9', anaesthetistId: null,
    scheduledDate: new Date(`${FRIDAY}T00:00:00Z`), scheduledStartTime: '10:00', scheduledEndTime: '11:00',
    durationMinutes: 60, patient: { firstName: 'Other', lastName: 'Patient' }, ot: { name: 'OT-1' },
    doctor: { user: { id: 'user-9' } }, surgeon: { user: { id: 'user-9' } },
  };
  const input = {
    patientId: 'pat-1', surgeryName: 'Appendectomy', surgeonId: 'doc-1', otId: 'room-1',
    scheduledDate: FRIDAY, scheduledStartTime: '10:30',
  };
  const book = (over: object) => createOTRequest(TENANT, 'user-1', { ...input, ...over } as any);

  beforeEach(() => {
    (prisma.patient.findFirst as any).mockResolvedValue({ id: 'pat-1' });
    (prisma.admission.findFirst as any).mockResolvedValue({ id: 'adm-1', visitId: 'visit-1' });
    (prisma.doctorProfile.findFirst as any).mockResolvedValue({ id: 'doc-1' });
    (prisma.otRequest.create as any).mockImplementation(async (a: any) => ({ id: 'ot-new', ...a.data }));
    (prisma.otRequest.findMany as any).mockResolvedValue([booked]);
  });

  it('refuses planned surgery even when the caller asks to override', async () => {
    const err = await book({ overrideConflicts: true, overrideReason: 'please' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'OT_CONFLICT', statusCode: 409 });
    expect(err.details.canOverride).toBe(false);
    expect(prisma.otRequest.create).not.toHaveBeenCalled();
  });

  it('offers the slot to an emergency but insists on a reason', async () => {
    const err = await book({ priority: 'emergency' }).catch((e) => e);
    expect(err.details).toMatchObject({ canOverride: true, reasonRequired: true });
    await expect(book({ priority: 'emergency', overrideConflicts: true })).rejects.toMatchObject({
      code: 'OT_OVERRIDE_REASON',
    });
    expect(prisma.otRequest.create).not.toHaveBeenCalled();
  });

  it('lets an emergency take the slot, alerts the other surgeon and keeps the reason', async () => {
    await book({ priority: 'emergency', overrideConflicts: true, overrideReason: 'Ruptured appendix' });
    expect(prisma.otRequest.create).toHaveBeenCalled();
    const sent = (prisma.notification.create as any).mock.calls.map((c: any) => c[0].data);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ userId: 'user-9', referenceType: 'ot_slot_taken', referenceId: 'ot-2' });
    expect((prisma.auditLog.create as any).mock.calls[0][0].data.description).toMatch(/Ruptured appendix/);
  });

  it('never lets anyone take a room where an operation is running', async () => {
    (prisma.otRequest.findMany as any).mockResolvedValue([{ ...booked, status: 'in_progress' }]);
    const err = await book({ priority: 'emergency', overrideConflicts: true, overrideReason: 'x' }).catch((e) => e);
    expect(err.details.canOverride).toBe(false);
    expect(prisma.otRequest.create).not.toHaveBeenCalled();
  });

  it("treats the doctor's OPD hours as a warning and leave as busy", async () => {
    (prisma.otRequest.findMany as any).mockResolvedValue([]);
    const t = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);
    const slot = { date: FRIDAY, startTime: '14:00', otId: 'room-1', surgeonId: 'doc-1', patientId: 'pat-1' };

    (prisma.doctorSchedule.findMany as any).mockResolvedValue([{ dayOfWeek: 5, startTime: t('09:00'), endTime: t('12:00') }]);
    expect((await findOtConflicts(TENANT, slot)).map((c) => c.override)).toEqual(['anyone']);

    (prisma.doctorLeave.findMany as any).mockResolvedValue([{ startTime: null, endTime: null }]);
    expect((await findOtConflicts(TENANT, slot)).map((c) => c.override)).toEqual(['emergency']);
  });

  it("approving books the doctor's preferred slot through the same checks", async () => {
    const request = {
      ...booked, id: 'ot-1', status: 'requested', urgency: 'elective', scheduledDate: null, scheduledStartTime: null,
      preferredDate: new Date(`${FRIDAY}T00:00:00Z`), preferredTime: new Date('1970-01-01T10:30:00Z'),
    };
    (prisma.otRequest.findFirst as any).mockResolvedValue(request);
    await expect(approveOTRequest(TENANT, 'ot-1', 'admin-1')).rejects.toMatchObject({ code: 'OT_CONFLICT' });

    (prisma.otRequest.findFirst as any).mockResolvedValue({ ...request, preferredDate: null });
    await expect(approveOTRequest(TENANT, 'ot-1', 'admin-1')).rejects.toMatchObject({ code: 'OT_SLOT_REQUIRED' });
    expect(prisma.otRequest.update).not.toHaveBeenCalled();
  });
});

describe('Managing the OT room calendar', () => {
  const block = { startDate: FRIDAY, endDate: FRIDAY, startTime: '12:00', endTime: '13:00', reason: 'Cleaning' };

  it('lets only the hospital admin change hours or block time', async () => {
    await expect(createOtRoomBlock(TENANT, 'u', ['doctor'], 'room-1', block)).rejects.toMatchObject({ statusCode: 403 });
    await expect(removeOtRoomBlock(TENANT, 'u', ['doctor'], 'room-1', 'b-1')).rejects.toMatchObject({ statusCode: 403 });
    await expect(setOtRoomHours(TENANT, 'u', ['doctor'], 'room-1', { weeklyHours: WEEK })).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('will not block time that already has a surgery', async () => {
    (prisma.otRequest.findMany as any).mockResolvedValue([
      { procedureName: 'Hernia repair', scheduledDate: new Date(`${FRIDAY}T00:00:00Z`), scheduledStartTime: '12:30', scheduledEndTime: null, durationMinutes: 60 },
    ]);
    await expect(createOtRoomBlock(TENANT, 'u', ['admin'], 'room-1', block)).rejects.toMatchObject({
      code: 'OT_BLOCK_HAS_SURGERY',
    });
    expect(prisma.otRoomBlock.create).not.toHaveBeenCalled();
  });

  it('saves a block and writes it to the audit log', async () => {
    (prisma.otRoomBlock.create as any).mockImplementation(async (a: any) => ({ id: 'b-1', ...a.data }));
    const out = await createOtRoomBlock(TENANT, 'u', ['admin'], 'room-1', block);
    expect(out).toMatchObject({ id: 'b-1', startDate: FRIDAY, startTime: '12:00', reason: 'Cleaning' });
    expect(prisma.auditLog.create).toHaveBeenCalled();
  });

  it('shows bookings with the end time worked out from the duration', async () => {
    (prisma.otRequest.findMany as any).mockResolvedValue([
      {
        id: 'ot-2', status: 'scheduled', urgency: 'elective', procedureName: 'Hernia repair',
        scheduledDate: new Date(`${FRIDAY}T00:00:00Z`), scheduledStartTime: '10:00', scheduledEndTime: null, durationMinutes: 90,
        patient: { firstName: 'Other', lastName: 'Patient' }, doctor: { user: { firstName: 'Asha', lastName: 'Rao' } }, surgeon: null,
      },
    ]);
    const out = await getOtRoomCalendar(TENANT, 'room-1', FRIDAY, FRIDAY);
    expect(out.bookings[0]).toMatchObject({ date: FRIDAY, startTime: '10:00', endTime: '11:30', surgeonName: 'Dr. Asha Rao' });
  });

  it('rejects incomplete blocks and hours', () => {
    const params = { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' };
    const ok = (body: object) => createOtBlockSchema.safeParse({ params, body }).success;
    expect(ok(block)).toBe(true);
    expect(ok({ ...block, endTime: undefined })).toBe(false);
    expect(ok({ ...block, endTime: '11:00' })).toBe(false);
    expect(ok({ ...block, startDate: '2026-02-31' })).toBe(false);
    expect(otRoomHoursSchema.safeParse({ params, body: { weeklyHours: WEEK } }).success).toBe(true);
    expect(otRoomHoursSchema.safeParse({ params, body: { weeklyHours: WEEK.slice(1) } }).success).toBe(false);
  });
});
