import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { prisma } from '../../../src/config/database';
import { getRolePermissions, SYSTEM_ROLE_NAMES } from '../../../src/shared/role-permissions';
import { userRouter, roleRouter } from '../../../src/modules/users/users.routes';
import { bankLinkingRoutes } from '../../../src/modules/bank-linking/bank-linking.routes';
import { hospitalSettingsRoutes } from '../../../src/modules/hospital-settings/hospital-settings.routes';
import { hospitalsRoutes } from '../../../src/modules/hospitals/hospitals.routes';
import { errorHandler } from '../../../src/middleware/errorHandler';

// The Hospital Manager runs one hospital: everything the hospital admin does
// there, except staff accounts and roles, which they may only view. Bank and
// payout settings, and the owner's own features (adding hospitals, copying
// masters between them), stay with the admin and owner.

const p = prisma as any;
const matrix = getRolePermissions();
const ID = '11111111-1111-4111-8111-111111111111';

const has = (role: string, module: string, action: string) =>
  (matrix[role] ?? []).some((x) => x.module === module && x.action === action);

let roles: string[] = [];

/** The permission lookup, answered from the canonical role map the way the
 *  database answers it once a hospital's roles are seeded from that map. */
function seedPermissionsFromMap() {
  p.rolePermission.findFirst.mockImplementation(async ({ where }: any) =>
    roles.some((r) => has(r, where.permission.module, where.permission.action)) ? { id: 'rp' } : null,
  );
}

function appAs(asRoles: string[]) {
  roles = asRoles;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: unknown }).user = { userId: 'u-1', tenantId: 't-1', email: 'm@x.in', roles: asRoles };
    next();
  });
  app.use('/users', userRouter);
  app.use('/roles', roleRouter);
  app.use('/bank-linking', bankLinkingRoutes);
  app.use('/hospital-settings', hospitalSettingsRoutes);
  app.use('/hospitals', hospitalsRoutes);
  app.use(errorHandler);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  seedPermissionsFromMap();
});

describe('the Hospital Manager role', () => {
  it('is set up in every hospital, new ones included', () => {
    expect(SYSTEM_ROLE_NAMES).toContain('hospital_manager');
  });

  it('holds every admin permission except changing staff accounts and roles', () => {
    const admin = matrix.admin.map((x) => `${x.module}:${x.action}`);
    const manager = new Set(matrix.hospital_manager.map((x) => `${x.module}:${x.action}`));
    const missing = admin.filter((k) => !manager.has(k)).sort();

    expect(missing).toEqual([
      'roles:approve', 'roles:create', 'roles:delete', 'roles:update',
      'users:approve', 'users:create', 'users:delete', 'users:update',
    ]);
    // ...and nothing the admin does not have.
    expect([...manager].every((k) => admin.includes(k))).toBe(true);
    // Viewing staff and roles stays.
    for (const k of ['users:read', 'users:export', 'roles:read']) expect(manager.has(k), k).toBe(true);
  });
});

describe('staff accounts and roles: view only', () => {
  it('refuses adding, editing, deactivating or deleting staff', async () => {
    const app = appAs(['hospital_manager']);
    const calls = [
      request(app).post('/users').send({}),
      request(app).put(`/users/${ID}`).send({ isActive: false }),
      request(app).delete(`/users/${ID}`),
      request(app).post(`/users/${ID}/roles`).send({}),
      request(app).delete(`/users/${ID}/roles/${ID}`),
      request(app).get('/users/linked-account?email=a@b.co'),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(403);
    expect(p.user.create).not.toHaveBeenCalled();
    expect(p.user.update).not.toHaveBeenCalled();
  });

  it('refuses creating or changing roles and their permissions', async () => {
    const app = appAs(['hospital_manager']);
    const calls = [
      request(app).post('/roles').send({}),
      request(app).put(`/roles/${ID}`).send({}),
      request(app).post(`/roles/${ID}/permissions`).send({}),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(403);
  });

  it('lets them see the staff list', async () => {
    const res = await request(appAs(['hospital_manager'])).get('/users');
    expect(res.status).not.toBe(403);
  });

  it('still lets the admin add staff', async () => {
    const res = await request(appAs(['admin'])).post('/users').send({});
    expect(res.status).not.toBe(403);
  });
});

describe('what stays with the admin and owner', () => {
  it('refuses the bank and payout account', async () => {
    const app = appAs(['hospital_manager']);
    expect((await request(app).post('/bank-linking/link').send({})).status).toBe(403);
    expect((await request(app).delete('/bank-linking/unlink')).status).toBe(403);
  });

  it('refuses adding hospitals and copying masters between them', async () => {
    const app = appAs(['hospital_manager']);
    expect((await request(app).post('/hospitals').send({})).status).toBe(403);
    expect((await request(app).post('/hospitals/copy-masters/preview').send({})).status).toBe(403);
  });

  it('lets them change the hospital settings the admin changes', async () => {
    const res = await request(appAs(['hospital_manager'])).put('/hospital-settings/registration-fee').send({});
    expect(res.status).not.toBe(403);
  });
});
