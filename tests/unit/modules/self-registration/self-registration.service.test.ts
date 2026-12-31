import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/shared/audit', () => ({ writeAudit: vi.fn(async () => undefined) }));
vi.mock('../../../../src/shared/one-time-code', () => ({
  checkOtp: vi.fn(),
  consumeOtp: vi.fn(async () => undefined),
}));
vi.mock('../../../../src/services/otp-delivery/dispatch', () => ({
  issueAndDeliverOtp: vi.fn(async () => ({ channel: 'fixed', sentTo: '+91******2152', expiresInSeconds: 300, resendInSeconds: 0 })),
}));
vi.mock('../../../../src/modules/patients/patients.service', () => ({ create: vi.fn() }));

import { prisma } from '../../../../src/config/database';
import { writeAudit } from '../../../../src/shared/audit';
import { checkOtp, consumeOtp } from '../../../../src/shared/one-time-code';
import { issueAndDeliverOtp } from '../../../../src/services/otp-delivery/dispatch';
import * as patients from '../../../../src/modules/patients/patients.service';
import { AppError } from '../../../../src/shared/appError';
import {
  checkAnswers,
  publicForm,
  register,
  requestCode,
  saveForm,
} from '../../../../src/modules/self-registration/self-registration.service';
import { withDefaults } from '../../../../src/modules/self-registration/self-registration.fields';

// Item 025: patient self-registration from the QR code — spec tests 5 and 6.

const HOSPITAL = { id: 't1', name: 'Akshit Hospital', slug: 'akshit', logoUrl: null, isActive: true };
const formRow = (fields: Record<string, string> = {}, enabled = true) => ({
  id: 'f1',
  tenantId: 't1',
  enabled,
  fields,
  consentText: 'I agree to be registered.',
  updatedBy: 'u-admin',
  updatedAt: new Date(),
});

const answers = (over: Record<string, unknown> = {}) => ({
  phone: '+91 99990 12152',
  otp: '123123',
  firstName: 'Anil',
  lastName: 'Kumar',
  gender: 'male' as const,
  dateOfBirth: '1990-05-01',
  consent: true,
  ...over,
});

const challenge = { id: 'c1', purpose: 'patient-self-register', subject: 's', ttlSeconds: 300, data: {} };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.tenant.findUnique).mockResolvedValue(HOSPITAL as any);
  vi.mocked(prisma.selfRegistrationForm.findUnique).mockResolvedValue(formRow() as any);
  vi.mocked(prisma.$queryRaw).mockResolvedValue([] as any);
  vi.mocked(checkOtp).mockResolvedValue(challenge as any);
  vi.mocked(patients.create).mockResolvedValue({ id: 'p1' } as any);
  vi.mocked(prisma.patient.update).mockResolvedValue({
    id: 'p1', mrn: 'MRN-20261226-0001', firstName: 'Anil', lastName: 'Kumar', userId: 'u-holder',
  } as any);
});

describe('the public form', () => {
  it('is closed until the hospital switches it on', async () => {
    vi.mocked(prisma.selfRegistrationForm.findUnique).mockResolvedValue(formRow({}, false) as any);
    await expect(publicForm('akshit')).rejects.toMatchObject({ statusCode: 404, code: 'SELF_REGISTRATION_CLOSED' });
    await expect(requestCode('akshit', '9999012152')).rejects.toMatchObject({ code: 'SELF_REGISTRATION_CLOSED' });
    expect(issueAndDeliverOtp).not.toHaveBeenCalled();
  });

  it('shows only the fields the hospital has not hidden, and nothing else about it', async () => {
    vi.mocked(prisma.selfRegistrationForm.findUnique).mockResolvedValue(formRow({ insurance: 'hidden', idProof: 'required' }) as any);
    const form = await publicForm('akshit');
    expect(form.fieldList.map((f) => f.key)).not.toContain('insurance');
    expect(form.fields.idProof).toBe('required');
    expect(form).not.toHaveProperty('slug');
    expect(JSON.stringify(form)).not.toContain('t1');
  });

  it('sends the code for this hospital and number only', async () => {
    await requestCode('akshit', '+91 99990-12152');
    const call = vi.mocked(issueAndDeliverOtp).mock.calls[0][0];
    expect(call.purpose).toBe('patient-self-register');
    expect(call.binding).toBe('+919999012152');
    expect(call.subject.startsWith('t1:')).toBe(true);
  });
});

describe('registering (spec test 5)', () => {
  it('a wrong code creates nobody', async () => {
    vi.mocked(checkOtp).mockRejectedValue(AppError.badRequest('The code is wrong. 4 attempts left.', 'OTP_INVALID'));
    await expect(register('akshit', answers({ otp: '000000' }))).rejects.toMatchObject({ code: 'OTP_INVALID' });
    expect(patients.create).not.toHaveBeenCalled();
    expect(consumeOtp).not.toHaveBeenCalled();
  });

  it('the right code registers the patient and returns the UHID, with no booking', async () => {
    const out = await register('akshit', answers());
    expect(out).toEqual({ mrn: 'MRN-20261226-0001', name: 'Anil Kumar', hospitalName: 'Akshit Hospital' });
    expect(consumeOtp).toHaveBeenCalledWith(challenge);
    const data = vi.mocked(patients.create).mock.calls[0][1] as any;
    expect(data).toMatchObject({ firstName: 'Anil', lastName: 'Kumar', phone: '+919999012152', dateOfBirth: '1990-05-01' });
    expect(prisma.patient.update).toHaveBeenCalledWith(expect.objectContaining({ data: { registrationSource: 'self_signup' } }));
    // The consent is kept with the hospital's own wording.
    expect(vi.mocked(prisma.patientConsent.create).mock.calls[0][0].data).toMatchObject({ description: 'I agree to be registered.', status: 'given' });
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-holder', entityType: 'patient', entityId: 'p1' }));
    expect(prisma.appointment.create).not.toHaveBeenCalled();
  });

  it('a number already on file here is sent to the front desk, never given a second record', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: 'p-old' }] as any);
    await expect(register('akshit', answers())).rejects.toMatchObject({ statusCode: 409, code: 'ALREADY_REGISTERED' });
    expect(patients.create).not.toHaveBeenCalled();
    // The code is used up, so it cannot be replayed to probe other details.
    expect(consumeOtp).toHaveBeenCalled();
  });

  it('the same person by name and date of birth is also turned away politely', async () => {
    vi.mocked(patients.create).mockRejectedValue(AppError.conflict('Looks like the same patient', 'DUPLICATE_PATIENT'));
    await expect(register('akshit', answers())).rejects.toMatchObject({ code: 'ALREADY_REGISTERED' });
  });

  it('ignores a field the hospital hid, even when it is sent', async () => {
    vi.mocked(prisma.selfRegistrationForm.findUnique).mockResolvedValue(formRow({ email: 'hidden' }) as any);
    await register('akshit', answers({ email: 'anil@example.com' }));
    expect((vi.mocked(patients.create).mock.calls[0][1] as any).email).toBeUndefined();
  });
});

describe('required fields (spec test 6)', () => {
  it('ID proof made required: the patient cannot register without it, before any code is checked', async () => {
    vi.mocked(prisma.selfRegistrationForm.findUnique).mockResolvedValue(formRow({ idProof: 'required' }) as any);
    const err = await register('akshit', answers()).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    expect(err.details.fields.idProof).toBe('Choose your ID proof and enter its number');
    expect(checkOtp).not.toHaveBeenCalled();
    expect(patients.create).not.toHaveBeenCalled();
  });

  it('with the ID proof given it goes through', async () => {
    vi.mocked(prisma.selfRegistrationForm.findUnique).mockResolvedValue(formRow({ idProof: 'required' }) as any);
    await register('akshit', answers({ idProofType: 'passport', idProofNumber: 'K1234567' }));
    expect(patients.create).toHaveBeenCalled();
    expect((vi.mocked(patients.create).mock.calls[0][1] as any).idProofType).toBe('passport');
  });

  it('checks each field by its setting', () => {
    const all = withDefaults({ email: 'required', consent: 'required', insurance: 'required', abhaNumber: 'optional' });
    const errors = checkAnswers(all, answers({ consent: false, abhaNumber: '12' }) as any);
    expect(Object.keys(errors).sort()).toEqual(['abhaNumber', 'consent', 'email', 'insurance']);
    expect(checkAnswers(all, answers({ dateOfBirth: '2999-01-01' }) as any).dateOfBirth).toBe('Date of birth cannot be in the future');
  });
});

describe('the form settings', () => {
  it('saves the settings and records old and new in the audit log', async () => {
    vi.mocked(prisma.selfRegistrationForm.findUnique).mockResolvedValue(formRow({ idProof: 'optional' }) as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ firstName: 'Admin', lastName: null } as any);
    await saveForm('t1', 'u-admin', { enabled: true, fields: { idProof: 'required' }, consentText: 'I agree.' });
    const upsert = vi.mocked(prisma.selfRegistrationForm.upsert).mock.calls[0][0] as any;
    expect(upsert.update.fields.idProof).toBe('required');
    expect(upsert.update.fields.email).toBe('optional');
    const audit = vi.mocked(writeAudit).mock.calls[0][0] as any;
    expect(audit.oldValues.fields.idProof).toBe('optional');
    expect(audit.newValues.fields.idProof).toBe('required');
  });

  it('a consent box needs consent text', async () => {
    await expect(saveForm('t1', 'u-admin', { enabled: true, fields: { consent: 'required' }, consentText: '  ' })).rejects.toMatchObject({ statusCode: 400 });
  });
});
