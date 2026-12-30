import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { isActiveAdmission } from '../../shared/admission-status';
import { fullName } from '../../shared/person-name';
import { normalizeConsentData } from '../forms/forms.service';
import type { RecordOtConsentInput } from './compliance.validation';

// ============================================================
// OT consent — the patient's signed Agree / Refuse for one surgery.
//
// The patient signs in the patient portal. The hospital admin can also take it
// on the OT page, for patients who cannot use the portal.
//
// Records are never edited. If the patient changes their mind a new record is
// added, and the latest one counts.
// ============================================================

const CONSENT_ENTITY = 'ot_consent';
/** Consent is settled before the operation starts. */
const CONSENT_OPEN_STATUSES = ['requested', 'scheduled'];

/** The latest decision on a surgery, as the OT lists show it. No signature. */
export interface OtConsentSummary {
  decision: 'agreed' | 'refused';
  signedByName: string;
  signedByRelation: string;
  refusalReason: string | null;
  recordedAt: Date;
}

export async function latestOtConsents(
  tenantId: string,
  otRequestIds: string[],
): Promise<Map<string, OtConsentSummary>> {
  const out = new Map<string, OtConsentSummary>();
  if (!otRequestIds.length) return out;
  const rows = await prisma.otConsent.findMany({
    where: { tenantId, otRequestId: { in: otRequestIds } },
    orderBy: { createdAt: 'desc' },
    select: {
      otRequestId: true,
      decision: true,
      signedByName: true,
      signedByRelation: true,
      refusalReason: true,
      createdAt: true,
    },
  });
  for (const r of rows ?? []) {
    if (out.has(r.otRequestId)) continue;
    out.set(r.otRequestId, {
      decision: r.decision as OtConsentSummary['decision'],
      signedByName: r.signedByName,
      signedByRelation: r.signedByRelation,
      refusalReason: r.refusalReason,
      recordedAt: r.createdAt,
    });
  }
  return out;
}

const CASE_SELECT = {
  id: true,
  status: true,
  procedureName: true,
  patient: {
    select: { id: true, mrn: true, firstName: true, lastName: true, phone: true, dateOfBirth: true, gender: true },
  },
  doctor: { select: { user: { select: { id: true, firstName: true, lastName: true } } } },
  surgeon: { select: { user: { select: { id: true, firstName: true, lastName: true } } } },
  anaesthetist: { select: { user: { select: { id: true, firstName: true, lastName: true } } } },
} as const;

async function getCase(tenantId: string, id: string) {
  const request = await prisma.otRequest.findFirst({ where: { id, tenantId }, select: CASE_SELECT });
  if (!request) throw AppError.notFound('OT request not found');
  return request;
}

/** The form the hospital admin marked as the OT consent form, published version. */
function currentConsentForm(tenantId: string) {
  return prisma.hospitalForm.findFirst({
    where: { tenantId, isOtConsent: true, isPublished: true, archivedAt: null },
    select: { id: true, name: true, description: true, version: true, schema: true },
  });
}

/** Everything the consent screen needs: the case, the form and past records. */
export async function getOtConsent(tenantId: string, otRequestId: string) {
  const request = await getCase(tenantId, otRequestId);
  const [form, records] = await Promise.all([
    currentConsentForm(tenantId),
    prisma.otConsent.findMany({
      where: { tenantId, otRequestId },
      orderBy: { createdAt: 'desc' },
      include: {
        recordedBy: { select: { id: true, firstName: true, lastName: true } },
        form: { select: { name: true } },
      },
    }),
  ]);
  const surgeon = fullName(request.surgeon?.user ?? request.doctor?.user);
  return {
    request: {
      id: request.id,
      status: request.status,
      procedureName: request.procedureName,
      surgeonName: surgeon ? `Dr. ${surgeon}` : null,
      patient: request.patient,
    },
    form,
    canRecord: CONSENT_OPEN_STATUSES.includes(request.status),
    records: records ?? [],
  };
}

export async function recordOtConsent(
  tenantId: string,
  userId: string,
  otRequestId: string,
  input: RecordOtConsentInput,
) {
  const request = await getCase(tenantId, otRequestId);
  if (!CONSENT_OPEN_STATUSES.includes(request.status)) {
    throw AppError.badRequest('Consent can only be taken before the surgery starts.');
  }
  const form = await currentConsentForm(tenantId);
  if (!form) {
    throw AppError.badRequest(
      'No OT consent form is set. Ask the hospital admin to choose one in Patient Forms.',
      'OT_CONSENT_FORM_MISSING',
    );
  }
  // The patient must sign the wording they were shown, so a form republished
  // while the screen was open has to be read again.
  if (form.id !== input.formId || form.version !== input.formVersion) {
    throw AppError.conflict(
      'The consent form has changed since it was opened. Close it and open it again.',
      'OT_CONSENT_FORM_CHANGED',
    );
  }

  const refused = input.decision === 'refused';
  const data = normalizeConsentData(form.schema, input.data, !refused);
  const consent = await prisma.otConsent.create({
    data: {
      tenantId,
      otRequestId,
      patientId: request.patient.id,
      procedureName: request.procedureName,
      formId: form.id,
      formVersion: form.version,
      formSnapshot: JSON.parse(JSON.stringify(form.schema)),
      data: data as Prisma.InputJsonValue,
      decision: input.decision,
      refusalReason: refused ? input.refusalReason : null,
      signedByName: input.signedByName,
      signedByRelation: input.signedByRelation,
      recordedById: userId,
    },
  });
  // The signature stays on the record; the audit trail says who and what.
  await writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: CONSENT_ENTITY,
    entityId: consent.id,
    description:
      `Consent ${input.decision} for "${request.procedureName}" by ${input.signedByName} ` +
      `(${input.signedByRelation}), form "${form.name}" v${form.version}`,
    reason: refused ? input.refusalReason : undefined,
  });

  await notifyDecision(tenantId, userId, request, input);
  return { id: consent.id, decision: input.decision };
}

/** Tell the doctors on the case. A failed alert must not lose the record. */
async function notifyDecision(
  tenantId: string,
  userId: string,
  request: Awaited<ReturnType<typeof getCase>>,
  input: RecordOtConsentInput,
) {
  const targets = new Set(
    [request.doctor?.user?.id, request.surgeon?.user?.id, request.anaesthetist?.user?.id].filter(
      (id): id is string => !!id && id !== userId,
    ),
  );
  if (!targets.size) return;
  const refused = input.decision === 'refused';
  const patientName = fullName(request.patient) || 'a patient';
  try {
    await prisma.notification.createMany({
      data: [...targets].map((uid) => ({
        tenantId,
        userId: uid,
        title: refused ? 'Patient refused consent for surgery' : 'Consent signed for surgery',
        message: refused
          ? `${request.procedureName} for ${patientName} cannot start. ` +
            `Refused by ${input.signedByName}. Reason: ${input.refusalReason}`
          : `${request.procedureName} for ${patientName}: signed by ${input.signedByName}.`,
        notificationType: 'alert' as const,
        referenceType: 'ot_consent_decision',
        referenceId: request.id,
      })),
    });
  } catch (err) {
    logger.warn({ err, otRequestId: request.id }, 'Consent alert failed');
  }
}

// ── Patient portal ──────────────────────────────────────────
// `patientIds` are the records the signed-in portal user may open; every
// lookup is limited to them.

/** The user's surgeries that need consent, or already have it. */
export async function listPortalConsents(patientIds: string[]) {
  if (!patientIds.length) return [];
  const requests = await prisma.otRequest.findMany({
    where: {
      patientId: { in: patientIds },
      // The family is not asked for consent in an emergency.
      OR: [
        { status: { in: ['requested', 'scheduled'] }, urgency: { not: 'emergency' } },
        { consents: { some: {} } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: {
      ...CASE_SELECT,
      tenantId: true,
      visitId: true,
      scheduledDate: true,
      scheduledStartTime: true,
      tenant: { select: { name: true } },
      consents: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { decision: true, signedByName: true, signedByRelation: true, refusalReason: true, createdAt: true },
      },
    },
  });
  if (!requests.length) return [];
  const [stays, forms] = await Promise.all([
    prisma.admission.findMany({
      where: { patientId: { in: patientIds }, visitId: { in: requests.map((r) => r.visitId) } },
      select: { id: true, visitId: true, status: true },
    }),
    prisma.hospitalForm.findMany({
      where: {
        tenantId: { in: requests.map((r) => r.tenantId) },
        isOtConsent: true,
        isPublished: true,
        archivedAt: null,
      },
      select: { tenantId: true },
    }),
  ]);
  const stayByVisit = new Map(stays.map((a) => [a.visitId, a]));
  const withForm = new Set(forms.map((f) => f.tenantId));

  return requests.flatMap((r) => {
    const stay = stayByVisit.get(r.visitId);
    const consent = r.consents[0];
    // A request left open on a finished stay must not ask for a signature.
    if (!consent && !isActiveAdmission(stay?.status)) return [];
    const surgeon = fullName(r.surgeon?.user ?? r.doctor?.user);
    return [
      {
        id: r.id,
        admissionId: stay?.id ?? null,
        procedureName: r.procedureName,
        patientName: fullName(r.patient),
        surgeonName: surgeon ? `Dr. ${surgeon}` : null,
        hospital: r.tenant.name,
        status: r.status,
        scheduledDate: r.scheduledDate,
        scheduledStartTime: r.scheduledStartTime,
        formReady: withForm.has(r.tenantId),
        consent: consent
          ? {
              decision: consent.decision,
              signedByName: consent.signedByName,
              signedByRelation: consent.signedByRelation,
              refusalReason: consent.refusalReason,
              recordedAt: consent.createdAt,
            }
          : null,
      },
    ];
  });
}

async function portalCaseTenant(patientIds: string[], otRequestId: string): Promise<string> {
  const request = patientIds.length
    ? await prisma.otRequest.findFirst({
        where: { id: otRequestId, patientId: { in: patientIds } },
        select: { tenantId: true },
      })
    : null;
  if (!request) throw AppError.notFound('Surgery not found');
  return request.tenantId;
}

export async function getPortalConsent(patientIds: string[], otRequestId: string) {
  return getOtConsent(await portalCaseTenant(patientIds, otRequestId), otRequestId);
}

export async function recordPortalConsent(
  patientIds: string[],
  userId: string,
  otRequestId: string,
  input: RecordOtConsentInput,
) {
  return recordOtConsent(await portalCaseTenant(patientIds, otRequestId), userId, otRequestId, input);
}

/** A surgery was booked: ask the patient to read and sign the consent form. */
export async function askPatientForConsent(
  tenantId: string,
  request: { id: string; patientId: string; procedureName: string },
): Promise<void> {
  try {
    if (!(await currentConsentForm(tenantId))) return;
    const [patient, links] = await Promise.all([
      prisma.patient.findFirst({ where: { id: request.patientId, tenantId }, select: { userId: true } }),
      prisma.patientHospitalConnection.findMany({
        where: { tenantId, patientId: request.patientId, status: 'approved' },
        select: { userId: true },
      }),
    ]);
    const targets = new Set([patient?.userId, ...links.map((l) => l.userId)].filter((id): id is string => !!id));
    if (!targets.size) return;
    await prisma.notification.createMany({
      data: [...targets].map((userId) => ({
        tenantId,
        userId,
        title: 'Please sign your surgery consent',
        message: `${request.procedureName}: read the consent form, then agree or refuse.`,
        notificationType: 'alert' as const,
        referenceType: 'ot_consent_request',
        referenceId: request.id,
      })),
    });
  } catch (err) {
    logger.warn({ err, otRequestId: request.id }, 'Consent request alert failed');
  }
}
