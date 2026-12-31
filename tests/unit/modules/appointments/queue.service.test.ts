import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import {
  callNext,
  getBoard,
  issueToken,
  noShow,
  recall,
  saveSettings,
  skip,
  syncWithAppointment,
} from '../../../../src/modules/appointments/queue.service';

// Item 024: OPD token queue — issue, Call next, Skip, Recall, No-show.

const TENANT = 't1';
const DOCTOR = 'd1';
const DESK = { userId: 'u-desk', roles: ['front_desk'] };
const DAY = new Date('2026-12-23T00:00:00.000Z');
const patient = { id: 'p', mrn: 'MRN', firstName: 'Asha', lastName: 'Rao', phone: null };

const token = (n: number, over: Partial<any> = {}) => ({
  id: `tok-${n}`,
  tenantId: TENANT,
  doctorId: DOCTOR,
  patientId: `p${n}`,
  appointmentId: `a${n}`,
  tokenNumber: String(n).padStart(3, '0'),
  queueDate: DAY,
  status: 'waiting',
  position: n,
  checkInTime: new Date('2026-12-23T04:00:00Z'),
  consultationStartTime: null,
  consultationEndTime: null,
  calledAt: null,
  skippedAt: null,
  noShowAt: null,
  recallCount: 0,
  createdAt: new Date('2026-12-23T04:00:00Z'),
  updatedAt: new Date(),
  patient,
  appointment: { id: `a${n}`, startTime: null, appointmentType: 'consultation', status: 'checked_in' },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-23T06:00:00Z')); // 11:30 IST
  vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue({
    id: DOCTOR,
    opdRoom: '3',
    user: { firstName: 'Neha', lastName: 'Sharma' },
  } as any);
});

describe('issueToken', () => {
  it('returns the token the appointment already has instead of a second number', async () => {
    vi.mocked(prisma.appointment.findFirst).mockResolvedValue({ id: 'a5', doctorId: DOCTOR, patientId: 'p5', appointmentDate: DAY } as any);
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(5) as any);

    const t = await issueToken(TENANT, 'a5', 'u');
    expect(t.tokenNumber).toBe('005');
    expect(prisma.queueToken.create).not.toHaveBeenCalled();
  });

  it('numbers from the per-doctor daily counter, with the hospital prefix', async () => {
    vi.mocked(prisma.appointment.findFirst).mockResolvedValue({ id: 'a7', doctorId: DOCTOR, patientId: 'p7', appointmentDate: DAY } as any);
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.queueSettings.findUnique).mockResolvedValue({ tokenPrefix: 'A', issueAtCheckIn: true } as any);
    vi.mocked(prisma.queueTokenCounter.upsert).mockResolvedValue({ lastNumber: 7 } as any);
    vi.mocked(prisma.queueToken.create).mockImplementation(async ({ data }: any) => token(7, data));

    const t = await issueToken(TENANT, 'a7', 'u');
    expect(prisma.$executeRaw).toHaveBeenCalled(); // the per-queue lock
    expect(vi.mocked(prisma.queueToken.create).mock.calls[0][0].data).toMatchObject({
      tokenNumber: 'A-007',
      position: 7,
      queueDate: DAY,
      status: 'waiting',
    });
    expect(t.tokenNumber).toBe('A-007');
    expect(vi.mocked(prisma.queueTokenEvent.create).mock.calls[0][0].data).toMatchObject({ action: 'issued' });
  });
});

describe('issueToken with a doctor prefix', () => {
  it("uses the doctor's own prefix over the hospital's", async () => {
    vi.mocked(prisma.appointment.findFirst).mockResolvedValue({ id: 'a8', doctorId: DOCTOR, patientId: 'p8', appointmentDate: DAY } as any);
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.queueSettings.findUnique).mockResolvedValue({ tokenPrefix: 'A', issueAtCheckIn: true } as any);
    vi.mocked(prisma.doctorProfile.findUnique).mockResolvedValue({ tokenPrefix: 'B' } as any);
    vi.mocked(prisma.queueTokenCounter.upsert).mockResolvedValue({ lastNumber: 1 } as any);
    vi.mocked(prisma.queueToken.create).mockImplementation(async ({ data }: any) => token(1, data));

    const t = await issueToken(TENANT, 'a8', 'u');
    expect(t.tokenNumber).toBe('B-001');
  });
});

describe('callNext', () => {
  it('calls the first token in line and records the time', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(null); // nobody pending
    vi.mocked(prisma.queueToken.findMany).mockResolvedValue([token(6), token(5)] as any);
    vi.mocked(prisma.queueToken.update).mockImplementation(async ({ where, data }: any) =>
      token(Number(where.id.split('-')[1]), data),
    );

    const called = await callNext(TENANT, DESK, DOCTOR);
    expect(called.tokenNumber).toBe('005');
    expect(called.status).toBe('called');
    expect(vi.mocked(prisma.queueToken.update).mock.calls[0][0].data.calledAt).toBeInstanceOf(Date);
    expect(vi.mocked(prisma.queueTokenEvent.create).mock.calls[0][0].data).toMatchObject({ action: 'called', userId: 'u-desk' });
  });

  it('refuses while a called token has not come in yet', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(5, { status: 'called' }) as any);
    await expect(callNext(TENANT, DESK, DOCTOR)).rejects.toThrow(/Token 005 has been called/);
  });

  it('says so when nobody is waiting', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.queueToken.findMany).mockResolvedValue([]);
    await expect(callNext(TENANT, DESK, DOCTOR)).rejects.toThrow(/Nobody is waiting/);
  });

  it("does not let a doctor run another doctor's queue", async () => {
    vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue(null);
    await expect(callNext(TENANT, { userId: 'u-doc', roles: ['doctor'] }, DOCTOR)).rejects.toThrow(/only your own queue/);
  });
});

describe('skip, recall and no-show', () => {
  it('skips a waiting token and records it', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(6) as any);
    vi.mocked(prisma.queueToken.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.queueToken.findUniqueOrThrow).mockResolvedValue(token(6, { status: 'skipped' }) as any);

    const t = await skip(TENANT, DESK, 'tok-6');
    expect(t.status).toBe('skipped');
    expect(vi.mocked(prisma.queueToken.updateMany).mock.calls[0][0].data).toMatchObject({ status: 'skipped' });
    expect(vi.mocked(prisma.queueTokenEvent.create).mock.calls[0][0].data).toMatchObject({ action: 'skipped' });
  });

  it('puts a recalled token at the front of the line', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(6, { status: 'skipped' }) as any);
    vi.mocked(prisma.queueToken.findMany).mockResolvedValue([
      { position: 8, tokenNumber: '008' },
      { position: 9, tokenNumber: '009' },
    ] as any);
    vi.mocked(prisma.queueToken.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.queueToken.findUniqueOrThrow).mockResolvedValue(token(6, { status: 'waiting', position: 7 }) as any);

    await recall(TENANT, DESK, 'tok-6');
    expect(vi.mocked(prisma.queueToken.updateMany).mock.calls[0][0]).toMatchObject({
      where: { id: 'tok-6', status: 'skipped' },
      data: { status: 'waiting', position: 7 },
    });
    expect(vi.mocked(prisma.queueTokenEvent.create).mock.calls[0][0].data).toMatchObject({ action: 'recalled' });
  });

  it('recalls only a skipped token', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(6, { status: 'completed' }) as any);
    await expect(recall(TENANT, DESK, 'tok-6')).rejects.toThrow(/only a skipped token can be recalled/);
  });

  it('marks a no-show and refuses one already seen', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(7) as any);
    vi.mocked(prisma.queueToken.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.queueToken.findUniqueOrThrow).mockResolvedValue(token(7, { status: 'no_show' }) as any);
    expect((await noShow(TENANT, DESK, 'tok-7')).status).toBe('no_show');

    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(7, { status: 'in_consultation' }) as any);
    await expect(noShow(TENANT, DESK, 'tok-7')).rejects.toThrow(/cannot be marked no-show/);
  });

  it('marks the appointment no-show too, unless the consultation started', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(4) as any);
    vi.mocked(prisma.queueToken.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.queueToken.findUniqueOrThrow).mockResolvedValue(token(4, { status: 'no_show' }) as any);
    await noShow(TENANT, DESK, 'tok-4');

    expect(prisma.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: 'a4', tenantId: TENANT, status: { in: ['pending_payment', 'booked', 'confirmed', 'checked_in', 'waiting'] } },
      data: { status: 'no_show' },
    });
  });

  it('tells the desk when someone else changed the token first', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(6) as any);
    vi.mocked(prisma.queueToken.updateMany).mockResolvedValue({ count: 0 } as any);
    await expect(skip(TENANT, DESK, 'tok-6')).rejects.toThrow(/Someone else changed this token/);
  });
});

describe('getBoard', () => {
  it('counts only waiting tokens ahead — recalled first, skipped and no-show left out', async () => {
    vi.mocked(prisma.queueToken.findMany).mockResolvedValue([
      token(5, { status: 'in_consultation', calledAt: new Date() }),
      token(6, { status: 'waiting', position: 4, recallCount: 1 }), // recalled → front
      token(7, { status: 'no_show' }),
      token(8, { status: 'waiting' }),
      token(9, { status: 'skipped', skippedAt: new Date() }),
    ] as any);

    const b = await getBoard(TENANT, DOCTOR);
    expect(b.nowServing?.tokenNumber).toBe('005');
    expect(b.waiting.map((t) => [t.tokenNumber, t.peopleAhead])).toEqual([
      ['006', 0],
      ['008', 1],
    ]);
    expect(b.skipped.map((t) => t.tokenNumber)).toEqual(['009']);
    expect(b.counts).toMatchObject({ issued: 5, waiting: 2, skipped: 1, noShow: 1 });
    expect(b.doctor).toMatchObject({ name: 'Dr Neha Sharma', opdRoom: '3' });
  });
});

describe('syncWithAppointment', () => {
  it('moves the token into consultation when the doctor starts', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(5, { status: 'called', calledAt: new Date() }) as any);
    vi.mocked(prisma.queueToken.updateMany).mockResolvedValue({ count: 1 } as any);

    await syncWithAppointment(TENANT, 'a5', 'in_consultation', 'u-doc');
    expect(vi.mocked(prisma.queueToken.updateMany).mock.calls[0][0].data).toMatchObject({ status: 'in_consultation' });
    expect(vi.mocked(prisma.queueTokenEvent.create).mock.calls[0][0].data).toMatchObject({ action: 'started' });
  });

  it('never throws: the appointment change stands even if the queue cannot follow', async () => {
    vi.mocked(prisma.queueToken.findFirst).mockRejectedValue(new Error('db down'));
    await expect(syncWithAppointment(TENANT, 'a5', 'completed')).resolves.toBeUndefined();
  });

  it('gives a token at check-in unless the hospital turned that off', async () => {
    vi.mocked(prisma.appointment.findFirst).mockResolvedValue({ id: 'a5', doctorId: DOCTOR, patientId: 'p5', appointmentDate: DAY } as any);
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.queueSettings.findUnique).mockResolvedValue({ issueAtCheckIn: false } as any);
    await syncWithAppointment(TENANT, 'a5', 'checked_in');
    expect(prisma.queueToken.create).not.toHaveBeenCalled();
  });

  it('puts a rebooked no-show back at the end of the line, keeping its number', async () => {
    vi.mocked(prisma.appointment.findFirst).mockResolvedValue({ id: 'a1', doctorId: DOCTOR, patientId: 'p1', appointmentDate: DAY } as any);
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(token(1, { status: 'no_show', noShowAt: new Date() }) as any);
    vi.mocked(prisma.queueToken.aggregate).mockResolvedValue({ _max: { position: 4 } } as any);
    vi.mocked(prisma.queueToken.updateMany).mockResolvedValue({ count: 1 } as any);

    await syncWithAppointment(TENANT, 'a1', 'checked_in', 'u-desk');

    const args = vi.mocked(prisma.queueToken.updateMany).mock.calls[0][0];
    expect(args.where).toMatchObject({ id: 'tok-1', status: { in: ['no_show', 'cancelled'] } });
    expect(args.data).toMatchObject({ status: 'waiting', position: 5, noShowAt: null });
    expect(vi.mocked(prisma.queueTokenEvent.create).mock.calls[0][0].data).toMatchObject({ action: 'requeued', userId: 'u-desk' });
    expect(prisma.queueToken.create).not.toHaveBeenCalled();
  });

  it('gives a new token when the appointment moved to another day', async () => {
    const NEXT = new Date('2026-12-24T00:00:00.000Z');
    vi.mocked(prisma.appointment.findFirst).mockResolvedValue({ id: 'a1', doctorId: DOCTOR, patientId: 'p1', appointmentDate: NEXT } as any);
    vi.mocked(prisma.queueToken.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.queueSettings.findUnique).mockResolvedValue({ issueAtCheckIn: true } as any);
    vi.mocked(prisma.queueTokenCounter.upsert).mockResolvedValue({ lastNumber: 1 } as any);
    vi.mocked(prisma.queueToken.create).mockResolvedValue(token(1, { queueDate: NEXT }) as any);

    await syncWithAppointment(TENANT, 'a1', 'checked_in');

    // Looked up in the new day's line only, so the old day's token is not reused.
    expect(vi.mocked(prisma.queueToken.findFirst).mock.calls.at(-1)![0]!.where).toMatchObject({ doctorId: DOCTOR, queueDate: NEXT });
    expect(vi.mocked(prisma.queueToken.create).mock.calls[0][0].data).toMatchObject({ queueDate: NEXT, status: 'waiting' });
  });
});

describe('saveSettings', () => {
  it('rejects a prefix that is not short letters or digits', async () => {
    vi.mocked(prisma.doctorProfile.findMany).mockResolvedValue([]);
    await expect(saveSettings(TENANT, { userId: 'admin', roles: ['admin'] }, { tokenPrefix: 'A B-1' })).rejects.toThrow(
      /up to 5 letters or digits/,
    );
  });
  const doctors = [
    { id: 'd1', opdRoom: null, tokenPrefix: 'A', user: { firstName: 'Asha', lastName: 'Rao' } },
    { id: 'd2', opdRoom: null, tokenPrefix: null, user: { firstName: 'Vikram', lastName: 'Mehta' } },
  ];

  it('refuses giving two doctors the same prefix, naming both', async () => {
    vi.mocked(prisma.doctorProfile.findMany).mockResolvedValue(doctors as any);
    vi.mocked(prisma.doctorProfile.count).mockResolvedValue(1);
    await expect(
      saveSettings(TENANT, { userId: 'admin', roles: ['admin'] }, { rooms: [{ doctorId: 'd2', tokenPrefix: 'a' }] }),
    ).rejects.toThrow('Dr Asha Rao and Dr Vikram Mehta both have the prefix "A"');
    expect(prisma.doctorProfile.update).not.toHaveBeenCalled();
  });

  it("saves a doctor's own prefix in capitals, and clears it when emptied", async () => {
    vi.mocked(prisma.doctorProfile.findMany).mockResolvedValue(doctors as any);
    vi.mocked(prisma.doctorProfile.count).mockResolvedValue(2);
    await saveSettings(TENANT, { userId: 'admin', roles: ['admin'] }, {
      rooms: [
        { doctorId: 'd2', tokenPrefix: 'b' },
        { doctorId: 'd1', tokenPrefix: '' },
      ],
    });
    const updates = vi.mocked(prisma.doctorProfile.update).mock.calls.map((c) => c[0]);
    expect(updates).toEqual([
      { where: { id: 'd2' }, data: { tokenPrefix: 'B' } },
      { where: { id: 'd1' }, data: { tokenPrefix: null } },
    ]);
  });
});
