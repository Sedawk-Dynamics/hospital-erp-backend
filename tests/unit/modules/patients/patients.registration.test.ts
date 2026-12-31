import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as patientsService from '../../../../src/modules/patients/patients.service';
import { createPatientSchema, updatePatientSchema } from '../../../../src/modules/patients/patients.validation';
import { prisma } from '../../../../src/config/database';
import { writeAudit } from '../../../../src/shared/audit';

// A factory mock (not a bare automock), so the calls can be read back.
vi.mock('../../../../src/shared/audit', () => ({ writeAudit: vi.fn() }));

const TENANT = 'tenant-1';
const ACCOUNT = 'account-user-1';

/** Item 025: ID proof, ABHA, consent and insurance captured at registration. */
const base = {
  firstName: 'Asha',
  lastName: 'Menon',
  gender: 'female' as const,
  dateOfBirth: '1990-05-05',
  phone: '9876543210',
};

const patientRow = (over: Record<string, unknown> = {}) => ({
  id: 'p-new',
  mrn: 'MRN-20261209-0001',
  firstName: 'Asha',
  lastName: 'Menon',
  gender: 'female',
  dateOfBirth: new Date('1990-05-05'),
  phone: '9876543210',
  email: null,
  idProofType: null,
  idProofNumber: null,
  abhaNumber: null,
  isActive: true,
  ...over,
});

const matchRow = (over: Record<string, unknown> = {}) => ({
  id: 'p-old',
  tenant_id: TENANT,
  is_active: true,
  user_id: 'someone-else',
  mrn: 'MRN-OLD-7',
  first_name: 'Asha',
  last_name: 'Menon',
  date_of_birth: new Date('1990-05-05'),
  gender: 'female',
  phone: '9000000000',
  ...over,
});

/** Answer the identity queries by their SQL, so call order does not matter. */
function stageIdentityQueries(opts: { abha?: unknown[]; idProof?: unknown[] }) {
  vi.mocked(prisma.$queryRaw).mockImplementation(((strings: TemplateStringsArray) => {
    const sql = Array.from(strings).join(' ');
    if (sql.includes('abha_number')) return Promise.resolve(opts.abha ?? []);
    if (sql.includes('id_proof_number')) return Promise.resolve(opts.idProof ?? []);
    return Promise.resolve([]);
  }) as never);
}

function standUpAccountHolder() {
  vi.mocked(prisma.user.findMany).mockResolvedValue([] as never);
  vi.mocked(prisma.tenant.findFirst).mockResolvedValue({ id: 'platform', slug: '__platform__' } as never);
  vi.mocked(prisma.role.findFirst).mockResolvedValue({ id: 'role-patient' } as never);
  vi.mocked(prisma.user.findFirst).mockResolvedValue(null as never);
  vi.mocked(prisma.user.create).mockResolvedValue({ id: ACCOUNT } as never);
  vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: ACCOUNT } as never);
  vi.mocked(prisma.patient.findFirst).mockResolvedValue(null as never);
  vi.mocked(prisma.patient.create).mockImplementation((async (args: { data: Record<string, unknown> }) =>
    patientRow(args.data)) as never);
}

const createdWith = () => vi.mocked(prisma.patient.create).mock.calls[0]![0]!.data as Record<string, unknown>;

async function conflictOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    return err as { statusCode: number; code: string; message: string; details: any };
  }
  throw new Error('expected the registration to be refused');
}

describe('patient registration — identity, consent, insurance, audit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stageIdentityQueries({});
    standUpAccountHolder();
  });

  describe('ABHA number', () => {
    it('shows the desk the patient here who already has it, and cannot be waved through', async () => {
      stageIdentityQueries({ abha: [matchRow()] });

      const err = await conflictOf(
        patientsService.create(TENANT, { ...base, abhaNumber: '12345678901234', allowDuplicate: true }),
      );

      expect(err.code).toBe('DUPLICATE_PATIENT');
      expect(err.details).toMatchObject({ matchedOn: 'abha', canRegisterAnyway: false, patient: { mrn: 'MRN-OLD-7' } });
      expect(err.message).toContain('12-3456-7890-1234');
      expect(prisma.patient.create).not.toHaveBeenCalled();
      // Refused before anything was written — no portal account left behind.
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it("refuses another hospital's patient's number without naming them", async () => {
      stageIdentityQueries({ abha: [matchRow({ tenant_id: 'other-hospital', first_name: 'Private' })] });

      const err = await conflictOf(patientsService.create(TENANT, { ...base, abhaNumber: '12345678901234' }));

      expect(err.code).toBe('ABHA_IN_USE');
      expect(err.message).not.toContain('Private');
      expect(prisma.patient.create).not.toHaveBeenCalled();
    });

    // The column is unique across the ERP, so the same person's second
    // hospital record is linked through their account, not by a copy of it.
    it('registers the same person at a second hospital, leaving the number on their first record', async () => {
      stageIdentityQueries({ abha: [matchRow({ tenant_id: 'other-hospital', user_id: ACCOUNT })] });

      await patientsService.create(TENANT, { ...base, userId: ACCOUNT, abhaNumber: '12345678901234' });

      expect(createdWith().abhaNumber).toBeUndefined();
    });

    it('is stored in its printed form', async () => {
      await patientsService.create(TENANT, { ...base, abhaNumber: '12 3456 7890 1234' });
      expect(createdWith().abhaNumber).toBe('12-3456-7890-1234');
    });
  });

  describe('phone number (#025)', () => {
    it('shows the desk who already has the number here instead of a bare 409', async () => {
      vi.mocked(prisma.$queryRaw).mockImplementation(((strings: TemplateStringsArray) => {
        const sql = Array.from(strings).join(' ');
        if (sql.includes('SELECT id, user_id, mrn') && sql.includes('regexp_replace')) {
          return Promise.resolve([matchRow({ phone: '9876543210' })]);
        }
        return Promise.resolve([]);
      }) as never);

      const err = await conflictOf(patientsService.create(TENANT, { ...base, phone: '+91 98765 43210' }));

      expect(err.statusCode).toBe(409);
      expect(err.code).toBe('DUPLICATE_PATIENT');
      expect(err.details).toMatchObject({ matchedOn: 'phone', canRegisterAnyway: false, patient: { id: 'p-old', mrn: 'MRN-OLD-7' } });
      expect(err.message).toContain('MRN-OLD-7');
      expect(prisma.patient.create).not.toHaveBeenCalled();
    });

    it('finds the account holder however the number was typed', async () => {
      vi.mocked(prisma.user.findMany).mockResolvedValue([{ id: 'owner', tenant: { slug: '__platform__' } }] as never);

      await patientsService.create(TENANT, { ...base, phone: '+91 98765-43210' });

      const where = vi.mocked(prisma.user.findMany).mock.calls[0]![0]!.where as Record<string, unknown>;
      expect(where.phone).toEqual({ endsWith: '9876543210' });
      // The existing owner is used; no second account is minted for the number.
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    // The family on that number already has a patient here.
    const stageFamilyHere = () => {
      vi.mocked(prisma.user.findMany).mockResolvedValue([{ id: 'owner', tenant: { slug: '__platform__' } }] as never);
      vi.mocked(prisma.$queryRaw).mockImplementation(((strings: TemplateStringsArray) => {
        const sql = Array.from(strings).join(' ');
        if (sql.includes('user_id =') && sql.includes('is_self DESC')) {
          return Promise.resolve([matchRow({ user_id: 'owner', phone: '9876543210' })]);
        }
        return Promise.resolve([]);
      }) as never);
    };

    it('does not add a new person to a family on file here without the desk saying so', async () => {
      stageFamilyHere();

      const err = await conflictOf(patientsService.create(TENANT, { ...base, firstName: 'Sunita', phone: '+91 98765 43210' }));

      expect(err.code).toBe('DUPLICATE_PATIENT');
      expect(err.details).toMatchObject({ matchedOn: 'phone', canRegisterAnyway: true, patient: { id: 'p-old', mrn: 'MRN-OLD-7' } });
      expect(prisma.patient.create).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('adds them once the desk confirms, or when the account is chosen', async () => {
      stageFamilyHere();
      await patientsService.create(TENANT, { ...base, firstName: 'Sunita', phone: '+91 98765 43210', allowDuplicate: true });
      expect(prisma.patient.create).toHaveBeenCalledTimes(1);

      vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'owner' } as never);
      await patientsService.create(TENANT, { ...base, firstName: 'Sunita', phone: '+91 98765 43210', userId: 'owner', relationship: 'spouse' });
      expect(prisma.patient.create).toHaveBeenCalledTimes(2);
      expect(vi.mocked(prisma.patient.create).mock.calls[1][0].data).toMatchObject({ userId: 'owner', relationship: 'spouse' });
    });
  });

  describe('ID proof', () => {
    it('refuses an Aadhaar already on a patient here, even with "register anyway"', async () => {
      stageIdentityQueries({ idProof: [matchRow()] });

      const err = await conflictOf(
        patientsService.create(TENANT, {
          ...base, idProofType: 'aadhaar', nationalId: '2341 2341 2346', allowDuplicate: true,
        }),
      );

      expect(err.code).toBe('DUPLICATE_PATIENT');
      expect(err.details).toMatchObject({ matchedOn: 'id_proof', canRegisterAnyway: false });
      // The number is masked in the message.
      expect(err.message).toContain('••••2346');
      expect(err.message).not.toContain('234123412346');
    });

    it('lets an "other" ID match through once the desk confirms', async () => {
      stageIdentityQueries({ idProof: [matchRow()] });

      const first = await conflictOf(
        patientsService.create(TENANT, { ...base, idProofType: 'other', nationalId: 'EMP-42' }),
      );
      expect(first.details).toMatchObject({ canRegisterAnyway: true });

      await patientsService.create(TENANT, {
        ...base, idProofType: 'other', nationalId: 'EMP-42', allowDuplicate: true,
      });
      expect(prisma.patient.create).toHaveBeenCalled();
    });

    it('stores the type and the number without spaces or hyphens', async () => {
      await patientsService.create(TENANT, { ...base, idProofType: 'pan', nationalId: 'abcde-1234f' });
      expect(createdWith()).toMatchObject({ idProofType: 'pan', idProofNumber: 'ABCDE1234F' });
    });
  });

  describe('consent', () => {
    it("records the guardian's consent with the patient", async () => {
      await patientsService.create(TENANT, {
        ...base, consent: { givenBy: 'guardian', guardianName: 'Ravi Menon' },
      });

      expect(prisma.patientConsent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          patientId: 'p-new',
          consentType: 'general',
          status: 'given',
          description: 'Given at registration by guardian Ravi Menon',
          givenAt: expect.any(Date),
        }),
      });
    });

    it('records nothing when no consent was sent', async () => {
      // A copy: create() writes the resolved account holder back onto its input.
      await patientsService.create(TENANT, { ...base });
      expect(prisma.patientConsent.create).not.toHaveBeenCalled();
    });
  });

  describe('insurance', () => {
    const card = {
      insurerId: '11111111-1111-4111-8111-111111111111',
      policyNumber: 'POL-77',
      validFrom: '2026-01-01',
      validTo: '2099-12-31',
    };

    it("refuses an insurer that is not this hospital's, before creating the patient", async () => {
      vi.mocked(prisma.insurer.findFirst).mockResolvedValue(null as never);

      const err = await conflictOf(patientsService.create(TENANT, { ...base, insurance: card }));

      expect(err.statusCode).toBe(400);
      expect(err.details).toEqual({ field: 'insurance.insurerId' });
      expect(prisma.patient.create).not.toHaveBeenCalled();
      expect(vi.mocked(prisma.insurer.findFirst).mock.calls[0]![0]).toMatchObject({
        where: { id: card.insurerId, tenantId: TENANT, isActive: true },
      });
    });

    it('saves the policy against the new patient', async () => {
      vi.mocked(prisma.insurer.findFirst).mockResolvedValue({ id: card.insurerId } as never);

      await patientsService.create(TENANT, { ...base, insurance: card });

      expect(prisma.insurancePolicy.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenantId: TENANT, patientId: 'p-new', insurerId: card.insurerId,
          policyNumber: 'POL-77', status: 'active',
        }),
      });
    });

    it('marks a card that has already run out as expired', async () => {
      vi.mocked(prisma.insurer.findFirst).mockResolvedValue({ id: card.insurerId } as never);

      await patientsService.create(TENANT, { ...base, insurance: { ...card, validTo: '2020-01-01', validFrom: '2019-01-01' } });

      expect(vi.mocked(prisma.insurancePolicy.create).mock.calls[0]![0]!.data).toMatchObject({ status: 'expired' });
    });
  });

  describe('audit log', () => {
    it('records the registration with ID numbers masked', async () => {
      vi.mocked(prisma.patient.create).mockResolvedValue(
        patientRow({ idProofType: 'aadhaar', idProofNumber: '234123412346', abhaNumber: '12-3456-7890-1234' }) as never,
      );

      await patientsService.create(TENANT, {
        ...base, idProofType: 'aadhaar', nationalId: '234123412346', abhaNumber: '12345678901234',
      });

      expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT, action: 'create', entityType: 'patient', entityId: 'p-new',
        description: 'Patient registered — Asha Menon (MRN-20261209-0001)',
      }));
      const values = vi.mocked(writeAudit).mock.calls[0]![0].newValues as Record<string, unknown>;
      expect(values).toMatchObject({ idProofNumber: '••••2346', abhaNumber: '••••1234' });
      expect(JSON.stringify(values)).not.toContain('234123412346');
    });

    it('records only the fields an edit changed', async () => {
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(
        patientRow({ id: 'p1', mrn: 'MRN-1', city: 'Pune', email: null }) as never,
      );
      vi.mocked(prisma.patient.update).mockResolvedValue(
        patientRow({ id: 'p1', mrn: 'MRN-1', city: 'Mumbai', firstName: 'Asha' }) as never,
      );

      await patientsService.update(TENANT, 'p1', { city: 'Mumbai', firstName: 'Asha' });

      expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({
        action: 'update', entityType: 'patient', entityId: 'p1',
        description: 'Patient details updated — Asha Menon (MRN-1)',
        oldValues: { city: 'Pune' },
        newValues: { city: 'Mumbai' },
      }));
    });

    it('names a deactivation as one', async () => {
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(patientRow({ id: 'p1', mrn: 'MRN-1' }) as never);
      vi.mocked(prisma.patient.update).mockResolvedValue(patientRow({ id: 'p1', mrn: 'MRN-1', isActive: false }) as never);

      await patientsService.update(TENANT, 'p1', { isActive: false });

      expect(vi.mocked(writeAudit).mock.calls[0]![0]).toMatchObject({
        description: 'Patient deactivated — Asha Menon (MRN-1)',
        oldValues: { isActive: true },
        newValues: { isActive: false },
      });
    });

    it('writes nothing when an edit changes nothing', async () => {
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(patientRow({ id: 'p1', city: 'Pune' }) as never);
      vi.mocked(prisma.patient.update).mockResolvedValue(patientRow({ id: 'p1', city: 'Pune' }) as never);

      await patientsService.update(TENANT, 'p1', { city: 'Pune' });

      expect(writeAudit).not.toHaveBeenCalled();
    });
  });

  it('says whose ABHA it is when an edit would reuse one from this hospital', async () => {
    vi.mocked(prisma.patient.findFirst).mockResolvedValue(patientRow({ id: 'p1' }) as never);
    stageIdentityQueries({ abha: [matchRow()] });

    const err = await conflictOf(patientsService.update(TENANT, 'p1', { abhaNumber: '12345678901234' }));

    expect(err.code).toBe('ABHA_IN_USE');
    expect(err.message).toContain('MRN-OLD-7');
    expect(prisma.patient.update).not.toHaveBeenCalled();
  });

  // provisionLocalPatient used to copy the ABHA number onto the new local
  // record, which the ERP-wide unique index then refused.
  it('brings a patient with an ABHA number over from another hospital', async () => {
    const src = {
      id: 'away', tenantId: 'other-hospital', userId: ACCOUNT, firstName: 'Asha', lastName: 'Menon',
      dateOfBirth: new Date('1990-05-05'), gender: 'female', phone: '9876543210',
      abhaNumber: '12-3456-7890-1234', idProofType: null, idProofNumber: null,
    };
    vi.mocked(prisma.patient.findUnique).mockResolvedValue(src as never);
    vi.mocked(prisma.patient.findMany).mockResolvedValue([] as never);
    stageIdentityQueries({ abha: [matchRow({ id: 'away', tenant_id: 'other-hospital', user_id: ACCOUNT })] });

    await patientsService.provisionLocalPatient(TENANT, 'away');

    expect(createdWith().abhaNumber).toBeUndefined();
    expect(vi.mocked(writeAudit).mock.calls[0]![0].description).toMatch(/from their record at another hospital/);
  });
});

describe('registration request rules', () => {
  const parse = (body: Record<string, unknown>) =>
    createPatientSchema.safeParse({ body: { ...base, ...body } });
  const messages = (r: ReturnType<typeof parse>) =>
    r.success ? [] : r.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`);

  it('rejects an Aadhaar number with a mistyped digit, against its field', () => {
    expect(messages(parse({ idProofType: 'aadhaar', nationalId: '234123412345' }))).toEqual([
      'body.nationalId: This is not a valid Aadhaar number — check for a mistyped digit',
    ]);
  });

  it('asks for the number when only the ID type was chosen', () => {
    expect(messages(parse({ idProofType: 'passport' }))).toEqual(['body.nationalId: Enter the Passport number']);
  });

  it('rejects an ABHA number that is not 14 digits', () => {
    expect(messages(parse({ abhaNumber: '1234' }))[0]).toMatch(/body.abhaNumber: ABHA number must be 14 digits/);
  });

  it("needs the guardian's name when a guardian consents", () => {
    expect(messages(parse({ consent: { givenBy: 'guardian' } }))).toEqual([
      "body.consent.guardianName: Enter the guardian's name",
    ]);
  });

  it('needs the policy to end on or after it starts', () => {
    expect(messages(parse({
      insurance: {
        insurerId: '11111111-1111-4111-8111-111111111111', policyNumber: 'P1',
        validFrom: '2026-06-01', validTo: '2026-05-01',
      },
    }))).toEqual(['body.insurance.validTo: Policy end date must be on or after the start date']);
  });

  it('accepts a complete registration', () => {
    expect(parse({
      idProofType: 'aadhaar', nationalId: '2341 2341 2346', abhaNumber: '12-3456-7890-1234',
      consent: { givenBy: 'patient' },
    }).success).toBe(true);
  });

  it('applies the same number rules to an edit', () => {
    const r = updatePatientSchema.safeParse({
      params: { id: '11111111-1111-4111-8111-111111111111' },
      body: { idProofType: 'pan', nationalId: '12345' },
    });
    expect(r.success).toBe(false);
  });
});
