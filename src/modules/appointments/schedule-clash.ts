import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { linkedStaffAccounts, sameGroupTenantIds } from '../../shared/linked-accounts';

// One doctor, two hospitals, one pair of hands (gap #002).
//
// A doctor who works in two hospitals has an account, and a doctor profile, in
// each. Each hospital sets that doctor's timings on its own. Nothing stopped
// two hospitals giving the same doctor the same hours, so patients could book
// them in two places at once.
//
// The check is by TIME, not by day: mornings at one hospital and evenings at
// another is how many doctors work. A save that ADDS time overlapping the
// doctor's timings at another hospital is refused, whichever hospital saves
// second. Shifts that only touch (09:00-13:00 and 13:00-17:00) do not clash.
//
// Clashes saved before this check existed are not refused again: a hospital
// may re-save them, or shrink them, but not grow them. Refusing every clash
// would leave both hospitals stuck, each unable to save a change that still
// overlaps the other's current hours, with nobody able to untangle them.
//
// "The same doctor" means their LINKED accounts: same email and same password,
// the accounts that show a card for each hospital after sign-in. An account
// that merely shares the email is someone else's, and is never compared.
//
// Every way a timing changes is checked: the weekly pattern, a change for one
// date, a change applied to many dates, and removing a date's change (which
// puts the date back on the weekly pattern). Past dates are not checked: they
// cannot be booked any more.

type Db = Prisma.TransactionClient | typeof prisma;

type Window = { start: number; end: number }; // minutes since midnight
type ShiftIn = { startTime: string; endTime: string };
type WeeklyIn = ShiftIn & { dayOfWeek: number; isActive?: boolean };

type OtherDoctor = { doctorId: string; hospital: string | null };

export type ScheduleClash = {
  /** "Monday", or a date such as "Mon, 14 Dec 2026". */
  when: string;
  mine: string;
  theirs: string;
  /** Null when another owner runs that hospital: its name is not theirs to see. */
  hospital: string | null;
};

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const pad = (n: number) => String(n).padStart(2, '0');
const fromDbTime = (t: Date) => t.getUTCHours() * 60 + t.getUTCMinutes();
const fromHhmm = (s: string) => {
  const [h, m] = s.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};
const dbWindow = (s: { startTime: Date; endTime: Date }): Window => ({ start: fromDbTime(s.startTime), end: fromDbTime(s.endTime) });
const inWindow = (s: ShiftIn): Window => ({ start: fromHhmm(s.startTime), end: fromHhmm(s.endTime) });
const hhmm = (m: number) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const label = (w: Window) => `${hhmm(w.start)}–${hhmm(w.end)}`;
const dateLabel = (d: Date) =>
  d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const todayUtc = () => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

/**
 * Does `mine` take time that `theirs` holds, beyond what `before` (this
 * doctor's timings here as they stand) already took? Minute by minute: a
 * clash that was already there may stay, or shrink, but not grow.
 */
function addsClash(mine: Window, theirs: Window, before: Window[]) {
  const from = Math.max(mine.start, theirs.start);
  const to = Math.min(mine.end, theirs.end);
  for (let m = from; m < to; m++) {
    if (!before.some((b) => b.start <= m && m < b.end)) return true;
  }
  return false;
}

/** Compare one day: every pair of my new window and their window whose
 *  overlap adds time is a clash. */
function clashesOn(when: string, mine: Window[], theirs: Window[], before: Window[], hospital: string | null, suffix = '') {
  const out: ScheduleClash[] = [];
  for (const t of theirs) {
    for (const m of mine) {
      if (addsClash(m, t, before)) out.push({ when, mine: label(m), theirs: `${label(t)}${suffix}`, hospital });
    }
  }
  return out;
}

/**
 * This doctor's profiles in their other hospitals, and the email that names
 * the person (for the lock). Empty when they work in one hospital only.
 */
async function otherHospitalDoctors(db: Db, doctorId: string): Promise<{ email: string | null; others: OtherDoctor[] }> {
  const me = await db.doctorProfile.findUnique({
    where: { id: doctorId },
    select: { id: true, tenantId: true, userId: true, user: { select: { email: true } } },
  });
  if (!me?.user) return { email: null, others: [] };

  const accounts = await linkedStaffAccounts(me.userId);
  const otherUserIds = accounts.map((a) => a.id).filter((id) => id !== me.userId);
  if (!otherUserIds.length) return { email: me.user.email, others: [] };

  const profiles = await db.doctorProfile.findMany({
    where: { userId: { in: otherUserIds } },
    select: { id: true, tenantId: true, tenant: { select: { name: true } } },
  });
  const group = new Set(await sameGroupTenantIds(me.tenantId));
  return {
    email: me.user.email,
    others: profiles.map((p) => ({ doctorId: p.id, hospital: group.has(p.tenantId) ? p.tenant.name : null })),
  };
}

/** Serialise timing changes for one person across all their hospitals, so two
 *  hospitals saving at once cannot both pass the check. */
async function lockPerson(db: Db, email: string) {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`doctor-timings:${email}`}))`;
}

async function weeklyOf(db: Db, doctorId: string) {
  const rows = await db.doctorSchedule.findMany({
    where: { doctorId, isActive: true },
    select: { dayOfWeek: true, startTime: true, endTime: true },
    orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
  });
  return (day: number) => rows.filter((r) => r.dayOfWeek === day).map(dbWindow);
}

/** A doctor's timings on each of these dates: the change for that date if
 *  there is one, else their weekly pattern for that weekday. */
async function timingsOn(db: Db, doctorId: string, dates: Date[]) {
  const [weekly, overrides] = await Promise.all([
    weeklyOf(db, doctorId),
    db.doctorScheduleOverride.findMany({
      where: { doctorId, date: { in: dates } },
      select: { date: true, isDayOff: true, shifts: { select: { startTime: true, endTime: true } } },
    }),
  ]);
  const byDate = new Map(overrides.map((o) => [o.date.getTime(), o]));
  return (date: Date): Window[] => {
    const o = byDate.get(date.getTime());
    if (o) return o.isDayOff ? [] : o.shifts.map(dbWindow);
    return weekly(date.getUTCDay());
  };
}

function refuse(clashes: ScheduleClash[]) {
  if (!clashes.length) return;
  const [first] = clashes;
  const where = first.hospital ?? 'another hospital';
  const more = clashes.length - 1;
  throw AppError.conflict(
    `${first.when} ${first.mine} clashes with this doctor's timings at ${where} (${first.theirs}).` +
      (more ? ` ${more} more clash${more === 1 ? '' : 'es'}.` : '') +
      ' Choose a time when the doctor is free there.',
    'SCHEDULE_CLASH',
    { clashes },
  );
}

/**
 * Refuse a weekly pattern that adds time overlapping the same doctor's
 * timings in another hospital: their weekly pattern, and any change they have
 * for a coming date (unless this doctor has their own change for that date,
 * which then decides). Call inside the transaction that writes the pattern,
 * before it replaces the current one.
 */
export async function assertWeeklyFree(db: Db, doctorId: string, shifts: WeeklyIn[]) {
  const proposed = shifts.filter((s) => s.isActive !== false);
  if (!proposed.length) return;
  const { email, others } = await otherHospitalDoctors(db, doctorId);
  if (!email || !others.length) return;
  await lockPerson(db, email);

  const mine = (day: number) => proposed.filter((s) => s.dayOfWeek === day).map(inWindow);
  const before = await weeklyOf(db, doctorId);
  const today = todayUtc();
  const myOwnDates = new Set(
    (await db.doctorScheduleOverride.findMany({ where: { doctorId, date: { gte: today } }, select: { date: true } })).map((o) =>
      o.date.getTime(),
    ),
  );

  const clashes: ScheduleClash[] = [];
  for (const other of others) {
    const theirWeekly = await weeklyOf(db, other.doctorId);
    for (let day = 0; day < 7; day++) {
      clashes.push(...clashesOn(DAY_NAMES[day], mine(day), theirWeekly(day), before(day), other.hospital));
    }

    const theirDates = await db.doctorScheduleOverride.findMany({
      where: { doctorId: other.doctorId, date: { gte: today }, isDayOff: false },
      select: { date: true, shifts: { select: { startTime: true, endTime: true } } },
      orderBy: { date: 'asc' },
    });
    for (const o of theirDates) {
      if (myOwnDates.has(o.date.getTime())) continue;
      const day = o.date.getUTCDay();
      clashes.push(...clashesOn(dateLabel(o.date), mine(day), o.shifts.map(dbWindow), before(day), other.hospital, ' that day'));
    }
  }
  refuse(clashes);
}

/**
 * Refuse timings for particular dates that add time overlapping the same
 * doctor's timings in another hospital on those dates. Call inside the
 * transaction that writes them, before it does.
 */
export async function assertDatesFree(db: Db, doctorId: string, dates: Date[], shifts: ShiftIn[]) {
  const today = todayUtc();
  const coming = dates.filter((d) => d >= today);
  if (!coming.length || !shifts.length) return;
  const { email, others } = await otherHospitalDoctors(db, doctorId);
  if (!email || !others.length) return;
  await lockPerson(db, email);

  const mine = shifts.map(inWindow);
  const before = await timingsOn(db, doctorId, coming);
  const clashes: ScheduleClash[] = [];
  for (const other of others) {
    const theirs = await timingsOn(db, other.doctorId, coming);
    for (const date of coming) {
      clashes.push(...clashesOn(dateLabel(date), mine, theirs(date), before(date), other.hospital, ' that day'));
    }
  }
  refuse(clashes);
}

/**
 * Removing a date's change puts the date back on the weekly pattern. Refuse it
 * when that adds time overlapping the doctor's timings in another hospital on
 * that date. Call inside the transaction that removes it, before it does.
 */
export async function assertBackToWeeklyFree(db: Db, doctorId: string, date: Date) {
  if (date < todayUtc()) return;
  const mine = (await weeklyOf(db, doctorId))(date.getUTCDay());
  if (!mine.length) return;
  const { email, others } = await otherHospitalDoctors(db, doctorId);
  if (!email || !others.length) return;
  await lockPerson(db, email);

  const before = (await timingsOn(db, doctorId, [date]))(date);
  const clashes: ScheduleClash[] = [];
  for (const other of others) {
    const theirs = await timingsOn(db, other.doctorId, [date]);
    clashes.push(...clashesOn(dateLabel(date), mine, theirs(date), before, other.hospital, ' that day'));
  }
  refuse(clashes);
}

/**
 * The same doctor's weekly timings in their other hospitals, for the timings
 * screen to show beside each day. Only for a doctor of the caller's own
 * hospital. Another owner's hospital is shown without its name.
 */
export async function otherHospitalTimings(tenantId: string, doctorId: string) {
  const doctor = await prisma.doctorProfile.findFirst({ where: { id: doctorId, tenantId }, select: { id: true } });
  if (!doctor) throw AppError.notFound('Doctor not found');

  const { others } = await otherHospitalDoctors(prisma, doctorId);
  const hospitals = [];
  for (const other of others) {
    const weekly = await prisma.doctorSchedule.findMany({
      where: { doctorId: other.doctorId, isActive: true },
      select: { dayOfWeek: true, startTime: true, endTime: true },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });
    hospitals.push({
      hospital: other.hospital,
      weekly: weekly.map((w) => {
        const win = dbWindow(w);
        return { dayOfWeek: w.dayOfWeek, startTime: hhmm(win.start), endTime: hhmm(win.end) };
      }),
    });
  }
  return { hospitals };
}
