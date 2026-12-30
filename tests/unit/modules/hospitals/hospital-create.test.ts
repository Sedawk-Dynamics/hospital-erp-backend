import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';

// Gap #002: a hospital owner adds hospitals on their own, up to their plan's
// limit, with no super admin approval. The platform team sets up the first.

vi.mock('../../../../src/shared/subscription-utils', () => ({ getEffectiveSubscription: vi.fn() }));
vi.mock('../../../../src/modules/tenants/tenants.service', () => ({
  tenantsService: { bootstrapRolesAndPermissions: vi.fn() },
}));
vi.mock('../../../../src/modules/communication/notification-writer', () => ({ writeNotificationOnce: vi.fn() }));

import { hospitalsService } from '../../../../src/modules/hospitals/hospitals.service';
import { getEffectiveSubscription } from '../../../../src/shared/subscription-utils';
import { writeNotificationOnce } from '../../../../src/modules/communication/notification-writer';

const p = prisma as any;
const sub = getEffectiveSubscription as any;
const notify = writeNotificationOnce as any;

const OWNER = 'owner-1';
const EMAIL = 'Owner@Example.com';
const FORM = {
  name: 'Kunal Hospital', city: 'Dehradun', state: 'Uttarakhand', phone: '9410372251',
  licenseNumber: 'UK-2026-77', hfrId: 'IN0510000123', website: 'https://kunal.example',
};

const plan = (maxHospitals: number | null, over: Record<string, unknown> = {}) => ({
  status: 'active', endDate: null, planId: 'plan-1', plan: { maxHospitals, features: {} }, ...over,
});

/** An owner with `owned` hospitals, and the count seen again under the lock. */
function owner({ owned = 1, ownedUnderLock = owned, superAdmin = false, takenSlugs = [] as string[] } = {}) {
  p.user.findUnique.mockResolvedValue({ email: EMAIL });
  p.user.findMany.mockImplementation(async (args: any) =>
    args?.where?.email ? [{ id: OWNER }, { id: 'owner-hospital-login' }] : [{ id: 'sa-1', tenantId: 'platform' }],
  );
  p.userRole.findFirst.mockResolvedValue(superAdmin ? { id: 'ur-1' } : undefined);
  p.tenantOwner.count.mockReset();
  p.tenantOwner.count.mockResolvedValueOnce(owned).mockResolvedValueOnce(ownedUnderLock);
  p.tenant.findUnique.mockImplementation(async (args: any) =>
    args?.where?.slug && takenSlugs.includes(args.where.slug) ? { id: 'other' } : undefined,
  );
  p.tenant.create.mockImplementation(async ({ data }: any) => ({ id: 't-new', ...data }));
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code, message: err.message };
  }
  throw new Error('expected the add to be refused');
}

beforeEach(() => {
  vi.clearAllMocks();
  p.tenantOwner.count.mockReset();
});

describe('an owner adds a hospital without approval', () => {
  it('creates it at once, owned by them, with every detail they gave', async () => {
    owner({ owned: 1 });
    sub.mockResolvedValue(plan(3));

    const tenant: any = await hospitalsService.createHospital(OWNER, FORM as any);

    expect(tenant.id).toBe('t-new');
    expect(p.tenant.create.mock.calls[0][0].data).toMatchObject({
      name: 'Kunal Hospital', slug: 'kunal-hospital', city: 'Dehradun', isActive: true,
      licenseNumber: 'UK-2026-77', hfrId: 'IN0510000123', website: 'https://kunal.example',
    });
    expect(p.tenantOwner.create).toHaveBeenCalledWith({ data: { userId: OWNER, tenantId: 't-new' } });
  });

  it('starts with the same modules as a hospital made by demo approval', async () => {
    owner();
    sub.mockResolvedValue(plan(3));
    await hospitalsService.createHospital(OWNER, FORM as any);
    const keys = p.tenant.create.mock.calls[0][0].data.featureToggles.create.map((t: any) => t.featureKey);
    expect(keys).toEqual(expect.arrayContaining(['ip_management', 'reports']));
  });

  it('records who added it and tells the super admins, since nobody approves it', async () => {
    owner({ owned: 1 });
    sub.mockResolvedValue(plan(3));
    await hospitalsService.createHospital(OWNER, FORM as any);

    expect(p.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: 't-new', userId: OWNER, action: 'create', entityType: 'Hospital', entityId: 't-new',
      description: `Hospital "Kunal Hospital" added by its owner ${EMAIL}`,
    });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'platform', userId: 'sa-1', notificationType: 'system',
      referenceType: 'tenant', referenceId: 't-new', title: 'New hospital added',
    }));
  });

  it('allows any number on an unlimited plan', async () => {
    owner({ owned: 12 });
    sub.mockResolvedValue(plan(null));
    await expect(hospitalsService.createHospital(OWNER, FORM as any)).resolves.toBeTruthy();
  });

  it('gives a second hospital with a used name its own address instead of failing', async () => {
    owner({ takenSlugs: ['kunal-hospital'] });
    sub.mockResolvedValue(plan(3));
    await hospitalsService.createHospital(OWNER, FORM as any);
    expect(p.tenant.create.mock.calls[0][0].data.slug).toMatch(/^kunal-hospital-[a-z0-9]+$/);
  });

  it('refuses a slug the owner typed that is already taken', async () => {
    owner({ takenSlugs: ['kunal'] });
    sub.mockResolvedValue(plan(3));
    expect(await refusal(hospitalsService.createHospital(OWNER, { ...FORM, slug: 'kunal' } as any))).toMatchObject({ status: 409 });
  });
});

describe('what still stops an add', () => {
  it('the plan limit', async () => {
    owner({ owned: 3 });
    sub.mockResolvedValue(plan(3));
    expect(await refusal(hospitalsService.createHospital(OWNER, FORM as any))).toEqual({
      status: 403, code: 'HOSPITAL_LIMIT_REACHED',
      message: 'Hospital limit reached. Your plan allows up to 3 hospitals. Upgrade your plan to add more.',
    });
    expect(p.tenant.create).not.toHaveBeenCalled();
  });

  it('two adds at once: the count is taken again under a per-owner lock', async () => {
    // Passed the first check at 1 of 2, but another add finished meanwhile.
    owner({ owned: 1, ownedUnderLock: 2 });
    sub.mockResolvedValue(plan(2));

    expect(await refusal(hospitalsService.createHospital(OWNER, FORM as any))).toMatchObject({ code: 'HOSPITAL_LIMIT_REACHED' });
    expect(p.tenant.create).not.toHaveBeenCalled();
    const [, lockKey] = p.$executeRaw.mock.calls[0];
    expect(lockKey).toBe('hospital-create:owner@example.com');
  });

  it('owning no hospital: the first one comes from the platform team', async () => {
    owner({ owned: 0 });
    sub.mockResolvedValue(plan(3));
    expect(await refusal(hospitalsService.createHospital(OWNER, FORM as any))).toMatchObject({ status: 403, code: 'NOT_HOSPITAL_OWNER' });
  });

  it('no active plan, which used to mean no limit at all', async () => {
    owner({ owned: 1 });
    sub.mockResolvedValue(null);
    expect(await refusal(hospitalsService.createHospital(OWNER, FORM as any))).toMatchObject({ status: 403, code: 'PLAN_NOT_ACTIVE' });
    expect(p.tenant.create).not.toHaveBeenCalled();
  });

  it('a plan past its end date, even while it still reads active', async () => {
    owner({ owned: 1 });
    sub.mockResolvedValue(plan(3, { endDate: new Date(Date.now() - 86_400_000) }));
    expect(await refusal(hospitalsService.createHospital(OWNER, FORM as any))).toMatchObject({ code: 'PLAN_NOT_ACTIVE' });
  });
});

describe('the super admin', () => {
  it('needs no plan and no first hospital, and is not notified of their own add', async () => {
    owner({ owned: 0, superAdmin: true });
    sub.mockResolvedValue(null);
    await expect(hospitalsService.createHospital(OWNER, FORM as any)).resolves.toBeTruthy();
    expect(notify).not.toHaveBeenCalled();
    expect(p.auditLog.create.mock.calls[0][0].data.description).toBe('Hospital "Kunal Hospital" created by a super admin');
  });
});

describe('the limit the website shows', () => {
  it('says how many are used, the plan limit, and why one more cannot be added', async () => {
    owner({ owned: 3 });
    sub.mockResolvedValue(plan(3));
    expect(await hospitalsService.getHospitalLimit(OWNER)).toEqual({ current: 3, max: 3, canCreate: false, reason: 'limit' });

    owner({ owned: 1 });
    sub.mockResolvedValue(plan(3));
    expect(await hospitalsService.getHospitalLimit(OWNER)).toEqual({ current: 1, max: 3, canCreate: true, reason: null });

    owner({ owned: 0 });
    expect(await hospitalsService.getHospitalLimit(OWNER)).toMatchObject({ canCreate: false, reason: 'not_owner' });
  });

  it('reveals nothing about the caller beyond those four figures', async () => {
    owner({ owned: 1 });
    sub.mockResolvedValue(plan(3));
    expect(Object.keys(await hospitalsService.getHospitalLimit(OWNER)).sort()).toEqual(['canCreate', 'current', 'max', 'reason']);
  });
});
