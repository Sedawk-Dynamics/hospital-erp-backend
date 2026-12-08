import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import { getGroupKpis, kpiWindow } from '../../../../src/modules/hospitals/group-kpis.service';

// Combined KPIs for a hospital owner (gap #002, step 3).

const p = prisma as any;

const OWNER = 'owner-1';
const A = { id: 't-a', name: 'Akshit Hospital', slug: 'akshit-hospital', hospitalCode: 'HB6BE8', city: 'Dehradun', isActive: true };
const B = { id: 't-b', name: 'Kunal Hospital', slug: 'kunal-hospital', hospitalCode: 'EPWX8L', city: null, isActive: true };

/** The owner's own sign-in account (a platform account) holds these hospitals. */
function ownerOf(...tenants: (typeof A)[]) {
  p.user.findUnique.mockResolvedValue({ id: OWNER, tenant: { slug: '__platform__' } });
  p.tenantOwner.findMany.mockResolvedValue(tenants.map((tenant) => ({ tenant })));
}

const sum = (tenantId: string, amount: number) => ({ tenantId, _sum: { amount } });
const count = (tenantId: string, n: number) => ({ tenantId, _count: { _all: n } });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('kpiWindow: IST days ending today', () => {
  const now = new Date('2026-12-04T20:00:00.000Z'); // 05 Dec 01:30 IST

  it('counts by the IST calendar day, not UTC', () => {
    const w = kpiWindow('today', now);
    expect([w.from, w.to]).toEqual(['2026-12-05', '2026-12-05']);
    expect(w.gte.toISOString()).toBe('2026-12-04T18:30:00.000Z');
    expect(w.lte.toISOString()).toBe('2026-12-05T18:29:59.999Z');
  });

  it('takes the last 7 days including today, and this month so far', () => {
    expect(kpiWindow('week', now).from).toBe('2026-11-29');
    expect(kpiWindow('month', now).from).toBe('2026-12-01');
    expect(kpiWindow('month', now).to).toBe('2026-12-05');
  });
});

describe('getGroupKpis', () => {
  it('reads only the hospitals held by the owner sign-in account itself', async () => {
    ownerOf(A, B);
    await getGroupKpis(OWNER, 'today');

    expect(p.tenantOwner.findMany.mock.calls[0][0].where).toEqual({
      userId: { in: [OWNER] },
      tenant: { slug: { not: '__platform__' } },
    });
    for (const call of p.payment.groupBy.mock.calls) {
      expect(call[0].where.tenantId).toEqual({ in: ['t-a', 't-b'] });
    }
  });

  it('gives each hospital its four figures and adds them up', async () => {
    ownerOf(A, B);
    p.payment.groupBy
      .mockResolvedValueOnce([sum('t-a', 1500.5), sum('t-b', 499.25)]) // revenue
      .mockResolvedValueOnce([sum('t-b', 2000)]); // advances
    p.visit.groupBy.mockResolvedValue([count('t-a', 12), count('t-b', 3)]);
    p.admission.groupBy
      .mockResolvedValueOnce([count('t-a', 4)]) // in a bed now
      .mockResolvedValueOnce([count('t-a', 2), count('t-b', 1)]); // began in the period
    p.bed.groupBy
      .mockResolvedValueOnce([count('t-a', 10), count('t-b', 6)]) // all beds
      .mockResolvedValueOnce([count('t-a', 4), count('t-b', 0)]); // occupied

    const out = await getGroupKpis(OWNER, 'week');

    expect(out.hospitals.map((h) => [h.name, h.collections, h.advances, h.opdVisits, h.admittedNow, h.newAdmissions, h.beds])).toEqual([
      ['Akshit Hospital', 1500.5, 0, 12, 4, 2, { total: 10, occupied: 4, occupancyPercent: 40 }],
      ['Kunal Hospital', 499.25, 2000, 3, 0, 1, { total: 6, occupied: 0, occupancyPercent: 0 }],
    ]);
    expect(out.totals).toEqual({
      hospitals: 2,
      collections: 1999.75,
      advances: 2000,
      opdVisits: 15,
      admittedNow: 4,
      newAdmissions: 3,
      beds: { total: 16, occupied: 4, occupancyPercent: 25 },
    });
    expect(out.period).toBe('week');
  });

  it('uses the dashboard\'s rules: revenue on real bills, OP visits, active admissions', async () => {
    ownerOf(A);
    await getGroupKpis(OWNER, 'today');

    const [revenue, advances] = p.payment.groupBy.mock.calls.map((c: any[]) => c[0].where);
    expect(revenue).toMatchObject({ status: 'completed', paymentType: { not: 'refund' }, bill: { billNumber: { not: { startsWith: 'ADV-' } } } });
    expect(advances).toMatchObject({ paymentType: 'advance', bill: { billNumber: { startsWith: 'ADV-' } } });
    expect(p.visit.groupBy.mock.calls[0][0].where.visitType).toBe('op');
    expect(p.admission.groupBy.mock.calls[0][0].where.status).toEqual({ in: ['admitted', 'ready_to_discharge'] });
    expect(p.bed.groupBy.mock.calls[1][0].where.status).toBe('occupied');
  });

  it('shows no occupancy for a hospital with no beds, rather than 0%', async () => {
    ownerOf(B);
    const out = await getGroupKpis(OWNER, 'today');
    expect(out.hospitals[0].beds).toEqual({ total: 0, occupied: 0, occupancyPercent: null });
    expect(out.totals.beds.occupancyPercent).toBeNull();
  });

  it('gives nothing to an account in some hospital that only shares the owner email', async () => {
    // Any hospital can create an account with any email; that is not the owner.
    p.user.findUnique.mockResolvedValue({ id: 'staff-with-owner-email', tenant: { slug: 'other-hospital' } });
    p.tenantOwner.findMany.mockResolvedValue([{ tenant: A }]);
    const out = await getGroupKpis('staff-with-owner-email', 'today');
    expect(out.hospitals).toEqual([]);
    expect(p.tenantOwner.findMany).not.toHaveBeenCalled();
    expect(p.payment.groupBy).not.toHaveBeenCalled();
  });

  it('lists a hospital once even when it is linked twice', async () => {
    ownerOf(A, A, B);
    const out = await getGroupKpis(OWNER, 'today');
    expect(out.hospitals.map((h) => h.id)).toEqual(['t-a', 't-b']);
  });

  it('returns nothing, and runs no figures, for someone who owns no hospital', async () => {
    ownerOf();
    const out = await getGroupKpis(OWNER, 'today');
    expect(out.hospitals).toEqual([]);
    expect(out.totals.hospitals).toBe(0);
    expect(p.payment.groupBy).not.toHaveBeenCalled();
  });
});
