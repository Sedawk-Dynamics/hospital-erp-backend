import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';

// Gap #002, Group Settings → Copy masters: an owner copies services, tariffs,
// rooms and roles from one of their hospitals to another, sees every add and
// overwrite first, and the copy is recorded in both hospitals' audit logs.

vi.mock('../../../../src/modules/hospitals/group-kpis.service', () => ({ ownedHospitals: vi.fn() }));
vi.mock('../../../../src/modules/gst/gst-rate-log', () => ({ recordItemRateChange: vi.fn() }));

import { previewCopy, runCopy } from '../../../../src/modules/hospitals/copy-masters.service';
import { ownedHospitals } from '../../../../src/modules/hospitals/group-kpis.service';
import { copyMastersPreviewSchema, copyMastersRunSchema } from '../../../../src/modules/hospitals/hospitals.validation';

const p = prisma as any;
const owned = ownedHospitals as any;

const SRC = '11111111-1111-4111-8111-111111111111';
const TGT = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const USER = 'owner-1';

const CODES: Record<string, string> = { [SRC]: 'CEQJN9', [TGT]: 'QS3Z9E' };
const hospital = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, slug: name.toLowerCase(), hospitalCode: CODES[id], city: null, isActive: true, ...over,
});

const tariff = (tenantId: string, over: Record<string, unknown>) => ({
  id: `${tenantId}-${String(over.serviceName)}`, tenantId, serviceCode: null, category: 'lab', basePrice: 100,
  gstRatePercent: 0, sacCode: null, gstTreatment: null, gstApproved: false, isCosmetic: false, gstEffectiveFrom: null,
  modality: null, otTheatreCharge: null, otSurgeonCharge: null, otAnaesthesiaCharge: null, otAssistantCharge: null,
  isActive: true, ...over,
});

interface World {
  services?: { source?: any[]; target?: any[] };
  floors?: { source?: any[]; target?: any[] };
  wards?: { source?: any[]; target?: any[] };
  departments?: any[];
  roles?: { source?: any[]; target?: any[] };
}

/** Rows per hospital, served the way the service queries them. */
function world(w: World) {
  const bySide = (pair?: { source?: any[]; target?: any[] }) => async (args: any) => {
    const tenantId = args?.where?.tenantId;
    let rows = tenantId === SRC ? pair?.source ?? [] : tenantId === TGT ? pair?.target ?? [] : [];
    if (args?.where?.isActive === true) rows = rows.filter((r) => r.isActive !== false);
    if (args?.where?.isSystemRole === false) rows = rows.filter((r) => !r.isSystemRole);
    return rows;
  };
  p.serviceTariff.findMany.mockImplementation(bySide(w.services));
  p.floor.findMany.mockImplementation(bySide(w.floors));
  p.ward.findMany.mockImplementation(bySide(w.wards));
  p.department.findMany.mockImplementation(async () => w.departments ?? []);
  p.role.findMany.mockImplementation(bySide(w.roles));
}

const request = (masters: string[]) => ({ sourceTenantId: SRC, targetTenantId: TGT, masters });

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code, message: err.message };
  }
  throw new Error('expected the copy to be refused');
}

const section = (result: any, master: string) => result.sections.find((s: any) => s.master === master);

const WRITES = [
  ['serviceTariff', 'create'], ['serviceTariff', 'createMany'], ['serviceTariff', 'update'],
  ['floor', 'create'], ['ward', 'create'], ['ward', 'update'], ['bed', 'createMany'],
  ['role', 'create'], ['role', 'update'], ['rolePermission', 'createMany'], ['auditLog', 'create'],
] as const;
const DELETES = [
  ['serviceTariff', 'delete'], ['serviceTariff', 'deleteMany'], ['serviceTariff', 'updateMany'],
  ['ward', 'delete'], ['ward', 'deleteMany'], ['bed', 'delete'], ['bed', 'deleteMany'],
  ['floor', 'delete'], ['role', 'delete'], ['rolePermission', 'delete'], ['rolePermission', 'deleteMany'],
] as const;
const nothingWritten = () => {
  for (const [model, fn] of WRITES) expect(p[model][fn], `${model}.${fn}`).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  owned.mockResolvedValue([hospital(SRC, 'Akshit Hospital'), hospital(TGT, 'Kunal Hospital')]);
  world({});
});

describe('who may copy', () => {
  it('refuses a hospital the caller does not own, on preview and on run', async () => {
    owned.mockResolvedValue([hospital(SRC, 'Akshit Hospital')]);
    for (const attempt of [
      previewCopy(USER, request(['services'])),
      runCopy(USER, { ...request(['services']), fingerprint: 'a'.repeat(64) }),
    ]) {
      expect(await refusal(attempt)).toMatchObject({ status: 403, code: 'NOT_GROUP_OWNER' });
    }
    nothingWritten();
  });

  it('refuses copying a hospital onto itself', async () => {
    expect(await refusal(previewCopy(USER, { sourceTenantId: SRC, targetTenantId: SRC, masters: ['roles'] })))
      .toMatchObject({ status: 400, code: 'SAME_HOSPITAL' });
  });

  it('refuses copying into an inactive hospital, and says which', async () => {
    owned.mockResolvedValue([hospital(SRC, 'Akshit Hospital'), hospital(TGT, 'Kunal Hospital', { isActive: false })]);
    const r = await refusal(previewCopy(USER, request(['rooms'])));
    expect(r).toMatchObject({ status: 400, code: 'TARGET_INACTIVE' });
    expect(r.message).toContain('Kunal Hospital is inactive');
  });
});

describe('preview: services and tariffs', () => {
  const SERVICES = {
    source: [
      tariff(SRC, { serviceName: 'MRI Brain', serviceCode: 'RAD-7', category: 'radiology', basePrice: 6500, gstRatePercent: 18, sacCode: '999316' }),
      tariff(SRC, { serviceName: 'CBC', basePrice: 350 }),
      tariff(SRC, { serviceName: 'Lipid Profile', basePrice: 900 }),
      tariff(SRC, { serviceName: 'Thyroid Panel', basePrice: 1200 }),
      tariff(SRC, { serviceName: 'Old Test', basePrice: 50, isActive: false }),
    ],
    target: [
      // Same code, different name: the same service. GST approved here.
      tariff(TGT, { serviceName: 'MRI - Brain', serviceCode: 'rad-7', category: 'radiology', basePrice: 6000, gstRatePercent: 0, gstApproved: true }),
      tariff(TGT, { serviceName: 'cbc ', basePrice: 350 }),
      tariff(TGT, { serviceName: 'Lipid Profile', basePrice: 750, isActive: false }),
    ],
  };

  it('lists what will be added, overwritten (from → to) and skipped, and writes nothing', async () => {
    world({ services: SERVICES });
    const r = await previewCopy(USER, request(['tariffs', 'services']));

    expect(r.masters).toEqual(['services', 'tariffs']);
    expect(r.source).toEqual({ id: SRC, name: 'Akshit Hospital', hospitalCode: 'CEQJN9' });
    expect(r.fingerprint).toMatch(/^[a-f0-9]{64}$/);

    const services = section(r, 'services');
    expect(services.counts).toEqual({ add: 1, overwrite: 0, same: 2, skip: 1 });
    expect(services.items).toEqual([
      expect.objectContaining({ action: 'skip', name: 'Lipid Profile', note: expect.stringContaining('Switched off in this hospital') }),
      expect.objectContaining({ action: 'add', name: 'Thyroid Panel', detail: 'Lab · ₹1,200.00 · GST 0%' }),
    ]);

    const tariffs = section(r, 'tariffs');
    expect(tariffs.counts).toEqual({ add: 0, overwrite: 1, same: 1, skip: 0 });
    expect(tariffs.items).toEqual([
      expect.objectContaining({
        action: 'overwrite',
        name: 'MRI Brain (RAD-7)',
        changes: [
          { field: 'basePrice', label: 'Price', from: 6000, to: 6500 },
          { field: 'gstRatePercent', label: 'GST %', from: 0, to: 18 },
          { field: 'sacCode', label: 'SAC', from: null, to: '999316' },
        ],
        note: expect.stringContaining('GST approval is withdrawn'),
      }),
    ]);
    expect(r.totals).toEqual({ add: 1, overwrite: 1, same: 3, skip: 1 });
    nothingWritten();
  });

  it('with only services picked, adds what is missing and leaves existing prices alone', async () => {
    world({ services: SERVICES });
    const r = await previewCopy(USER, request(['services']));
    expect(r.sections.map((s: any) => s.master)).toEqual(['services']);
    expect(r.totals.overwrite).toBe(0);
  });

  it('with only tariffs picked, adds no services', async () => {
    world({ services: SERVICES });
    const r = await previewCopy(USER, request(['tariffs']));
    expect(section(r, 'tariffs').counts).toMatchObject({ add: 0, overwrite: 1, skip: 1 });
    expect(r.totals.add).toBe(0);
  });
});

describe('preview: rooms', () => {
  it('adds floors, wards and beds, overwrites ward charges, and never touches beds already there', async () => {
    world({
      floors: {
        source: [
          { id: 'sf0', name: 'Ground', level: 0, description: null, isActive: true },
          { id: 'sf1', name: 'First Floor', level: 1, description: null, isActive: true },
          { id: 'sf2', name: 'Second Floor', level: 2, description: 'Surgical', isActive: true },
        ],
        target: [
          { id: 'tf0', name: 'ground', level: 0, isActive: true },
          { id: 'tf1', name: 'Level 1', level: 1, isActive: true },
        ],
      },
      wards: {
        source: [
          { id: 'sw1', name: 'General Ward', wardType: 'general', dailyCharge: 1500, floorId: 'sf1', department: null, beds: [{ bedNumber: 'G1', bedType: 'standard' }, { bedNumber: 'G2', bedType: 'standard' }, { bedNumber: 'G3', bedType: 'electric' }] },
          { id: 'sw2', name: 'ICU', wardType: 'icu', dailyCharge: 8000, floorId: 'sf2', department: { name: 'Critical Care' }, beds: [{ bedNumber: 'I1', bedType: 'icu' }] },
          { id: 'sw3', name: 'Old Ward', wardType: null, dailyCharge: null, floorId: null, department: null, beds: [] },
        ],
        target: [
          { id: 'tw1', name: 'general ward', wardType: 'general', dailyCharge: 1200, floorId: 'tf1', isActive: true, beds: [{ bedNumber: 'g1' }] },
          { id: 'tw3', name: 'Old Ward', wardType: null, dailyCharge: null, isActive: false, beds: [] },
        ],
      },
      departments: [],
    });

    const rooms = section(await previewCopy(USER, request(['rooms'])), 'rooms');
    expect(rooms.counts).toEqual({ add: 5, overwrite: 1, same: 3, skip: 1 });
    expect(rooms.items).toEqual([
      expect.objectContaining({ type: 'floor', action: 'same', name: 'First Floor', note: 'Level 1 is "Level 1" in this hospital; its wards go there.' }),
      expect.objectContaining({ type: 'floor', action: 'add', name: 'Second Floor', detail: 'Level 2' }),
      expect.objectContaining({ type: 'ward', action: 'overwrite', name: 'General Ward', changes: [{ field: 'dailyCharge', label: 'Daily charge', from: 1200, to: 1500 }] }),
      expect.objectContaining({ type: 'beds', action: 'add', name: 'General Ward', detail: 'G2, G3', count: 2 }),
      expect.objectContaining({ type: 'ward', action: 'add', name: 'ICU', detail: 'ICU · ₹8,000.00/day', note: expect.stringContaining('Department "Critical Care" is not set up') }),
      expect.objectContaining({ type: 'beds', action: 'add', name: 'ICU', detail: 'I1', count: 1 }),
      expect.objectContaining({ type: 'ward', action: 'skip', name: 'Old Ward' }),
    ]);
    nothingWritten();
  });
});

describe('preview: roles', () => {
  it('adds the hospital\'s own roles, only adds permissions to a matching one, and leaves standard roles alone', async () => {
    const perm = (id: string, module: string, action: string) => ({ permissionId: id, permission: { module, action } });
    world({
      roles: {
        source: [
          { id: 'sr1', name: 'Billing Supervisor', description: 'Day desk', isSystemRole: false, rolePermissions: [perm('p2', 'billing', 'update'), perm('p1', 'billing', 'read')] },
          { id: 'sr2', name: 'Ward Clerk', description: null, isSystemRole: false, rolePermissions: [perm('p1', 'billing', 'read'), perm('p3', 'ipd', 'read')] },
          { id: 'sr3', name: 'Doctor', description: null, isSystemRole: false, rolePermissions: [] },
          { id: 'sr4', name: 'admin', description: null, isSystemRole: true, rolePermissions: [] },
        ],
        target: [
          { id: 'tr1', name: 'ward clerk', description: null, isSystemRole: false, rolePermissions: [{ permissionId: 'p1' }, { permissionId: 'p9' }] },
          { id: 'tr2', name: 'doctor', description: null, isSystemRole: true, rolePermissions: [] },
        ],
      },
    });

    const roles = section(await previewCopy(USER, request(['roles'])), 'roles');
    expect(roles.counts).toEqual({ add: 1, overwrite: 1, same: 0, skip: 1 });
    expect(roles.items).toEqual([
      expect.objectContaining({ action: 'add', name: 'Billing Supervisor', detail: '2 permissions' }),
      expect.objectContaining({
        action: 'overwrite',
        name: 'Ward Clerk',
        changes: [{ field: 'permissions', label: 'Permissions added', from: null, to: 'ipd:read' }],
        note: expect.stringContaining('none are taken away'),
      }),
      expect.objectContaining({ action: 'skip', name: 'Doctor', note: expect.stringContaining('standard role') }),
    ]);
  });
});

describe('run', () => {
  const SERVICES = {
    source: [
      tariff(SRC, { serviceName: 'CBC', basePrice: 400 }),
      tariff(SRC, { serviceName: 'X-Ray Chest', category: 'radiology', basePrice: 500, gstTreatment: 'exempt' }),
    ],
    target: [tariff(TGT, { serviceName: 'CBC', basePrice: 350, gstApproved: true })],
  };

  it('copies exactly what was previewed, under a lock, and records it in both hospitals', async () => {
    world({
      services: SERVICES,
      wards: { source: [{ id: 'sw1', name: 'ICU', wardType: 'icu', dailyCharge: 8000, floorId: null, department: null, beds: [{ bedNumber: 'I1', bedType: 'icu' }] }], target: [] },
      roles: { source: [{ id: 'sr1', name: 'Billing Supervisor', description: null, isSystemRole: false, rolePermissions: [{ permissionId: 'p1', permission: { module: 'billing', action: 'read' } }] }], target: [] },
    });
    const masters = ['services', 'tariffs', 'rooms', 'roles'];
    const { fingerprint } = await previewCopy(USER, request(masters));

    const result = await runCopy(USER, { ...request(masters), fingerprint });

    expect(p.$executeRaw).toHaveBeenCalledTimes(1);
    expect(p.$executeRaw.mock.calls[0][1]).toBe(`copy-masters:${TGT}`);

    // The new service arrives unapproved, in the target.
    const [{ data: newServices }] = p.serviceTariff.createMany.mock.calls[0];
    expect(newServices).toEqual([
      expect.objectContaining({ tenantId: TGT, serviceName: 'X-Ray Chest', basePrice: 500, gstTreatment: 'exempt', gstApproved: false, isActive: true }),
    ]);
    // The price changed; GST did not, so the approval stands.
    expect(p.serviceTariff.update).toHaveBeenCalledWith({ where: { id: `${TGT}-CBC` }, data: { basePrice: 400 } });

    const ward = p.ward.create.mock.calls[0][0].data;
    expect(ward).toMatchObject({ tenantId: TGT, name: 'ICU', wardType: 'icu', dailyCharge: 8000, totalBeds: 1, isActive: true });
    expect(p.bed.createMany).toHaveBeenCalledWith({
      data: [{ tenantId: TGT, wardId: ward.id, bedNumber: 'I1', bedType: 'icu', status: 'available' }],
    });

    const role = p.role.create.mock.calls[0][0].data;
    expect(role).toMatchObject({ tenantId: TGT, name: 'Billing Supervisor', isSystemRole: false });
    expect(p.rolePermission.createMany).toHaveBeenCalledWith({ data: [{ roleId: role.id, permissionId: 'p1' }], skipDuplicates: true });

    // One audit row in each hospital, with the actor, about the same copy.
    expect(p.auditLog.create).toHaveBeenCalledTimes(2);
    const [inTarget, inSource] = p.auditLog.create.mock.calls.map((c: any) => c[0].data);
    expect(inTarget).toMatchObject({
      tenantId: TGT, userId: USER, action: 'update', entityType: 'master_copy', entityId: result.copyId,
      description:
        'Masters copied from Akshit Hospital (CEQJN9). Services: 1 service added. Tariffs: 1 tariff overwritten. '
        + 'Rooms: 1 ward, 1 bed added. Roles: 1 role added.',
    });
    expect(inTarget.newValues.sections.find((s: any) => s.master === 'tariffs').items[0].changes)
      .toEqual([{ field: 'basePrice', label: 'Price', from: 350, to: 400 }]);
    expect(inSource).toMatchObject({
      tenantId: SRC, userId: USER, action: 'read', entityType: 'master_copy', entityId: result.copyId,
      description: expect.stringContaining('Masters copied to Kunal Hospital (QS3Z9E)'),
    });

    expect(result.totals).toMatchObject({ add: 4, overwrite: 1 });
    for (const [model, fn] of DELETES) expect(p[model][fn], `${model}.${fn}`).not.toHaveBeenCalled();
  });

  it('withdraws the GST approval when the copy changes the classification', async () => {
    world({
      services: {
        source: [tariff(SRC, { serviceName: 'CBC', basePrice: 350, gstRatePercent: 5 })],
        target: [tariff(TGT, { serviceName: 'CBC', basePrice: 350, gstApproved: true })],
      },
    });
    const { fingerprint } = await previewCopy(USER, request(['tariffs']));
    await runCopy(USER, { ...request(['tariffs']), fingerprint });
    expect(p.serviceTariff.update).toHaveBeenCalledWith({
      where: { id: `${TGT}-CBC` }, data: { gstRatePercent: 5, gstApproved: false },
    });
  });

  it('refuses when anything changed after the preview, and copies nothing', async () => {
    world({ services: SERVICES });
    const { fingerprint } = await previewCopy(USER, request(['services', 'tariffs']));
    // Someone edits the target's price in between.
    world({ services: { ...SERVICES, target: [tariff(TGT, { serviceName: 'CBC', basePrice: 380, gstApproved: true })] } });

    expect(await refusal(runCopy(USER, { ...request(['services', 'tariffs']), fingerprint })))
      .toMatchObject({ status: 409, code: 'PREVIEW_OUT_OF_DATE' });
    nothingWritten();
  });

  it('refuses a run with nothing to add or overwrite', async () => {
    world({ services: { source: [tariff(SRC, { serviceName: 'CBC' })], target: [tariff(TGT, { serviceName: 'CBC' })] } });
    const { fingerprint, totals } = await previewCopy(USER, request(['services', 'tariffs']));
    expect(totals).toMatchObject({ add: 0, overwrite: 0 });

    const r = await refusal(runCopy(USER, { ...request(['services', 'tariffs']), fingerprint }));
    expect(r).toMatchObject({ status: 400, code: 'NOTHING_TO_COPY' });
    expect(r.message).toContain('Kunal Hospital already has everything selected');
    nothingWritten();
  });
});

describe('input checks', () => {
  const body = (over: Record<string, unknown> = {}) => ({ body: { sourceTenantId: SRC, targetTenantId: TGT, masters: ['rooms'], ...over } });
  const firstError = (schema: any, input: unknown) => {
    const r = schema.safeParse(input);
    return r.success ? null : r.error.issues[0].message;
  };

  it('accepts a well-formed request', () => {
    expect(firstError(copyMastersPreviewSchema, body())).toBeNull();
    expect(firstError(copyMastersRunSchema, body({ fingerprint: 'f'.repeat(64) }))).toBeNull();
  });

  it('rejects bad input with a clear reason', () => {
    expect(firstError(copyMastersPreviewSchema, body({ masters: [] }))).toBe('Pick at least one master to copy');
    expect(firstError(copyMastersPreviewSchema, body({ masters: ['patients'] }))).toBe('Masters can be services, tariffs, rooms or roles');
    expect(firstError(copyMastersPreviewSchema, body({ targetTenantId: SRC }))).toContain('same hospital');
    expect(firstError(copyMastersPreviewSchema, body({ sourceTenantId: 'abc' }))).toBe('Pick the hospital to copy from');
    expect(firstError(copyMastersRunSchema, body())).toBe('Preview the copy first');
    expect(firstError(copyMastersRunSchema, body({ targetTenantId: OTHER, fingerprint: 'nope' }))).toBe('Preview the copy first');
  });
});
