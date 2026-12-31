import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { phoneLast10 } from '../../shared/account-holder';
import { isFutureISTDate } from '../../shared/date.utils';
import { ID_PROOF_TYPES, abhaProblem, idNumberProblem, normaliseIdNumber, type IdProofType } from '../../shared/identity-documents';
import { checkOtp, consumeOtp } from '../../shared/one-time-code';
import { phoneE164, phoneSubject } from '../../shared/phone-identity';
import { issueAndDeliverOtp } from '../../services/otp-delivery/dispatch';
import * as patients from '../patients/patients.service';
import {
  DEFAULT_CONSENT_TEXT,
  SELF_REG_FIELDS,
  withDefaults,
  type FieldSettings,
  type SelfRegFieldKey,
} from './self-registration.fields';

// ---------------------------------------------------------------------------
// Item 025: patients register themselves from the hospital's QR code.
//
//   - The Hospital Admin or MRD sets the form: which fields show, which are
//     required, and the consent text. The form is off until they switch it on.
//   - The public form asks for a code sent to the phone. Nobody is created
//     until that code checks out, and a number already on file here is turned
//     away (to the front desk), never given a second record.
//   - Required fields are enforced here, not only in the browser.
//   - The answer is the new UHID (MRN). There is no booking from this form.
// ---------------------------------------------------------------------------

export const FORM_EDITOR_ROLES = ['super_admin', 'admin', 'hospital_manager', 'mrd_staff'] as const;

const PURPOSE = 'patient-self-register' as const;

export interface FormInput {
  enabled: boolean;
  fields: Partial<FieldSettings>;
  consentText: string;
}

export interface RegisterInput {
  phone: string;
  otp: string;
  firstName: string;
  lastName: string;
  gender: 'male' | 'female' | 'other' | 'prefer_not_to_say';
  dateOfBirth?: string;
  email?: string;
  address?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  bloodGroup?: string;
  idProofType?: string;
  idProofNumber?: string;
  abhaNumber?: string;
  consent?: boolean;
  insuranceCompany?: string;
  insurancePolicyNumber?: string;
}

const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function formView(row: { enabled: boolean; fields: Prisma.JsonValue; consentText: string; updatedAt?: Date | null } | null) {
  return {
    enabled: row?.enabled ?? false,
    fields: withDefaults(row?.fields),
    consentText: row?.consentText?.trim() ? row.consentText : DEFAULT_CONSENT_TEXT,
    updatedAt: row?.updatedAt ?? null,
  };
}

// ── The Hospital Admin / MRD ────────────────────────────────────────────────

export async function getForm(tenantId: string) {
  const [tenant, row] = await Promise.all([
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, slug: true } }),
    prisma.selfRegistrationForm.findUnique({ where: { tenantId } }),
  ]);
  if (!tenant) throw AppError.notFound('Hospital not found');
  const updatedBy = row?.updatedBy
    ? await prisma.user.findUnique({ where: { id: row.updatedBy }, select: { firstName: true, lastName: true } })
    : null;
  return {
    ...formView(row),
    hospitalName: tenant.name,
    slug: tenant.slug,
    updatedByName: updatedBy ? [updatedBy.firstName, updatedBy.lastName].filter(Boolean).join(' ') : null,
    fieldList: SELF_REG_FIELDS,
  };
}

export async function saveForm(tenantId: string, userId: string, input: FormInput) {
  const before = await prisma.selfRegistrationForm.findUnique({ where: { tenantId } });
  const fields = withDefaults({ ...withDefaults(before?.fields), ...input.fields });
  const consentText = input.consentText.trim();
  if (fields.consent !== 'hidden' && !consentText) {
    throw AppError.badRequest('Write the consent text, or hide the consent tick box');
  }
  const data = { enabled: input.enabled, fields, consentText, updatedBy: userId };
  await prisma.selfRegistrationForm.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });

  const old = formView(before);
  await writeAudit({
    tenantId,
    userId,
    action: before ? 'update' : 'create',
    entityType: 'self_registration_form',
    entityId: tenantId,
    description: `Self-registration form ${input.enabled ? 'switched on' : 'switched off'} and saved`,
    oldValues: before ? { enabled: old.enabled, fields: old.fields, consentText: old.consentText } : null,
    newValues: { enabled: data.enabled, fields, consentText },
  });
  return getForm(tenantId);
}

// ── The public form ─────────────────────────────────────────────────────────

const closed = () =>
  new AppError('This hospital is not taking registrations online. Please register at the front desk.', 404, 'SELF_REGISTRATION_CLOSED');

async function openHospital(slug: string) {
  const tenant = await prisma.tenant.findUnique({
    where: { slug },
    select: { id: true, name: true, slug: true, logoUrl: true, isActive: true },
  });
  if (!tenant || !tenant.isActive || tenant.slug === '__platform__') throw closed();
  const row = await prisma.selfRegistrationForm.findUnique({ where: { tenantId: tenant.id } });
  if (!row?.enabled) throw closed();
  return { tenant, form: formView(row) };
}

export async function publicForm(slug: string) {
  const { tenant, form } = await openHospital(slug);
  // Only what the form needs: no ids, no staff, nothing about patients.
  return {
    hospitalName: tenant.name,
    logoUrl: tenant.logoUrl,
    fields: form.fields,
    consentText: form.consentText,
    fieldList: SELF_REG_FIELDS.filter((f) => form.fields[f.key] !== 'hidden'),
    idProofTypes: ID_PROOF_TYPES,
  };
}

function validPhone(raw: string) {
  const phone = phoneE164(raw);
  if (!phone) throw AppError.badRequest('Enter a valid mobile number', 'INVALID_PHONE');
  return phone;
}

/** The code is per hospital: one sent for this hospital's form cannot register anywhere else. */
const codeSubject = (tenantId: string, phone: string) => `${tenantId}:${phoneSubject(phone)}`;

export async function requestCode(slug: string, rawPhone: string) {
  const { tenant } = await openHospital(slug);
  const phone = validPhone(rawPhone);
  const receipt = await issueAndDeliverOtp({
    purpose: PURPOSE,
    subject: codeSubject(tenant.id, phone),
    binding: phone,
    limitSubject: phoneSubject(phone),
    phone,
    email: null,
  });
  logger.info({ tenantId: tenant.id, channel: receipt.channel }, 'Self-registration code sent');
  return receipt;
}

/** Every required field filled, every hidden one ignored, every given one well formed. */
export function checkAnswers(fields: FieldSettings, input: RegisterInput): Record<string, string> {
  const errors: Record<string, string> = {};
  const need = (key: SelfRegFieldKey) => fields[key] === 'required';
  const shown = (key: SelfRegFieldKey) => fields[key] !== 'hidden';

  if (blank(input.firstName)) errors.firstName = 'Enter your first name';
  if (blank(input.lastName)) errors.lastName = 'Enter your last name';
  if (blank(input.gender)) errors.gender = 'Choose your gender';

  if (need('dateOfBirth') && blank(input.dateOfBirth)) errors.dateOfBirth = 'Enter your date of birth';
  if (shown('dateOfBirth') && !blank(input.dateOfBirth)) {
    if (Number.isNaN(Date.parse(input.dateOfBirth!))) errors.dateOfBirth = 'Enter a valid date of birth';
    else if (isFutureISTDate(input.dateOfBirth!)) errors.dateOfBirth = 'Date of birth cannot be in the future';
  }
  if (need('email') && blank(input.email)) errors.email = 'Enter your email';
  if (shown('email') && !blank(input.email) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email!.trim())) {
    errors.email = 'Enter a valid email';
  }
  if (need('address') && (blank(input.address) || blank(input.city))) errors.address = 'Enter your address and city';
  if (need('bloodGroup') && blank(input.bloodGroup)) errors.bloodGroup = 'Choose your blood group';

  if (need('idProof') && (blank(input.idProofType) || blank(input.idProofNumber))) {
    errors.idProof = 'Choose your ID proof and enter its number';
  } else if (shown('idProof') && !blank(input.idProofType)) {
    if (!(ID_PROOF_TYPES as readonly string[]).includes(input.idProofType!)) errors.idProof = 'Choose a valid ID proof';
    else {
      const problem = idNumberProblem(input.idProofType as IdProofType, normaliseIdNumber(input.idProofNumber ?? ''));
      if (problem) errors.idProof = problem;
    }
  }
  if (need('abhaNumber') && blank(input.abhaNumber)) errors.abhaNumber = 'Enter your ABHA number';
  if (shown('abhaNumber') && !blank(input.abhaNumber)) {
    const problem = abhaProblem(input.abhaNumber!);
    if (problem) errors.abhaNumber = problem;
  }
  if (need('consent') && input.consent !== true) errors.consent = 'Tick the box to give your consent';
  if (need('insurance') && (blank(input.insuranceCompany) || blank(input.insurancePolicyNumber))) {
    errors.insurance = 'Enter your insurance company and policy number';
  }
  return errors;
}

const alreadyHere = () =>
  AppError.conflict(
    'This mobile number is already registered at this hospital. Please ask at the front desk, or sign in to the patient app with this number.',
    'ALREADY_REGISTERED',
  );

export async function register(slug: string, input: RegisterInput) {
  const { tenant, form } = await openHospital(slug);
  const fields = form.fields;

  const errors = checkAnswers(fields, input);
  if (Object.keys(errors).length > 0) {
    throw new AppError('Some details are missing or wrong', 400, 'VALIDATION_ERROR', { fields: errors });
  }

  const phone = validPhone(input.phone);
  const subject = codeSubject(tenant.id, phone);
  // Wrong, expired or used-up code: stop here, before anything is looked up or written.
  const challenge = await checkOtp({ purpose: PURPOSE, subject, binding: phone, code: input.otp });

  const last10 = phoneLast10(phone);
  const onFile = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM patients
    WHERE tenant_id = ${tenant.id}
      AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${last10}
    LIMIT 1
  `;
  await consumeOtp(challenge);
  if (onFile.length > 0) throw alreadyHere();

  const shown = (key: SelfRegFieldKey) => fields[key] !== 'hidden';
  const val = (key: SelfRegFieldKey, v: string | undefined) => (shown(key) && !blank(v) ? v!.trim() : undefined);
  const insuranceCompany = val('insurance', input.insuranceCompany);
  const policyNumber = val('insurance', input.insurancePolicyNumber);
  // The public form cannot pick from the hospital's insurer list, so the card
  // is kept as a note for the desk to check and add as a policy.
  const insuranceNote =
    insuranceCompany || policyNumber
      ? `Self-registration: insurance given as "${insuranceCompany ?? 'not said'}", policy ${policyNumber ?? 'not given'}. Check the card at the desk.`
      : undefined;

  let created;
  try {
    created = await patients.create(tenant.id, {
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      gender: input.gender,
      phone,
      dateOfBirth: val('dateOfBirth', input.dateOfBirth),
      email: val('email', input.email),
      address: val('address', input.address),
      city: val('address', input.city),
      state: val('address', input.state),
      zipCode: val('address', input.zipCode),
      bloodGroup: val('bloodGroup', input.bloodGroup) as never,
      idProofType: val('idProof', input.idProofNumber) ? (input.idProofType as never) : undefined,
      idProofNumber: val('idProof', input.idProofNumber),
      abhaNumber: val('abhaNumber', input.abhaNumber),
      notes: insuranceNote,
    } as Parameters<typeof patients.create>[1]);
  } catch (err) {
    // The same person by name and date of birth, ABHA or ID number.
    if ((err as AppError).code === 'DUPLICATE_PATIENT') throw alreadyHere();
    throw err;
  }

  const patientId = (created as { id: string }).id;
  const row = await prisma.patient.update({
    where: { id: patientId },
    data: { registrationSource: 'self_signup' },
    select: { id: true, mrn: true, firstName: true, lastName: true, userId: true },
  });

  if (shown('consent') && input.consent === true) {
    await prisma.patientConsent.create({
      data: {
        patientId: row.id,
        consentType: 'general',
        title: 'Consent given on the self-registration form',
        description: form.consentText,
        status: 'given',
        givenAt: new Date(),
      },
    });
  }

  // The actor is the person who just proved the phone: their account holder.
  if (row.userId) {
    await writeAudit({
      tenantId: tenant.id,
      userId: row.userId,
      action: 'create',
      entityType: 'patient',
      entityId: row.id,
      description: `Patient ${row.mrn} registered themselves from the QR form (phone confirmed by code)`,
    });
  }
  logger.info({ tenantId: tenant.id, patientId: row.id, mrn: row.mrn }, 'Patient self-registered');

  return {
    mrn: row.mrn,
    name: [row.firstName, row.lastName].filter(Boolean).join(' '),
    hospitalName: tenant.name,
  };
}
