import { AppointmentStatus, Prisma, QueueStatus, QueueTokenAction } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { logger } from '../../config/logger';
import { writeAudit } from '../../shared/audit';
import { istDateStr } from '../../shared/date.utils';

/**
 * Item 024 — the OPD token queue (hospital web side).
 *
 * One line per doctor per day. The desk or the doctor calls the next token,
 * skips one who is not there, recalls a skipped one (who then goes next), or
 * marks a no-show. Every step is kept with who did it and when, so the
 * wait-time report (item 220) can be built from it.
 *
 * The token also follows the appointment: check-in gives a token, starting the
 * consultation and completing it move the token on, and cancelling the
 * appointment takes the token out of the line.
 */

/** Tokens still in the line, in the order they will be called. */
const IN_LINE: QueueStatus[] = ['waiting', 'checked_in'];
/** Appointment statuses a queue no-show also moves to no-show. */
const NO_SHOW_FROM: AppointmentStatus[] = ['pending_payment', 'booked', 'confirmed', 'checked_in', 'waiting'];
/** Being seen now: called to the room, or in consultation. */
const SERVING: QueueStatus[] = ['called', 'in_consultation'];

/**
 * Who may change the token settings (prefix, check-in tokens, rooms): the
 * hospital's admin. The Hospital Manager is that admin in most hospitals, as
 * for the other hospital-wide settings (branding, consent desk).
 */
export const QUEUE_SETTINGS_ROLES = ['super_admin', 'admin', 'hospital_manager'] as const;

/** Roles that run any doctor's queue. A doctor alone runs only their own. */
const DESK_ROLES = ['super_admin', 'admin', 'hospital_manager', 'front_desk', 'cashier', 'nurse', 'nurse_admin'];

export interface QueueActor {
  userId: string;
  roles: string[];
}

type Tx = Prisma.TransactionClient;

const tokenInclude = {
  patient: { select: { id: true, mrn: true, firstName: true, lastName: true, phone: true } },
  appointment: { select: { id: true, startTime: true, appointmentType: true, status: true } },
} satisfies Prisma.QueueTokenInclude;

type TokenRow = Prisma.QueueTokenGetPayload<{ include: typeof tokenInclude }>;

/** The calendar day a queue belongs to, as the @db.Date value Prisma stores. */
function queueDay(date?: string): Date {
  return new Date(`${istDateStr(date)}T00:00:00.000Z`);
}

/** Line order: position (a recalled token is moved up), then token number. */
function lineOrder(t: { position: number | null; tokenNumber: string }): number {
  if (t.position !== null && t.position !== undefined) return t.position;
  const n = parseInt(t.tokenNumber.replace(/\D/g, ''), 10);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

const byLine = <T extends { position: number | null; tokenNumber: string }>(a: T, b: T) =>
  lineOrder(a) - lineOrder(b) || a.tokenNumber.localeCompare(b.tokenNumber);

function patientName(p?: { firstName: string; lastName: string | null } | null): string {
  return p ? [p.firstName, p.lastName].filter(Boolean).join(' ') : 'patient';
}

async function recordEvent(tx: Tx, tenantId: string, tokenId: string, action: QueueTokenAction, userId?: string) {
  await tx.queueTokenEvent.create({ data: { tenantId, tokenId, action, userId: userId ?? null } });
}

/** One queue at a time per doctor per day: two desks pressing Call next together get one call. */
async function lockQueue(tx: Tx, tenantId: string, doctorId: string, day: Date) {
  const key = `queue:${tenantId}:${doctorId}:${day.toISOString().slice(0, 10)}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

// ── Settings ─────────────────────────────────────────────────────────────────

export async function getSettings(tenantId: string) {
  const row = await prisma.queueSettings.findUnique({ where: { tenantId } });
  const doctors = await prisma.doctorProfile.findMany({
    where: { tenantId, user: { isActive: true } },
    select: { id: true, opdRoom: true, tokenPrefix: true, user: { select: { firstName: true, lastName: true } } },
    orderBy: { user: { firstName: 'asc' } },
  });
  return {
    tokenPrefix: row?.tokenPrefix ?? '',
    issueAtCheckIn: row?.issueAtCheckIn ?? true,
    updatedAt: row?.updatedAt ?? null,
    doctors: doctors.map((d) => ({
      doctorId: d.id,
      name: `Dr ${[d.user.firstName, d.user.lastName].filter(Boolean).join(' ')}`,
      opdRoom: d.opdRoom ?? '',
      tokenPrefix: d.tokenPrefix ?? '',
    })),
  };
}

export interface SaveSettingsInput {
  tokenPrefix?: string;
  issueAtCheckIn?: boolean;
  /** Per doctor: room, and an own token prefix (empty = the hospital's). */
  rooms?: { doctorId: string; opdRoom?: string; tokenPrefix?: string }[];
}

const PREFIX_RULE = /^[A-Z0-9]{0,5}$/;
const PREFIX_HELP = 'up to 5 letters or digits, for example "A" or "OPD"';

export async function saveSettings(tenantId: string, actor: QueueActor, input: SaveSettingsInput) {
  const before = await getSettings(tenantId);
  const prefix = input.tokenPrefix !== undefined ? input.tokenPrefix.trim().toUpperCase() : before.tokenPrefix;
  if (!PREFIX_RULE.test(prefix)) {
    throw AppError.badRequest(`The token prefix can be ${PREFIX_HELP}`);
  }

  const rooms = (input.rooms ?? []).map((r) => ({
    ...r,
    tokenPrefix: r.tokenPrefix !== undefined ? r.tokenPrefix.trim().toUpperCase() : undefined,
  }));
  if (rooms.length) {
    const ids = [...new Set(rooms.map((r) => r.doctorId))];
    const found = await prisma.doctorProfile.count({ where: { tenantId, id: { in: ids } } });
    if (found !== ids.length) throw AppError.badRequest('One of the doctors is not in this hospital');
  }

  // Each doctor's line restarts at 001, so two doctors sharing a prefix would
  // both call "A-001". Check the prefixes as they will be after this save.
  const nameOf = new Map(before.doctors.map((d) => [d.doctorId, d.name]));
  const finalPrefix = new Map(before.doctors.map((d) => [d.doctorId, d.tokenPrefix]));
  for (const r of rooms) {
    if (r.tokenPrefix === undefined) continue;
    if (!PREFIX_RULE.test(r.tokenPrefix)) {
      throw AppError.badRequest(`${nameOf.get(r.doctorId) ?? 'The doctor'}: the token prefix can be ${PREFIX_HELP}`);
    }
    finalPrefix.set(r.doctorId, r.tokenPrefix);
  }
  const owner = new Map<string, string>();
  for (const [doctorId, p] of finalPrefix) {
    if (!p) continue;
    const other = owner.get(p);
    if (other) {
      throw AppError.badRequest(
        `${nameOf.get(other)} and ${nameOf.get(doctorId)} both have the prefix "${p}", so both would call ${p}-001. Give each doctor a different prefix.`,
      );
    }
    owner.set(p, doctorId);
  }

  await prisma.$transaction(async (tx) => {
    await tx.queueSettings.upsert({
      where: { tenantId },
      create: { tenantId, tokenPrefix: prefix, issueAtCheckIn: input.issueAtCheckIn ?? true, updatedBy: actor.userId },
      update: {
        tokenPrefix: prefix,
        ...(input.issueAtCheckIn !== undefined && { issueAtCheckIn: input.issueAtCheckIn }),
        updatedBy: actor.userId,
      },
    });
    for (const r of rooms) {
      const data: Prisma.DoctorProfileUpdateInput = {};
      if (r.opdRoom !== undefined) data.opdRoom = r.opdRoom.trim() || null;
      if (r.tokenPrefix !== undefined) data.tokenPrefix = r.tokenPrefix || null;
      if (Object.keys(data).length) await tx.doctorProfile.update({ where: { id: r.doctorId }, data });
    }
  });

  const after = await getSettings(tenantId);
  await writeAudit({
    tenantId,
    userId: actor.userId,
    action: 'update',
    entityType: 'queue_settings',
    entityId: tenantId,
    description: 'OPD token settings changed',
    oldValues: before,
    newValues: after,
  });
  return after;
}

// ── Issuing ──────────────────────────────────────────────────────────────────

/**
 * Give the appointment its token, or return the one it already has. Safe to
 * call twice (walk-in screen and check-in both ask): the second call gets the
 * same token, never a second number.
 */
export async function issueToken(tenantId: string, appointmentId: string, userId?: string) {
  const appointment = await prisma.appointment.findFirst({ where: { id: appointmentId, tenantId } });
  if (!appointment) throw AppError.notFound('Appointment not found');

  // One token per appointment per line. An appointment moved to another day or
  // doctor gets a new token in that line; the old one stays as history.
  const day = new Date(`${istDateStr(appointment.appointmentDate)}T00:00:00.000Z`);
  const inLine = { tenantId, appointmentId, doctorId: appointment.doctorId, queueDate: day };
  const existing = await prisma.queueToken.findFirst({ where: inLine, include: tokenInclude });
  if (existing) return existing;

  const settings = await prisma.queueSettings.findUnique({ where: { tenantId } });
  // The doctor's own prefix if they have one, otherwise the hospital's.
  const doctor = await prisma.doctorProfile.findUnique({ where: { id: appointment.doctorId }, select: { tokenPrefix: true } });
  const prefix = doctor?.tokenPrefix || settings?.tokenPrefix || '';

  const token = await prisma.$transaction(async (tx) => {
    await lockQueue(tx, tenantId, appointment.doctorId, day);
    // Checked again under the lock: two requests for the same appointment.
    const again = await tx.queueToken.findFirst({ where: inLine, include: tokenInclude });
    if (again) return again;

    const counter = await tx.queueTokenCounter.upsert({
      where: { tenantId_doctorId_queueDate: { tenantId, doctorId: appointment.doctorId, queueDate: day } },
      create: { tenantId, doctorId: appointment.doctorId, queueDate: day, lastNumber: await lastIssuedNumber(tx, tenantId, appointment.doctorId, day) + 1 },
      update: { lastNumber: { increment: 1 } },
    });
    const number = String(counter.lastNumber).padStart(3, '0');
    const created = await tx.queueToken.create({
      data: {
        tenantId,
        appointmentId,
        doctorId: appointment.doctorId,
        patientId: appointment.patientId,
        tokenNumber: prefix ? `${prefix}-${number}` : number,
        queueDate: day,
        position: counter.lastNumber,
        status: 'waiting',
        checkInTime: new Date(),
      },
      include: tokenInclude,
    });
    await recordEvent(tx, tenantId, created.id, 'issued', userId);
    return created;
  });

  logger.info({ tenantId, appointmentId, tokenNumber: token.tokenNumber }, 'Queue token issued');
  return token;
}

/** Tokens given before the counter existed (older days, or the first run today). */
async function lastIssuedNumber(tx: Tx, tenantId: string, doctorId: string, day: Date): Promise<number> {
  const rows = await tx.queueToken.findMany({ where: { tenantId, doctorId, queueDate: day }, select: { tokenNumber: true } });
  return rows.reduce((max, r) => {
    const n = parseInt(r.tokenNumber.replace(/\D/g, ''), 10);
    return Number.isFinite(n) && n > max ? n : max;
  }, 0);
}

// ── The board ────────────────────────────────────────────────────────────────

function view(t: TokenRow, ahead: number | null) {
  return {
    id: t.id,
    tokenNumber: t.tokenNumber,
    status: t.status,
    patient: t.patient,
    appointmentId: t.appointmentId,
    appointmentStatus: t.appointment?.status ?? null,
    appointmentType: t.appointment?.appointmentType ?? null,
    issuedAt: t.checkInTime ?? t.createdAt,
    calledAt: t.calledAt,
    skippedAt: t.skippedAt,
    noShowAt: t.noShowAt,
    consultationStartTime: t.consultationStartTime,
    consultationEndTime: t.consultationEndTime,
    recallCount: t.recallCount,
    peopleAhead: ahead,
  };
}

/**
 * Today's line for one doctor: who is being seen, who is waiting (in calling
 * order, with how many are ahead of each), who was skipped, and who is done.
 */
export async function getBoard(tenantId: string, doctorId: string, date?: string) {
  const day = queueDay(date);
  const doctor = await prisma.doctorProfile.findFirst({
    where: { id: doctorId, tenantId },
    select: { id: true, opdRoom: true, user: { select: { firstName: true, lastName: true } } },
  });
  if (!doctor) throw AppError.notFound('Doctor not found');

  const tokens = await prisma.queueToken.findMany({
    where: { tenantId, doctorId, queueDate: day },
    include: tokenInclude,
  });

  const serving = tokens
    .filter((t) => SERVING.includes(t.status))
    .sort((a, b) => (b.calledAt?.getTime() ?? b.consultationStartTime?.getTime() ?? 0) - (a.calledAt?.getTime() ?? a.consultationStartTime?.getTime() ?? 0));
  const waiting = tokens.filter((t) => IN_LINE.includes(t.status)).sort(byLine);
  const skipped = tokens.filter((t) => t.status === 'skipped').sort((a, b) => (a.skippedAt?.getTime() ?? 0) - (b.skippedAt?.getTime() ?? 0));
  const done = tokens.filter((t) => t.status === 'completed').sort(byLine);
  const noShow = tokens.filter((t) => t.status === 'no_show').sort(byLine);
  const cancelled = tokens.filter((t) => t.status === 'cancelled').length;

  return {
    date: istDateStr(date),
    doctor: {
      id: doctor.id,
      name: `Dr ${[doctor.user.firstName, doctor.user.lastName].filter(Boolean).join(' ')}`,
      opdRoom: doctor.opdRoom ?? null,
    },
    nowServing: serving[0] ? view(serving[0], 0) : null,
    alsoServing: serving.slice(1).map((t) => view(t, 0)),
    waiting: waiting.map((t, i) => view(t, i)),
    skipped: skipped.map((t) => view(t, null)),
    done: done.map((t) => view(t, null)),
    noShow: noShow.map((t) => view(t, null)),
    counts: {
      issued: tokens.length,
      waiting: waiting.length,
      skipped: skipped.length,
      done: done.length,
      noShow: noShow.length,
      cancelled,
    },
  };
}

// ── Actions ──────────────────────────────────────────────────────────────────

/** A doctor on their own runs only their own line; the desk runs any. */
export async function assertCanRunQueue(tenantId: string, actor: QueueActor, doctorId: string) {
  if (actor.roles.some((r) => DESK_ROLES.includes(r))) return;
  const own = await prisma.doctorProfile.findFirst({ where: { id: doctorId, tenantId, userId: actor.userId }, select: { id: true } });
  if (!own) throw AppError.forbidden('You can run only your own queue');
}

async function loadToken(tenantId: string, tokenId: string) {
  const token = await prisma.queueToken.findFirst({ where: { id: tokenId, tenantId }, include: tokenInclude });
  if (!token) throw AppError.notFound('Token not found');
  return token;
}

const STATUS_WORDS: Record<QueueStatus, string> = {
  waiting: 'waiting',
  checked_in: 'waiting',
  called: 'being called',
  in_consultation: 'in consultation',
  completed: 'done',
  skipped: 'skipped',
  no_show: 'marked no-show',
  cancelled: 'cancelled',
};

async function audit(tenantId: string, actor: QueueActor, token: TokenRow, description: string) {
  await writeAudit({
    tenantId,
    userId: actor.userId,
    action: 'update',
    entityType: 'queue_token',
    entityId: token.id,
    description: `Token ${token.tokenNumber} (${patientName(token.patient)}): ${description}`,
  });
}

/**
 * Call the next token in line. Refused while someone is still being called and
 * has not come in, so a token is never called over the top of another: start
 * their consultation, skip them, or mark them no-show first.
 */
export async function callNext(tenantId: string, actor: QueueActor, doctorId: string, date?: string) {
  await assertCanRunQueue(tenantId, actor, doctorId);
  const day = queueDay(date);

  const called = await prisma.$transaction(async (tx) => {
    await lockQueue(tx, tenantId, doctorId, day);
    const pending = await tx.queueToken.findFirst({ where: { tenantId, doctorId, queueDate: day, status: 'called' } });
    if (pending) {
      throw AppError.conflict(
        `Token ${pending.tokenNumber} has been called and is not in yet. Start their consultation, skip them or mark them no-show first.`,
      );
    }
    const line = await tx.queueToken.findMany({ where: { tenantId, doctorId, queueDate: day, status: { in: IN_LINE } } });
    const next = line.sort(byLine)[0];
    if (!next) throw AppError.badRequest('Nobody is waiting in this queue');

    const updated = await tx.queueToken.update({
      where: { id: next.id },
      data: { status: 'called', calledAt: new Date() },
      include: tokenInclude,
    });
    await recordEvent(tx, tenantId, next.id, 'called', actor.userId);
    return updated;
  });

  await audit(tenantId, actor, called, 'called to the room');
  return view(called, 0);
}

/** Skip: not here when called. The token waits aside until recalled. */
export async function skip(tenantId: string, actor: QueueActor, tokenId: string) {
  const token = await loadToken(tenantId, tokenId);
  await assertCanRunQueue(tenantId, actor, token.doctorId);
  if (![...IN_LINE, 'called'].includes(token.status)) {
    throw AppError.badRequest(`Token ${token.tokenNumber} is ${STATUS_WORDS[token.status]} and cannot be skipped`);
  }
  const updated = await moveToken(tenantId, token, ['waiting', 'checked_in', 'called'], { status: 'skipped', skippedAt: new Date() }, 'skipped', actor);
  await audit(tenantId, actor, updated, 'skipped');
  return view(updated, null);
}

/** Recall a skipped token. It goes to the front of the line: called next. */
export async function recall(tenantId: string, actor: QueueActor, tokenId: string) {
  const token = await loadToken(tenantId, tokenId);
  await assertCanRunQueue(tenantId, actor, token.doctorId);
  if (token.status !== 'skipped') {
    throw AppError.badRequest(`Token ${token.tokenNumber} is ${STATUS_WORDS[token.status]}; only a skipped token can be recalled`);
  }

  const updated = await prisma.$transaction(async (tx) => {
    await lockQueue(tx, tenantId, token.doctorId, token.queueDate);
    const line = await tx.queueToken.findMany({
      where: { tenantId, doctorId: token.doctorId, queueDate: token.queueDate, status: { in: IN_LINE } },
      select: { position: true, tokenNumber: true },
    });
    const front = line.length ? Math.min(...line.map(lineOrder)) - 1 : lineOrder(token);
    const res = await tx.queueToken.updateMany({
      where: { id: token.id, status: 'skipped' },
      data: { status: 'waiting', position: front, recallCount: { increment: 1 } },
    });
    if (res.count === 0) throw AppError.conflict('Someone else changed this token just now. Refresh and try again.');
    await recordEvent(tx, tenantId, token.id, 'recalled', actor.userId);
    return tx.queueToken.findUniqueOrThrow({ where: { id: token.id }, include: tokenInclude });
  });

  await audit(tenantId, actor, updated, 'recalled to the front of the line');
  return view(updated, 0);
}

/** No-show: left without being seen. Out of the line and counted. */
export async function noShow(tenantId: string, actor: QueueActor, tokenId: string) {
  const token = await loadToken(tenantId, tokenId);
  await assertCanRunQueue(tenantId, actor, token.doctorId);
  if (![...IN_LINE, 'called', 'skipped'].includes(token.status)) {
    throw AppError.badRequest(`Token ${token.tokenNumber} is ${STATUS_WORDS[token.status]} and cannot be marked no-show`);
  }
  const updated = await moveToken(
    tenantId,
    token,
    ['waiting', 'checked_in', 'called', 'skipped'],
    { status: 'no_show', noShowAt: new Date() },
    'no_show',
    actor,
    // The appointment follows, so OP Home and the appointment reports count
    // the no-show too. From checked in as well: the patient arrived and left
    // without being seen, which only the queue knows (elsewhere a checked-in
    // appointment cannot be marked no-show). Never once the doctor started.
    async (tx) => {
      if (!token.appointmentId) return;
      await tx.appointment.updateMany({
        where: { id: token.appointmentId, tenantId, status: { in: NO_SHOW_FROM } },
        data: { status: 'no_show' },
      });
    },
  );
  await audit(tenantId, actor, updated, 'marked no-show');
  return view(updated, null);
}

/** Change a token's status only if nobody changed it in between. */
async function moveToken(
  tenantId: string,
  token: TokenRow,
  from: QueueStatus[],
  data: Prisma.QueueTokenUpdateManyMutationInput,
  action: QueueTokenAction,
  actor: QueueActor,
  alsoInTx?: (tx: Tx) => Promise<void>,
) {
  return prisma.$transaction(async (tx) => {
    const res = await tx.queueToken.updateMany({ where: { id: token.id, status: { in: from } }, data });
    if (res.count === 0) throw AppError.conflict('Someone else changed this token just now. Refresh and try again.');
    await recordEvent(tx, tenantId, token.id, action, actor.userId);
    if (alsoInTx) await alsoInTx(tx);
    return tx.queueToken.findUniqueOrThrow({ where: { id: token.id }, include: tokenInclude });
  });
}

/** A token's own history: every step with who and when. */
export async function getTokenHistory(tenantId: string, tokenId: string) {
  const token = await loadToken(tenantId, tokenId);
  const events = await prisma.queueTokenEvent.findMany({ where: { tenantId, tokenId }, orderBy: { createdAt: 'asc' } });
  const userIds = [...new Set(events.map((e) => e.userId).filter((u): u is string => !!u))];
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  const nameOf = new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ')]));
  return {
    token: view(token, null),
    events: events.map((e) => ({ action: e.action, at: e.createdAt, by: e.userId ? nameOf.get(e.userId) ?? null : null })),
  };
}

// ── Following the appointment ────────────────────────────────────────────────

const REQUEUE_FROM: QueueStatus[] = ['no_show', 'cancelled'];

/**
 * A token marked no-show or cancelled whose appointment is checked in again in
 * the same line (rebooked for the same doctor and day) goes back into the
 * waiting line at the end, like a new arrival, and keeps its number.
 * Returns true when the token was put back.
 */
export async function requeueToken(tenantId: string, appointmentId: string, userId?: string): Promise<boolean> {
  const appointment = await prisma.appointment.findFirst({ where: { id: appointmentId, tenantId } });
  if (!appointment) return false;
  const day = new Date(`${istDateStr(appointment.appointmentDate)}T00:00:00.000Z`);
  const token = await prisma.queueToken.findFirst({
    where: { tenantId, appointmentId, doctorId: appointment.doctorId, queueDate: day, status: { in: REQUEUE_FROM } },
  });
  if (!token) return false;

  const done = await prisma.$transaction(async (tx) => {
    await lockQueue(tx, tenantId, token.doctorId, day);
    const last = await tx.queueToken.aggregate({ where: { tenantId, doctorId: token.doctorId, queueDate: day }, _max: { position: true } });
    const res = await tx.queueToken.updateMany({
      where: { id: token.id, status: { in: REQUEUE_FROM } },
      data: { status: 'waiting', position: (last._max.position ?? 0) + 1, checkInTime: new Date(), noShowAt: null, calledAt: null, skippedAt: null },
    });
    if (res.count === 0) return false;
    await recordEvent(tx, tenantId, token.id, 'requeued', userId);
    return true;
  });
  if (done) logger.info({ tenantId, appointmentId, tokenNumber: token.tokenNumber }, 'Queue token back in line');
  return done;
}

/**
 * Keep the token in step with its appointment. Called after the appointment
 * status changes; never throws — the appointment change has already happened
 * and must not be undone because the queue could not follow.
 */
export async function syncWithAppointment(tenantId: string, appointmentId: string, status: string, userId?: string) {
  try {
    if (status === 'checked_in') {
      // A missed or cancelled patient rebooked and checked in again goes back in line.
      if (await requeueToken(tenantId, appointmentId, userId)) return;
      const settings = await prisma.queueSettings.findUnique({ where: { tenantId } });
      if (settings?.issueAtCheckIn ?? true) await issueToken(tenantId, appointmentId, userId);
      return;
    }

    const token = await prisma.queueToken.findFirst({ where: { tenantId, appointmentId } });
    if (!token) return;
    const now = new Date();
    const next: Record<string, { from: QueueStatus[]; data: Prisma.QueueTokenUpdateManyMutationInput; action: QueueTokenAction }> = {
      in_consultation: {
        from: ['waiting', 'checked_in', 'called', 'skipped'],
        data: { status: 'in_consultation', consultationStartTime: now, ...(token.calledAt ? {} : { calledAt: now }) },
        action: 'started',
      },
      completed: {
        from: ['waiting', 'checked_in', 'called', 'skipped', 'in_consultation'],
        data: { status: 'completed', consultationEndTime: now, ...(token.consultationStartTime ? {} : { consultationStartTime: now }) },
        action: 'completed',
      },
      cancelled: { from: ['waiting', 'checked_in', 'called', 'skipped'], data: { status: 'cancelled' }, action: 'cancelled' },
      no_show: { from: ['waiting', 'checked_in', 'called', 'skipped'], data: { status: 'no_show', noShowAt: now }, action: 'no_show' },
    };
    const step = next[status];
    if (!step) return;
    await prisma.$transaction(async (tx) => {
      const res = await tx.queueToken.updateMany({ where: { id: token.id, status: { in: step.from } }, data: step.data });
      if (res.count) await recordEvent(tx, tenantId, token.id, step.action, userId);
    });
  } catch (err) {
    logger.warn({ tenantId, appointmentId, status, err }, 'Queue token could not follow the appointment (non-fatal)');
  }
}
