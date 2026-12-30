import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import * as patientsService from '../../../../src/modules/patients/patients.service';
import { writeAudit } from '../../../../src/shared/audit';

// Gap 031: quick patient search and the possible-duplicate check at registration.

vi.mock('../../../../src/shared/audit', () => ({ writeAudit: vi.fn() }));
vi.mock('../../../../src/modules/patients/patients.fuzzy', () => ({
  similarNamePatientIds: vi.fn(async () => new Map()),
}));
import { similarNamePatientIds } from '../../../../src/modules/patients/patients.fuzzy';

const TENANT = 'tenant-1';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'p-verma',
  mrn: 'MRN-20261209-0002',
  firstName: 'Priya',
  lastName: 'Verma',
  dateOfBirth: new Date('1992-03-04'),
  gender: 'female',
  phone: '9810028002',
  email: null,
  photoUrl: null,
  abhaNumber: null,
  abhaAddress: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(similarNamePatientIds).mockResolvedValue(new Map());
  vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
  vi.mocked(prisma.visit.groupBy).mockResolvedValue([] as never);
  vi.mocked(prisma.patient.findFirst).mockResolvedValue(null as never);
});

describe('search', () => {
  it('finds a name spelt another way, after the exact name', async () => {
    vi.mocked(similarNamePatientIds).mockResolvedValue(new Map([['p-varma', 0.6]]));
    vi.mocked(prisma.patient.findMany).mockResolvedValue([
      row({ id: 'p-varma', lastName: 'Varma', mrn: 'MRN-20261209-0009' }),
      row(),
    ] as never);

    const results = await patientsService.search(TENANT, { search: 'Priya Verma' } as never);

    expect(results.map((r) => r.id)).toEqual(['p-verma', 'p-varma']);
    expect(results[0]).toMatchObject({ matchedBy: 'name' });
    expect(results[1]).toMatchObject({ matchedBy: 'similar_name' });
    // The spelling-tolerant ids are part of what the database is asked for.
    const where = vi.mocked(prisma.patient.findMany).mock.calls.at(-1)![0]!.where as any;
    expect(JSON.stringify(where.OR)).toContain('p-varma');
  });

  it('finds the kept record by the MRN of a duplicate merged into it', async () => {
    vi.mocked(prisma.patient.findMany).mockImplementation((async ({ where }: any) =>
      where.mergedIntoId
        ? [{ mrn: 'MRN-20261209-0009', mergedIntoId: 'p-verma' }]
        : [row()]) as never);
    vi.mocked(prisma.patient.findFirst).mockResolvedValue({ id: 'p-verma', mergedIntoId: null } as never);

    const results = await patientsService.search(TENANT, { search: 'MRN-20261209-0009' } as never);

    expect(results[0]).toMatchObject({ id: 'p-verma', matchedBy: 'old_mrn', matchedOldMrn: 'MRN-20261209-0009' });
  });

  it('says when each patient was last seen', async () => {
    vi.mocked(prisma.patient.findMany).mockResolvedValue([row()] as never);
    vi.mocked(prisma.visit.groupBy).mockResolvedValue([
      { patientId: 'p-verma', _max: { visitDate: new Date('2026-11-09') } },
    ] as never);

    const [hit] = await patientsService.search(TENANT, { search: 'Priya' } as never);
    expect(hit.lastVisitAt).toEqual(new Date('2026-11-09'));
  });
});

describe('findAll', () => {
  it('leaves out records that were merged into another', async () => {
    vi.mocked(prisma.patient.findMany).mockResolvedValue([] as never);
    await patientsService.findAll(TENANT, { page: 1, limit: 20 } as never);
    const where = vi.mocked(prisma.patient.findMany).mock.calls[0]![0]!.where as any;
    expect(where.mergedIntoId).toBeNull();
  });

  it('orders a search best match first, across pages', async () => {
    vi.mocked(similarNamePatientIds).mockResolvedValue(new Map([['p-varma', 0.6]]));
    vi.mocked(prisma.patient.findMany).mockImplementation((async ({ where }: any) =>
      where.id?.in
        ? [row({ id: 'p-varma', lastName: 'Varma' }), row()].filter((r) => where.id.in.includes(r.id))
        : [row({ id: 'p-varma', lastName: 'Varma' }), row()]) as never);

    const page = await patientsService.findAll(TENANT, { search: 'Priya Verma', page: 1, limit: 20 } as never);

    expect(page.total).toBe(2);
    expect(page.patients.map((p: any) => [p.id, p.matchedBy])).toEqual([
      ['p-verma', 'name'],
      ['p-varma', 'similar_name'],
    ]);
  });
});

describe('registration: a possible duplicate', () => {
  const data = {
    firstName: 'Priya',
    lastName: 'Varma',
    gender: 'female' as const,
    dateOfBirth: '1992-03-04',
    phone: '9000000001',
  };
  const lookalike = {
    id: 'p-verma',
    user_id: null,
    mrn: 'MRN-20261209-0002',
    first_name: 'Priya',
    last_name: 'Verma',
    date_of_birth: new Date('1992-03-04'),
    gender: 'female',
    phone: '9810028002',
  };

  function stageSameDay(rows: unknown[]) {
    vi.mocked(prisma.$queryRaw).mockImplementation(((strings: TemplateStringsArray) =>
      Promise.resolve(Array.from(strings).join(' ').includes('merged_into_id IS NULL') ? rows : [])) as never);
    vi.mocked(prisma.user.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.tenant.findFirst).mockResolvedValue({ id: 'platform', slug: '__platform__' } as never);
    vi.mocked(prisma.role.findFirst).mockResolvedValue({ id: 'role-patient' } as never);
    vi.mocked(prisma.user.create).mockResolvedValue({ id: 'acct' } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'acct' } as never);
    vi.mocked(prisma.patient.create).mockImplementation((async (args: any) => ({
      id: 'p-new',
      mrn: 'MRN-NEW',
      email: null,
      idProofType: null,
      idProofNumber: null,
      abhaNumber: null,
      ...args.data,
    })) as never);
  }

  it('stops and shows the record with a similar name and the same date of birth', async () => {
    stageSameDay([lookalike]);
    const err: any = await patientsService.create(TENANT, data as never).catch((e) => e);
    expect(err.code).toBe('DUPLICATE_PATIENT');
    expect(err.details).toMatchObject({ matchedOn: 'similar_name', canRegisterAnyway: true, patient: { mrn: 'MRN-20261209-0002' } });
    expect(prisma.patient.create).not.toHaveBeenCalled();
  });

  it('registers anyway when staff choose to, and the audit log says so', async () => {
    stageSameDay([lookalike]);
    await patientsService.create(TENANT, { ...data, allowDuplicate: true } as never);
    expect(prisma.patient.create).toHaveBeenCalled();
    const entry = vi.mocked(writeAudit).mock.calls.at(-1)![0] as any;
    expect(entry.description).toMatch(/registered after a possible-duplicate warning/);
    expect(entry.newValues).toMatchObject({ possibleDuplicateApproved: true });
  });

  it('lets a different person with the same birthday through', async () => {
    stageSameDay([{ ...lookalike, first_name: 'Rahul', last_name: 'Khanna' }]);
    await patientsService.create(TENANT, data as never);
    expect(prisma.patient.create).toHaveBeenCalled();
  });
});
