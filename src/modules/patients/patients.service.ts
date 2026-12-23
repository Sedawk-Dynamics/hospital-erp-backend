import bcrypt from 'bcryptjs';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { getPaginationParams } from '../../shared/pagination';
import { TEMP_MRN_PREFIX } from '../../shared/temporary-patient';
import { resolvePersonPatientIds, isSameNamedPerson } from '../../shared/patient-identity';
import {
  AUTO_ACCOUNT_EMAIL_DOMAIN,
  normalizeAccountPhone,
  phoneLast10,
  placeholderAccountEmail,
} from '../../shared/account-holder';
import type {
  CreatePatientInput,
  UpdatePatientInput,
  SearchPatientsQuery,
  AddEmergencyContactInput,
  AddAllergyInput,
  AddDocumentInput,
  AddFamilyHistoryInput,
} from './patients.validation';
import { fullName } from '../../shared/person-name';
import { isFutureISTDate, istDayStart, istDayEnd } from '../../shared/date.utils';
import { writeAudit } from '../../shared/audit';
import {
  ID_PROOF_LABELS,
  abhaDigits,
  formatAbha,
  maskIdNumber,
  normaliseIdNumber,
  type IdProofType,
} from '../../shared/identity-documents';
import { looksLikeSamePerson, rankMatches, scoreMatch, type MatchResult } from '../../shared/patient-name-match';
import { similarNamePatientIds } from './patients.fuzzy';
import { abhaPatientIds, lastVisitByPatient, oldMrnTargets } from './patients.search-support';

/** Gap 329: refuse a future DOB even from callers that skip the route schema. */
function assertDobNotFuture(dob?: string | null) {
  if (dob && isFutureISTDate(dob)) {
    throw AppError.badRequest('Date of birth cannot be in the future');
  }
}

/**
 * Generate a unique MRN (Medical Record Number) for a tenant.
 * Format: MRN-YYYYMMDD-XXXX (e.g., MRN-20260307-0001)
 */
export async function generateMRN(_tenantId?: string): Promise<string> {
  const today = new Date();
  const dateStr =
    today.getFullYear().toString() +
    (today.getMonth() + 1).toString().padStart(2, '0') +
    today.getDate().toString().padStart(2, '0');

  const prefix = `MRN-${dateStr}-`;

  // A patient is ONE person across the whole ERP → the MRN is GLOBAL. Count over
  // every hospital (no tenant filter) so the number is unique platform-wide and
  // the same person carries it wherever they go. (tenantId kept for call-site
  // compatibility but no longer scopes the sequence.)
  const latestPatient = await prisma.patient.findFirst({
    where: { mrn: { startsWith: prefix } },
    orderBy: { mrn: 'desc' },
    select: { mrn: true },
  });

  let nextNumber = 1;
  if (latestPatient?.mrn) {
    const lastNumber = parseInt(latestPatient.mrn.split('-').pop() || '0', 10);
    nextNumber = lastNumber + 1;
  }

  const mrn = `${prefix}${nextNumber.toString().padStart(4, '0')}`;

  // Verify global uniqueness (race-condition safety).
  const existing = await prisma.patient.findFirst({ where: { mrn }, select: { id: true } });
  if (existing) return generateMRN();

  return mrn;
}

/**
 * Map validation gender to schema gender enum.
 * Schema only has: male, female, other
 */
function mapGender(gender: string | undefined): string | undefined {
  if (!gender) return undefined;
  if (gender === 'prefer_not_to_say') return 'other';
  return gender;
}

/**
 * Map validation document type to schema DocumentType enum.
 */
function mapDocumentType(type: string): string {
  const mapping: Record<string, string> = {
    lab_report: 'external_report',
    prescription: 'other',
    discharge_summary: 'other',
    imaging: 'external_report',
    insurance: 'insurance_card',
    consent: 'consent_form',
    identification: 'id_proof',
    other: 'other',
  };
  return mapping[type] ?? 'other';
}

/**
 * Phone is the account-holder key. Every registered patient belongs to an
 * account (a User) identified by their phone number:
 *   - if a User already owns that number, this profile is added under them
 *     (as a family member — e.g. the account holder's son);
 *   - if no User owns it, a fresh account holder is auto-created for the number.
 *
 * The account holder lives on the platform tenant (like a patient self-signup)
 * so it can later be claimed/logged into. A random password is set and, since
 * the desk rarely has an email, a synthetic phone-based email fills the
 * required-but-tenant-unique `email` column. OTP verification of the number is
 * a later hardening step; for now the linkage is created directly.
 *
 * Returns the resolved/created User id to link the patient to.
 */
/**
 * Find the account holder who owns this phone number, WITHOUT creating one.
 *
 * `resolveOrCreateAccountHolder` mints a portal account when no match is found,
 * which is right when a patient is registering themselves. It is wrong for a
 * temporary record: the number on the form usually belongs to whoever brought
 * the patient in, and an unidentified patient must not have a login account
 * created in their name off the back of a relative's phone.
 *
 * Returns null when nobody owns the number — the caller then simply records no
 * linkage, which is the honest answer.
 */
export async function findAccountHolderByPhone(phone?: string | null): Promise<string | null> {
  if (!phone?.trim()) return null;
  const normalized = normalizeAccountPhone(phone);
  if (!normalized) return null;

  const candidates = await prisma.user.findMany({
    where: { phone: { in: [normalized, phone] }, isActive: true },
    select: { id: true, tenant: { select: { slug: true } } },
    orderBy: { createdAt: 'asc' },
  });
  if (candidates.length === 0) return null;
  // Prefer the platform-tenant copy — the one a patient can actually log into.
  const platform = candidates.find((u) => u.tenant?.slug === '__platform__');
  return (platform ?? candidates[0]).id;
}

async function resolveOrCreateAccountHolder(input: {
  phone: string;
  firstName?: string;
  lastName?: string | null;
  email?: string;
}): Promise<string> {
  const normalized = normalizeAccountPhone(input.phone);
  if (!normalized) throw AppError.badRequest('A phone number is required to register a patient');

  // Match an existing account holder by number (normalised or raw). Prefer the
  // platform-tenant copy — that is the one a patient can actually log into.
  const candidates = await prisma.user.findMany({
    where: { phone: { in: [normalized, input.phone] }, isActive: true },
    select: { id: true, tenant: { select: { slug: true } } },
    orderBy: { createdAt: 'asc' },
  });
  if (candidates.length > 0) {
    const platform = candidates.find((u) => u.tenant?.slug === '__platform__');
    return (platform ?? candidates[0]).id;
  }

  // No account holder yet → create one on the platform tenant.
  const tenant = await prisma.tenant.findFirst({ where: { slug: '__platform__' } });
  if (!tenant) throw AppError.internal('Platform tenant not found');

  // Find or lazily create the tenant's "patient" role (mirrors self-signup).
  let patientRole = await prisma.role.findFirst({
    where: { tenantId: tenant.id, name: 'patient' },
  });
  if (!patientRole) {
    patientRole = await prisma.role.create({
      data: {
        name: 'patient',
        description: 'Patient user with access to patient portal',
        tenantId: tenant.id,
        isSystemRole: true,
      },
    });
  }

  // Random password (unusable until the owner claims the account by signing up)
  // + synthetic unique email. We deliberately do NOT use a real email here even
  // if one was given: the synthetic address marks the account as an unclaimed
  // placeholder, and keeps a real email free for the owner's own signup.
  const randomSecret = `${normalized}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const passwordHash = await bcrypt.hash(randomSecret, env.BCRYPT_SALT_ROUNDS);
  const synthEmail = placeholderAccountEmail(normalized);

  // Guard the tenant-unique email — if that synthetic email is somehow taken,
  // fall back to a guaranteed-unique variant.
  const digits = normalized.replace(/\D/g, '') || 'unknown';
  const emailClash = await prisma.user.findFirst({
    where: { tenantId: tenant.id, email: synthEmail },
    select: { id: true },
  });
  const email = emailClash
    ? `phone-${digits}-${Date.now()}@${AUTO_ACCOUNT_EMAIL_DOMAIN}`
    : synthEmail;

  const user = await prisma.user.create({
    data: {
      email,
      passwordHash,
      firstName: input.firstName?.trim() || 'Patient',
      lastName: input.lastName?.trim() || null,
      phone: normalized,
      tenantId: tenant.id,
      isActive: true,
      userRoles: { create: { roleId: patientRole.id } },
    },
    select: { id: true },
  });

  logger.info({ userId: user.id, phone: normalized }, 'Auto-created patient account holder');
  return user.id;
}

/**
 * Create a new patient record.
 *
 * Every patient belongs to a phone-keyed account holder (a User): the number is
 * looked up and, if it already belongs to someone, this profile is added under
 * that account (as a family member with `relationship`); otherwise an account
 * holder is auto-created for the number. Callers may instead pass an explicit
 * `userId` to link under a known account, which skips the phone resolution.
 *
 * Phone/email duplicate checks are scoped to OTHER account-holders' patients
 * only — a user's own family members may legitimately share a phone or email.
 */
/**
 * The person's existing GLOBAL MRN, if they're already on the ERP anywhere —
 * matched by account holder (userId), ABHA, or phone (last 10 digits). Returns
 * their earliest real (non-TEMP) MRN so every hospital shares one number.
 */
async function resolveExistingGlobalMrn(p: {
  userId?: string | null;
  phone?: string | null;
  abhaNumber?: string | null;
}): Promise<string | null> {
  const or: any[] = [];
  if (p.userId) or.push({ userId: p.userId });
  if (p.abhaNumber) or.push({ abhaNumber: p.abhaNumber });
  if (p.phone) {
    const last10 = phoneLast10(p.phone);
    if (last10.length >= 7) {
      // Oldest first: the caller below takes the EARLIEST of these as the
      // person's existing number, so an unordered window could hand it a later
      // row and mint a fresh MRN for somebody who already had one.
      const rows = await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM patients WHERE is_active = true
          AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
        ORDER BY created_at
        LIMIT 50`;
      if (rows.length) or.push({ id: { in: rows.map((r) => r.id) } });
    }
  }
  if (!or.length) return null;
  const existing = await prisma.patient.findFirst({
    where: { OR: or, NOT: { mrn: { startsWith: TEMP_MRN_PREFIX } } },
    orderBy: { createdAt: 'asc' },
    select: { mrn: true },
  });
  return existing?.mrn ?? null;
}

/** The columns the phone-collision query reads back. */
interface PhoneMatchRow {
  id: string;
  user_id: string | null;
  mrn: string;
  first_name: string | null;
  last_name: string | null;
  date_of_birth: Date | null;
  gender: string | null;
  phone: string | null;
}

/**
 * Whether an existing row is the same human as the one being registered.
 * One rule, defined in `shared/patient-identity.ts`, so registration refuses
 * exactly the duplicates the rest of the ERP would later try to merge.
 * `allowDuplicate` is the way past it when two people genuinely do match.
 */
function isSamePerson(row: PhoneMatchRow, data: CreatePatientInput): boolean {
  return isSameNamedPerson(
    { firstName: row.first_name, lastName: row.last_name, dateOfBirth: row.date_of_birth },
    data,
  );
}

/** What a duplicate-registration conflict carries back to the desk. */
type DuplicateBasis = 'name_dob' | 'abha' | 'id_proof' | 'similar_name';

/**
 * Gap 031: a possible duplicate the exact checks cannot see — the same date of
 * birth and the name spelt another way ("Priya Varma" for Priya Verma). Returns
 * the first such patient at this hospital, or null.
 */
async function findSimilarlyNamedTwin(tenantId: string, data: CreatePatientInput): Promise<PhoneMatchRow | null> {
  if (!data.dateOfBirth) return null;
  const day = new Date(data.dateOfBirth).toISOString().slice(0, 10);
  const sameDay = await prisma.$queryRaw<PhoneMatchRow[]>`
    SELECT id, user_id, mrn, first_name, last_name, date_of_birth, gender, phone
    FROM patients
    WHERE tenant_id = ${tenantId}
      AND is_active = true
      AND merged_into_id IS NULL
      AND date_of_birth = ${day}::date
    ORDER BY created_at
    LIMIT 200
  `;
  const typed = {
    firstName: data.firstName,
    lastName: data.lastName ?? null,
    dateOfBirth: day,
    gender: mapGender(data.gender) ?? null,
    phone: data.phone,
  };
  return (
    sameDay.find(
      (r) =>
        looksLikeSamePerson(typed, {
          firstName: r.first_name,
          lastName: r.last_name,
          dateOfBirth: r.date_of_birth,
          gender: r.gender,
          phone: r.phone,
        }).likely,
    ) ?? null
  );
}

function duplicatePatientError(
  message: string,
  row: PhoneMatchRow,
  matchedOn: DuplicateBasis,
  canRegisterAnyway: boolean,
) {
  // The matched record travels with the error: front desk is shown it and
  // picks — use this patient, or (where two people really can match) register
  // anyway — instead of reading an MRN out of a toast and going to search for it.
  return AppError.conflict(message, 'DUPLICATE_PATIENT', {
    matchedOn,
    canRegisterAnyway,
    patient: {
      id: row.id,
      mrn: row.mrn,
      firstName: row.first_name,
      lastName: row.last_name,
      dateOfBirth: row.date_of_birth,
      gender: row.gender,
      phone: row.phone,
    },
  });
}

interface IdentityMatchRow extends PhoneMatchRow {
  tenant_id: string;
  is_active: boolean;
}

const rowName = (r: PhoneMatchRow) => fullName({ firstName: r.first_name, lastName: r.last_name });

/**
 * ABHA and ID-proof numbers each belong to one person, so a match on either is
 * a stronger duplicate signal than name and date of birth — and, unlike a
 * shared name, not one the desk can wave through.
 *
 * ABHA is unique across the whole ERP (one column, one index), so it is checked
 * everywhere, not just in this hospital:
 *   - on a patient here → the desk is shown that patient;
 *   - on the same person's record at another hospital (same account holder, or
 *     the cross-hospital picker provisioning them here) → the number stays on
 *     that first record and this one is linked to it through the account;
 *   - on anyone else → refused without naming them, since that patient belongs
 *     to another hospital.
 *
 * ID proofs are checked within this hospital. Two people cannot share an
 * Aadhaar, PAN, passport, voter ID or licence; an "other" ID (an employee card,
 * say) can be overridden like a shared name.
 *
 * Runs before anything is written, so a refusal leaves no account holder or
 * half-registered patient behind. Returns whether the ABHA number can be stored
 * on the new record.
 */
async function assertNoIdentityClash(
  tenantId: string,
  p: {
    abhaNumber?: string;
    idProofType?: IdProofType;
    idProofNumber?: string;
    holderId: string | null;
    provisioning: boolean;
    allowDuplicate: boolean;
  },
): Promise<{ storeAbha: boolean }> {
  let storeAbha = !!p.abhaNumber;

  if (p.abhaNumber) {
    const rows = await prisma.$queryRaw<IdentityMatchRow[]>`
      SELECT id, tenant_id, is_active, user_id, mrn, first_name, last_name, date_of_birth, gender, phone
      FROM patients
      WHERE regexp_replace(coalesce(abha_number, ''), '[^0-9]', '', 'g') = ${abhaDigits(p.abhaNumber)}
      ORDER BY created_at
      LIMIT 5
    `;
    const here = rows.find((r) => r.tenant_id === tenantId && r.is_active);
    if (here && !p.provisioning) {
      throw duplicatePatientError(
        `ABHA number ${p.abhaNumber} is already on ${rowName(here)}'s record (${here.mrn}) at this hospital.`,
        here,
        'abha',
        false,
      );
    }
    const holder = rows[0];
    if (holder) {
      const samePerson = p.provisioning || (!!p.holderId && holder.user_id === p.holderId);
      if (!samePerson) {
        throw AppError.conflict(
          'This ABHA number is already linked to a different patient on TRMS. Check the number, or leave it blank and add it later.',
          'ABHA_IN_USE',
          { field: 'abhaNumber' },
        );
      }
      storeAbha = false;
    }
  }

  if (p.idProofNumber && !p.provisioning) {
    const [match] = await prisma.$queryRaw<IdentityMatchRow[]>`
      SELECT id, tenant_id, is_active, user_id, mrn, first_name, last_name, date_of_birth, gender, phone
      FROM patients
      WHERE tenant_id = ${tenantId}
        AND is_active = true
        AND upper(regexp_replace(coalesce(id_proof_number, ''), '[[:space:]./-]', '', 'g')) = ${p.idProofNumber}
        AND (${p.idProofType ?? null}::text IS NULL OR id_proof_type IS NULL OR id_proof_type = ${p.idProofType ?? null})
      ORDER BY created_at
      LIMIT 1
    `;
    if (match) {
      const canRegisterAnyway = !p.idProofType || p.idProofType === 'other';
      if (!(canRegisterAnyway && p.allowDuplicate)) {
        const label = p.idProofType ? ID_PROOF_LABELS[p.idProofType] : 'ID';
        throw duplicatePatientError(
          `${label} ${maskIdNumber(p.idProofNumber)} is already on ${rowName(match)}'s record (${match.mrn}) at this hospital.`,
          match,
          'id_proof',
          canRegisterAnyway,
        );
      }
    }
  }

  return { storeAbha };
}

/** Insurer and TPA must be this hospital's, and the insurer still in use. */
async function assertInsuranceUsable(
  tenantId: string,
  insurance: NonNullable<CreatePatientInput['insurance']>,
) {
  const insurer = await prisma.insurer.findFirst({
    where: { id: insurance.insurerId, tenantId, isActive: true },
    select: { id: true },
  });
  if (!insurer) {
    throw new AppError("Choose an insurance company from this hospital's list", 400, 'INVALID_FIELD', {
      field: 'insurance.insurerId',
    });
  }
  if (insurance.tpaId) {
    const tpa = await prisma.tpaProvider.findFirst({
      where: { id: insurance.tpaId, tenantId },
      select: { id: true },
    });
    if (!tpa) {
      throw new AppError("Choose a TPA from this hospital's list", 400, 'INVALID_FIELD', {
        field: 'insurance.tpaId',
      });
    }
  }
}

export const REGISTRATION_CONSENT_TITLE = 'Consent to treatment and to keeping health records';

/** Who agreed, as it reads on the consent record. */
function consentDescription(consent: NonNullable<CreatePatientInput['consent']>): string {
  return consent.givenBy === 'guardian'
    ? `Given at registration by guardian ${consent.guardianName}`
    : 'Given at registration by the patient';
}

/** The audit trail's copy of a registration. ID numbers are masked. */
function registrationAuditValues(
  patient: { mrn: string; firstName: string; lastName: string | null; gender: string | null; dateOfBirth: Date | null; phone: string | null; email: string | null; idProofType: string | null; idProofNumber: string | null; abhaNumber: string | null },
  data: CreatePatientInput,
) {
  return {
    mrn: patient.mrn,
    firstName: patient.firstName,
    lastName: patient.lastName,
    gender: patient.gender,
    dateOfBirth: patient.dateOfBirth,
    phone: patient.phone,
    email: patient.email,
    idProofType: patient.idProofType,
    idProofNumber: maskIdNumber(patient.idProofNumber),
    abhaNumber: maskIdNumber(patient.abhaNumber),
    consent: data.consent ? consentDescription(data.consent) : null,
    // Gap 031: staff were shown a possible duplicate and chose a new record.
    possibleDuplicateApproved: !!data.allowDuplicate,
    insurance: data.insurance
      ? { insurerId: data.insurance.insurerId, tpaId: data.insurance.tpaId ?? null, policyNumber: data.insurance.policyNumber }
      : null,
  };
}

export interface CreatePatientOptions {
  /**
   * The cross-hospital picker is bringing an existing person into this
   * hospital. It has done its own matching, and their ABHA stays on the record
   * it came from.
   */
  provisioning?: boolean;
}

export async function create(tenantId: string, data: CreatePatientInput, opts: CreatePatientOptions = {}) {
  assertDobNotFuture(data.dateOfBirth);

  // Identity numbers in the one form they are stored and compared in.
  const abhaNumber = data.abhaNumber?.trim() ? formatAbha(data.abhaNumber) : undefined;
  const idProofNumber = data.nationalId?.trim() ? normaliseIdNumber(data.nationalId) : undefined;
  const idProofType = idProofNumber ? data.idProofType : undefined;

  // Everything that can refuse the registration runs before anything is
  // written — including the account holder the phone number would create.
  const { storeAbha } = await assertNoIdentityClash(tenantId, {
    abhaNumber,
    idProofType,
    idProofNumber,
    holderId: data.userId ?? (await findAccountHolderByPhone(data.phone)),
    provisioning: !!opts.provisioning,
    allowDuplicate: !!data.allowDuplicate,
  });
  if (data.insurance) await assertInsuranceUsable(tenantId, data.insurance);
  // Phone-driven account holder: resolve or auto-create unless the caller has
  // already pinned an explicit account (e.g. portal family-profile creation).
  if (!data.userId && data.phone) {
    data.userId = await resolveOrCreateAccountHolder({
      phone: data.phone,
      firstName: data.firstName,
      lastName: data.lastName,
      email: data.email || undefined,
    });
  }

  // ONE global MRN per person: if this human is already on the ERP (by account
  // holder / ABHA / phone-last10), reuse their existing MRN so every hospital
  // shows the same number; otherwise mint a new global MRN. Existing patients
  // keep whatever MRN they already have — nothing is rewritten here.
  let mrn = await resolveExistingGlobalMrn({
    userId: data.userId,
    phone: data.phone,
    abhaNumber,
  });
  // Guard the per-tenant unique index: a LEGACY per-tenant MRN could already
  // belong to a different patient in THIS hospital — if so, mint a fresh global
  // number instead of colliding.
  if (mrn) {
    const clash = await prisma.patient.findFirst({ where: { tenantId, mrn }, select: { id: true } });
    if (clash) mrn = null;
  }
  if (!mrn) mrn = await generateMRN();

  // If linking to a user, verify the user exists
  if (data.userId) {
    const user = await prisma.user.findUnique({ where: { id: data.userId } });
    if (!user) throw AppError.notFound('User not found');
  }

  // Decide relationship + isSelf. First profile linked to a user defaults to 'self'.
  let relationship = data.relationship;
  let isSelf = data.isSelf;
  if (data.userId) {
    if (!relationship) {
      const existingForUser = await prisma.patient.count({ where: { userId: data.userId } });
      relationship = existingForUser === 0 ? 'self' : 'other';
    }
    if (isSelf === undefined) isSelf = relationship === 'self';
  } else {
    relationship = relationship ?? 'self';
    isSelf = isSelf ?? false;
  }

  // Duplicate check: same phone/email within the tenant, but exclude the account-holder's
  // own family profiles (they may legitimately share a phone/email).
  const exclusionFilter = data.userId
    ? { NOT: { userId: data.userId } }
    : {};

  if (data.phone) {
    // Compare on the last 10 digits so +91XXXXXXXXXX and XXXXXXXXXX collide as
    // one number; still allow the account holder's own family to share a phone.
    const last10 = phoneLast10(data.phone);

    // Ask the database the question directly rather than pulling a window of
    // rows and sifting it here. A shared number can carry more patients than
    // any fixed window holds — a large family, or the placeholder number a
    // desk reuses — and an unordered LIMIT then decides, arbitrarily, which
    // ones get checked at all.
    const clash = data.userId
      ? await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM patients
          WHERE tenant_id = ${tenantId}
            AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
            AND (user_id IS NULL OR user_id <> ${data.userId})
          LIMIT 1
        `
      : await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM patients
          WHERE tenant_id = ${tenantId}
            AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
          LIMIT 1
        `;
    if (clash.length) {
      throw AppError.conflict('A patient with this phone number already exists');
    }
    // Whatever is left belongs to this account holder's own family, who may
    // legitimately share the number — a mother booked on her son's phone. What
    // they may NOT be is the same person registered a second time, which is how
    // one human ends up with several profiles, several MRNs, and a portal that
    // offers them a choice between themselves.
    if (!data.allowDuplicate) {
      // Narrowed to people of this name, so the row we are looking for cannot
      // be crowded out of the result by unrelated relatives. The name test is
      // the trim-and-lowercase `nameKey` uses; whether they are the SAME person
      // is still decided by isSamePerson below, which weighs the date of birth.
      const candidates = await prisma.$queryRaw<PhoneMatchRow[]>`
        SELECT id, user_id, mrn, first_name, last_name, date_of_birth, gender, phone
        FROM patients
        WHERE tenant_id = ${tenantId}
          AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
          AND btrim(lower(coalesce(first_name, ''))) = ${(data.firstName ?? '').trim().toLowerCase()}
          AND btrim(lower(coalesce(last_name, ''))) = ${(data.lastName ?? '').trim().toLowerCase()}
        ORDER BY created_at
        LIMIT 100
      `;
      const twin = candidates.find((r) => isSamePerson(r, data));
      if (twin) {
        throw duplicatePatientError(
          `${fullName(data)} is already registered at this hospital as ${twin.mrn}.`,
          twin,
          'name_dob',
          true,
        );
      }
    }
  }

  // Gap 031: the same person with their name spelt another way. The desk sees
  // the record and chooses — use it, or register anyway (which the audit log
  // records). Not when bringing in a patient from another hospital: that
  // picker has already matched them.
  if (!data.allowDuplicate && !opts.provisioning) {
    const lookalike = await findSimilarlyNamedTwin(tenantId, data);
    if (lookalike) {
      throw duplicatePatientError(
        `${rowName(lookalike)} (${lookalike.mrn}) has a similar name and the same date of birth. Check this is not the same patient.`,
        lookalike,
        'similar_name',
        true,
      );
    }
  }

  if (data.email) {
    const existingByEmail = await prisma.patient.findFirst({
      where: { tenantId, email: data.email, ...exclusionFilter },
    });
    if (existingByEmail) {
      throw AppError.conflict('A patient with this email already exists');
    }
  }


<<<<<<< HEAD
  if (data.userId) {
    const platformSelf = await prisma.patient.findFirst({
      where: {
        userId: data.userId,
        isSelf: true,
        tenant: { slug: '__platform__' }
      }
    });

    if (platformSelf) {
      return prisma.patient.update({
        where: { id: platformSelf.id },
        data: {
          tenantId,
          mrn,
          firstName: data.firstName,
          lastName: data.lastName,
          dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : undefined,
          gender: mapGender(data.gender) as any,
          bloodGroup: data.bloodGroup,
          phone: data.phone,
          email: data.email || undefined,
          addressLine1: data.address,
          city: data.city,
          state: data.state,
          country: data.country,
          postalCode: data.zipCode,
          maritalStatus: data.maritalStatus,
          nationality: data.nationality,
          occupation: data.occupation,
          religion: data.religion,
          preferredLanguage: data.preferredLanguage,
          referredBy: data.referredBy,
          notes: data.notes,
          idProofType: data.idProofType,
          abhaNumber: data.abhaNumber || undefined,
          idProofNumber: data.idProofNumber || data.nationalId,
          isActive: true,
        },
      });
    }
  }


  const patient = await prisma.patient.create({
    data: {
      mrn,
      tenantId,
      userId: data.userId,
      relationship: relationship as any,
      isSelf,
      firstName: data.firstName,
      lastName: data.lastName,
      dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : undefined,
      gender: mapGender(data.gender) as any,
      bloodGroup: data.bloodGroup,
      phone: data.phone,
      email: data.email || undefined,
      addressLine1: data.address,
      city: data.city,
      state: data.state,
      country: data.country,
      postalCode: data.zipCode,
      maritalStatus: data.maritalStatus,
      nationality: data.nationality,
      occupation: data.occupation,
      religion: data.religion,
      preferredLanguage: data.preferredLanguage,
      referredBy: data.referredBy,
      notes: data.notes,
      abhaNumber: data.abhaNumber || undefined,
      idProofType: data.idProofType,
      idProofNumber: data.idProofNumber || data.nationalId,
      isActive: true,
    },
=======
  // A person who signed up on the patient portal has a "self" profile on the
  // platform tenant; registering them here moves that profile in rather than
  // minting a second one.
  const platformSelf = data.userId
    ? await prisma.patient.findFirst({
        where: { userId: data.userId, isSelf: true, tenant: { slug: '__platform__' } },
      })
    : null;

  const details = {
    firstName: data.firstName,
    lastName: data.lastName,
    dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : undefined,
    gender: mapGender(data.gender) as any,
    bloodGroup: data.bloodGroup,
    phone: data.phone,
    email: data.email || undefined,
    addressLine1: data.address,
    city: data.city,
    state: data.state,
    country: data.country,
    postalCode: data.zipCode,
    maritalStatus: data.maritalStatus,
    nationality: data.nationality,
    occupation: data.occupation,
    religion: data.religion,
    preferredLanguage: data.preferredLanguage,
    referredBy: data.referredBy,
    notes: data.notes,
    abhaNumber: storeAbha ? abhaNumber : undefined,
    idProofType,
    idProofNumber,
    isActive: true,
  };

  // The patient, their consent and their insurance card are one registration:
  // all saved or none, so a bad policy cannot leave a patient without the
  // consent the desk just recorded.
  const patient = await prisma.$transaction(async (tx) => {
    const row = platformSelf
      ? await tx.patient.update({ where: { id: platformSelf.id }, data: { tenantId, mrn, ...details } })
      : await tx.patient.create({
          data: { mrn, tenantId, userId: data.userId, relationship: relationship as any, isSelf, ...details },
        });

    if (data.consent) {
      await tx.patientConsent.create({
        data: {
          patientId: row.id,
          consentType: 'general',
          title: REGISTRATION_CONSENT_TITLE,
          description: consentDescription(data.consent),
          status: 'given',
          givenAt: new Date(),
        },
      });
    }

    if (data.insurance) {
      const validTo = new Date(data.insurance.validTo);
      await tx.insurancePolicy.create({
        data: {
          tenantId,
          patientId: row.id,
          insurerId: data.insurance.insurerId,
          tpaId: data.insurance.tpaId,
          policyNumber: data.insurance.policyNumber,
          validFrom: new Date(data.insurance.validFrom),
          validTo,
          // A card that ran out before today is recorded, but not as cover.
          status: validTo < istDayStart() ? 'expired' : 'active',
        },
      });
    }

    return row;
>>>>>>> origin/Admin-backend-branch
  });

  // Record consents captured at registration — one row per ticked consent.
  const consentRows: {
    patientId: string;
    consentType: 'treatment' | 'data_sharing';
    title: string;
    status: 'given';
    givenAt: Date;
  }[] = [];
  if (data.consentTreatment) {
    consentRows.push({
      patientId: patient.id,
      consentType: 'treatment',
      title: 'Consent to Treatment',
      status: 'given',
      givenAt: new Date(),
    });
  }
  if (data.consentDataSharing) {
    consentRows.push({
      patientId: patient.id,
      consentType: 'data_sharing',
      title: 'Consent to Data Sharing / ABHA',
      status: 'given',
      givenAt: new Date(),
    });
  }
  if (consentRows.length > 0) {
    await prisma.patientConsent.createMany({ data: consentRows as any });
  }

  logger.info(
    { tenantId, patientId: patient.id, mrn, userId: data.userId, relationship },
    'Patient created',
  );
  // After the commit, never inside it: a failed log line must not undo a
  // registration (see shared/audit.ts).
  await writeAudit({
    tenantId,
    action: 'create',
    entityType: 'patient',
    entityId: patient.id,
    description: `Patient registered — ${fullName(patient)} (${patient.mrn})${
      opts.provisioning ? ', from their record at another hospital' : ''
    }${data.allowDuplicate ? ' — registered after a possible-duplicate warning' : ''}`,
    newValues: registrationAuditValues(patient, data),
  });
  return patient;
}

export async function findByUser(userId: string, tenantId?: string) {
  return prisma.patient.findMany({
    where: { userId, ...(tenantId ? { tenantId } : {}) },
    select: {
      id: true,
      mrn: true,
      firstName: true,
      lastName: true,
      dateOfBirth: true,
      gender: true,
      phone: true,
      email: true,
      relationship: true,
      isSelf: true,
      tenantId: true,
      tenant: { select: { id: true, name: true, slug: true } },
      createdAt: true,
    },
    orderBy: [{ isSelf: 'desc' }, { createdAt: 'asc' }],
  });
}

/**
 * Find patient ids in a tenant whose phone matches a run of digits, comparing on
 * the DIGITS ONLY (any stored formatting/country-code punctuation is stripped).
 * So "9999999945" matches "+91 99999-99945" and "+919999999945", and — being a
 * substring match on the national digits — surfaces every country-code variant
 * of the same 10-digit number. A longer query that includes the country code
 * (e.g. "9199…") narrows to that country.
 */
/**
 * Most recent first, so a truncated search still surfaces the patients a desk
 * is most likely to be looking for.
 */
const PHONE_SEARCH_LIMIT = 2000;

async function patientIdsByPhoneDigits(tenantId: string, digits: string): Promise<string[]> {
  if (digits.length < 3) return [];
  // Two matchers, so +91XXXXXXXXXX and XXXXXXXXXX (and 0-prefixed) are the SAME
  // number regardless of which side carries the country code:
  //   • substring on the normalised digits (partial typing), AND
  //   • last-10-digit equality once a full mobile number is entered.
  const last10 = digits.slice(-10);
  // Ordered and bounded, rather than however many the database felt like
  // returning. These ids become an OR arm of the paginated list query, so a
  // patient left out of this set is invisible to the search no matter how far
  // the user pages — and with no ORDER BY, which ones were left out changed
  // between identical searches.
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM patients
    WHERE tenant_id = ${tenantId}
      AND (
        regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') LIKE ${'%' + digits + '%'}
        OR (${digits.length >= 10} AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10})
      )
    ORDER BY created_at DESC
    LIMIT ${PHONE_SEARCH_LIMIT}
  `;
  if (rows.length === PHONE_SEARCH_LIMIT) {
    // Say so rather than quietly returning a slice: a short fragment can match
    // most of a hospital, and the answer is a longer number, not more paging.
    logger.warn(
      { tenantId, digits: digits.length, limit: PHONE_SEARCH_LIMIT },
      'Phone search hit its result cap; matches beyond it are not shown',
    );
  }
  return rows.map((r) => r.id);
}

/**
 * Build the search OR-conditions for patients: name, MRN, email as text, plus a
 * digits-normalised phone match (ids resolved separately). One global search
 * that handles name / MRN / phone in every format.
 */
async function buildPatientSearchOr(tenantId: string, rawSearch: string) {
  const search = rawSearch.trim();
  const or: any[] = [
    { firstName: { contains: search, mode: 'insensitive' } },
    { lastName: { contains: search, mode: 'insensitive' } },
    { mrn: { contains: search, mode: 'insensitive' } },
    { email: { contains: search, mode: 'insensitive' } },
  ];
  // Full-name search ("john doe") — split across first/last name.
  const parts = search.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    or.push({
      AND: [
        { firstName: { contains: parts[0], mode: 'insensitive' } },
        { lastName: { contains: parts.slice(1).join(' '), mode: 'insensitive' } },
      ],
    });
  }
  const digits = search.replace(/\D/g, '');
  if (digits.length >= 3) {
    const ids = await patientIdsByPhoneDigits(tenantId, digits);
    if (ids.length) or.push({ id: { in: ids } });
  } else {
    or.push({ phone: { contains: search } });
  }

<<<<<<< HEAD
  return or;
=======
  // Gap 031: an ABHA number in any format, the old MRN of a merged duplicate,
  // and names spelt another way ("Varma" for Verma).
  const [abhaIds, aliases, similar] = await Promise.all([
    abhaPatientIds(tenantId, search),
    oldMrnTargets(tenantId, search),
    similarNamePatientIds(tenantId, search),
  ]);
  const extraIds = [...new Set([...abhaIds, ...aliases.keys(), ...similar.keys()])];
  if (extraIds.length) or.push({ id: { in: extraIds } });

  return { or, aliases, similar };
>>>>>>> origin/Admin-backend-branch
}

/** What a search lookup found beside the literal match. */
type SearchExtras = Awaited<ReturnType<typeof buildPatientSearchOr>>;

/**
 * Rows the literal search found always stay in the results; rows found only by
 * spelling tolerance or an old MRN must match by the ranking rules.
 */
function literalIds(ids: string[], extras: SearchExtras): Set<string> {
  return new Set(ids.filter((id) => !extras.similar.has(id) && !extras.aliases.has(id)));
}

/** The ranking fields for one row. */
function rankFields(id: string, extras: SearchExtras) {
  const oldMrn = extras.aliases.get(id);
  return { oldMrns: oldMrn ? [oldMrn] : [], nameSimilarity: extras.similar.get(id) };
}

/** How a result matched, as the desk is shown it. */
const matchFields = (r: Pick<MatchResult, 'matchedBy' | 'oldMrn'>) => ({
  matchedBy: r.matchedBy,
  matchedOldMrn: r.oldMrn ?? null,
});

/**
 * With a search term and no chosen sort, the list is ordered best match first.
 * Ranking needs every match, so it looks at this many and pages through them.
 */
const LIST_RANK_WINDOW = 500;

/**
 * Get paginated list of patients for a tenant.
 */
export async function findAll(tenantId: string, query: SearchPatientsQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  // A duplicate merged into another record (gap 031) is not a patient of its
  // own any more: its MRN finds the record it was merged into instead.
  const where: any = { tenantId, mergedIntoId: null };

  const extras = query.search ? await buildPatientSearchOr(tenantId, query.search) : null;
  if (extras) where.OR = extras.or;

  if (query.gender) {
    where.gender = mapGender(query.gender);
  }

  if (query.bloodGroup) {
    where.bloodGroup = query.bloodGroup;
  }

  if (query.isActive !== undefined) {
    where.isActive = query.isActive;
  }

  // Front Desk directory tabs. A temporary patient is an ACTIVE row whose MRN
  // still has the TEMP- prefix; once registered-in-place it gets a permanent MRN,
  // and once merged it is retired (inactive, MRN suffixed -MERGED) — both drop
  // out of this tab automatically. A registered patient is anything non-TEMP.
  if ((query as any).category === 'temporary') {
    where.mrn = { startsWith: TEMP_MRN_PREFIX, not: { endsWith: '-MERGED' } };
    if (where.isActive === undefined) where.isActive = true;
  } else if ((query as any).category === 'registered') {
    where.NOT = [...(where.NOT ?? []), { mrn: { startsWith: TEMP_MRN_PREFIX } }];
  }

  // Gap 359: bound by IST days. `new Date('2026-11-13')` is UTC midnight, so a
  // patient registered at 10:00 IST on the end date fell outside the range.
  if (query.fromDate) {
    where.createdAt = { ...where.createdAt, gte: istDayStart(query.fromDate) };
  }

  if (query.toDate) {
    where.createdAt = { ...where.createdAt, lte: istDayEnd(query.toDate) };
  }

  const select = {
    id: true,
    mrn: true,
    firstName: true,
    lastName: true,
    dateOfBirth: true,
    gender: true,
    bloodGroup: true,
    phone: true,
    email: true,
    city: true,
    photoUrl: true,
    isActive: true,
    createdAt: true,
  } as const;

  // Searching with no sort chosen: best match first (gap 031).
  if (extras && query.search && !query.sortBy) {
    const candidates = await prisma.patient.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: LIST_RANK_WINDOW,
      select: { id: true, mrn: true, firstName: true, lastName: true, phone: true, email: true, abhaNumber: true, abhaAddress: true },
    });
    const ranked = rankMatches(
      query.search,
      candidates.map((c) => ({ ...c, ...rankFields(c.id, extras) })),
      literalIds(candidates.map((c) => c.id), extras),
    );
    const pageRows = ranked.slice(skip, skip + take);
    const ids = pageRows.map((r) => r.id);
    const [rows, lastVisits] = await Promise.all([
      prisma.patient.findMany({ where: { id: { in: ids } }, select }),
      lastVisitByPatient(tenantId, ids),
    ]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const patients = pageRows
      .filter((r) => byId.has(r.id))
      .map((r) => ({ ...byId.get(r.id)!, lastVisitAt: lastVisits.get(r.id) ?? null, ...matchFields(r) }));
    return { patients, total: ranked.length, page, limit };
  }

  const orderBy: any = {};
  if (query.sortBy) {
    orderBy[query.sortBy] = query.sortOrder || 'desc';
  } else {
    orderBy.createdAt = 'desc';
  }

  const [rows, total] = await Promise.all([
    prisma.patient.findMany({ where, skip, take, orderBy, select }),
    prisma.patient.count({ where }),
  ]);
  const lastVisits = await lastVisitByPatient(tenantId, rows.map((r) => r.id));
  const patients = rows.map((r) => ({ ...r, lastVisitAt: lastVisits.get(r.id) ?? null }));

  return { patients, total, page, limit };
}

/**
 * Find a patient by ID with all related data.
 */
export async function findById(tenantId: string, id: string) {
  const patient = await prisma.patient.findFirst({
    where: { id, tenantId },
    include: {
      emergencyContacts: {
        orderBy: { isPrimary: 'desc' },
      },
      allergies: {
        orderBy: { createdAt: 'desc' },
      },
      familyHistory: {
        orderBy: { createdAt: 'desc' },
      },
      documents: {
        orderBy: { createdAt: 'desc' },
        take: 20,
      },
    },
  });

  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  return patient;
}

/**
 * Update a patient record.
 */
export async function update(tenantId: string, id: string, data: UpdatePatientInput) {
  assertDobNotFuture(data.dateOfBirth);
  const existing = await prisma.patient.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Patient not found');
  }

  // Check for duplicate phone if phone is being updated
  if (data.phone && data.phone !== existing.phone) {
    const existingByPhone = await prisma.patient.findFirst({
      where: { tenantId, phone: data.phone, id: { not: id } },
    });
    if (existingByPhone) {
      throw AppError.conflict('A patient with this phone number already exists');
    }
  }

  // Check for duplicate email if email is being updated
  if (data.email && data.email !== existing.email) {
    const existingByEmail = await prisma.patient.findFirst({
      where: { tenantId, email: data.email, id: { not: id } },
    });
    if (existingByEmail) {
      throw AppError.conflict('A patient with this email already exists');
    }
  }

  const updateData: any = {};
  if (data.firstName !== undefined) updateData.firstName = data.firstName;
  if (data.lastName !== undefined) updateData.lastName = data.lastName;
  if (data.dateOfBirth !== undefined) updateData.dateOfBirth = new Date(data.dateOfBirth);
  if (data.gender !== undefined) updateData.gender = mapGender(data.gender);
  if (data.bloodGroup !== undefined) updateData.bloodGroup = data.bloodGroup;
  if (data.phone !== undefined) updateData.phone = data.phone;
  if (data.email !== undefined) updateData.email = data.email || null;
  if (data.address !== undefined) updateData.addressLine1 = data.address;
  if (data.city !== undefined) updateData.city = data.city;
  if (data.state !== undefined) updateData.state = data.state;
  if (data.country !== undefined) updateData.country = data.country;
  if (data.zipCode !== undefined) updateData.postalCode = data.zipCode;
  if (data.maritalStatus !== undefined) updateData.maritalStatus = data.maritalStatus;
  if (data.nationality !== undefined) updateData.nationality = data.nationality;
  if (data.occupation !== undefined) updateData.occupation = data.occupation;
  if (data.religion !== undefined) updateData.religion = data.religion;
  if (data.preferredLanguage !== undefined) updateData.preferredLanguage = data.preferredLanguage;
  if (data.referredBy !== undefined) updateData.referredBy = data.referredBy;
  if (data.notes !== undefined) updateData.notes = data.notes;
<<<<<<< HEAD
  if (data.abhaNumber !== undefined) updateData.abhaNumber = data.abhaNumber || null;
  if (data.idProofType !== undefined) updateData.idProofType = data.idProofType;
  if (data.idProofNumber !== undefined) updateData.idProofNumber = data.idProofNumber;
  else if (data.nationalId !== undefined) updateData.idProofNumber = data.nationalId;
=======
  if (data.abhaNumber !== undefined) updateData.abhaNumber = data.abhaNumber?.trim() ? formatAbha(data.abhaNumber) : null;
  if (data.nationalId !== undefined) updateData.idProofNumber = data.nationalId?.trim() ? normaliseIdNumber(data.nationalId) : null;
  if (data.idProofType !== undefined) updateData.idProofType = data.idProofType;
>>>>>>> origin/Admin-backend-branch
  if (data.isActive !== undefined) updateData.isActive = data.isActive;

  // ABHA is unique across the ERP. Say whose it is when that patient is in this
  // hospital, rather than letting the database answer "Duplicate value for
  // abha_number".
  if (updateData.abhaNumber && abhaDigits(updateData.abhaNumber) !== abhaDigits(existing.abhaNumber ?? '')) {
    const [holder] = await prisma.$queryRaw<IdentityMatchRow[]>`
      SELECT id, tenant_id, is_active, user_id, mrn, first_name, last_name, date_of_birth, gender, phone
      FROM patients
      WHERE id <> ${id}
        AND regexp_replace(coalesce(abha_number, ''), '[^0-9]', '', 'g') = ${abhaDigits(updateData.abhaNumber)}
      LIMIT 1
    `;
    if (holder) {
      throw AppError.conflict(
        holder.tenant_id === tenantId
          ? `ABHA number ${updateData.abhaNumber} is already on ${rowName(holder)}'s record (${holder.mrn}).`
          : 'This ABHA number is already linked to a different patient on TRMS. Check the number.',
        'ABHA_IN_USE',
        { field: 'abhaNumber' },
      );
    }
  }

  const patient = await prisma.patient.update({
    where: { id },
    data: updateData,
  });

  logger.info({ tenantId, patientId: id }, 'Patient updated');

  // Only what actually changed, ID numbers masked.
  const masked = new Set(['idProofNumber', 'abhaNumber']);
  const show = (key: string, value: unknown) =>
    masked.has(key) ? maskIdNumber(value as string | null) : value instanceof Date ? value.toISOString() : value ?? null;
  const oldValues: Record<string, unknown> = {};
  const newValues: Record<string, unknown> = {};
  for (const key of Object.keys(updateData)) {
    const before = show(key, (existing as Record<string, unknown>)[key]);
    const after = show(key, (patient as Record<string, unknown>)[key]);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      oldValues[key] = before;
      newValues[key] = after;
    }
  }
  if (Object.keys(newValues).length) {
    const who = `${fullName(patient)} (${patient.mrn})`;
    const what =
      newValues.isActive === false ? 'Patient deactivated'
      : newValues.isActive === true ? 'Patient reactivated'
      : 'Patient details updated';
    await writeAudit({
      tenantId,
      action: 'update',
      entityType: 'patient',
      entityId: id,
      description: `${what} — ${who}`,
      oldValues,
      newValues,
    });
  }
  return patient;
}

/** How many matches the quick search ranks, and how many it returns. */
const QUICK_SEARCH_WINDOW = 200;
const QUICK_SEARCH_RESULTS = 20;

/**
 * Quick search (gap 031): MRN, old MRN, phone and ABHA exactly; names with
 * spelling tolerance. Best match first, each with its photo, last visit and
 * what it matched on, so the desk can pick the right person.
 */
export async function search(tenantId: string, query: SearchPatientsQuery) {
  const searchTerm = query.search?.trim();
  if (!searchTerm) {
    return [];
  }

<<<<<<< HEAD
  const digits = searchTerm.replace(/\D/g, '');

  const rows = await prisma.$queryRaw<
    {
      id: string;
      mrn: string;
      firstName: string;
      lastName: string | null;
      dateOfBirth: Date | null;
      gender: string | null;
      phone: string | null;
      email: string | null;
      score: number;
    }[]
  >`
    SELECT
      id,
      mrn,
      first_name  AS "firstName",
      last_name   AS "lastName",
      date_of_birth AS "dateOfBirth",
      gender,
      phone,
      email,
      CASE
        WHEN mrn = ${searchTerm}         THEN 1.0
        WHEN abha_number = ${searchTerm} THEN 1.0
        WHEN ${digits} <> '' AND phone = ${digits} THEN 1.0
        ELSE GREATEST(
  similarity(first_name, ${searchTerm}),
  similarity(COALESCE(last_name, ''), ${searchTerm}),
  similarity(first_name || ' ' || COALESCE(last_name, ''), ${searchTerm})
)
      END AS score
    FROM patients
    WHERE tenant_id = ${tenantId}
      AND is_active = true
      AND (
        mrn = ${searchTerm}
        OR abha_number = ${searchTerm}
        OR (${digits} <> '' AND phone = ${digits})
        OR first_name % ${searchTerm}
        OR last_name % ${searchTerm}
        OR (first_name || ' ' || COALESCE(last_name, '')) % ${searchTerm}
      )
    ORDER BY score DESC
    LIMIT 20;
  `;

  return rows;
=======
  const extras = await buildPatientSearchOr(tenantId, searchTerm);
  const rows = await prisma.patient.findMany({
    where: { tenantId, isActive: true, OR: extras.or },
    select: {
      id: true,
      mrn: true,
      firstName: true,
      lastName: true,
      dateOfBirth: true,
      gender: true,
      phone: true,
      email: true,
      photoUrl: true,
      abhaNumber: true,
      abhaAddress: true,
    },
    take: QUICK_SEARCH_WINDOW,
    orderBy: { updatedAt: 'desc' },
  });

  const lastVisits = await lastVisitByPatient(tenantId, rows.map((r) => r.id));
  const ranked = rankMatches(
    searchTerm,
    rows.map((r) => ({ ...r, ...rankFields(r.id, extras), lastVisitAt: lastVisits.get(r.id) ?? null })),
    literalIds(rows.map((r) => r.id), extras),
  );

  return ranked.slice(0, QUICK_SEARCH_RESULTS).map((r) => ({
    id: r.id,
    mrn: r.mrn,
    firstName: r.firstName,
    lastName: r.lastName,
    dateOfBirth: r.dateOfBirth,
    gender: r.gender,
    phone: r.phone,
    email: r.email,
    photoUrl: r.photoUrl,
    lastVisitAt: r.lastVisitAt,
    ...matchFields(r),
  }));
>>>>>>> origin/Admin-backend-branch
}

/**
 * GLOBAL patient lookup — across EVERY hospital on the ERP (NOT tenant-scoped).
 * A patient is one person: they can walk into any hospital and we just mint a
 * new per-hospital MRN, never re-register their identity. Front desk calls this
 * by phone (+ ABHA) BEFORE registering; if the person already exists anywhere,
 * their demographics are pre-filled and the new record links to the same
 * account holder (`userId`). Returns identity/demographic fields only — no
 * clinical data — plus the hospitals where they're already registered.
 */
export async function globalLookup(params: { phone?: string; abha?: string }) {
  const phone = params.phone?.trim();
  const abha = params.abha?.trim();
  if (!phone && !abha) return { found: false, patient: null, hospitals: [], count: 0 };

  const or: any[] = [];
  if (phone) {
    // Match on the LAST 10 DIGITS so +91XXXXXXXXXX and XXXXXXXXXX are the same
    // number — on the patient's own phone OR the linked account-holder's phone.
    const last10 = phoneLast10(phone);
    if (last10.length >= 7) {
      const idRows = await prisma.$queryRaw<{ id: string }[]>`
        SELECT p.id FROM patients p
        LEFT JOIN users u ON u.id = p.user_id
        WHERE p.is_active = true
          AND (
            right(regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
            OR right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
          )
        ORDER BY p.created_at
        LIMIT 200
      `;
      const ids = idRows.map((r) => r.id);
      if (ids.length) or.push({ id: { in: ids } });
    }
  }
  if (abha) or.push({ abhaNumber: abha });
  if (!or.length) return { found: false, patient: null, hospitals: [], count: 0 };

  const rows = await prisma.patient.findMany({
    where: { isActive: true, OR: or },
    orderBy: { updatedAt: 'desc' },
    take: 50,
    select: {
      id: true, tenantId: true, userId: true, isSelf: true, relationship: true,
      firstName: true, lastName: true, dateOfBirth: true, gender: true, bloodGroup: true,
      phone: true, email: true, addressLine1: true, city: true, state: true, country: true,
      postalCode: true, maritalStatus: true, nationality: true, occupation: true,
      abhaNumber: true, abhaAddress: true, idProofNumber: true,
      tenant: { select: { id: true, name: true } },
    },
  });
  if (!rows.length) return { found: false, patient: null, hospitals: [], count: 0 };

  // A phone number belongs to a HOUSEHOLD, not a person — a parent's number
  // carries their children too. Returning one representative handed the caller
  // whoever happened to be the account holder, so a form pre-filling from it
  // would quietly replace the identity of the person actually being registered.
  const personOf = (r: (typeof rows)[number]) => {
    if (r.abhaNumber) return `a:${r.abhaNumber}`;
    const who = `${(r.firstName ?? '').trim().toLowerCase()}|${(r.lastName ?? '').trim().toLowerCase()}|${r.dateOfBirth ? r.dateOfBirth.toISOString().slice(0, 10) : ''
      }`;
    const anchor = r.userId ? `u:${r.userId}` : r.phone ? `p:${phoneLast10(r.phone)}` : `id:${r.id}`;
    return `${anchor}|${who}`;
  };

  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = personOf(r);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }

  const identity = (group: typeof rows) => {
    const lead = group.find((r) => r.isSelf) ?? group[0];
    return {
      userId: lead.userId,
      relationship: lead.relationship,
      isSelf: lead.isSelf,
      firstName: lead.firstName,
      lastName: lead.lastName,
      dateOfBirth: lead.dateOfBirth,
      gender: lead.gender,
      bloodGroup: lead.bloodGroup,
      phone: lead.phone,
      email: lead.email,
      address: lead.addressLine1,
      city: lead.city,
      state: lead.state,
      country: lead.country,
      zipCode: lead.postalCode,
      maritalStatus: lead.maritalStatus,
      nationality: lead.nationality,
      occupation: lead.occupation,
      abhaNumber: lead.abhaNumber,
      abhaAddress: lead.abhaAddress,
      nationalId: lead.idProofNumber,
      hospitals: Array.from(
        new Map(group.map((r) => [r.tenantId, r.tenant?.name ?? 'Hospital'])).entries(),
      ).map(([id, name]) => ({ tenantId: id, name })),
    };
  };

  const people = Array.from(groups.values()).map(identity);
  const rep = rows.find((r) => r.isSelf) ?? rows[0];
  const hospitals = Array.from(
    new Map(rows.map((r) => [r.tenantId, r.tenant?.name ?? 'Hospital'])).entries(),
  ).map(([id, name]) => ({ tenantId: id, name }));

  return {
    found: true,
    userId: rep.userId,
    // Only when the number identifies ONE person. With a household on the line
    // there is no right answer, and a single "representative" is what let a
    // registration form overwrite the child being registered with the parent.
    // Callers with more than one should ask which of `people` is being seen.
    patient: people.length === 1 ? people[0] : null,
    people,
    hospitals,
    count: rows.length,
  };
}

/**
 * GLOBAL patient search for the pickers (new appointment / admit / etc.). A
 * patient is one person across the whole ERP, so this searches EVERY hospital by
 * name / phone(last-10) / MRN / ABHA, then dedupes to one row PER PERSON. Each
 * result says whether the person already has a record IN THE CALLER'S hospital
 * (`localPatientId`), or exists only elsewhere (`isLocal:false`) — in which case
 * the picker provisions a local MRN on selection. No re-registration.
 */
export async function globalPatientSearch(tenantId: string, rawSearch: string) {
  const q = rawSearch?.trim();
  if (!q || q.length < 2) return [];

  const or: any[] = [
    { firstName: { contains: q, mode: 'insensitive' } },
    { lastName: { contains: q, mode: 'insensitive' } },
    { mrn: { contains: q, mode: 'insensitive' } },
    { abhaNumber: { contains: q } },
  ];
  const parts = q.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    or.push({
      AND: [
        { firstName: { contains: parts[0], mode: 'insensitive' } },
        { lastName: { contains: parts.slice(1).join(' '), mode: 'insensitive' } },
      ],
    });
  }
  const digits = q.replace(/\D/g, '');
  if (digits.length >= 7) {
    const last10 = digits.slice(-10);
    const idRows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM patients p LEFT JOIN users u ON u.id = p.user_id
      WHERE p.is_active = true AND (
        right(regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
        OR right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
      ) LIMIT 200`;
    if (idRows.length) or.push({ id: { in: idRows.map((r) => r.id) } });
  }

  // Gap 031. An ABHA number is one person's anywhere, so it is matched in
  // every hospital, in any format. Spelling tolerance and old MRNs stay inside
  // this hospital: a name that merely sounds alike is not a reason to show
  // another hospital's patient.
  const [abhaIds, aliases, similar] = await Promise.all([
    abhaPatientIds(null, q),
    oldMrnTargets(tenantId, q),
    similarNamePatientIds(tenantId, q),
  ]);
  const extraIds = [...new Set([...abhaIds, ...aliases.keys(), ...similar.keys()])];
  if (extraIds.length) or.push({ id: { in: extraIds } });

  const found = await prisma.patient.findMany({
    where: { isActive: true, OR: or },
    orderBy: { updatedAt: 'desc' },
    take: 80,
    select: {
      id: true, tenantId: true, userId: true, mrn: true, firstName: true, lastName: true,
      dateOfBirth: true, gender: true, phone: true, abhaNumber: true, abhaAddress: true, photoUrl: true,
      tenant: { select: { name: true } },
    },
  });

  // Best match first; this hospital's own record ahead of another's.
  const match = new Map<string, MatchResult>();
  for (const r of found) {
    const oldMrn = aliases.get(r.id);
    const strict = !similar.has(r.id) && !aliases.has(r.id);
    const m = scoreMatch(
      q,
      { ...r, oldMrns: oldMrn ? [oldMrn] : [], nameSimilarity: similar.get(r.id) },
      strict,
    );
    if (m) match.set(r.id, m);
  }
  const rows = found
    .filter((r) => match.has(r.id))
    .map((r, order) => ({ r, order, m: match.get(r.id)! }))
    .sort(
      (a, b) =>
        a.m.tier - b.m.tier ||
        b.m.score - a.m.score ||
        Number(b.r.tenantId === tenantId) - Number(a.r.tenantId === tenantId) ||
        a.order - b.order,
    )
    .map((x) => x.r);

  // One entry per PERSON.
  //
  // Keying on the account holder first folded a whole family into a single
  // result — a parent and child on one login came back as one row, so the desk
  // searching the family surname could only ever see one of them, and the
  // local record offered alongside could belong to the other.
  //
  // ABHA is a person's own number, so it stands alone. Otherwise it is the name
  // and date of birth the rest of the ERP identifies people by, anchored to the
  // account or number that brought the row back, so two households who happen
  // to share a name stay apart.
  const personKey = (r: (typeof rows)[number]) => {
    if (r.abhaNumber) return `a:${r.abhaNumber}`;
    const who = `${(r.firstName ?? '').trim().toLowerCase()}|${(r.lastName ?? '').trim().toLowerCase()}|${r.dateOfBirth ? r.dateOfBirth.toISOString().slice(0, 10) : ''
      }`;
    const anchor = r.userId ? `u:${r.userId}` : r.phone ? `p:${phoneLast10(r.phone)}` : `id:${r.id}`;
    return `${anchor}|${who}`;
  };

  // Gap 332: keep the local row itself, not just its id — the picker printed
  // `mrn: <uuid>` because this map's id was returned as the MRN. Rows arrive
  // most-recently-updated first; keep the first local row per person so the
  // record the desk has been using is the one it gets (and whose visit history
  // drives the "First visit" badge).
  const localByPerson = new Map<string, { id: string; mrn: string }>();
  // `found` is still in most-recently-updated order; `rows` is in match order.
  for (const r of found) {
    if (r.tenantId !== tenantId || !match.has(r.id)) continue;
    const k = personKey(r);
    if (!localByPerson.has(k)) localByPerson.set(k, { id: r.id, mrn: r.mrn });
  }

  const seen = new Set<string>();
  const out: any[] = [];
  for (const r of rows) {
    const k = personKey(r);
    if (seen.has(k)) continue;
    seen.add(k);
    const local = localByPerson.get(k) ?? null;
    const localId = local?.id ?? null;
    out.push({
      sourcePatientId: r.id,
      localPatientId: localId,
      isLocal: !!localId,
      firstName: r.firstName,
      lastName: r.lastName,
      dateOfBirth: r.dateOfBirth,
      gender: r.gender,
      phone: r.phone,
      mrn: local ? local.mrn : r.mrn,
      hospital: r.tenant?.name ?? 'Hospital',
      photoUrl: r.photoUrl,
      ...matchFields(match.get(r.id)!),
    });
    if (out.length >= 25) break;
  }

  // When each was last seen here — only this hospital's visits, and only for
  // patients registered here.
  const lastVisits = await lastVisitByPatient(
    tenantId,
    out.map((o) => o.localPatientId).filter((id): id is string => !!id),
  );
  for (const o of out) o.lastVisitAt = o.localPatientId ? (lastVisits.get(o.localPatientId) ?? null) : null;
  return out;
}

/**
 * Provision a LOCAL patient record (new MRN in the caller's hospital) for a
 * person who exists elsewhere on the ERP — copying their identity and linking to
 * the same account holder. Idempotent: if they already have a local record, it's
 * returned instead of creating a duplicate. This is what the appointment/admit
 * pickers call when the desk selects a cross-hospital patient.
 */
export async function provisionLocalPatient(tenantId: string, sourcePatientId: string) {
  const src = await prisma.patient.findUnique({
    where: { id: sourcePatientId },
    select: {
      id: true, tenantId: true, userId: true, firstName: true, lastName: true,
      dateOfBirth: true, gender: true, bloodGroup: true, phone: true, email: true,
      addressLine1: true, city: true, state: true, country: true, postalCode: true,
      maritalStatus: true, nationality: true, occupation: true,
      abhaNumber: true, idProofType: true, idProofNumber: true,
    },
  });
  if (!src) throw AppError.notFound('Source patient not found');

  // Already registered here? Only the SAME PERSON counts.
  //
  // An account holder's login and phone number belong to their whole family,
  // so matching on those alone returned whichever relative happened to be
  // registered here first: selecting a child in the cross-hospital picker gave
  // back the parent's record, and every appointment, prescription and bill
  // raised afterwards was filed against the wrong person.
  const orExisting: any[] = [];
  if (src.userId) orExisting.push({ userId: src.userId });
  if (src.abhaNumber) orExisting.push({ abhaNumber: src.abhaNumber });
  if (src.phone) {
    const last10 = phoneLast10(src.phone);
    if (last10.length >= 7) {
      const idRows = await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM patients WHERE tenant_id = ${tenantId} AND is_active = true
          AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
        ORDER BY created_at
        LIMIT 200`;
      if (idRows.length) orExisting.push({ id: { in: idRows.map((r) => r.id) } });
    }
  }
  if (orExisting.length) {
    const localRows = await prisma.patient.findMany({
      where: { tenantId, isActive: true, OR: orExisting },
      orderBy: { createdAt: 'asc' },
    });
    // ABHA is the person's own number, so it identifies them outright. Failing
    // that it takes the name and date of birth the rest of the ERP agrees on.
    const existing =
      (src.abhaNumber ? localRows.find((p) => p.abhaNumber === src.abhaNumber) : undefined) ??
      localRows.find((p) => isSameNamedPerson(p, src));
    if (existing) return existing;
  }

  // Otherwise create a fresh local record (new MRN), linked to the same account
  // holder (userId carries over → shared identity), no re-entry needed.
  return create(tenantId, {
    userId: src.userId ?? undefined,
    firstName: src.firstName,
    lastName: src.lastName ?? undefined,
    dateOfBirth: src.dateOfBirth ? src.dateOfBirth.toISOString() : undefined,
    gender: (src.gender as string) ?? undefined,
    bloodGroup: src.bloodGroup ?? undefined,
    phone: src.phone ?? undefined,
    email: src.email ?? undefined,
    address: src.addressLine1 ?? undefined,
    city: src.city ?? undefined,
    state: src.state ?? undefined,
    country: src.country ?? undefined,
    zipCode: src.postalCode ?? undefined,
    maritalStatus: src.maritalStatus ?? undefined,
    nationality: src.nationality ?? undefined,
    occupation: src.occupation ?? undefined,
    abhaNumber: src.abhaNumber ?? undefined,
    idProofType: (src.idProofType as IdProofType | null) ?? undefined,
    nationalId: src.idProofNumber ?? undefined,
    // This path did its own dedup above; keep its behaviour unchanged.
    allowDuplicate: true,
  } as CreatePatientInput, { provisioning: true });
}

/**
 * UNIFIED cross-hospital patient history. A patient is one person across the
 * whole ERP; this aggregates their records from EVERY hospital they've visited
 * (same person = linked by account-holder userId / phone-last10 / ABHA) into one
 * read-only timeline, each row tagged with the hospital it came from. This is a
 * deliberate cross-tenant READ (writes stay tenant-scoped). The caller must hold
 * the patient in their own tenant + patients:read to reach it.
 */
export async function getGlobalPatientHistory(tenantId: string, patientId: string) {
  const base = await prisma.patient.findFirst({
    where: { id: patientId, tenantId },
    select: {
      id: true, userId: true, phone: true, abhaNumber: true,
      firstName: true, lastName: true, dateOfBirth: true, gender: true,
    },
  });
  if (!base) throw AppError.notFound('Patient not found');

  // Resolve every linked Patient row across ALL hospitals (the same human).
  const orConds: any[] = [];
  if (base.userId) orConds.push({ userId: base.userId });
  if (base.abhaNumber) orConds.push({ abhaNumber: base.abhaNumber });
  if (base.phone) {
    const last10 = phoneLast10(base.phone);
    if (last10.length >= 7) {
      const rows = await prisma.$queryRaw<{ id: string }[]>`
        SELECT p.id FROM patients p LEFT JOIN users u ON u.id = p.user_id
        WHERE p.is_active = true AND (
          right(regexp_replace(coalesce(p.phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
          OR right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
        ) LIMIT 200`;
      const ids = rows.map((r) => r.id);
      if (ids.length) orConds.push({ id: { in: ids } });
    }
  }
  const candidates = await prisma.patient.findMany({
    where: orConds.length ? { OR: [{ id: patientId }, ...orConds] } : { id: patientId },
    select: {
      id: true, tenantId: true, mrn: true, tenant: { select: { name: true } },
      firstName: true, lastName: true, dateOfBirth: true, abhaNumber: true,
    },
  });
  // An account holder's login and phone number cover their whole family, so
  // those only nominate candidates — this timeline is ONE person's. Pulling a
  // relative's visits, prescriptions, results and bills into it reads as the
  // patient's own history, which is a clinical hazard, not a display quirk.
  const linked = candidates.filter(
    (l) =>
      l.id === patientId ||
      (!!base.abhaNumber && l.abhaNumber === base.abhaNumber) ||
      isSameNamedPerson(l, base),
  );
  const idList = linked.map((l) => l.id);
  const byId = new Map(linked.map((l) => [l.id, l]));
  const hosp = (pid: string) => byId.get(pid)?.tenant?.name ?? 'Hospital';
  const docName = (d: any) =>
    d?.user ? `Dr. ${d.user.firstName ?? ''} ${d.user.lastName ?? ''}`.trim() : null;

  const [visits, admissions, prescriptions, labOrders, imaging, bills] = await Promise.all([
    prisma.visit.findMany({
      where: { patientId: { in: idList } },
      include: { doctor: { include: { user: { select: { firstName: true, lastName: true } } } } },
      orderBy: { visitDate: 'desc' }, take: 40,
    }),
    prisma.admission.findMany({
      where: { patientId: { in: idList } },
      include: {
        ward: { select: { name: true } }, bed: { select: { bedNumber: true } },
        doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
      },
      orderBy: { admissionDate: 'desc' }, take: 40,
    }),
    prisma.prescription.findMany({
      where: { patientId: { in: idList } },
      include: {
        doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
        _count: { select: { prescriptionItems: true } },
      },
      orderBy: { createdAt: 'desc' }, take: 40,
    }),
    prisma.labOrder.findMany({
      where: { patientId: { in: idList } },
      include: { labOrderItems: { include: { test: { select: { testName: true } } } } },
      orderBy: { createdAt: 'desc' }, take: 40,
    }),
    prisma.imagingRequest.findMany({
      where: { patientId: { in: idList } },
      orderBy: { createdAt: 'desc' }, take: 40,
    }),
    prisma.bill.findMany({
      where: { patientId: { in: idList }, status: { not: 'cancelled' } },
      orderBy: { createdAt: 'desc' }, take: 60,
    }),
  ]);

  return {
    person: {
      firstName: base.firstName, lastName: base.lastName,
      dateOfBirth: base.dateOfBirth, gender: base.gender,
    },
    hospitals: linked.map((l) => ({
      tenantId: l.tenantId, name: l.tenant?.name ?? 'Hospital', mrn: l.mrn,
      isCurrent: l.tenantId === tenantId,
    })),
    visits: visits.map((v) => ({
      hospital: hosp(v.patientId), date: v.visitDate, type: v.visitType,
      status: v.status, chiefComplaint: v.chiefComplaint, doctor: docName((v as any).doctor),
    })),
    admissions: admissions.map((a) => ({
      hospital: hosp(a.patientId), admittedAt: a.admissionDate, dischargedAt: a.dischargeDate,
      status: a.status, ward: (a as any).ward?.name ?? null, bed: (a as any).bed?.bedNumber ?? null,
      doctor: docName((a as any).doctor),
    })),
    prescriptions: prescriptions.map((p) => ({
      hospital: hosp(p.patientId), date: p.createdAt, status: p.status,
      doctor: docName((p as any).doctor), items: (p as any)._count?.prescriptionItems ?? 0,
    })),
    labOrders: labOrders.map((o) => ({
      hospital: hosp(o.patientId), date: o.createdAt, status: o.status,
      tests: (o as any).labOrderItems.map((i: any) => i.test?.testName).filter(Boolean),
    })),
    imaging: imaging.map((r) => ({
      hospital: hosp(r.patientId), date: r.createdAt,
      modality: (r as any).imagingType, bodyPart: (r as any).bodyPart, status: r.status,
    })),
    bills: bills.map((b) => ({
      hospital: hosp(b.patientId), billNumber: b.billNumber, date: (b as any).billDate ?? b.createdAt,
      status: b.status, total: Number(b.totalAmount), paid: Number(b.amountPaid), balance: Number(b.balanceDue),
    })),
  };
}

/**
 * Add an emergency contact to a patient.
 */
export async function addEmergencyContact(patientId: string, data: AddEmergencyContactInput) {
  // Verify patient exists
  const patient = await prisma.patient.findUnique({ where: { id: patientId } });
  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  // If this is primary, unset existing primary contacts
  if (data.isPrimary) {
    await prisma.patientEmergencyContact.updateMany({
      where: { patientId, isPrimary: true },
      data: { isPrimary: false },
    });
  }

  const contact = await prisma.patientEmergencyContact.create({
    data: {
      patientId,
      name: data.name,
      relationship: data.relationship,
      phone: data.phone,
      email: data.email || undefined,
      isPrimary: data.isPrimary ?? false,
    },
  });

  logger.info({ patientId, contactId: contact.id }, 'Emergency contact added');
  return contact;
}

/**
 * Add an allergy record to a patient.
 */
export async function addAllergy(patientId: string, data: AddAllergyInput) {
  const patient = await prisma.patient.findUnique({ where: { id: patientId } });
  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  // Check for duplicate allergen
  const existing = await prisma.patientAllergy.findFirst({
    where: {
      patientId,
      allergen: { equals: data.allergen, mode: 'insensitive' },
    },
  });

  if (existing) {
    throw AppError.conflict('This allergy is already recorded for the patient');
  }

  const allergy = await prisma.patientAllergy.create({
    data: {
      patientId,
      allergen: data.allergen,
      allergyType: data.type as any,
      severity: data.severity as any,
      reaction: data.reaction,
    },
  });

  logger.info({ patientId, allergyId: allergy.id }, 'Allergy added');
  return allergy;
}

/**
 * Add family history to a patient.
 */
export async function addFamilyHistory(patientId: string, data: AddFamilyHistoryInput) {
  const patient = await prisma.patient.findUnique({ where: { id: patientId } });
  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  const history = await prisma.patientFamilyHistory.create({
    data: {
      patientId,
      conditionName: data.condition,
      relationSide: 'maternal' as any,
      relationship: data.relationship,
      notes: data.notes,
    },
  });

  logger.info({ patientId, historyId: history.id }, 'Family history added');
  return history;
}

/**
 * Add a document to a patient record.
 */
export async function addDocument(patientId: string, data: AddDocumentInput) {
  const patient = await prisma.patient.findUnique({ where: { id: patientId } });
  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  const document = await prisma.patientDocument.create({
    data: {
      patientId,
      documentType: mapDocumentType(data.type) as any,
      title: data.title,
      fileUrl: data.fileUrl,
      mimeType: data.mimeType,
      uploadedBy: data.uploadedBy,
    },
  });

  logger.info({ patientId, documentId: document.id }, 'Document added');
  return document;
}

/**
 * Every document on file for this PERSON — what the patient uploaded from the
 * portal ("My Documents") plus anything staff attached to the record.
 *
 * There was no read side at all: `POST /patients/:id/documents` existed and the
 * portal wrote rows happily, but nothing could list them, so a patient's
 * uploaded referral letter or outside scan was invisible to the clinician it
 * was uploaded for.
 *
 * Person-scoped, not patient-row-scoped. One human has a separate Patient row
 * per hospital, and a document they uploaded once belongs to them, not to the
 * row it happened to land on.
 */
export async function getDocuments(tenantId: string, patientId: string) {
  const patient = await prisma.patient.findFirst({
    where: { id: patientId, tenantId },
    select: { id: true },
  });
  if (!patient) throw AppError.notFound('Patient not found');

  const personIds = await resolvePersonPatientIds(patientId);

  const [documents, personRows] = await Promise.all([
    prisma.patientDocument.findMany({
      where: { patientId: { in: personIds } },
      orderBy: { createdAt: 'desc' },
      include: {
        uploader: { select: { id: true, firstName: true, lastName: true } },
        patient: { select: { id: true, tenantId: true, tenant: { select: { name: true } } } },
      },
    }),
    prisma.patient.findMany({
      where: { id: { in: personIds } },
      select: { userId: true },
    }),
  ]);

  // The portal writes uploadedBy = the patient's own user id, staff uploads
  // write a staff user id. A clinician reads an outside document the patient
  // brought differently from one the hospital produced, so flag which is which.
  const patientUserIds = new Set(
    personRows.map((p) => p.userId).filter((id): id is string => !!id),
  );

  return documents.map((d) => ({
    id: d.id,
    documentType: d.documentType,
    title: d.title,
    fileUrl: d.fileUrl,
    mimeType: d.mimeType,
    fileSizeBytes: d.fileSizeBytes,
    notes: d.notes,
    isVerified: d.isVerified,
    createdAt: d.createdAt,
    uploader: d.uploader ? `${d.uploader.firstName} ${d.uploader.lastName ?? ''}`.trim() : null,
    uploadedByPatient: !!d.uploadedBy && patientUserIds.has(d.uploadedBy),
    /** Which hospital's record it was filed against — null when it's this one. */
    sourceHospital: d.patient.tenantId === tenantId ? null : (d.patient.tenant?.name ?? null),
  }));
}

/**
 * Get visit history for a patient.
 */
export async function getVisitHistory(tenantId: string, patientId: string) {
  const patient = await prisma.patient.findFirst({
    where: { id: patientId, tenantId },
  });

  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  const visits = await prisma.visit.findMany({
    where: { patientId, tenantId },
    include: {
      doctor: {
        include: {
          user: {
            select: {
              firstName: true,
              lastName: true,
            },
          },
          department: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  return visits;
}
