import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';

// Gap #002: one doctor, two hospitals. Each hospital sets the doctor's timings
// on its own; a shift that overlaps the doctor's shift at the other hospital is
// refused, whichever saves second. The check is by time, not by day: mornings
// at one hospital and evenings at the other is fine.

const linked = vi.hoisted(() => ({ linkedStaffAccounts: vi.fn(), sameGroupTenantIds: vi.fn() }));
vi.mock('../../../../src/shared/linked-accounts', () => linked);

import {
  assertWeeklyFree,
  assertDatesFree,
  assertBackToWeeklyFree,
  otherHospitalTimings,
} from '../../../../src/modules/appointments/schedule-clash';
import * as appointmentsService from '../../../../src/modules/appointments/appointments.service';
import { AppError } from '../../../../src/shared/appError';

const p = prisma as any;

const KUNAL_DOC = 'doc-kunal';
const AKSHIT_DOC = 'doc-akshit';
const t = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00.000Z`);
const shift = (dayOfWeek: number, start: string, end: string) => ({ dayOfWeek, startTime: t(start), endTime: t(end) });

/** The next Monday, at UTC midnight, as override dates are stored. */
function nextMonday() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + (((8 - d.getUTCDay()) % 7) || 7));
  return d;
}

type Setup = {
  akshitWeekly?: ReturnType<typeof shift>[];
  kunalWeekly?: ReturnType<typeof shift>[];
  akshitDates?: { date: Date; isDayOff?: boolean; shifts: { startTime: Date; endTime: Date }[] }[];
  kunalDates?: { date: Date; isDayOff?: boolean; shifts: { startTime: Date; endTime: Date }[] }[];
  sameOwner?: boolean;
  linkedToo?: boolean;
};

/** Saving in Kunal Hospital; the doctor also works in Akshit Hospital. */
function setup(s: Setup = {}) {
  p.doctorProfile.findUnique.mockResolvedValue({
    id: KUNAL_DOC, tenantId: 't-kunal', userId: 'u-kunal', user: { email: 'doctor@akshit.test' },
  });
  linked.linkedStaffAccounts.mockResolvedValue(
    s.linkedToo === false ? [{ id: 'u-kunal' }] : [{ id: 'u-akshit' }, { id: 'u-kunal' }],
  );
  p.doctorProfile.findMany.mockResolvedValue([{ id: AKSHIT_DOC, tenantId: 't-akshit', tenant: { name: 'Akshit Hospital' } }]);
  linked.sameGroupTenantIds.mockResolvedValue(s.sameOwner === false ? [] : ['t-akshit']);

  const weekly: Record<string, ReturnType<typeof shift>[]> = {
    [AKSHIT_DOC]: s.akshitWeekly ?? [],
    [KUNAL_DOC]: s.kunalWeekly ?? [],
  };
  p.doctorSchedule.findMany.mockImplementation(async ({ where }: any) =>
    (weekly[where.doctorId] ?? []).filter((w) => where.dayOfWeek === undefined || w.dayOfWeek === where.dayOfWeek),
  );
  const dates: Record<string, NonNullable<Setup['akshitDates']>> = {
    [AKSHIT_DOC]: s.akshitDates ?? [],
    [KUNAL_DOC]: s.kunalDates ?? [],
  };
  p.doctorScheduleOverride.findMany.mockImplementation(async ({ where }: any) =>
    (dates[where.doctorId] ?? [])
      .filter((o) => (where.isDayOff === false ? !o.isDayOff : true))
      .filter((o) => (where.date?.in ? where.date.in.some((d: Date) => d.getTime() === o.date.getTime()) : true))
      .map((o) => ({ isDayOff: false, ...o })),
  );
}

async function refusal(promise: Promise<unknown>) {
  const err = await promise.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(AppError);
  expect(err).toMatchObject({ statusCode: 409, code: 'SCHEDULE_CLASH' });
  return err as AppError & { details: { clashes: unknown[] } };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('weekly timings in two hospitals', () => {
  it('refuses a shift that overlaps the doctor at the other hospital, and says where', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '13:00')] });
    const err = await refusal(assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '11:00', endTime: '15:00' }]));
    expect(err.message).toBe(
      "Monday 11:00–15:00 clashes with this doctor's timings at Akshit Hospital (09:00–13:00). Choose a time when the doctor is free there.",
    );
    // Two hospitals saving at once must not both pass.
    expect(p.$executeRaw).toHaveBeenCalled();
  });

  it('allows mornings at one hospital and evenings at the other, and shifts that only touch', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '13:00')] });
    await expect(
      assertWeeklyFree(p, KUNAL_DOC, [
        { dayOfWeek: 1, startTime: '13:00', endTime: '17:00' },
        { dayOfWeek: 1, startTime: '18:00', endTime: '21:00' },
      ]),
    ).resolves.toBeUndefined();
  });

  it('allows the same hours on a day the doctor is free at the other hospital', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '13:00'), shift(3, '09:00', '13:00')] });
    await expect(
      assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 2, startTime: '09:00', endTime: '13:00' }]),
    ).resolves.toBeUndefined();
  });

  it('counts every clash, and ignores shifts switched off', async () => {
    setup({ akshitWeekly: [0, 1, 2, 3, 4, 5, 6].map((d) => shift(d, '09:00', '20:00')) });
    const err = await refusal(
      assertWeeklyFree(p, KUNAL_DOC, [
        { dayOfWeek: 1, startTime: '10:00', endTime: '12:00' },
        { dayOfWeek: 2, startTime: '19:00', endTime: '21:00' },
        { dayOfWeek: 3, startTime: '10:00', endTime: '12:00', isActive: false },
      ]),
    );
    expect(err.message).toContain('1 more clash.');
    expect(err.details.clashes).toHaveLength(2);
  });

  it('does not name a hospital another owner runs', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '13:00')], sameOwner: false });
    const err = await refusal(assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '10:00', endTime: '11:00' }]));
    expect(err.message).toContain('at another hospital (09:00–13:00)');
    expect(err.message).not.toContain('Akshit');
  });

  it('checks nothing for a doctor who works in one hospital only', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '13:00')], linkedToo: false });
    await expect(
      assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '10:00', endTime: '11:00' }]),
    ).resolves.toBeUndefined();
    expect(p.$executeRaw).not.toHaveBeenCalled();
    expect(p.doctorSchedule.findMany).not.toHaveBeenCalled();
  });

  it('refuses a pattern that clashes with a change the other hospital made for a coming date', async () => {
    const monday = nextMonday();
    setup({ akshitDates: [{ date: monday, shifts: [{ startTime: t('14:00'), endTime: t('18:00') }] }] });
    const err = await refusal(assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '15:00', endTime: '19:00' }]));
    expect(err.message).toContain('15:00–19:00 clashes with');
    expect(err.message).toContain('(14:00–18:00 that day)');
  });

  it('lets this hospital own change for that date decide instead of its weekly pattern', async () => {
    const monday = nextMonday();
    setup({
      akshitDates: [{ date: monday, shifts: [{ startTime: t('14:00'), endTime: t('18:00') }] }],
      kunalDates: [{ date: monday, isDayOff: true, shifts: [] }],
    });
    await expect(
      assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '15:00', endTime: '19:00' }]),
    ).resolves.toBeUndefined();
  });
});

// Timings saved before this check existed may already clash. Refusing them all
// would leave both hospitals stuck: neither could save a change that still
// overlaps the other's current hours. So a save may keep or shrink a clash,
// never grow it.
describe('clashes that were already there', () => {
  it('lets a hospital save its timings again unchanged', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '20:00')], kunalWeekly: [shift(1, '09:00', '17:00')] });
    await expect(
      assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '09:00', endTime: '17:00' }]),
    ).resolves.toBeUndefined();
  });

  it('lets either hospital shrink it', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '17:00')], kunalWeekly: [shift(1, '09:00', '20:00')] });
    await expect(
      assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '09:00', endTime: '13:00' }]),
    ).resolves.toBeUndefined();
  });

  it('refuses growing it', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '20:00')], kunalWeekly: [shift(1, '09:00', '17:00')] });
    const err = await refusal(assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '08:00', endTime: '18:00' }]));
    expect(err.message).toContain('Monday 08:00–18:00 clashes with');
  });

  it('refuses moving it onto hours that were free', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '20:00')], kunalWeekly: [shift(1, '09:00', '17:00')] });
    // 18:00-19:00 was free here before; Akshit has the doctor then.
    const err = await refusal(assertWeeklyFree(p, KUNAL_DOC, [{ dayOfWeek: 1, startTime: '18:00', endTime: '19:00' }]));
    expect(err.message).toContain('Monday 18:00–19:00 clashes with');
  });
});

describe('timings for particular dates', () => {
  it('refuses a date change that overlaps the other hospital weekly timings that day', async () => {
    const monday = nextMonday();
    setup({ akshitWeekly: [shift(1, '09:00', '13:00')] });
    const err = await refusal(assertDatesFree(p, KUNAL_DOC, [monday], [{ startTime: '12:00', endTime: '14:00' }]));
    expect(err.message).toContain('(09:00–13:00 that day)');
  });

  it('allows it when the other hospital has given the doctor that day off', async () => {
    const monday = nextMonday();
    setup({ akshitWeekly: [shift(1, '09:00', '13:00')], akshitDates: [{ date: monday, isDayOff: true, shifts: [] }] });
    await expect(
      assertDatesFree(p, KUNAL_DOC, [monday], [{ startTime: '12:00', endTime: '14:00' }]),
    ).resolves.toBeUndefined();
  });

  it('does not check past dates, which cannot be booked', async () => {
    setup({ akshitWeekly: [0, 1, 2, 3, 4, 5, 6].map((d) => shift(d, '00:00', '23:59')) });
    await expect(
      assertDatesFree(p, KUNAL_DOC, [new Date('2020-01-06T00:00:00.000Z')], [{ startTime: '10:00', endTime: '11:00' }]),
    ).resolves.toBeUndefined();
    expect(linked.linkedStaffAccounts).not.toHaveBeenCalled();
  });

  it('refuses removing a date change when the weekly timings would then clash that day', async () => {
    const monday = nextMonday();
    setup({
      kunalWeekly: [shift(1, '10:00', '12:00')],
      kunalDates: [{ date: monday, isDayOff: true, shifts: [] }],
      akshitDates: [{ date: monday, shifts: [{ startTime: t('09:00'), endTime: t('13:00') }] }],
    });
    const err = await refusal(assertBackToWeeklyFree(p, KUNAL_DOC, monday));
    expect(err.message).toContain('10:00–12:00 clashes with');
  });
});

describe('saving goes through the check', () => {
  it('refuses the weekly pattern before anything is replaced', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '13:00')] });
    await refusal(
      appointmentsService.updateDoctorSchedule(KUNAL_DOC, {
        schedules: [{ dayOfWeek: 1, startTime: '11:00', endTime: '15:00', slotDurationMinutes: 15, isActive: true }],
      } as any),
    );
    expect(p.doctorSchedule.deleteMany).not.toHaveBeenCalled();
    expect(p.doctorSchedule.createMany).not.toHaveBeenCalled();
  });

  it('refuses a date change before it is written', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '13:00')] });
    p.doctorProfile.findFirst.mockResolvedValue({ id: KUNAL_DOC });
    await refusal(
      appointmentsService.upsertScheduleOverride('t-kunal', KUNAL_DOC, {
        date: nextMonday().toISOString().slice(0, 10),
        isDayOff: false,
        shifts: [{ startTime: '12:00', endTime: '14:00' }],
      } as any),
    );
    expect(p.doctorScheduleOverride.create).not.toHaveBeenCalled();
    expect(p.doctorScheduleOverride.update).not.toHaveBeenCalled();
  });

  it('keeps a date change whose removal would clash', async () => {
    const monday = nextMonday();
    setup({
      kunalWeekly: [shift(1, '10:00', '12:00')],
      kunalDates: [{ date: monday, isDayOff: true, shifts: [] }],
      akshitDates: [{ date: monday, shifts: [{ startTime: t('09:00'), endTime: t('13:00') }] }],
    });
    p.doctorScheduleOverride.findFirst.mockResolvedValue({ id: 'ovr-1', doctorId: KUNAL_DOC, date: monday });
    await refusal(appointmentsService.deleteScheduleOverride('t-kunal', 'ovr-1'));
    expect(p.doctorScheduleOverride.delete).not.toHaveBeenCalled();
  });
});

describe('the doctor timings at their other hospitals, for the screen', () => {
  it('lists them, for a doctor of this hospital', async () => {
    setup({ akshitWeekly: [shift(1, '09:00', '13:00'), shift(3, '17:00', '20:30')] });
    p.doctorProfile.findFirst.mockResolvedValue({ id: KUNAL_DOC });
    await expect(otherHospitalTimings('t-kunal', KUNAL_DOC)).resolves.toEqual({
      hospitals: [
        {
          hospital: 'Akshit Hospital',
          weekly: [
            { dayOfWeek: 1, startTime: '09:00', endTime: '13:00' },
            { dayOfWeek: 3, startTime: '17:00', endTime: '20:30' },
          ],
        },
      ],
    });
    expect(p.doctorProfile.findFirst).toHaveBeenCalledWith({ where: { id: KUNAL_DOC, tenantId: 't-kunal' }, select: { id: true } });
  });

  it('refuses a doctor of another hospital', async () => {
    setup();
    p.doctorProfile.findFirst.mockResolvedValue(null);
    await expect(otherHospitalTimings('t-kunal', AKSHIT_DOC)).rejects.toMatchObject({ statusCode: 404 });
  });
});
