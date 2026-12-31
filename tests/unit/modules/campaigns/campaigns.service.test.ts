import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../src/modules/billing/billing.service', () => ({
  recalculateBillTotalsPublic: vi.fn(async () => undefined),
}));
vi.mock('../../../../src/shared/audit', () => ({ writeAudit: vi.fn(async () => undefined) }));

import { prisma } from '../../../../src/config/database';
import { writeAudit } from '../../../../src/shared/audit';
import { recalculateBillTotalsPublic } from '../../../../src/modules/billing/billing.service';
import {
  applyPromoCode,
  campaignReport,
  campaignState,
  createCampaign,
  removePromoCode,
  updateCampaign,
} from '../../../../src/modules/campaigns/campaigns.service';

// Item 096: campaigns and offer codes — the four checks in the spec.

const T = 't1';
const U = 'u-admin';
const HEALTH = 'svc-health';
const XRAY = 'svc-xray';

const health20 = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  tenantId: T,
  name: 'New Year health check',
  code: 'HEALTH20',
  startDate: new Date('2027-01-01T00:00:00.000Z'),
  endDate: new Date('2027-01-31T00:00:00.000Z'),
  discountType: 'percentage',
  discountValue: 20,
  maxUses: null,
  isActive: true,
  deactivatedReason: null,
  createdBy: U,
  createdAt: new Date(),
  updatedAt: new Date(),
  services: [{ id: 'cs1', campaignId: 'c1', serviceTariffId: HEALTH, serviceTariff: { id: HEALTH, serviceName: 'Full Body Health Check', serviceCode: 'HC1', basePrice: 2000, isActive: true } }],
  ...over,
});

const bill = (lines: { serviceTariffId: string | null; unitPrice: number; quantity?: number; discountAmount?: number }[], over: Record<string, unknown> = {}) => ({
  id: 'b1',
  tenantId: T,
  billNumber: 'BILL-20270115-0001',
  status: 'pending',
  totalAmount: lines.reduce((t, l) => t + l.unitPrice * (l.quantity ?? 1), 0),
  billItems: lines.map((l, i) => ({ id: `it${i}`, quantity: 1, discountAmount: 0, ...l })),
  ...over,
});

const input = {
  name: 'New Year health check',
  code: 'health20',
  startDate: '2027-01-01',
  endDate: '2027-01-31',
  discountType: 'percentage' as const,
  discountValue: 20,
  maxUses: null,
  serviceIds: [HEALTH],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-15T06:00:00.000Z')); // 15 Jan, 11:30 AM India
});
afterEach(() => vi.useRealTimers());

describe('check 1: create HEALTH20', () => {
  it('saves the code in capitals with its dates, discount and services, and audits it', async () => {
    vi.mocked(prisma.serviceTariff.findMany).mockResolvedValue([{ id: HEALTH }] as any);
    vi.mocked(prisma.campaign.create).mockResolvedValue(health20() as any);

    const c = await createCampaign(T, U, input);

    const data = vi.mocked(prisma.campaign.create).mock.calls[0][0].data as any;
    expect(data).toMatchObject({ code: 'HEALTH20', discountType: 'percentage', discountValue: 20, maxUses: null });
    expect(data.startDate.toISOString().slice(0, 10)).toBe('2027-01-01');
    expect(data.endDate.toISOString().slice(0, 10)).toBe('2027-01-31');
    expect(data.services.create).toEqual([{ serviceTariffId: HEALTH }]);
    expect(c).toMatchObject({ code: 'HEALTH20', state: 'running', uses: 0, discountGiven: 0 });
    expect(vi.mocked(writeAudit).mock.calls[0][0]).toMatchObject({ action: 'create', entityType: 'campaign' });
  });

  it('refuses a bad code, an end before the start, and more than 100%', async () => {
    await expect(createCampaign(T, U, { ...input, code: 'h!' })).rejects.toThrow(/3 to 30 letters or digits/);
    await expect(createCampaign(T, U, { ...input, endDate: '2026-12-31' })).rejects.toThrow(/end date cannot be before/);
    await expect(createCampaign(T, U, { ...input, discountValue: 120 })).rejects.toThrow(/more than 100%/);
    expect(prisma.campaign.create).not.toHaveBeenCalled();
  });

  it('says so when another campaign already has the code', async () => {
    const { Prisma } = await import('@prisma/client');
    vi.mocked(prisma.serviceTariff.findMany).mockResolvedValue([{ id: HEALTH }] as any);
    vi.mocked(prisma.campaign.create).mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
    await expect(createCampaign(T, U, input)).rejects.toThrow('The offer code HEALTH20 is already used by another campaign');
  });

  it('will not lower the usage limit below the uses already made', async () => {
    vi.mocked(prisma.campaign.findFirst).mockResolvedValue(health20() as any);
    vi.mocked(prisma.campaignRedemption.findMany).mockResolvedValue(
      [1, 2, 3].map(() => ({ campaignId: 'c1', discountAmount: 400, bill: { totalAmount: 1600 } })) as any,
    );
    await expect(updateCampaign(T, U, 'c1', { ...input, maxUses: 2 })).rejects.toThrow(/already been used 3 times/);
  });
});

describe('check 2: HEALTH20 on a health-check bill on 15 Jan', () => {
  it('takes 20% off the health-check line only, as an approved discount marked with the campaign', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill([{ serviceTariffId: HEALTH, unitPrice: 2000 }, { serviceTariffId: XRAY, unitPrice: 500 }]) as any);
    vi.mocked(prisma.campaign.findUnique).mockResolvedValue(health20() as any);
    vi.mocked(prisma.campaignRedemption.findFirst).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    vi.mocked(prisma.discount.create).mockResolvedValue({ id: 'd1' } as any);
    vi.mocked(prisma.bill.findUniqueOrThrow).mockResolvedValue({ totalAmount: 2100 } as any);

    await applyPromoCode(T, 'u-desk', 'b1', ' health20 ');

    expect(vi.mocked(prisma.discount.create).mock.calls[0][0].data).toMatchObject({
      value: 400,
      status: 'approved',
      campaignId: 'c1',
      reason: 'Offer code HEALTH20 (New Year health check): 20% off',
    });
    expect(vi.mocked(prisma.campaignRedemption.create).mock.calls[0][0].data).toMatchObject({
      campaignId: 'c1',
      billId: 'b1',
      discountId: 'd1',
      eligibleAmount: 2000,
      discountAmount: 400,
      redeemedBy: 'u-desk',
    });
    expect(recalculateBillTotalsPublic).toHaveBeenCalledWith('b1');
  });

  it('takes a fixed amount, but never more than the eligible lines', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill([{ serviceTariffId: HEALTH, unitPrice: 300 }]) as any);
    vi.mocked(prisma.campaign.findUnique).mockResolvedValue(health20({ discountType: 'fixed', discountValue: 500 }) as any);
    vi.mocked(prisma.discount.create).mockResolvedValue({ id: 'd1' } as any);
    vi.mocked(prisma.bill.findUniqueOrThrow).mockResolvedValue({ totalAmount: 0 } as any);

    await applyPromoCode(T, 'u-desk', 'b1', 'HEALTH20');
    expect(vi.mocked(prisma.discount.create).mock.calls[0][0].data).toMatchObject({ value: 300 });
  });
});

describe('check 3: refused with a clear message', () => {
  beforeEach(() => {
    vi.mocked(prisma.campaign.findUnique).mockResolvedValue(health20() as any);
  });

  it('on 5 Feb, after the campaign ended', async () => {
    vi.setSystemTime(new Date('2027-02-05T06:00:00.000Z'));
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill([{ serviceTariffId: HEALTH, unitPrice: 2000 }]) as any);
    await expect(applyPromoCode(T, 'u', 'b1', 'HEALTH20')).rejects.toThrow('Offer code HEALTH20 ended on 31 Jan 2027');
  });

  it('before the campaign starts', async () => {
    vi.setSystemTime(new Date('2026-12-30T06:00:00.000Z'));
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill([{ serviceTariffId: HEALTH, unitPrice: 2000 }]) as any);
    await expect(applyPromoCode(T, 'u', 'b1', 'HEALTH20')).rejects.toThrow('Offer code HEALTH20 starts on 1 Jan 2027');
  });

  it('on a bill for a different package, naming what it applies to', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill([{ serviceTariffId: XRAY, unitPrice: 500 }]) as any);
    await expect(applyPromoCode(T, 'u', 'b1', 'HEALTH20')).rejects.toThrow(
      'Offer code HEALTH20 is not valid for the services on this bill. It applies to: Full Body Health Check',
    );
    expect(prisma.discount.create).not.toHaveBeenCalled();
  });

  it('when the code does not exist, is switched off, or is used up', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill([{ serviceTariffId: HEALTH, unitPrice: 2000 }]) as any);
    vi.mocked(prisma.campaign.findUnique).mockResolvedValueOnce(null);
    await expect(applyPromoCode(T, 'u', 'b1', 'NOPE')).rejects.toThrow('There is no offer code NOPE');

    vi.mocked(prisma.campaign.findUnique).mockResolvedValueOnce(health20({ isActive: false }) as any);
    await expect(applyPromoCode(T, 'u', 'b1', 'HEALTH20')).rejects.toThrow('Offer code HEALTH20 has been switched off');

    vi.mocked(prisma.campaign.findUnique).mockResolvedValueOnce(health20({ maxUses: 2 }) as any);
    vi.mocked(prisma.campaignRedemption.count).mockResolvedValueOnce(2);
    await expect(applyPromoCode(T, 'u', 'b1', 'HEALTH20')).rejects.toThrow('Offer code HEALTH20 has been used its full 2 times');
    expect(prisma.discount.create).not.toHaveBeenCalled();
  });

  it('on a bill already paid, or one that already has a code', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValueOnce(bill([{ serviceTariffId: HEALTH, unitPrice: 2000 }], { status: 'paid' }) as any);
    await expect(applyPromoCode(T, 'u', 'b1', 'HEALTH20')).rejects.toThrow('only before the bill is paid');

    vi.mocked(prisma.bill.findFirst).mockResolvedValueOnce(bill([{ serviceTariffId: HEALTH, unitPrice: 2000 }]) as any);
    vi.mocked(prisma.campaignRedemption.findFirst).mockResolvedValueOnce({ campaign: { code: 'WINTER10' } } as any);
    await expect(applyPromoCode(T, 'u', 'b1', 'HEALTH20')).rejects.toThrow('This bill already uses offer code WINTER10. Remove it first to use HEALTH20');
  });
});

describe('removing a code', () => {
  it('keeps the use as history but stops it counting, and takes the discount off', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill([{ serviceTariffId: HEALTH, unitPrice: 2000 }]) as any);
    vi.mocked(prisma.campaignRedemption.findFirst).mockResolvedValue({ id: 'r1', campaignId: 'c1', discountAmount: 400, campaign: { code: 'HEALTH20' } } as any);
    vi.mocked(prisma.campaignRedemption.updateMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(prisma.bill.findUniqueOrThrow).mockResolvedValue({ totalAmount: 2000 } as any);

    await removePromoCode(T, 'u', 'b1');
    expect(vi.mocked(prisma.campaignRedemption.updateMany).mock.calls[0][0].data).toMatchObject({ removedBy: 'u' });
    expect(vi.mocked(prisma.discount.deleteMany).mock.calls[0][0].where).toEqual({ billId: 'b1', campaignId: 'c1' });
    expect(prisma.campaignRedemption.delete).not.toHaveBeenCalled();
  });
});

describe('check 4: the campaign report', () => {
  it('counts uses, revenue and discount, leaving out removed codes and cancelled bills', async () => {
    vi.mocked(prisma.campaign.findFirst).mockResolvedValue(health20() as any);
    const use = (id: string, status: string, removed: boolean, total: number) => ({
      id,
      createdAt: new Date('2027-01-15T06:00:00Z'),
      removedAt: removed ? new Date() : null,
      eligibleAmount: 2000,
      discountAmount: 400,
      bill: { id: `b-${id}`, billNumber: `BILL-${id}`, status, totalAmount: total, createdAt: new Date(), patient: { firstName: 'Asha', lastName: 'Rao', mrn: 'MRN1' } },
    });
    vi.mocked(prisma.campaignRedemption.findMany).mockResolvedValue([
      use('1', 'paid', false, 1600),
      use('2', 'pending', false, 2100),
      use('3', 'cancelled', false, 1600),
      use('4', 'pending', true, 2000),
    ] as any);

    const r = await campaignReport(T, 'c1');
    expect(r.campaign).toMatchObject({ uses: 2, revenue: 3700, discountGiven: 800 });
    expect(r.uses.map((u) => u.counted)).toEqual([true, true, false, false]);
    expect(r.uses[2].note).toBe('Bill cancelled — use given back');
    expect(r.uses[3].note).toBe('Code removed from the bill');
  });
});

describe('campaignState', () => {
  const c = { isActive: true, startDate: new Date('2027-01-01'), endDate: new Date('2027-01-31'), maxUses: 10 };
  it('reads scheduled, running, used up, ended and switched off', () => {
    expect(campaignState(c, 0, '2026-12-31')).toBe('scheduled');
    expect(campaignState(c, 3, '2027-01-31')).toBe('running');
    expect(campaignState(c, 10, '2027-01-15')).toBe('used_up');
    expect(campaignState(c, 0, '2027-02-01')).toBe('ended');
    expect(campaignState({ ...c, isActive: false }, 0, '2027-01-15')).toBe('switched_off');
  });
});
