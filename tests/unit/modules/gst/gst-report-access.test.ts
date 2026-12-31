import { describe, it, expect } from 'vitest';
import { GST_REPORT_ROLES } from '../../../../src/modules/gst/gst.routes';
import { requireRoles } from '../../../../src/middleware/authorize';

// Item 224: GST reports are for the Hospital Admin and Hospital Manager only.

const run = (roles: string[]) =>
  new Promise<unknown>((resolve) => {
    requireRoles(...GST_REPORT_ROLES)({ user: { roles } } as never, {} as never, (err?: unknown) => resolve(err));
  });

describe('GST report access (item 224)', () => {
  it('lets the Hospital Admin, the Hospital Manager and the super admin in', async () => {
    for (const role of ['admin', 'hospital_manager', 'super_admin']) expect(await run([role])).toBeUndefined();
  });

  it('turns away the cashier, front desk, billing admin and insurance staff', async () => {
    for (const role of ['cashier', 'front_desk', 'billing_admin', 'insurance_staff', 'doctor']) {
      expect(await run([role])).toMatchObject({ statusCode: 403 });
    }
  });
});
