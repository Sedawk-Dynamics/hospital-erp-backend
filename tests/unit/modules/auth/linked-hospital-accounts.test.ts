import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';

// Gap #002: one person, several hospitals. A doctor added to two hospitals
// with the same email signs in once, sees a card for each, and inside a
// hospital sees only that hospital. Sharing an email is never enough on its
// own: the password decides which accounts open, and only the owner's own
// sign-in account claims the owner's hospitals.

// Passwords: a hash is "h:<password>", or "h:<password>#<salt>" when hashed
// separately (bcrypt salts differ), so equal passwords can have different hashes.
vi.mock('bcryptjs', () => ({
  default: {
    hash: vi.fn(async (pw: string) => `h:${pw}#new`),
    compare: vi.fn(async (pw: string, hash: string) => hash.split('#')[0] === `h:${pw}`),
  },
}));
vi.mock('jsonwebtoken', () => ({
  default: { sign: vi.fn(() => 'signed-token'), verify: vi.fn() },
}));
vi.mock('otplib', () => ({ authenticator: { verify: vi.fn(() => false), generateSecret: vi.fn(), keyuri: vi.fn() } }));

import jwt from 'jsonwebtoken';
import { authService } from '../../../../src/modules/auth/auth.service';
import { hospitalsService } from '../../../../src/modules/hospitals/hospitals.service';
import { usersService } from '../../../../src/modules/users/users.service';
import { authenticate } from '../../../../src/middleware/authenticate';
import { mockRequest, mockResponse } from '../../../helpers';

const p = prisma as any;

const AKSHIT = { id: 't-akshit', name: 'Akshit Hospital', slug: 'akshit-hospital', hospitalCode: 'CEQJN9', isActive: true, createdAt: new Date(), updatedAt: new Date() };
const KUNAL = { id: 't-kunal', name: 'Kunal Hospital', slug: 'kunal-hospital', hospitalCode: 'QS3Z9E', isActive: true, createdAt: new Date(), updatedAt: new Date() };
const OTHER = { id: 't-other', name: 'Other Owner Hospital', slug: 'other', hospitalCode: 'OTHER1', isActive: true, createdAt: new Date(), updatedAt: new Date() };
const PLATFORM = { id: 't-platform', name: 'Platform', slug: '__platform__', hospitalCode: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };

const role = (name: string) => ({ role: { id: `r-${name}`, name } });

function account(id: string, tenant: typeof AKSHIT, passwordHash: string, over: Record<string, unknown> = {}) {
  return {
    id, email: 'doctor@akshit.test', firstName: 'Doctor', lastName: 'Test', phone: null, passwordHash,
    tenantId: tenant.id, tenant, isActive: true, is2faEnabled: false, twoFaSecret: null,
    userRoles: [role('doctor')], createdAt: new Date(), ...over,
  };
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code, message: err.message };
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  vi.clearAllMocks();
  p.user.findMany.mockReset();
  p.user.findUnique.mockReset();
  p.user.findFirst.mockReset();
  p.tenantOwner.findFirst.mockReset();
  p.tenantOwner.findMany.mockReset();
  p.user.findMany.mockResolvedValue([]);
  p.loginAuditLog.create.mockResolvedValue({});
});

describe('signing in with an email used in more than one hospital', () => {
  it('a password that opens both accounts signs in, and links them for switching', async () => {
    // Added separately in each hospital with the same password: different hashes.
    const a = account('u-akshit', AKSHIT, 'h:abc123#1');
    const k = account('u-kunal', KUNAL, 'h:abc123#2');
    p.user.findMany.mockResolvedValueOnce([a, k]);

    const result = await authService.login({ email: 'doctor@akshit.test', password: 'abc123' } as any);

    expect(result.user.id).toBe('u-akshit');
    expect(result.user.tenant.id).toBe('t-akshit');
    // Kunal's account takes the same hash, so the two are now linked.
    expect(p.user.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['u-kunal'] } }, data: { passwordHash: 'h:abc123#1' } });
  });

  it('a password that opens one account goes straight into that hospital, linking nothing', async () => {
    const a = account('u-akshit', AKSHIT, 'h:abc123#1');
    const k = account('u-kunal', KUNAL, 'h:xyz789#2');
    p.user.findMany.mockResolvedValueOnce([a, k]);

    const result = await authService.login({ email: 'doctor@akshit.test', password: 'xyz789' } as any);

    expect(result.user.id).toBe('u-kunal');
    expect(result.user.tenant.id).toBe('t-kunal');
    expect(p.user.updateMany).not.toHaveBeenCalled();
  });

  it('an account another hospital made with the doctor email opens only itself', async () => {
    const doctor = account('u-akshit', AKSHIT, 'h:abc123#1');
    const fake = account('u-fake', OTHER, 'h:hack999#9');
    p.user.findMany.mockResolvedValueOnce([doctor, fake]);
    const asImpostor = await authService.login({ email: 'doctor@akshit.test', password: 'hack999' } as any);
    expect(asImpostor.user.tenant.id).toBe('t-other');

    p.user.findMany.mockResolvedValueOnce([doctor, fake]);
    const asDoctor = await authService.login({ email: 'doctor@akshit.test', password: 'abc123' } as any);
    expect(asDoctor.user.tenant.id).toBe('t-akshit');
    // Neither sign-in linked the other person's account.
    expect(p.user.updateMany).not.toHaveBeenCalled();
  });

  it('skips a deactivated account, and refuses a password that opens nothing', async () => {
    const off = account('u-akshit', AKSHIT, 'h:abc123#1', { isActive: false });
    const k = account('u-kunal', KUNAL, 'h:abc123#2');
    p.user.findMany.mockResolvedValueOnce([off, k]);
    expect((await authService.login({ email: 'doctor@akshit.test', password: 'abc123' } as any)).user.id).toBe('u-kunal');
    expect(p.user.updateMany).not.toHaveBeenCalled();

    p.user.findMany.mockResolvedValueOnce([account('u-akshit', AKSHIT, 'h:abc123#1'), k]);
    expect(await refusal(authService.login({ email: 'doctor@akshit.test', password: 'wrong' } as any)))
      .toMatchObject({ status: 401, message: 'Invalid credentials' });
  });

  it('an owner email still signs in to the owner account only', async () => {
    const owner = account('u-owner', PLATFORM, 'h:owner#1', { email: 'akshit@gmail.com', userRoles: [role('admin')] });
    const copy = account('u-copy', AKSHIT, 'h:owner#1', { email: 'akshit@gmail.com', userRoles: [role('admin')] });
    p.user.findMany.mockResolvedValueOnce([copy, owner]);
    const result = await authService.login({ email: 'akshit@gmail.com', password: 'owner' } as any);
    expect(result.user.id).toBe('u-owner');
    expect(p.user.updateMany).not.toHaveBeenCalled();
  });
});

describe('My Hospitals and switching, for staff', () => {
  const a = account('u-akshit', AKSHIT, 'h:abc123#1');
  const k = account('u-kunal', KUNAL, 'h:abc123#1');

  it('lists only the hospitals of the linked accounts', async () => {
    p.user.findUnique.mockResolvedValue({ id: 'u-akshit', email: a.email, passwordHash: a.passwordHash, tenant: { slug: 'akshit-hospital' } });
    p.user.findMany.mockResolvedValue([a, k]);

    const list = await hospitalsService.listMyHospitals('u-akshit');

    expect(list.map((h: any) => [h.name, h.role])).toEqual([['Akshit Hospital', 'doctor'], ['Kunal Hospital', 'doctor']]);
    // Linked means same email AND same password hash, active, in an active hospital.
    expect(p.user.findMany.mock.calls.at(-1)[0].where).toEqual({
      email: 'doctor@akshit.test',
      passwordHash: 'h:abc123#1',
      isActive: true,
      tenant: { isActive: true, slug: { not: '__platform__' } },
    });
    expect(p.tenantOwner.findMany).not.toHaveBeenCalled();
  });

  it('switching opens their own account in that hospital, with its role there', async () => {
    p.user.findUnique.mockResolvedValue({ id: 'u-akshit', email: a.email, passwordHash: a.passwordHash, firstName: 'Doctor', lastName: 'Test', phone: null, isActive: true, tenant: { slug: 'akshit-hospital' } });
    p.user.findMany.mockResolvedValue([a, { ...k, userRoles: [role('consultant')] }]);

    const result = await hospitalsService.switchHospital('u-akshit', 't-kunal');

    expect(result.user.id).toBe('u-kunal');
    expect(result.user.tenantId).toBe('t-kunal');
    expect(result.user.roles).toEqual(['consultant']);
    expect(result.tenant).toMatchObject({ id: 't-kunal', name: 'Kunal Hospital', hospitalCode: 'QS3Z9E' });
    // The token is for that account and that hospital only.
    expect((jwt.sign as any).mock.calls[0][0]).toMatchObject({ userId: 'u-kunal', tenantId: 't-kunal', roles: ['consultant'] });
  });

  it('refuses a hospital where they have no linked account', async () => {
    p.user.findUnique.mockResolvedValue({ id: 'u-akshit', email: a.email, passwordHash: a.passwordHash, isActive: true, tenant: { slug: 'akshit-hospital' } });
    p.user.findMany.mockResolvedValue([a]);
    expect(await refusal(hospitalsService.switchHospital('u-akshit', 't-kunal')))
      .toMatchObject({ status: 403, code: 'NO_HOSPITAL_ACCESS' });
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it('will not skip the two-step code of the other account', async () => {
    p.user.findUnique.mockResolvedValue({ id: 'u-akshit', email: a.email, passwordHash: a.passwordHash, isActive: true, tenant: { slug: 'akshit-hospital' } });
    p.user.findMany.mockResolvedValue([a, { ...k, is2faEnabled: true }]);
    expect(await refusal(hospitalsService.switchHospital('u-akshit', 't-kunal')))
      .toMatchObject({ status: 403, code: 'TWO_FACTOR_SIGN_IN' });
  });

  it('an account that only shares the owner email cannot open the owner hospitals', async () => {
    // Staff account somewhere, with the owner's email; TenantOwner would match by email.
    p.user.findUnique.mockResolvedValue({ id: 'u-staff', email: 'akshit@gmail.com', passwordHash: 'h:x#1', isActive: true, tenant: { slug: 'other' } });
    p.tenantOwner.findFirst.mockResolvedValue({ id: 'own-1' });
    p.user.findMany.mockResolvedValue([]);
    expect(await refusal(hospitalsService.switchHospital('u-staff', 't-akshit')))
      .toMatchObject({ status: 403, code: 'NO_HOSPITAL_ACCESS' });
    expect(p.tenantOwner.findFirst).not.toHaveBeenCalled();
    expect(jwt.sign).not.toHaveBeenCalled();
  });
});

describe('a session sees only its own hospital', () => {
  async function run(roles: string[], header: string, owns = false) {
    (jwt.verify as any).mockReturnValue({ userId: 'u-1', tenantId: 't-akshit', email: 'x@y.z', roles });
    p.tenant.findUnique.mockResolvedValue({ id: header, isActive: true });
    p.tenantOwner.findFirst.mockResolvedValue(owns ? { id: 'own-1' } : null);
    const req = mockRequest({ headers: { authorization: 'Bearer t', 'x-tenant-id': header } as any });
    const next = vi.fn();
    await authenticate(req, mockResponse(), next);
    expect(next).toHaveBeenCalledWith();
    return req.user!.tenantId;
  }

  it('a hospital admin cannot move into another hospital by sending its id', async () => {
    expect(await run(['admin'], 't-kunal')).toBe('t-akshit');
    expect(p.tenantOwner.findFirst).toHaveBeenCalledWith({ where: { userId: 'u-1', tenantId: 't-kunal' }, select: { id: true } });
  });

  it('the owner can, for a hospital their own account owns', async () => {
    expect(await run(['admin'], 't-kunal', true)).toBe('t-kunal');
  });

  it('the super admin can; staff never can', async () => {
    expect(await run(['super_admin'], 't-kunal')).toBe('t-kunal');
    expect(await run(['doctor'], 't-kunal', true)).toBe('t-akshit');
  });
});

describe('adding the same person in another hospital of the owner', () => {
  const FORM = { email: 'doctor@akshit.test', firstName: 'Doctor', lastName: 'Test', roleIds: ['r-doc'] };

  beforeEach(() => {
    p.role.findMany.mockResolvedValue([{ id: 'r-doc', name: 'doctor' }]);
    p.user.findFirst.mockResolvedValue(undefined);
    p.user.create.mockImplementation(async ({ data }: any) => ({ id: 'u-new', email: data.email, tenantId: data.tenantId }));
  });

  it('with no password given, reuses their existing one, so one sign-in opens both', async () => {
    // Kunal's owner also owns Akshit, where the doctor already works.
    p.tenantOwner.findMany
      .mockResolvedValueOnce([{ userId: 'owner-1' }])
      .mockResolvedValueOnce([{ tenantId: 't-akshit' }]);
    p.user.findMany.mockResolvedValue([account('u-akshit', AKSHIT, 'h:abc123#1')]);

    const created = await usersService.create('t-kunal', FORM as any);

    expect(p.user.create.mock.calls[0][0].data).toMatchObject({ tenantId: 't-kunal', email: 'doctor@akshit.test', passwordHash: 'h:abc123#1' });
    expect(created.linkedHospitals).toEqual(['Akshit Hospital']);
    // Only the owner's other hospitals were searched.
    expect(p.user.findMany.mock.calls[0][0].where).toMatchObject({ email: 'doctor@akshit.test', tenantId: { in: ['t-akshit'] } });
  });

  it('asks for a password when the person works in no other hospital of this owner', async () => {
    p.tenantOwner.findMany.mockResolvedValueOnce([{ userId: 'owner-1' }]).mockResolvedValueOnce([]);
    expect(await refusal(usersService.create('t-kunal', FORM as any)))
      .toMatchObject({ status: 400, code: 'PASSWORD_REQUIRED' });
    expect(p.user.create).not.toHaveBeenCalled();
  });

  it('never links to an owner email', async () => {
    p.user.findFirst.mockImplementation(async (args: any) => (args?.where?.tenant ? { id: 'u-owner' } : undefined));
    expect(await refusal(usersService.create('t-kunal', { ...FORM, email: 'akshit@gmail.com' } as any)))
      .toMatchObject({ status: 400, code: 'PASSWORD_REQUIRED' });
  });

  it('with a password given, that password is used', async () => {
    await usersService.create('t-kunal', { ...FORM, password: 'Typed1234' } as any);
    expect(p.user.create.mock.calls[0][0].data.passwordHash).toBe('h:Typed1234#new');
  });
});

describe('a password change keeps linked accounts together', () => {
  it('changes it in the linked accounts, and not in an account another hospital made with this email', async () => {
    p.user.findUnique.mockResolvedValue({ id: 'u-akshit', email: 'doctor@akshit.test', tenantId: 't-akshit' });
    p.user.findMany.mockResolvedValue([
      { id: 'u-akshit', passwordHash: 'h:abc123#1', tenant: { slug: 'akshit-hospital' } },
      { id: 'u-kunal', passwordHash: 'h:abc123#1', tenant: { slug: 'kunal-hospital' } },
      { id: 'u-fake', passwordHash: 'h:hack999#9', tenant: { slug: 'other' } },
    ]);

    await authService.changePassword('u-akshit', { currentPassword: 'abc123', newPassword: 'NewPass123' } as any);

    expect(p.user.update).toHaveBeenCalledWith({ where: { id: 'u-akshit' }, data: { passwordHash: 'h:NewPass123#new' } });
    expect(p.user.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['u-kunal'] } }, data: { passwordHash: 'h:NewPass123#new' } });
  });

  it('a reset by emailed link moves the linked accounts to the new password too', async () => {
    p.user.findFirst.mockResolvedValue({ id: 'u-akshit', email: 'doctor@akshit.test', passwordHash: 'h:abc123#1', tenantId: 't-akshit' });
    p.user.findMany.mockResolvedValue([]);

    await authService.resetPassword({ token: 'tok', newPassword: 'NewPass123' } as any);

    expect(p.user.updateMany).toHaveBeenCalledWith({
      where: { email: 'doctor@akshit.test', passwordHash: 'h:abc123#1', id: { not: 'u-akshit' }, tenant: { slug: { not: '__platform__' } } },
      data: { passwordHash: 'h:NewPass123#new' },
    });
  });
});
