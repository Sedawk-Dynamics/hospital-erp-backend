import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../src/modules/billing/billing.service', () => ({ billOtRequest: vi.fn() }));

import { prisma } from '../../../../src/config/database';
import { createOTRequest, updateOTRequest } from '../../../../src/modules/compliance/compliance.service';
import { bookEmergencyOt, findEmergencyRooms } from '../../../../src/modules/compliance/ot-emergency.service';
import { findOtConflicts } from '../../../../src/modules/compliance/ot-rules';

const T = 'tenant-1';
const db = prisma as any;
const TODAY = '2026-12-15';
const ROOMS = [
  { id: 'room-1', name: 'OT-1', location: null, status: 'available' },
  { id: 'room-2', name: 'OT-2', location: null, status: 'available' },
];
/** A surgery in OT-1 today, 14:00–15:00. It is 14:30 in India. */
const other = {
  id: 'ot-2', status: 'scheduled', urgency: 'elective', procedureName: 'Hernia repair', patientId: 'pat-2', otId: 'room-1',
  doctorId: 'doc-9', surgeonId: 'doc-9', anaesthetistId: null, actualStartTime: null,
  scheduledDate: new Date(`${TODAY}T00:00:00Z`), scheduledStartTime: '14:00', scheduledEndTime: '15:00', durationMinutes: 60,
  patient: { firstName: 'Other', lastName: 'Patient' }, ot: { name: 'OT-1' },
  doctor: { user: { id: 'user-9' } }, surgeon: { user: { id: 'user-9' } },
};
const input = { patientId: 'pat-1', surgeryName: 'Appendectomy', anaesthetistId: 'doc-5', otId: 'room-2' };
const busyWith = (...rows: object[]) => db.otRequest.findMany.mockResolvedValue(rows);
const alerts = () => [
  ...db.notification.create.mock.calls.map((c: any) => c[0].data),
  ...db.notification.createMany.mock.calls.flatMap((c: any) => c[0].data),
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: new Date(`${TODAY}T09:00:00Z`), toFake: ['Date'] });
  db.doctorProfile.findFirst.mockImplementation(async ({ where }: any) => ({ id: where.userId ? 'doc-1' : where.OR[0].id }));
  db.operatingTheater.findMany.mockResolvedValue(ROOMS);
  db.operatingTheater.findFirst.mockImplementation(async ({ where }: any) => ROOMS.find((r) => r.id === where.id));
  db.patient.findFirst.mockResolvedValue({ id: 'pat-1' });
  db.admission.findFirst.mockResolvedValue({ id: 'adm-1', visitId: 'visit-1' });
  db.hospitalForm.findFirst.mockResolvedValue({ id: 'form-1', isPublished: true });
  db.patientHospitalConnection.findMany.mockResolvedValue([{ userId: 'family-1' }]);
  db.notification.create.mockResolvedValue({});
  db.notification.createMany.mockResolvedValue({ count: 1 });
  db.otRequest.create.mockImplementation(async (a: any) => ({
    id: 'ot-new', ...a.data, patient: { firstName: 'Sample', lastName: 'P' }, ot: { name: 'OT-2' },
    doctor: { user: { id: 'user-1' } }, anaesthetist: { user: { id: 'user-5' } },
  }));
  busyWith();
});
afterEach(() => vi.useRealTimers());

describe('Rooms for an emergency', () => {
  const states = async () =>
    Object.fromEntries((await findEmergencyRooms(T, 'user-1', {})).rooms.map((r) => [r.name, r.state]));

  it('puts free rooms first and says which busy ones may be taken', async () => {
    busyWith(other);
    const { rooms, durationMinutes } = await findEmergencyRooms(T, 'user-1', {});
    expect(rooms.map((r) => [r.name, r.state])).toEqual([['OT-2', 'free'], ['OT-1', 'reason']]);
    expect(durationMinutes).toBe(60);
  });

  it.each([
    ['an operation is running', { status: 'in_progress' }],
    ['another emergency holds it', { urgency: 'emergency' }],
  ])('never offers a room when %s', async (_n, over) => {
    busyWith({ ...other, ...over });
    expect(await states()).toEqual({ 'OT-1': 'unavailable', 'OT-2': 'free' });
  });

  it('keeps a room busy while the operation runs past its planned end', async () => {
    busyWith({
      ...other, status: 'in_progress', scheduledStartTime: '09:00', scheduledEndTime: '10:00',
      actualStartTime: new Date(`${TODAY}T04:00:00Z`),
    });
    expect((await states())['OT-1']).toBe('unavailable');
  });

  it('counts an operation that started yesterday and is still running', async () => {
    await findOtConflicts(T, { date: TODAY, startTime: '14:30', otId: 'room-1', patientId: 'x' });
    const running = db.otRequest.findMany.mock.calls[0][0].where.AND[0].OR[1];
    expect(running).toEqual({ status: 'in_progress', actualStartTime: { gte: new Date('2026-12-14T09:00:00Z') } });
  });

  it('is only for doctors', async () => {
    db.doctorProfile.findFirst.mockResolvedValue(null);
    await expect(findEmergencyRooms(T, 'desk', {})).rejects.toMatchObject({ statusCode: 403 });
    await expect(bookEmergencyOt(T, 'desk', input)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('Booking an emergency', () => {
  it('books the room now with the doctor as surgeon, and alerts only the anaesthetist: the family is not asked', async () => {
    await bookEmergencyOt(T, 'user-1', input);
    expect(db.otRequest.create.mock.calls[0][0].data).toMatchObject({
      urgency: 'emergency', status: 'scheduled', surgeonId: 'doc-1', anaesthetistId: 'doc-5', otId: 'room-2',
      scheduledStartTime: '14:30', scheduledEndTime: '15:30', scheduledDate: new Date(`${TODAY}T00:00:00Z`),
    });
    expect(alerts().map((a) => [a.userId, a.referenceType])).toEqual([
      ['user-5', 'ot_anaesthesia_assigned'],
    ]);
    expect(alerts()[0].title).toMatch(/^URGENT/);
  });

  it('takes a planned slot only with a reason, and tells the other surgeon', async () => {
    busyWith(other);
    const take = { ...input, otId: 'room-1' };
    await expect(bookEmergencyOt(T, 'user-1', take)).rejects.toMatchObject({ code: 'OT_OVERRIDE_REASON' });
    expect(db.otRequest.create).not.toHaveBeenCalled();
    await bookEmergencyOt(T, 'user-1', { ...take, reason: 'Internal bleeding' });
    const told = alerts().find((a) => a.referenceType === 'ot_slot_taken');
    expect(told).toMatchObject({ userId: 'user-9', referenceId: 'ot-2' });
    expect(told.message).toContain('Internal bleeding');
  });

  it('does not book the same patient twice, even with a reason', async () => {
    busyWith({ ...other, urgency: 'emergency', patientId: 'pat-1' });
    await expect(bookEmergencyOt(T, 'user-1', { ...input, reason: 'Again' })).rejects.toMatchObject({ code: 'OT_CONFLICT' });
    expect(db.otRequest.create).not.toHaveBeenCalled();
  });
});

describe('One doctor cannot be surgeon and anaesthetist', () => {
  it('is refused when booking and when changing the doctors', async () => {
    const same = { code: 'OT_SAME_DOCTOR', statusCode: 400 };
    await expect(bookEmergencyOt(T, 'user-1', { ...input, anaesthetistId: 'doc-1' })).rejects.toMatchObject(same);
    await expect(
      createOTRequest(T, 'desk', { patientId: 'pat-1', surgeryName: 'X', surgeonId: 'doc-5', anaesthetistId: 'doc-5' } as any),
    ).rejects.toMatchObject(same);
    db.otRequest.findFirst.mockResolvedValue({ ...other, status: 'requested' });
    await expect(updateOTRequest(T, 'ot-2', 'desk', { anaesthetistId: 'doc-9' } as any)).rejects.toMatchObject(same);
  });
});
