import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { fullName } from '../../shared/person-name';
import { normalizeFormAnswers } from '../forms/forms.service';
import type { SaveAnaesthesiaDraftInput, SubmitAnaesthesiaCheckInput } from './compliance.validation';
import { ANAESTHESIA_FORMS, labPrefill, type AnaesthesiaFormType } from './ot-anaesthesia.forms';
import { latestOtConsents } from './ot-consent.service';
import { dateKey, displayDate } from './ot-rules';
import { pendingLabTests } from './ot-labs';

// ============================================================
// Pre-anaesthesia check — filled by the anaesthetist named on the surgery.
//
// Only that anaesthetist may fill it, and only they and the surgeon may read
// what was submitted: not another doctor, and not the hospital admin, who see
// just "Cleared" or "Not cleared". Nothing from the answers goes into the audit
// trail, which the admin can read.
//
// A submitted check is never changed. The anaesthetist may check the patient
// again before the surgery starts, which adds a new one; the latest counts.
// ============================================================

const CHECK_ENTITY = 'ot_anaesthesia_check';
const OPEN_STATUSES = ['requested', 'scheduled'];

const userName = { select: { id: true, firstName: true, lastName: true } } as const;
const CASE_SELECT = {
  id: true,
  status: true,
  urgency: true,
  procedureName: true,
  surgeryType: true,
  preOpDiagnosis: true,
  notes: true,
  visitId: true,
  preferredDate: true,
  scheduledDate: true,
  scheduledStartTime: true,
  scheduledEndTime: true,
  ot: { select: { name: true } },
  patient: {
    select: { id: true, mrn: true, firstName: true, lastName: true, dateOfBirth: true, gender: true, bloodGroup: true },
  },
  doctor: { select: { user: userName } },
  surgeon: { select: { user: userName } },
  anaesthetist: { select: { user: userName, licenseNumber: true } },
} satisfies Prisma.OtRequestSelect;

type CaseRow = Prisma.OtRequestGetPayload<{ select: typeof CASE_SELECT }>;

const formTypeOf = (urgency: string): AnaesthesiaFormType => (urgency === 'emergency' ? 'short' : 'full');

function shapeCase(r: CaseRow) {
  const surgeon = fullName((r.surgeon ?? r.doctor)?.user);
  return {
    id: r.id,
    status: r.status,
    urgency: r.urgency,
    procedureName: r.procedureName,
    surgeryType: r.surgeryType,
    preOpDiagnosis: r.preOpDiagnosis,
    notes: r.notes,
    preferredDate: dateKey(r.preferredDate),
    scheduledDate: dateKey(r.scheduledDate),
    scheduledStartTime: r.scheduledStartTime,
    scheduledEndTime: r.scheduledEndTime,
    room: r.ot?.name ?? null,
    surgeonName: surgeon ? `Dr. ${surgeon}` : null,
    anaesthetist: r.anaesthetist
      ? { name: `Dr. ${fullName(r.anaesthetist.user)}`, registrationNumber: r.anaesthetist.licenseNumber }
      : null,
    patient: r.patient,
    formType: formTypeOf(r.urgency),
    canCheck: OPEN_STATUSES.includes(r.status),
  };
}

async function getMyCase(tenantId: string, userId: string, id: string, db: Prisma.TransactionClient = prisma) {
  const request = await db.otRequest.findFirst({ where: { id, tenantId }, select: CASE_SELECT });
  if (!request) throw AppError.notFound('OT request not found');
  if (request.anaesthetist?.user?.id !== userId) {
    throw AppError.forbidden('Only the anaesthetist on this surgery can open this check');
  }
  return request;
}

/** Every surgery that names the caller as anaesthetist. */
export async function listAnaesthesiaCases(tenantId: string, userId: string) {
  const rows = await prisma.otRequest.findMany({
    where: { tenantId, anaesthetist: { userId } },
    select: CASE_SELECT,
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [checks, consents] = await Promise.all([
    prisma.otAnaesthesiaCheck.findMany({
      where: { tenantId, otRequestId: { in: ids }, OR: [{ submittedAt: { not: null } }, { checkedById: userId }] },
      orderBy: { createdAt: 'desc' },
      select: { otRequestId: true, decision: true, submittedAt: true },
    }),
    latestOtConsents(tenantId, ids),
  ]);
  return rows.map((r) => {
    const mine = checks.filter((c) => c.otRequestId === r.id);
    const submitted = mine.find((c) => c.submittedAt);
    return {
      ...shapeCase(r),
      check: submitted ? { decision: submitted.decision, submittedAt: submitted.submittedAt } : null,
      hasDraft: mine.some((c) => !c.submittedAt),
      consent: consents.get(r.id) ?? null,
    };
  });
}

/** What is already on file, shown beside the form. */
async function patientRecord(patientId: string, visitId: string) {
  const currentVital = { patientId, correctedBy: { none: {} } };
  const [vital, size, allergies, results, pendingLabs] = await Promise.all([
    prisma.vital.findFirst({
      where: currentVital,
      orderBy: { recordedAt: 'desc' },
      select: {
        recordedAt: true, bloodPressureSystolic: true, bloodPressureDiastolic: true, pulseRate: true,
        oxygenSaturation: true, respiratoryRate: true, temperature: true, bloodSugar: true,
      },
    }),
    prisma.vital.findFirst({
      where: { ...currentVital, weightKg: { not: null } },
      orderBy: { recordedAt: 'desc' },
      select: { recordedAt: true, weightKg: true, heightCm: true },
    }),
    prisma.patientAllergy.findMany({
      where: { patientId },
      orderBy: { createdAt: 'desc' },
      select: { allergen: true, severity: true, reaction: true },
    }),
    prisma.labResult.findMany({
      where: { patientId, labOrder: { visitId, status: { not: 'cancelled' } }, value: { not: null } },
      orderBy: { enteredAt: 'desc' },
      take: 150,
      select: {
        parameterName: true, value: true, unit: true, normalRange: true, isAbnormal: true, status: true, enteredAt: true,
      },
    }),
    pendingLabTests(patientId, visitId),
  ]);
  // The newest value of each test is the one that matters before surgery.
  const seen = new Set<string>();
  const labs = results.filter((r) => {
    const key = r.parameterName.trim().toLowerCase();
    return seen.has(key) ? false : !!seen.add(key);
  });
  return {
    vital,
    size,
    allergies,
    labs,
    pendingLabs,
  };
}

const REPORT_SELECT = {
  id: true,
  procedureName: true,
  formType: true,
  formSnapshot: true,
  data: true,
  decision: true,
  remarks: true,
  submittedAt: true,
  checkedBy: userName,
} satisfies Prisma.OtAnaesthesiaCheckSelect;

const submittedChecks = (tenantId: string, otRequestId: string) =>
  ({ where: { tenantId, otRequestId, submittedAt: { not: null } }, orderBy: { submittedAt: 'desc' } }) as const;

export async function getAnaesthesiaCheck(tenantId: string, userId: string, otRequestId: string) {
  const request = await getMyCase(tenantId, userId, otRequestId);
  const [draft, checks, record, consents] = await Promise.all([
    prisma.otAnaesthesiaCheck.findFirst({
      where: { tenantId, otRequestId, checkedById: userId, submittedAt: null },
      select: { data: true, decision: true, remarks: true, updatedAt: true },
    }),
    prisma.otAnaesthesiaCheck.findMany({ ...submittedChecks(tenantId, otRequestId), select: REPORT_SELECT }),
    patientRecord(request.patient.id, request.visitId),
    latestOtConsents(tenantId, [otRequestId]),
  ]);
  const { size, allergies } = record;
  return {
    request: { ...shapeCase(request), consent: consents.get(otRequestId) ?? null },
    form: ANAESTHESIA_FORMS[formTypeOf(request.urgency)],
    draft,
    // Vitals are not copied in: the form asks for them as they are now.
    prefill: {
      allergies: allergies.map((a) => a.allergen + (a.reaction ? ` (${a.reaction})` : '')).join(', ') || null,
      weight: size?.weightKg == null ? null : Number(size.weightKg),
      height: size?.heightCm == null ? null : Number(size.heightCm),
      ...labPrefill(record.labs),
    },
    record,
    checks,
  };
}

// ── Report ──────────────────────────────────────────────────

type UserRef = { user?: { id: string } | null } | null | undefined;
interface CasePeople {
  doctor?: UserRef;
  surgeon?: UserRef;
  anaesthetist?: UserRef;
}

/** The named surgeon, or the doctor who asked for the surgery if none is named. */
export const surgeonUserId = (r: CasePeople) => (r.surgeon ?? r.doctor)?.user?.id ?? null;

export const mayReadReport = (r: CasePeople, userId: string | undefined) =>
  !!userId && (userId === surgeonUserId(r) || userId === r.anaesthetist?.user?.id);

export interface AnaesthesiaSummary {
  status: 'cleared' | 'not_cleared';
  submittedAt: Date;
  canRead: boolean;
  /** The exact decision, only for those who may read the report. */
  decision?: string;
}

/** The latest submitted check of each surgery, cut down to what the caller may see. */
export async function anaesthesiaSummaries(
  tenantId: string,
  rows: Array<CasePeople & { id: string }>,
  userId: string | undefined,
): Promise<Map<string, AnaesthesiaSummary>> {
  const out = new Map<string, AnaesthesiaSummary>();
  if (!rows.length) return out;
  const checks = await prisma.otAnaesthesiaCheck.findMany({
    where: { tenantId, otRequestId: { in: rows.map((r) => r.id) }, submittedAt: { not: null } },
    orderBy: { submittedAt: 'desc' },
    select: { otRequestId: true, decision: true, submittedAt: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const c of checks ?? []) {
    if (out.has(c.otRequestId)) continue;
    const canRead = mayReadReport(byId.get(c.otRequestId)!, userId);
    out.set(c.otRequestId, {
      status: c.decision === 'not_fit' ? 'not_cleared' : 'cleared',
      submittedAt: c.submittedAt!,
      canRead,
      ...(canRead ? { decision: c.decision! } : {}),
    });
  }
  return out;
}

/** The submitted checks of a surgery, for its surgeon and its anaesthetist. */
export async function getAnaesthesiaReport(tenantId: string, userId: string, otRequestId: string) {
  const request = await prisma.otRequest.findFirst({ where: { id: otRequestId, tenantId }, select: CASE_SELECT });
  if (!request) throw AppError.notFound('OT request not found');
  if (!mayReadReport(request, userId)) {
    throw AppError.forbidden('Only the surgeon and the anaesthetist on this surgery can read this report');
  }
  const [checks, consents] = await Promise.all([
    prisma.otAnaesthesiaCheck.findMany({ ...submittedChecks(tenantId, otRequestId), select: REPORT_SELECT }),
    latestOtConsents(tenantId, [otRequestId]),
  ]);
  return { request: { ...shapeCase(request), consent: consents.get(otRequestId) ?? null }, checks };
}

const DECISION_LABEL: Record<string, string> = {
  fit: 'Fit',
  fit_high_risk: 'Fit with high risk',
  not_fit: 'Not fit',
};

/** Tell the surgeon the report is in. A failed alert must not lose the report. */
async function alertSurgeon(tenantId: string, userId: string, request: CaseRow, decision: string) {
  const target = surgeonUserId(request);
  if (!target || target === userId) return;
  const urgent = request.urgency === 'emergency' ? 'URGENT: ' : '';
  try {
    await prisma.notification.create({
      data: {
        tenantId,
        userId: target,
        title: `${urgent}Dr. ${fullName(request.anaesthetist?.user)} has submitted the report`,
        message:
          `${request.procedureName} for ${fullName(request.patient) || 'a patient'}: ` +
          `${DECISION_LABEL[decision]}. Open it to read the anaesthesia report.`,
        notificationType: 'alert',
        referenceType: 'ot_anaesthesia_report',
        referenceId: request.id,
      },
    });
  } catch (err) {
    logger.warn({ err, otRequestId: request.id }, 'Anaesthesia report alert failed');
  }
}

/** One save at a time per surgery, so a double click cannot make two records. */
function withCaseLock<T>(otRequestId: string, run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ot-anaesthesia:${otRequestId}`}))`;
    return run(tx);
  });
}

async function saveRow(
  tx: Prisma.TransactionClient,
  tenantId: string,
  userId: string,
  request: CaseRow,
  input: SaveAnaesthesiaDraftInput,
  submittedAt: Date | null,
) {
  const formType = formTypeOf(request.urgency);
  const form = ANAESTHESIA_FORMS[formType];
  const values = {
    procedureName: request.procedureName,
    formType,
    formSnapshot: form as unknown as Prisma.InputJsonValue,
    data: normalizeFormAnswers(form, input.data, !!submittedAt) as Prisma.InputJsonValue,
    decision: input.decision ?? null,
    remarks: input.remarks || null,
    submittedAt,
  };
  const draft = await tx.otAnaesthesiaCheck.findFirst({
    where: { tenantId, otRequestId: request.id, checkedById: userId, submittedAt: null },
    select: { id: true },
  });
  return draft
    ? tx.otAnaesthesiaCheck.update({ where: { id: draft.id }, data: values })
    : tx.otAnaesthesiaCheck.create({
        data: { tenantId, otRequestId: request.id, patientId: request.patient.id, checkedById: userId, ...values },
      });
}

function assertOpen(request: CaseRow) {
  if (!OPEN_STATUSES.includes(request.status)) {
    throw AppError.badRequest('The check can only be filled before the surgery starts.');
  }
}

export async function saveAnaesthesiaDraft(
  tenantId: string,
  userId: string,
  otRequestId: string,
  input: SaveAnaesthesiaDraftInput,
) {
  const row = await withCaseLock(otRequestId, async (tx) => {
    const request = await getMyCase(tenantId, userId, otRequestId, tx);
    assertOpen(request);
    return saveRow(tx, tenantId, userId, request, input, null);
  });
  return { updatedAt: row.updatedAt };
}

export async function submitAnaesthesiaCheck(
  tenantId: string,
  userId: string,
  otRequestId: string,
  input: SubmitAnaesthesiaCheckInput,
) {
  const { row, request } = await withCaseLock(otRequestId, async (tx) => {
    const request = await getMyCase(tenantId, userId, otRequestId, tx);
    assertOpen(request);
    const latest = await tx.otAnaesthesiaCheck.findFirst({
      ...submittedChecks(tenantId, otRequestId),
      select: { id: true },
    });
    if ((latest?.id ?? null) !== input.previousCheckId) {
      throw AppError.conflict(
        'A check was already submitted for this surgery. Reload the page to see it.',
        'OT_ANAESTHESIA_ALREADY_SUBMITTED',
      );
    }
    return { row: await saveRow(tx, tenantId, userId, request, input, new Date()), request };
  });
  await writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: CHECK_ENTITY,
    entityId: row.id,
    description: `Anaesthesia check submitted for "${request.procedureName}"`,
  });
  await alertSurgeon(tenantId, userId, request, input.decision);
  return { id: row.id, decision: row.decision };
}

/** A surgery now names this anaesthetist: ask them to check the patient. */
export async function alertAnaesthetist(
  tenantId: string,
  actorId: string,
  booking: {
    id: string;
    procedureName: string;
    urgency: string;
    anaesthetistId: string | null;
    scheduledDate: Date | null;
    scheduledStartTime: string | null;
    patient?: { firstName: string; lastName: string | null } | null;
    anaesthetist?: { user?: { id: string } | null } | null;
    ot?: { name: string } | null;
  },
  previousAnaesthetistId: string | null,
): Promise<void> {
  const target = booking.anaesthetist?.user?.id;
  if (!target || target === actorId || booking.anaesthetistId === previousAnaesthetistId) return;
  const emergency = booking.urgency === 'emergency';
  const day = dateKey(booking.scheduledDate);
  const slot = day
    ? ` on ${displayDate(day)}${booking.scheduledStartTime ? ` at ${booking.scheduledStartTime}` : ''}` +
      (booking.ot ? ` in ${booking.ot.name}` : '')
    : '';
  try {
    await prisma.notification.create({
      data: {
        tenantId,
        userId: target,
        title: emergency ? 'URGENT: emergency surgery needs your check' : 'New anaesthesia case for you',
        message:
          `${booking.procedureName} for ${fullName(booking.patient) || 'a patient'}${slot}. ` +
          'Please fill the pre-anaesthesia check.',
        notificationType: 'alert',
        referenceType: 'ot_anaesthesia_assigned',
        referenceId: booking.id,
      },
    });
  } catch (err) {
    logger.warn({ err, otRequestId: booking.id }, 'Anaesthetist alert failed');
  }
}
