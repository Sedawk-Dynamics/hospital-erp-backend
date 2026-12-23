import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import {
  chosenUpdate,
  findPossibleDuplicates,
  mergePatients,
  previewMerge,
} from '../../../../src/modules/patients/patients.merge.service';

// Gap 031: two registered records of one patient become one.

vi.mock('../../../../src/modules/patients/patients.fuzzy', () => ({
  similarNamePatientIds: vi.fn(async () => new Map()),
}));
import { similarNamePatientIds } from '../../../../src/modules/patients/patients.fuzzy';

const TENANT = 'tenant-1';
const ADMIN = 'admin-1';

const patient = (over: Record<string, unknown> = {}) => ({
  id: 'keep',
  tenantId: TENANT,
  mrn: 'MRN-20261209-0002',
  firstName: 'Priya',
  lastName: 'Verma',
  dateOfBirth: new Date('1992-03-04'),
  gender: 'female',
  bloodGroup: null,
  phone: '9810028002',
  email: null,
  addressLine1: null,
  addressLine2: null,
  city: null,
  state: null,
  postalCode: null,
  country: null,
  maritalStatus: null,
  occupation: null,
  nationality: null,
  religion: null,
  preferredLanguage: null,
  abhaNumber: null,
  abhaAddress: null,
  abhaLinked: false,
  abhaLinkedAt: null,
  idProofType: null,
  idProofNumber: null,
  idProofDocumentUrl: null,
  photoUrl: null,
  userId: null,
  relationship: 'self',
  isSelf: false,
  referredBy: null,
  notes: null,
  deceasedAt: null,
  deceasedRecordedBy: null,
  deceasedNote: null,
  kycVerified: false,
  kycVerifiedAt: null,
  isNew: true,
  patientType: null,
  registrationSource: null,
  isActive: true,
  mergedIntoId: null,
  mergedAt: null,
  createdAt: new Date('2026-11-01'),
  ...over,
});

const KEEP = patient();
const DUP = patient({
  id: 'dup',
  mrn: 'MRN-20261209-0009',
  lastName: 'Varma',
  email: 'priya@example.com',
  city: 'Dehradun',
  addressLine1: '12 Rajpur Road',
  isNew: false,
});

/** Answer patient lookups by id, so call order does not matter. */
function stagePatients(...rows: Array<Record<string, unknown>>) {
  const byId = new Map(rows.map((r) => [r.id as string, r]));
  vi.mocked(prisma.patient.findFirst).mockImplementation((async ({ where }: any) => byId.get(where.id) ?? null) as never);
  vi.mocked(prisma.patient.update).mockImplementation((async ({ where, data }: any) => ({
    ...byId.get(where.id),
    ...data,
  })) as never);
}

const updatesOf = (id: string) =>
  vi
    .mocked(prisma.patient.update)
    .mock.calls.map((c) => c[0] as any)
    .filter((a) => a.where.id === id)
    .map((a) => a.data);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.admission.findFirst).mockResolvedValue(null as never);
  vi.mocked(prisma.patientPersonalHistory.findUnique).mockResolvedValue(null as never);
  vi.mocked(prisma.patientPrivacySetting.findUnique).mockResolvedValue(null as never);
  vi.mocked(prisma.patientHospitalConnection.findUnique).mockResolvedValue(null as never);
  vi.mocked(prisma.visit.updateMany).mockResolvedValue({ count: 0 } as never);
  vi.mocked(prisma.bill.updateMany).mockResolvedValue({ count: 0 } as never);
  vi.mocked(prisma.visit.findMany).mockResolvedValue([] as never);
  vi.mocked(similarNamePatientIds).mockResolvedValue(new Map());
  stagePatients(KEEP, DUP);
});

describe('previewMerge', () => {
  it('sends a temporary record to the Connect flow', async () => {
    stagePatients(KEEP, patient({ id: 'temp', mrn: 'TEMP-20261209-001' }));
    await expect(previewMerge(TENANT, 'keep', 'temp')).rejects.toThrow(/Connect/);
  });

  it('refuses a record that has already been merged', async () => {
    stagePatients(KEEP, patient({ id: 'gone', mrn: 'MRN-X', isActive: false, mergedIntoId: 'other' }));
    await expect(previewMerge(TENANT, 'keep', 'gone')).rejects.toThrow(/already been merged/);
  });

  it('refuses the same record twice', async () => {
    await expect(previewMerge(TENANT, 'keep', 'keep')).rejects.toThrow(/two different records/);
  });

  it('lines up the details and suggests filling the kept record’s blanks from the duplicate', async () => {
    const preview = await previewMerge(TENANT, 'keep', 'dup');
    const field = (key: string) => preview.fields.find((f) => f.key === key)!;

    expect(field('firstName')).toMatchObject({ keep: 'Priya', merge: 'Priya', same: true, suggested: 'keep' });
    expect(field('lastName')).toMatchObject({ keep: 'Verma', merge: 'Varma', same: false, suggested: 'keep' });
    expect(field('email')).toMatchObject({ keep: null, merge: 'priya@example.com', suggested: 'merge' });
    expect(field('address')).toMatchObject({ merge: '12 Rajpur Road, Dehradun', suggested: 'merge' });
    expect(preview.blockers).toEqual([]);
    expect(preview.matchReasons).toEqual(expect.arrayContaining(['similar name', 'same date of birth']));
  });

  it('counts what would move', async () => {
    vi.mocked(prisma.visit.count).mockImplementation((async ({ where }: any) => (where.patientId === 'dup' ? 3 : 1)) as never);
    vi.mocked(prisma.bill.count).mockImplementation((async ({ where }: any) => (where.patientId === 'dup' ? 2 : 0)) as never);
    const preview = await previewMerge(TENANT, 'keep', 'dup');
    expect(preview.merge.records).toEqual(
      expect.arrayContaining([
        { label: 'Visits', count: 3 },
        { label: 'Bills', count: 2 },
      ]),
    );
    expect(preview.merge.totalRecords).toBe(5);
  });

  it('warns when the two do not look like one person', async () => {
    stagePatients(KEEP, patient({ id: 'dup', mrn: 'MRN-Y', firstName: 'Rohan', dateOfBirth: new Date('2015-06-01'), gender: 'male' }));
    const preview = await previewMerge(TENANT, 'keep', 'dup');
    expect(preview.warnings.join(' ')).toMatch(/do not show these are the same person/);
    expect(preview.warnings).toEqual(expect.arrayContaining(['The dates of birth are different.', 'The genders are different.']));
  });

  it('blocks when both records have a patient admitted', async () => {
    vi.mocked(prisma.admission.findFirst).mockResolvedValue({ id: 'adm' } as never);
    const preview = await previewMerge(TENANT, 'keep', 'dup');
    expect(preview.blockers[0]).toMatch(/Both records have a patient admitted/);
  });
});

describe('chosenUpdate', () => {
  it('takes a whole address from the chosen record, never line by line', () => {
    const { data } = chosenUpdate(KEEP as any, DUP as any, { address: 'merge' });
    expect(data).toMatchObject({ addressLine1: '12 Rajpur Road', city: 'Dehradun', state: null, country: null });
  });

  it('leaves details the admin kept untouched', () => {
    const { data } = chosenUpdate(KEEP as any, DUP as any, { lastName: 'keep', email: 'keep', address: 'keep' });
    expect(data).not.toHaveProperty('lastName');
    expect(data).not.toHaveProperty('email');
  });

  it('carries a recorded death and a past visit over, whatever was chosen', () => {
    const died = { ...DUP, deceasedAt: new Date('2026-12-01'), deceasedNote: 'Recorded at ER' };
    const { data } = chosenUpdate(KEEP as any, died as any, {});
    expect(data).toMatchObject({ deceasedAt: died.deceasedAt, deceasedNote: 'Recorded at ER', isNew: false });
  });
});

describe('mergePatients', () => {
  const input = { mergeId: 'dup', reason: 'Same patient registered twice at the desk' };

  it('moves the duplicate’s records to the kept record', async () => {
    vi.mocked(prisma.visit.updateMany).mockResolvedValue({ count: 3 } as never);
    vi.mocked(prisma.bill.updateMany).mockResolvedValue({ count: 2 } as never);

    const result = await mergePatients(TENANT, ADMIN, 'keep', input);

    expect(prisma.visit.updateMany).toHaveBeenCalledWith({ where: { patientId: 'dup' }, data: { patientId: 'keep' } });
    expect(prisma.bill.updateMany).toHaveBeenCalledWith({ where: { patientId: 'dup' }, data: { patientId: 'keep' } });
    expect(prisma.bed.updateMany).toHaveBeenCalledWith({ where: { currentPatientId: 'dup' }, data: { currentPatientId: 'keep' } });
    expect(result.movedTotal).toBe(5);
    expect(result.kept.mrn).toBe('MRN-20261209-0002');
  });

  it('deactivates the duplicate and keeps its MRN, which now leads to the kept record', async () => {
    await mergePatients(TENANT, ADMIN, 'keep', input);
    const retire = updatesOf('dup').find((d) => d.isActive === false);
    expect(retire).toMatchObject({ isActive: false, mergedIntoId: 'keep' });
    expect(retire.mergedAt).toBeInstanceOf(Date);
    expect(retire).not.toHaveProperty('mrn');
    expect(prisma.patient.delete).not.toHaveBeenCalled();
  });

  it('points records merged into the duplicate earlier at the kept record', async () => {
    await mergePatients(TENANT, ADMIN, 'keep', input);
    expect(prisma.patient.updateMany).toHaveBeenCalledWith({ where: { mergedIntoId: 'dup' }, data: { mergedIntoId: 'keep' } });
  });

  it('frees the ABHA number on the duplicate before the kept record takes it', async () => {
    stagePatients(KEEP, { ...DUP, abhaNumber: '12-3456-7890-1234' });
    await mergePatients(TENANT, ADMIN, 'keep', { ...input, choices: { abha: 'merge' } });

    const calls = vi.mocked(prisma.patient.update).mock.calls.map((c) => c[0] as any);
    const freed = calls.findIndex((a) => a.where.id === 'dup' && a.data.abhaNumber === null);
    const taken = calls.findIndex((a) => a.where.id === 'keep' && a.data.abhaNumber === '12-3456-7890-1234');
    expect(freed).toBeGreaterThanOrEqual(0);
    expect(taken).toBeGreaterThan(freed);
  });

  it('records who merged them and why in the audit log', async () => {
    await mergePatients(TENANT, ADMIN, 'keep', input);
    const entries = vi.mocked(prisma.auditLog.create).mock.calls.map((c) => (c[0] as any).data);
    const merged = entries.find((e) => e.entityId === 'keep');
    expect(merged).toMatchObject({ userId: ADMIN, tenantId: TENANT, action: 'update' });
    expect(merged.description).toContain('(MRN-20261209-0009) merged into Priya Verma (MRN-20261209-0002)');
    expect(merged.description).toContain('Same patient registered twice at the desk');
    expect(entries.find((e) => e.entityId === 'dup')?.description).toMatch(/Patient deactivated/);
  });

  it('refuses while both records have a patient admitted, and moves nothing', async () => {
    vi.mocked(prisma.admission.findFirst).mockResolvedValue({ id: 'adm' } as never);
    await expect(mergePatients(TENANT, ADMIN, 'keep', input)).rejects.toThrow(/Both records have a patient admitted/);
    expect(prisma.visit.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a detail it does not know', async () => {
    await expect(
      mergePatients(TENANT, ADMIN, 'keep', { ...input, choices: { shoeSize: 'merge' } as any }),
    ).rejects.toThrow(/Unknown detail/);
  });
});

describe('findPossibleDuplicates', () => {
  it('suggests a record with a similar name and the same date of birth, but not a relative on the same phone', async () => {
    vi.mocked(similarNamePatientIds).mockResolvedValue(new Map([['dup', 0.6]]));
    vi.mocked(prisma.patient.findMany).mockResolvedValue([
      { ...DUP, phone: null },
      patient({ id: 'son', mrn: 'MRN-SON', firstName: 'Rohan', dateOfBirth: new Date('2015-06-01') }),
    ] as never);

    const found = await findPossibleDuplicates(TENANT, 'keep');
    expect(found.map((f) => f.id)).toEqual(['dup']);
    expect(found[0].reasons).toEqual(expect.arrayContaining(['similar name', 'same date of birth']));
  });
});
