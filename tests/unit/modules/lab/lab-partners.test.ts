import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import {
  buildPartnerStatement,
  createPartnerLab,
  istMonthWindow,
  outsourceLabOrder,
  recordPartnerPayment,
  setPartnerLabActive,
  voidPartnerPayment,
} from '../../../../src/modules/lab/lab-partners.service';

// Item 054: outside (partner) lab settlement.

const TENANT = 'tenant-1';
const USER = 'user-1';
const PARTNER = { id: 'p1', tenantId: TENANT, name: 'City Diagnostics', isActive: true };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('istMonthWindow', () => {
  it('covers the whole IST month, including the December roll-over', () => {
    const { start, end } = istMonthWindow('2026-12');
    expect(start.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(end.toISOString()).toBe('2026-12-31T18:29:59.999Z');
  });

  it('rejects a bad month', () => {
    expect(() => istMonthWindow('2026-13')).toThrow(/YYYY-MM/);
  });
});

describe('buildPartnerStatement', () => {
  const order = (over: Partial<any> = {}) => ({
    id: 'o1',
    createdAt: new Date('2026-12-02T05:00:00Z'),
    outsourcedAt: new Date('2026-12-02T06:00:00Z'),
    status: 'in_progress',
    partnerLabId: 'p1',
    patient: { firstName: 'Asha', lastName: 'Rao', mrn: 'MRN1' },
    labOrderItems: [
      { id: 'i1', status: 'pending', partnerCost: 350, test: { testName: 'Vitamin D', price: 900 } },
      { id: 'i2', status: 'pending', partnerCost: 200, test: { testName: 'TSH', price: 500 } },
      { id: 'i3', status: 'cancelled', partnerCost: 999, test: { testName: 'Dropped', price: 999 } },
    ],
    ...over,
  });

  it('works out owed, paid, balance and margin per test, ignoring voided payments and cancelled tests', () => {
    const s = buildPartnerStatement({
      partners: [{ id: 'p1', name: 'City Diagnostics', isActive: true }],
      orders: [order()],
      // Vitamin D was billed at a discount (₹800); TSH is not billed yet → list price.
      chargeByItem: new Map([['i1', 800]]),
      payments: [
        { id: 'pay1', partnerLabId: 'p1', amount: 300, paidOn: new Date(), mode: 'upi', reference: null, notes: null, isVoided: false, voidReason: null, createdAt: new Date() },
        { id: 'pay2', partnerLabId: 'p1', amount: 250, paidOn: new Date(), mode: 'cash', reference: null, notes: null, isVoided: true, voidReason: 'typo', createdAt: new Date() },
      ],
    });
    expect(s.lines).toHaveLength(2);
    expect(s.lines[0]).toMatchObject({ testName: 'Vitamin D', charge: 800, chargeSource: 'bill', partnerCost: 350, margin: 450 });
    expect(s.lines[1]).toMatchObject({ testName: 'TSH', charge: 500, chargeSource: 'list', partnerCost: 200, margin: 300 });
    expect(s.partners[0]).toMatchObject({ testsSent: 2, ordersSent: 1, owed: 550, paid: 300, balance: 250, charged: 1300, margin: 750 });
    expect(s.totals).toMatchObject({ owed: 550, paid: 300, balance: 250 });
  });

  it('keeps active partners on an empty month so it reads as "nothing sent", and drops idle inactive ones', () => {
    const s = buildPartnerStatement({
      partners: [
        { id: 'p1', name: 'Active Lab', isActive: true },
        { id: 'p2', name: 'Old Lab', isActive: false },
      ],
      orders: [],
      chargeByItem: new Map(),
      payments: [],
    });
    expect(s.partners.map((p) => p.name)).toEqual(['Active Lab']);
    expect(s.partners[0]).toMatchObject({ testsSent: 0, owed: 0, balance: 0 });
  });
});

describe('createPartnerLab', () => {
  it('refuses a duplicate name, whatever its case, and says how to fix a deactivated one', async () => {
    vi.mocked(prisma.partnerLab.findFirst).mockResolvedValue({ id: 'p9', isActive: false } as any);
    await expect(createPartnerLab(TENANT, USER, { name: 'city diagnostics' })).rejects.toThrow(/deactivated\. Reactivate it/);
    expect(prisma.partnerLab.create).not.toHaveBeenCalled();
  });

  it('creates and audits a new partner', async () => {
    vi.mocked(prisma.partnerLab.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.partnerLab.create).mockResolvedValue({ id: 'p1', name: 'City Diagnostics' } as any);
    await createPartnerLab(TENANT, USER, { name: '  City   Diagnostics ', phone: '' });
    expect(prisma.partnerLab.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tenantId: TENANT, name: 'City Diagnostics', phone: null, createdBy: USER }),
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'create', entityType: 'partner_lab', entityId: 'p1' }) }),
    );
  });
});

describe('setPartnerLabActive', () => {
  it('needs a reason to deactivate', async () => {
    vi.mocked(prisma.partnerLab.findFirst).mockResolvedValue(PARTNER as any);
    await expect(setPartnerLabActive(TENANT, 'p1', USER, false)).rejects.toThrow(/reason/);
    expect(prisma.partnerLab.update).not.toHaveBeenCalled();
  });
});

describe('outsourceLabOrder', () => {
  const ORDER = {
    id: 'o1', tenantId: TENANT, status: 'received', isThirdParty: false, partnerLabId: null,
    thirdPartyLabName: null, outsourcedAt: null, outsourcedBy: null,
    labOrderItems: [
      { id: 'i1', testId: 't1', status: 'pending', test: { id: 't1', testName: 'Vitamin D' } },
      { id: 'i2', testId: 't2', status: 'pending', test: { id: 't2', testName: 'TSH' } },
    ],
  };

  it('refuses when a test has no agreed price at the partner, naming the test', async () => {
    vi.mocked(prisma.labOrder.findFirst).mockResolvedValue(ORDER as any);
    vi.mocked(prisma.partnerLab.findFirst).mockResolvedValue(PARTNER as any);
    vi.mocked(prisma.partnerLabTestRate.findMany).mockResolvedValue([{ testId: 't1', price: 350 }] as any);
    await expect(outsourceLabOrder(TENANT, 'o1', USER, 'p1')).rejects.toThrow(/no agreed price for: TSH/);
    expect(prisma.labOrder.update).not.toHaveBeenCalled();
  });

  it('refuses a completed order', async () => {
    vi.mocked(prisma.labOrder.findFirst).mockResolvedValue({ ...ORDER, status: 'completed' } as any);
    await expect(outsourceLabOrder(TENANT, 'o1', USER, 'p1')).rejects.toThrow(/already completed/);
  });

  it('refuses a deactivated partner', async () => {
    vi.mocked(prisma.labOrder.findFirst).mockResolvedValue(ORDER as any);
    vi.mocked(prisma.partnerLab.findFirst).mockResolvedValue({ ...PARTNER, isActive: false } as any);
    await expect(outsourceLabOrder(TENANT, 'o1', USER, 'p1')).rejects.toThrow(/deactivated/);
  });

  it('copies each agreed price onto the test and audits the sending', async () => {
    vi.mocked(prisma.labOrder.findFirst).mockResolvedValue(ORDER as any);
    vi.mocked(prisma.partnerLab.findFirst).mockResolvedValue(PARTNER as any);
    vi.mocked(prisma.partnerLabTestRate.findMany).mockResolvedValue([
      { testId: 't1', price: 350 },
      { testId: 't2', price: 200 },
    ] as any);
    const r = await outsourceLabOrder(TENANT, 'o1', USER, 'p1');
    expect(r).toEqual({ orderId: 'o1', partnerLabId: 'p1', partnerCost: 550 });
    expect(prisma.labOrder.update).toHaveBeenCalledWith({
      where: { id: 'o1' },
      data: expect.objectContaining({ isThirdParty: true, partnerLabId: 'p1', thirdPartyLabName: 'City Diagnostics', outsourcedBy: USER }),
    });
    expect(prisma.labOrderItem.update).toHaveBeenCalledWith({ where: { id: 'i1' }, data: { partnerCost: 350 } });
    expect(prisma.labOrderItem.update).toHaveBeenCalledWith({ where: { id: 'i2' }, data: { partnerCost: 200 } });
    expect(prisma.auditLog.create).toHaveBeenCalled();
  });

  it('brings an outsourced order back in-house and clears the copied prices', async () => {
    vi.mocked(prisma.labOrder.findFirst).mockResolvedValue({ ...ORDER, isThirdParty: true, partnerLabId: 'p1', thirdPartyLabName: 'City Diagnostics' } as any);
    await outsourceLabOrder(TENANT, 'o1', USER, null);
    expect(prisma.labOrder.update).toHaveBeenCalledWith({
      where: { id: 'o1' },
      data: { isThirdParty: false, partnerLabId: null, thirdPartyLabName: null, outsourcedAt: null, outsourcedBy: null },
    });
    expect(prisma.labOrderItem.updateMany).toHaveBeenCalledWith({ where: { labOrderId: 'o1' }, data: { partnerCost: null } });
  });
});

describe('recordPartnerPayment', () => {
  beforeEach(() => {
    vi.mocked(prisma.partnerLab.findFirst).mockResolvedValue(PARTNER as any);
    vi.mocked(prisma.partnerLab.findMany).mockResolvedValue([PARTNER] as any);
    vi.mocked(prisma.labOrder.findMany).mockResolvedValue([
      {
        id: 'o1', createdAt: new Date('2026-11-02T05:00:00Z'), outsourcedAt: new Date('2026-11-02T06:00:00Z'),
        status: 'completed', partnerLabId: 'p1', patient: { firstName: 'Asha', lastName: 'Rao', mrn: 'M1' },
        labOrderItems: [{ id: 'i1', status: 'completed', partnerCost: 400, test: { testName: 'Vitamin D', price: 900 } }],
      },
    ] as any);
    vi.mocked(prisma.labOrder.count).mockResolvedValue(0);
    vi.mocked(prisma.partnerLabPayment.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.billItem.findMany).mockResolvedValue([] as any);
  });

  it('refuses to pay more than is owed for the month', async () => {
    await expect(
      recordPartnerPayment(TENANT, 'p1', USER, { month: '2026-11', amount: 500, paidOn: '2026-12-01', mode: 'upi' }),
    ).rejects.toThrow(/only ₹400.00 is owed/);
    expect(prisma.partnerLabPayment.create).not.toHaveBeenCalled();
  });

  it('records a payment within the balance', async () => {
    vi.mocked(prisma.partnerLabPayment.create).mockResolvedValue({ id: 'pay1', reference: 'UTR1' } as any);
    await recordPartnerPayment(TENANT, 'p1', USER, { month: '2026-11', amount: 400, paidOn: '2026-12-01', mode: 'upi', reference: 'UTR1' });
    expect(prisma.partnerLabPayment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ partnerLabId: 'p1', periodMonth: '2026-11', mode: 'upi', reference: 'UTR1', createdBy: USER }),
    });
  });

  it('refuses a future payment date', async () => {
    await expect(
      recordPartnerPayment(TENANT, 'p1', USER, { month: '2026-11', amount: 100, paidOn: '2999-01-01', mode: 'upi' }),
    ).rejects.toThrow(/future/);
  });
});

describe('voidPartnerPayment', () => {
  it('needs a reason and never voids twice', async () => {
    vi.mocked(prisma.partnerLabPayment.findFirst).mockResolvedValue({ id: 'pay1', isVoided: false, amount: 100, periodMonth: '2026-11', partnerLab: { name: 'City' } } as any);
    await expect(voidPartnerPayment(TENANT, 'pay1', USER, 'no')).rejects.toThrow(/at least 5 characters/);
    vi.mocked(prisma.partnerLabPayment.findFirst).mockResolvedValue({ id: 'pay1', isVoided: true } as any);
    await expect(voidPartnerPayment(TENANT, 'pay1', USER, 'entered twice')).rejects.toThrow(/already voided/);
    expect(prisma.partnerLabPayment.update).not.toHaveBeenCalled();
  });
});
