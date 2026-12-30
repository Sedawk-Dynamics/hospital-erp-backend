import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { fullName } from '../../shared/person-name';
import type { OtStartOverride } from './compliance.validation';
import { mayReadReport, surgeonUserId } from './ot-anaesthesia.service';
import { latestOtConsents } from './ot-consent.service';
import { pendingLabTests } from './ot-labs';
import { isBeforeScheduledDay } from './ot-rules';

// ============================================================
// May this surgery start?
//
//                     Planned     Emergency
//   consent refused   blocked     blocked
//   no consent        blocked     reason + the names of two doctors
//   no check          blocked     blocked (the short form comes first)
//   not fit           blocked     the surgeon may overrule, with a reason
//   labs pending      blocked     allowed, with a warning if samples are not sent
//   not scheduled     blocked     blocked
//   room in use       blocked     blocked
//
// "Urgent" counts as planned. What was overridden, by whom and when is kept on
// the surgery (`surgeryRecord`) and in the audit trail.
// ============================================================

export interface OtStartItem {
  key: 'booking' | 'consent' | 'anaesthesia' | 'labs';
  /**
   * `reason`: this emergency may go ahead once a reason is given.
   * `warn`: it may go ahead as it is, and that is recorded.
   */
  state: 'ok' | 'warn' | 'reason' | 'blocked';
  message: string;
  code?: string;
}

/** Who started and completed the surgery, and what was set aside to start it. */
export interface SurgeryRecord {
  started?: {
    by: string;
    at: string;
    withoutConsent?: { reason: string; doctors: string[] };
    notFitOverruled?: { reason: string };
    labsPending?: string[];
    samplesNotSent?: boolean;
  };
  completed?: { by: string; at: string };
}

const user = { select: { id: true, firstName: true, lastName: true } } as const;
const START_SELECT = {
  id: true,
  status: true,
  otId: true,
  patientId: true,
  visitId: true,
  urgency: true,
  scheduledDate: true,
  doctor: { select: { user } },
  surgeon: { select: { user } },
  anaesthetist: { select: { user } },
} as const;

const names = (tests: Array<{ name: string }>) => tests.map((t) => t.name).join(', ');

export async function checkOtStart(tenantId: string, userId: string, otRequestId: string) {
  const request = await prisma.otRequest.findFirst({ where: { id: otRequestId, tenantId }, select: START_SELECT });
  if (!request) throw AppError.notFound('OT request not found');
  const [consents, check, labs, labOrders, consentForm, running] = await Promise.all([
    latestOtConsents(tenantId, [otRequestId]),
    prisma.otAnaesthesiaCheck.findFirst({
      where: { tenantId, otRequestId, submittedAt: { not: null } },
      orderBy: { submittedAt: 'desc' },
      select: { decision: true, data: true },
    }),
    pendingLabTests(request.patientId, request.visitId),
    prisma.labOrder.count({ where: { patientId: request.patientId, visitId: request.visitId, status: { not: 'cancelled' } } }),
    prisma.hospitalForm.count({ where: { tenantId, isOtConsent: true, isPublished: true, archivedAt: null } }),
    // Older ones were never completed on screen and do not hold the room.
    request.otId
      ? prisma.otRequest.findFirst({
          where: {
            tenantId,
            otId: request.otId,
            id: { not: otRequestId },
            status: 'in_progress',
            actualStartTime: { gte: new Date(Date.now() - 24 * 60 * 60_000) },
          },
          select: { procedureName: true, patient: user, ot: { select: { name: true } } },
        })
      : null,
  ]);
  const emergency = request.urgency === 'emergency';

  /** Only listed when something is wrong: a booked slot and an empty room. */
  const bookingItems = (): OtStartItem[] => {
    const blocked = (code: string, message: string): OtStartItem[] => [{ key: 'booking', state: 'blocked', code, message }];
    if (request.status !== 'scheduled') {
      return blocked(
        'OT_NOT_SCHEDULED',
        request.status === 'requested'
          ? 'This surgery has no booked time yet. Schedule it first.'
          : `This surgery is ${request.status.replace('_', ' ')}, so it cannot be started.`,
      );
    }
    if (running) {
      return blocked(
        'OT_ROOM_IN_USE',
        `${running.procedureName} (${fullName(running.patient)}) is still running in ${running.ot?.name ?? 'this room'}. ` +
          'Complete it first, or move this surgery to another room.',
      );
    }
    return [];
  };

  const consentItem = (): OtStartItem => {
    const c = consents.get(otRequestId);
    if (c?.decision === 'agreed') {
      return { key: 'consent', state: 'ok', message: `Consent signed by ${c.signedByName} (${c.signedByRelation}).` };
    }
    if (c) {
      return {
        key: 'consent',
        state: 'blocked',
        code: 'OT_CONSENT_REFUSED',
        message:
          `Consent was refused by ${c.signedByName}. Reason: ${c.refusalReason}. ` +
          'The surgery cannot start unless they agree and sign again.',
      };
    }
    if (emergency) {
      return {
        key: 'consent',
        state: 'reason',
        message: 'Write why this is an emergency and the names of two doctors who agree.',
      };
    }
    return {
      key: 'consent',
      state: 'blocked',
      code: 'OT_CONSENT_MISSING',
      message: consentForm
        ? 'Consent is not signed yet. The patient signs it in the patient portal.'
        : 'Consent is not signed. No OT consent form is set: the hospital admin chooses one in Patient Forms.',
    };
  };

  const anaesthesiaItem = (): OtStartItem => {
    const anaesthetist = fullName(request.anaesthetist?.user);
    if (!check) {
      return {
        key: 'anaesthesia',
        state: 'blocked',
        code: 'OT_ANAESTHESIA_MISSING',
        message: anaesthetist
          ? `Dr. ${anaesthetist} has not submitted the anaesthesia check yet.`
          : 'No anaesthetist is named on this surgery. Use Reschedule to pick one.',
      };
    }
    if (check.decision !== 'not_fit') {
      return { key: 'anaesthesia', state: 'ok', message: 'The anaesthetist cleared the patient.' };
    }
    // The exact decision is for the surgeon and the anaesthetist only.
    const result = mayReadReport(request, userId) ? 'The anaesthetist marked the patient Not fit.' : 'The anaesthetist did not clear the patient.';
    if (emergency && surgeonUserId(request) === userId) {
      return { key: 'anaesthesia', state: 'reason', message: `${result} As the surgeon you can go ahead with a reason.` };
    }
    return {
      key: 'anaesthesia',
      state: 'blocked',
      code: 'OT_NOT_FIT',
      message: emergency
        ? `${result} Only the surgeon, Dr. ${fullName((request.surgeon ?? request.doctor)?.user)}, can go ahead.`
        : `${result} They must check the patient again first.`,
    };
  };

  const labsItem = (): OtStartItem => {
    if (!emergency) {
      return labs.length
        ? { key: 'labs', state: 'blocked', code: 'OT_LABS_PENDING', message: `Lab results are pending: ${names(labs)}.` }
        : { key: 'labs', state: 'ok', message: labOrders ? 'All lab results are in.' : 'No lab tests were ordered.' };
    }
    const notTaken = labs.filter((l) => !l.sampleTaken);
    if (notTaken.length) {
      return { key: 'labs', state: 'warn', message: `Samples are not taken yet: ${names(notTaken)}. You can still start.` };
    }
    // With nothing ordered in the system, go by what the anaesthetist wrote.
    if (!labOrders && (check?.data as Record<string, unknown> | null)?.samples_sent === false) {
      return { key: 'labs', state: 'warn', message: 'The urgent samples are not sent yet. You can still start. Send them as soon as possible.' };
    }
    return {
      key: 'labs',
      state: 'ok',
      message: labs.length ? `Samples taken. Results still pending: ${names(labs)}.` : 'No lab results are pending.',
    };
  };

  return {
    emergency,
    /** The scheduled day has not come yet, so the user confirms it. */
    early: isBeforeScheduledDay(request.scheduledDate),
    items: [...bookingItems(), consentItem(), anaesthesiaItem(), labsItem()],
    labsPending: labs.map((l) => l.name),
  };
}

/** Throws unless the surgery may start; returns what to keep on the surgery. */
export async function assertOtCanStart(
  tenantId: string,
  userId: string,
  otRequestId: string,
  override: OtStartOverride | undefined,
): Promise<Omit<NonNullable<SurgeryRecord['started']>, 'by' | 'at'>> {
  const { items, labsPending } = await checkOtStart(tenantId, userId, otRequestId);
  const blocked = items.filter((i) => i.state === 'blocked');
  if (blocked.length) {
    throw AppError.conflict(blocked.map((i) => i.message).join(' '), blocked[0].code);
  }
  const needsReason = (key: OtStartItem['key']) => items.some((i) => i.key === key && i.state === 'reason');
  const out: Omit<NonNullable<SurgeryRecord['started']>, 'by' | 'at'> = {};

  if (needsReason('consent')) {
    const ids = [...new Set(override?.consentDoctorIds ?? [])];
    if (!override?.consentReason || ids.length !== 2) {
      throw AppError.badRequest(
        'Write the reason for the emergency and choose two different doctors.',
        'OT_START_REASON',
      );
    }
    const doctors = await prisma.doctorProfile.findMany({
      where: { tenantId, OR: [{ id: { in: ids } }, { userId: { in: ids } }] },
      select: { id: true, user },
    });
    if (doctors.length !== 2) throw AppError.badRequest('Choose two different doctors of this hospital.', 'OT_START_REASON');
    out.withoutConsent = { reason: override.consentReason, doctors: doctors.map((d) => `Dr. ${fullName(d.user)}`) };
  }
  if (needsReason('anaesthesia')) {
    if (!override?.notFitReason) {
      throw AppError.badRequest('Give the reason for going ahead although the patient is not fit.', 'OT_START_REASON');
    }
    out.notFitOverruled = { reason: override.notFitReason };
  }
  if (labsPending.length) out.labsPending = labsPending;
  if (items.some((i) => i.key === 'labs' && i.state === 'warn')) out.samplesNotSent = true;
  return out;
}

export async function staffName(userId: string): Promise<string> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } });
  return fullName(u) || 'Unknown user';
}

/** Start and end of a surgery in the audit trail, with anything set aside. */
export async function auditSurgery(
  tenantId: string,
  userId: string,
  surgery: { id: string; procedureName: string },
  record: SurgeryRecord,
): Promise<void> {
  const s = record.started;
  const entry = (description: string, reason?: string) =>
    writeAudit({ tenantId, userId, action: 'update', entityType: 'ot_request', entityId: surgery.id, description, reason });
  if (s) {
    await entry(`Surgery "${surgery.procedureName}" started`);
    if (s.withoutConsent) {
      await entry(
        `Emergency "${surgery.procedureName}" started without consent, agreed by ${s.withoutConsent.doctors.join(' and ')}`,
        s.withoutConsent.reason,
      );
    }
    if (s.notFitOverruled) {
      await entry(
        `Emergency "${surgery.procedureName}" started by the surgeon although not cleared by the anaesthetist`,
        s.notFitOverruled.reason,
      );
    }
    if (s.labsPending) {
      await entry(`Emergency "${surgery.procedureName}" started with lab results pending: ${s.labsPending.join(', ')}`);
    }
    if (s.samplesNotSent) {
      await entry(`Emergency "${surgery.procedureName}" started before the urgent lab samples were sent`);
    }
  }
  if (record.completed) await entry(`Surgery "${surgery.procedureName}" completed`);
}
