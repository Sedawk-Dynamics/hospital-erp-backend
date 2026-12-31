// ---------------------------------------------------------------------------
// Merging two registered records of one patient (gap 031).
//
// A person registered twice has their visits, bills and reports split across
// two MRNs. A Hospital Admin compares the two side by side, chooses which
// details to keep, gives a reason, and confirms. Then, in one transaction:
//   • every record on the duplicate moves to the kept record;
//   • the kept record takes the chosen details;
//   • the duplicate is deactivated, never deleted, and keeps its MRN, which now
//     finds the kept record (Patient.mergedIntoId);
//   • the audit log records who merged them, why, and what moved.
//
// A temporary (emergency) record is joined to a registered one by the older
// "Connect" flow in patients.temporary.service.ts, not here.
// ---------------------------------------------------------------------------

import type { Patient, Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { ACTIVE_ADMISSION_STATUSES } from '../../shared/admission-status';
import { ID_PROOF_LABELS, maskIdNumber, type IdProofType } from '../../shared/identity-documents';
import { looksLikeSamePerson } from '../../shared/patient-name-match';
import { fullName } from '../../shared/person-name';
import { phoneLast10 } from '../../shared/account-holder';
import { TEMP_MRN_PREFIX } from '../../shared/temporary-patient';
import { similarNamePatientIds } from './patients.fuzzy';
import { lastVisitByPatient } from './patients.search-support';
import { PATIENT_REPOINT_DELEGATES, reconcileOpenEncounters } from './patients.temporary.service';

/**
 * Only a Hospital Admin or Medical Records merges patients: it moves a
 * person's whole record. Item 025 added MRD (`mrd_staff`).
 */
export const MERGE_ROLES = ['super_admin', 'admin', 'hospital_manager', 'mrd_staff'] as const;

export type Side = 'keep' | 'merge';

// ── The details the admin chooses between ──────────────────────────────────

type PatientColumn = keyof Patient;

interface FieldGroup {
  key: string;
  label: string;
  /** Columns that travel together: an address is not taken line by line from two records. */
  columns: PatientColumn[];
  /** How the value reads on the comparison screen. Null when there is none. */
  show: (p: Patient) => string | null;
}

const text = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v));
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const joined = (...parts: Array<string | null>) => parts.filter(Boolean).join(', ') || null;

export const FIELD_GROUPS: FieldGroup[] = [
  { key: 'firstName', label: 'First name', columns: ['firstName'], show: (p) => text(p.firstName) },
  { key: 'lastName', label: 'Last name', columns: ['lastName'], show: (p) => text(p.lastName) },
  { key: 'dateOfBirth', label: 'Date of birth', columns: ['dateOfBirth'], show: (p) => day(p.dateOfBirth) },
  { key: 'gender', label: 'Gender', columns: ['gender'], show: (p) => text(p.gender) },
  { key: 'bloodGroup', label: 'Blood group', columns: ['bloodGroup'], show: (p) => text(p.bloodGroup) },
  { key: 'phone', label: 'Phone', columns: ['phone'], show: (p) => text(p.phone) },
  { key: 'email', label: 'Email', columns: ['email'], show: (p) => text(p.email) },
  {
    key: 'address',
    label: 'Address',
    columns: ['addressLine1', 'addressLine2', 'city', 'state', 'postalCode', 'country'],
    show: (p) => joined(p.addressLine1, p.addressLine2, p.city, p.state, p.postalCode, p.country),
  },
  { key: 'maritalStatus', label: 'Marital status', columns: ['maritalStatus'], show: (p) => text(p.maritalStatus) },
  { key: 'occupation', label: 'Occupation', columns: ['occupation'], show: (p) => text(p.occupation) },
  { key: 'nationality', label: 'Nationality', columns: ['nationality'], show: (p) => text(p.nationality) },
  { key: 'religion', label: 'Religion', columns: ['religion'], show: (p) => text(p.religion) },
  {
    key: 'preferredLanguage',
    label: 'Preferred language',
    columns: ['preferredLanguage'],
    show: (p) => text(p.preferredLanguage),
  },
  {
    key: 'abha',
    label: 'ABHA',
    columns: ['abhaNumber', 'abhaAddress', 'abhaLinked', 'abhaLinkedAt'],
    show: (p) => joined(maskIdNumber(p.abhaNumber), p.abhaAddress),
  },
  {
    key: 'idProof',
    label: 'ID proof',
    columns: ['idProofType', 'idProofNumber', 'idProofDocumentUrl'],
    show: (p) =>
      p.idProofNumber
        ? `${p.idProofType ? (ID_PROOF_LABELS[p.idProofType as IdProofType] ?? p.idProofType) : 'ID'} ${maskIdNumber(p.idProofNumber)}`
        : null,
  },
  { key: 'photo', label: 'Photo', columns: ['photoUrl'], show: (p) => (p.photoUrl ? 'Photo on file' : null) },
  {
    key: 'account',
    label: 'Patient app account',
    columns: ['userId', 'relationship', 'isSelf'],
    show: (p) => (p.userId ? 'Linked to a patient app account' : null),
  },
  { key: 'referredBy', label: 'Referred by', columns: ['referredBy'], show: (p) => text(p.referredBy) },
  { key: 'notes', label: 'Notes', columns: ['notes'], show: (p) => text(p.notes) },
];

const GROUP_KEYS = new Set(FIELD_GROUPS.map((g) => g.key));

/** Keep the kept record's value; take the duplicate's only where the kept one is blank. */
function suggest(group: FieldGroup, keep: Patient, dup: Patient): Side {
  return group.show(keep) === null && group.show(dup) !== null ? 'merge' : 'keep';
}

// ── What moves ─────────────────────────────────────────────────────────────

/** The records the desk recognises, by name; the rest are counted together. */
const RECORD_LABELS: Record<string, string> = {
  visit: 'Visits',
  appointment: 'Appointments',
  admission: 'Admissions',
  bill: 'Bills',
  payment: 'Payments',
  labOrder: 'Lab orders',
  labReport: 'Lab reports',
  imagingRequest: 'Imaging requests',
  prescription: 'Prescriptions',
  patientDocument: 'Documents',
  dischargeSummary: 'Discharge summaries',
  patientAllergy: 'Allergies',
};

async function countRecords(patientId: string): Promise<Record<string, number>> {
  const counts = await Promise.all(
    PATIENT_REPOINT_DELEGATES.map(async (delegate) => {
      const n: number = await (prisma as any)[delegate].count({ where: { patientId } });
      return [delegate, n] as const;
    }),
  );
  return Object.fromEntries(counts.filter(([, n]) => n > 0));
}

/** "Visits 3", "Bills 2", …, "Other records 14". */
export function summariseRecords(counts: Record<string, number>): Array<{ label: string; count: number }> {
  const named: Array<{ label: string; count: number }> = [];
  let other = 0;
  for (const [delegate, n] of Object.entries(counts)) {
    if (RECORD_LABELS[delegate]) named.push({ label: RECORD_LABELS[delegate], count: n });
    else other += n;
  }
  named.sort((a, b) => Object.values(RECORD_LABELS).indexOf(a.label) - Object.values(RECORD_LABELS).indexOf(b.label));
  if (other > 0) named.push({ label: 'Other records', count: other });
  return named;
}

const total = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);

// ── Checks ─────────────────────────────────────────────────────────────────

const isTemporary = (p: Pick<Patient, 'mrn'>) => p.mrn.startsWith(TEMP_MRN_PREFIX);

/** Why these two records cannot be merged at all. Throws. */
function assertMergeable(keep: Patient | null, dup: Patient | null) {
  if (!keep) throw AppError.notFound('The record to keep was not found at this hospital');
  if (!dup) throw AppError.notFound('The duplicate record was not found at this hospital');
  if (keep.id === dup.id) throw AppError.badRequest('Choose two different records');
  for (const p of [keep, dup]) {
    if (p.mergedIntoId) throw AppError.badRequest(`${p.mrn} has already been merged into another record`);
    if (!p.isActive) throw AppError.badRequest(`${p.mrn} is deactivated. Reactivate it before merging`);
    if (isTemporary(p)) {
      throw AppError.badRequest(
        `${p.mrn} is a temporary record. Use "Connect" on the Patients page to join it to the registered patient`,
      );
    }
  }
}

async function activeAdmission(patientId: string) {
  return prisma.admission.findFirst({
    where: { patientId, status: { in: [...ACTIVE_ADMISSION_STATUSES] } },
    select: { id: true },
  });
}

/** Things to stop for (blockers) and things to look at twice (warnings). */
async function reviewPair(keep: Patient, dup: Patient) {
  const blockers: string[] = [];
  const warnings: string[] = [];

  const [keepAdm, dupAdm] = await Promise.all([activeAdmission(keep.id), activeAdmission(dup.id)]);
  if (keepAdm && dupAdm) {
    blockers.push(
      `Both records have a patient admitted (${keep.mrn} and ${dup.mrn}). Discharge or cancel one admission before merging.`,
    );
  }

  const same = looksLikeSamePerson(keep, dup);
  if (!same.likely) {
    warnings.push(
      'The names, date of birth, phone and ABHA do not show these are the same person. Check carefully before merging.',
    );
  }
  if (day(keep.dateOfBirth) && day(dup.dateOfBirth) && day(keep.dateOfBirth) !== day(dup.dateOfBirth)) {
    warnings.push('The dates of birth are different.');
  }
  if (keep.gender && dup.gender && keep.gender !== dup.gender) warnings.push('The genders are different.');
  if (keep.abhaNumber && dup.abhaNumber && keep.abhaNumber !== dup.abhaNumber) {
    warnings.push(
      'Both records have an ABHA number. Only the one you choose stays on the kept record; the other stays on the retired record.',
    );
  }
  if (dup.deceasedAt && !keep.deceasedAt) {
    warnings.push(`${dup.mrn} has a death recorded. It will be carried to the kept record.`);
  }
  return { blockers, warnings, reasons: same.reasons };
}

function loadPair(tenantId: string, keepId: string, mergeId: string) {
  return Promise.all([
    prisma.patient.findFirst({ where: { id: keepId, tenantId } }),
    prisma.patient.findFirst({ where: { id: mergeId, tenantId } }),
  ]);
}

// ── Preview ────────────────────────────────────────────────────────────────

/** Both records side by side, what would move, and what to watch out for. */
export async function previewMerge(tenantId: string, keepId: string, mergeId: string) {
  const [keep, dup] = await loadPair(tenantId, keepId, mergeId);
  assertMergeable(keep, dup);
  const k = keep!;
  const d = dup!;

  const [keepCounts, dupCounts, review, lastVisits] = await Promise.all([
    countRecords(k.id),
    countRecords(d.id),
    reviewPair(k, d),
    lastVisitByPatient(tenantId, [k.id, d.id]),
  ]);

  const side = (p: Patient, counts: Record<string, number>) => ({
    id: p.id,
    mrn: p.mrn,
    name: fullName(p),
    photoUrl: p.photoUrl,
    registeredAt: p.createdAt,
    lastVisitAt: lastVisits.get(p.id) ?? null,
    records: summariseRecords(counts),
    totalRecords: total(counts),
  });

  return {
    keep: side(k, keepCounts),
    merge: side(d, dupCounts),
    fields: FIELD_GROUPS.map((g) => {
      const keepValue = g.show(k);
      const mergeValue = g.show(d);
      return {
        key: g.key,
        label: g.label,
        keep: keepValue,
        merge: mergeValue,
        same: keepValue === mergeValue,
        suggested: suggest(g, k, d),
      };
    }),
    matchReasons: review.reasons,
    warnings: review.warnings,
    blockers: review.blockers,
  };
}

// ── Possible duplicates ────────────────────────────────────────────────────

const SUGGESTION_LIMIT = 10;

/**
 * Records at this hospital that may be the same person as `patientId`: a name
 * spelt alike together with the same date of birth or phone, or the same ABHA.
 */
export async function findPossibleDuplicates(tenantId: string, patientId: string) {
  const p = await prisma.patient.findFirst({ where: { id: patientId, tenantId } });
  if (!p) throw AppError.notFound('Patient not found');

  const similar = await similarNamePatientIds(tenantId, fullName(p));
  const or: Prisma.PatientWhereInput[] = [];
  if (similar.size) or.push({ id: { in: [...similar.keys()] } });
  if (p.dateOfBirth) or.push({ dateOfBirth: p.dateOfBirth });
  if (p.abhaNumber) or.push({ abhaNumber: p.abhaNumber });
  const last10 = p.phone ? phoneLast10(p.phone) : '';
  if (last10.length >= 7) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM patients
      WHERE tenant_id = ${tenantId}
        AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
      LIMIT 200`;
    if (rows.length) or.push({ id: { in: rows.map((r) => r.id) } });
  }
  if (!or.length) return [];

  const candidates = await prisma.patient.findMany({
    where: {
      tenantId,
      id: { not: p.id },
      isActive: true,
      mergedIntoId: null,
      NOT: { mrn: { startsWith: TEMP_MRN_PREFIX } },
      OR: or,
    },
    select: {
      id: true, mrn: true, firstName: true, lastName: true, dateOfBirth: true, gender: true,
      phone: true, abhaNumber: true, photoUrl: true, createdAt: true,
    },
    take: 200,
  });

  const likely = candidates
    .map((c) => ({ c, same: looksLikeSamePerson(p, c) }))
    .filter((x) => x.same.likely)
    .sort((a, b) => b.same.reasons.length - a.same.reasons.length)
    .slice(0, SUGGESTION_LIMIT);
  const lastVisits = await lastVisitByPatient(tenantId, likely.map((x) => x.c.id));

  return likely.map(({ c, same }) => ({
    id: c.id,
    mrn: c.mrn,
    firstName: c.firstName,
    lastName: c.lastName,
    dateOfBirth: c.dateOfBirth,
    gender: c.gender,
    phone: c.phone,
    photoUrl: c.photoUrl,
    registeredAt: c.createdAt,
    lastVisitAt: lastVisits.get(c.id) ?? null,
    reasons: same.reasons,
  }));
}

// ── Merge ──────────────────────────────────────────────────────────────────

export interface MergeInput {
  mergeId: string;
  reason: string;
  /** Field group → which record's value the kept record takes. Missing = the suggestion. */
  choices?: Record<string, Side>;
}

/** The columns the kept record takes from the duplicate, by the admin's choices. */
export function chosenUpdate(keep: Patient, dup: Patient, choices: Record<string, Side> = {}) {
  const data: Record<string, unknown> = {};
  const resolved: Record<string, Side> = {};
  for (const g of FIELD_GROUPS) {
    const side = choices[g.key] ?? suggest(g, keep, dup);
    resolved[g.key] = side;
    if (side === 'merge') for (const col of g.columns) data[col] = dup[col];
  }
  // Facts about the person rather than choices.
  if (dup.deceasedAt && !keep.deceasedAt) {
    data.deceasedAt = dup.deceasedAt;
    data.deceasedRecordedBy = dup.deceasedRecordedBy;
    data.deceasedNote = dup.deceasedNote;
  }
  if (dup.kycVerified && !keep.kycVerified) {
    data.kycVerified = true;
    data.kycVerifiedAt = dup.kycVerifiedAt;
  }
  // Either record having been seen makes the person a returning patient.
  if (keep.isNew && !dup.isNew) data.isNew = false;
  if (!keep.patientType && dup.patientType) data.patientType = dup.patientType;
  if (!keep.registrationSource && dup.registrationSource) data.registrationSource = dup.registrationSource;
  return { data, resolved };
}

/** The demographics a merge entry keeps in the audit log, ID numbers masked. */
function auditSnapshot(p: Patient) {
  const snap: Record<string, unknown> = { id: p.id, mrn: p.mrn };
  for (const g of FIELD_GROUPS) snap[g.key] = g.show(p);
  return snap;
}

const PERSONAL_HISTORY_FIELDS = [
  'appetite', 'diet', 'sleepPattern', 'disorders', 'pastMedicalHistory', 'pastSurgicalHistory',
  'exerciseHabits', 'smokingStatus', 'alcoholConsumption', 'notes',
] as const;

/** Merge two records of one patient. Only for roles in MERGE_ROLES (checked at the route). */
export async function mergePatients(tenantId: string, actorId: string, keepId: string, input: MergeInput) {
  const reason = input.reason.trim();
  const unknown = Object.keys(input.choices ?? {}).filter((k) => !GROUP_KEYS.has(k));
  if (unknown.length) throw AppError.badRequest(`Unknown detail: ${unknown.join(', ')}`);

  const result = await prisma.$transaction(
    async (tx) => {
      // Lock both rows so two people cannot merge the same pair at once.
      await tx.$queryRaw`SELECT id FROM patients WHERE id IN (${keepId}, ${input.mergeId}) FOR UPDATE`;
      const keep = await tx.patient.findFirst({ where: { id: keepId, tenantId } });
      const dup = await tx.patient.findFirst({ where: { id: input.mergeId, tenantId } });
      assertMergeable(keep, dup);
      const k = keep!;
      const d = dup!;

      const [keepAdm, dupAdm] = await Promise.all([
        tx.admission.findFirst({ where: { patientId: k.id, status: { in: [...ACTIVE_ADMISSION_STATUSES] } }, select: { id: true } }),
        tx.admission.findFirst({ where: { patientId: d.id, status: { in: [...ACTIVE_ADMISSION_STATUSES] } }, select: { id: true } }),
      ]);
      if (keepAdm && dupAdm) {
        throw AppError.conflict('Both records have a patient admitted. Discharge or cancel one admission before merging.');
      }

      const { data, resolved } = chosenUpdate(k, d, input.choices);

      // The ABHA number is unique across the ERP: free it on the duplicate
      // before the kept record takes it.
      if (resolved.abha === 'merge' && d.abhaNumber) {
        await tx.patient.update({ where: { id: d.id }, data: { abhaNumber: null } });
      }

      // 1. Every record on the duplicate moves to the kept record.
      const moved: Record<string, number> = {};
      for (const delegate of PATIENT_REPOINT_DELEGATES) {
        const res = await (tx as any)[delegate].updateMany({
          where: { patientId: d.id },
          data: { patientId: k.id },
        });
        if (res.count) moved[delegate] = res.count;
      }
      const beds = await tx.bed.updateMany({ where: { currentPatientId: d.id }, data: { currentPatientId: k.id } });
      if (beds.count) moved.bed = beds.count;

      // One-per-patient rows: move the duplicate's when the kept record has
      // none. Personal history is combined, the kept record's answers first.
      const [keepHistory, dupHistory] = await Promise.all([
        tx.patientPersonalHistory.findUnique({ where: { patientId: k.id } }),
        tx.patientPersonalHistory.findUnique({ where: { patientId: d.id } }),
      ]);
      if (dupHistory && !keepHistory) {
        await tx.patientPersonalHistory.update({ where: { id: dupHistory.id }, data: { patientId: k.id } });
        moved.patientPersonalHistory = 1;
      } else if (dupHistory && keepHistory) {
        const fill: Record<string, unknown> = {};
        for (const f of PERSONAL_HISTORY_FIELDS) {
          if ((keepHistory as any)[f] == null && (dupHistory as any)[f] != null) fill[f] = (dupHistory as any)[f];
        }
        if (Object.keys(fill).length) await tx.patientPersonalHistory.update({ where: { id: keepHistory.id }, data: fill });
      }
      const [keepPrivacy, dupPrivacy] = await Promise.all([
        tx.patientPrivacySetting.findUnique({ where: { patientId: k.id } }),
        tx.patientPrivacySetting.findUnique({ where: { patientId: d.id } }),
      ]);
      if (dupPrivacy && !keepPrivacy) {
        await tx.patientPrivacySetting.update({ where: { id: dupPrivacy.id }, data: { patientId: k.id } });
      }
      const [keepLink, dupLink] = await Promise.all([
        tx.patientHospitalConnection.findUnique({ where: { patientId: k.id } }),
        tx.patientHospitalConnection.findUnique({ where: { patientId: d.id } }),
      ]);
      if (dupLink && !keepLink) {
        await tx.patientHospitalConnection.update({ where: { id: dupLink.id }, data: { patientId: k.id } });
      }

      // Records merged into the duplicate earlier now lead to the kept record.
      await tx.patient.updateMany({ where: { mergedIntoId: d.id }, data: { mergedIntoId: k.id } });

      // 2. The kept record takes the chosen details.
      const kept = await tx.patient.update({ where: { id: k.id }, data: data as Prisma.PatientUncheckedUpdateInput });

      // 3. The duplicate is retired: deactivated, never deleted, its MRN kept.
      // If its app account moved to the kept record, it no longer holds it.
      const now = new Date();
      await tx.patient.update({
        where: { id: d.id },
        data: {
          isActive: false,
          mergedIntoId: k.id,
          mergedAt: now,
          ...(resolved.account === 'merge' ? { userId: null } : {}),
        },
      });

      // Two open outpatient visits for one attendance become one.
      const encounters = await reconcileOpenEncounters(tx, tenantId, k.id);
      return { keep: k, dup: d, kept, moved, resolved, encounters, mergedAt: now };
    },
    { timeout: 60_000, maxWait: 10_000 },
  );

  const movedTotal = total(result.moved);
  const keptName = fullName(result.kept);
  const dupName = fullName(result.dup);

  // After the commit: a failed log line must not undo the merge.
  await writeAudit({
    tenantId,
    userId: actorId,
    action: 'update',
    entityType: 'patient',
    entityId: result.keep.id,
    description: `Patients merged — ${dupName} (${result.dup.mrn}) merged into ${keptName} (${result.keep.mrn}). Reason: ${reason}`,
    oldValues: { kept: auditSnapshot(result.keep), merged: auditSnapshot(result.dup) },
    newValues: {
      kept: auditSnapshot(result.kept),
      mergedMrn: result.dup.mrn,
      reason,
      choices: result.resolved,
      moved: result.moved,
      encounters: result.encounters,
    },
  });
  await writeAudit({
    tenantId,
    userId: actorId,
    action: 'update',
    entityType: 'patient',
    entityId: result.dup.id,
    description: `Patient deactivated — ${dupName} (${result.dup.mrn}) merged into ${result.keep.mrn}. Reason: ${reason}`,
    oldValues: { isActive: true },
    newValues: { isActive: false, mergedIntoId: result.keep.id, mergedAt: result.mergedAt.toISOString() },
  });

  if (result.encounters.needsReview > 0) {
    logger.warn(
      { tenantId, patientId: result.keep.id, openEncounters: result.encounters.needsReview },
      'Patient merge left open visits that both carry care — needs a clinical decision',
    );
  }
  logger.info(
    { tenantId, keptId: result.keep.id, mergedId: result.dup.id, moved: result.moved },
    'Patients merged',
  );

  return {
    kept: { id: result.kept.id, mrn: result.kept.mrn, name: keptName },
    retired: { id: result.dup.id, mrn: result.dup.mrn, name: dupName },
    moved: summariseRecords(result.moved),
    movedTotal,
    openVisitsToReview: result.encounters.needsReview,
  };
}

// ── For the patient file ───────────────────────────────────────────────────

/** Which record this one was merged into, and which were merged into it. */
export async function mergeLinks(tenantId: string, patient: Pick<Patient, 'id' | 'mergedIntoId' | 'mergedAt'>) {
  const [into, absorbed] = await Promise.all([
    patient.mergedIntoId
      ? prisma.patient.findFirst({ where: { id: patient.mergedIntoId, tenantId }, select: { id: true, mrn: true } })
      : null,
    prisma.patient.findMany({
      where: { tenantId, mergedIntoId: patient.id },
      select: { id: true, mrn: true, mergedAt: true },
      orderBy: { mergedAt: 'desc' },
    }),
  ]);
  return {
    mergedInto: into ? { id: into.id, mrn: into.mrn, mergedAt: patient.mergedAt } : null,
    previousRecords: absorbed.map((r) => ({ id: r.id, mrn: r.mrn.replace(/-MERGED$/i, ''), mergedAt: r.mergedAt })),
  };
}
