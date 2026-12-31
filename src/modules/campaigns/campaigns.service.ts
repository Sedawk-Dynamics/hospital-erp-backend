import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { istDateStr } from '../../shared/date.utils';
import { recalculateBillTotalsPublic } from '../billing/billing.service';

// Item 096: campaigns and offer codes.
//
// The Hospital Admin creates a campaign: a name, an offer code, start and end
// dates (India dates, both days included), the services it applies to (a
// health-check package is a service in the Service Master), a discount (% or ₹)
// and an optional limit on uses. The billing counter enters the code on a bill
// that is not paid yet; it is accepted only within the dates, for those
// services, and while uses remain. The discount is a bill-level Discount row
// marked with the campaign, so totals, GST and the bill print treat it like any
// other approved concession. The report gives uses, revenue and discount.

/** Who creates and changes campaigns: the Hospital Admin. */
export const CAMPAIGN_ADMIN_ROLES = ['super_admin', 'admin', 'hospital_manager'] as const;

const CODE_RULE = /^[A-Z0-9][A-Z0-9_-]{2,29}$/;
const DATE_RULE = /^\d{4}-\d{2}-\d{2}$/;
/** A bill takes a code only before money has been taken on it. */
const OPEN_BILL = ['draft', 'pending'];
/** A use on a cancelled bill is given back. */
const NOT_COUNTED_BILL = ['cancelled'];

export interface CampaignInput {
  name: string;
  code: string;
  startDate: string;
  endDate: string;
  discountType: 'percentage' | 'fixed';
  discountValue: number;
  maxUses?: number | null;
  serviceIds: string[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (d: Prisma.Decimal | number | string | null | undefined) => (d == null ? 0 : Number(d));
const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
const asDate = (s: string) => new Date(`${s}T00:00:00.000Z`);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2027-01-31" → "31 Jan 2027", for messages the counter reads. */
export function niceDate(iso: string) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

export function normaliseCode(code: string) {
  return code.trim().toUpperCase();
}

const campaignInclude = {
  services: { include: { serviceTariff: { select: { id: true, serviceName: true, serviceCode: true, basePrice: true, isActive: true } } } },
} satisfies Prisma.CampaignInclude;
type CampaignRow = Prisma.CampaignGetPayload<{ include: typeof campaignInclude }>;

/** Uses that count: not removed, and the bill not cancelled. */
const countedWhere = (campaignId: string): Prisma.CampaignRedemptionWhereInput => ({
  campaignId,
  removedAt: null,
  bill: { status: { notIn: NOT_COUNTED_BILL as any } },
});

export type CampaignState = 'scheduled' | 'running' | 'ended' | 'used_up' | 'switched_off';

export function campaignState(c: { isActive: boolean; startDate: Date; endDate: Date; maxUses: number | null }, uses: number, today = istDateStr()): CampaignState {
  if (!c.isActive) return 'switched_off';
  if (today < dateOnly(c.startDate)) return 'scheduled';
  if (today > dateOnly(c.endDate)) return 'ended';
  if (c.maxUses != null && uses >= c.maxUses) return 'used_up';
  return 'running';
}

function view(c: CampaignRow, stats: { uses: number; revenue: number; discount: number }) {
  return {
    id: c.id,
    name: c.name,
    code: c.code,
    startDate: dateOnly(c.startDate),
    endDate: dateOnly(c.endDate),
    discountType: c.discountType,
    discountValue: num(c.discountValue),
    maxUses: c.maxUses,
    isActive: c.isActive,
    deactivatedReason: c.deactivatedReason,
    state: campaignState(c, stats.uses),
    services: c.services.map((s) => ({
      id: s.serviceTariff.id,
      name: s.serviceTariff.serviceName,
      code: s.serviceTariff.serviceCode,
      price: num(s.serviceTariff.basePrice),
      isActive: s.serviceTariff.isActive,
    })),
    uses: stats.uses,
    usesLeft: c.maxUses == null ? null : Math.max(0, c.maxUses - stats.uses),
    revenue: r2(stats.revenue),
    discountGiven: r2(stats.discount),
    createdAt: c.createdAt,
  };
}

async function statsFor(tenantId: string, campaignIds: string[]) {
  const rows = await prisma.campaignRedemption.findMany({
    where: { tenantId, campaignId: { in: campaignIds }, removedAt: null, bill: { status: { notIn: NOT_COUNTED_BILL as any } } },
    select: { campaignId: true, discountAmount: true, bill: { select: { totalAmount: true } } },
  });
  const out = new Map<string, { uses: number; revenue: number; discount: number }>();
  for (const id of campaignIds) out.set(id, { uses: 0, revenue: 0, discount: 0 });
  for (const r of rows) {
    const s = out.get(r.campaignId)!;
    s.uses += 1;
    s.revenue += num(r.bill.totalAmount);
    s.discount += num(r.discountAmount);
  }
  return out;
}

async function loadCampaign(tenantId: string, id: string) {
  const c = await prisma.campaign.findFirst({ where: { id, tenantId }, include: campaignInclude });
  if (!c) throw AppError.notFound('Campaign not found');
  return c;
}

// ── Admin: list, create, edit, switch off ───────────────────────────────────

export async function listCampaigns(tenantId: string) {
  const rows = await prisma.campaign.findMany({ where: { tenantId }, include: campaignInclude, orderBy: [{ isActive: 'desc' }, { startDate: 'desc' }] });
  const stats = await statsFor(tenantId, rows.map((r) => r.id));
  return rows.map((r) => view(r, stats.get(r.id)!));
}

async function checkInput(tenantId: string, input: CampaignInput, currentUses = 0) {
  const name = input.name.trim();
  if (!name) throw AppError.badRequest('Give the campaign a name');
  const code = normaliseCode(input.code);
  if (!CODE_RULE.test(code)) {
    throw AppError.badRequest('The offer code must be 3 to 30 letters or digits (dashes and underscores allowed), for example HEALTH20');
  }
  if (!DATE_RULE.test(input.startDate) || !DATE_RULE.test(input.endDate)) throw AppError.badRequest('Dates must be YYYY-MM-DD');
  if (input.endDate < input.startDate) throw AppError.badRequest('The end date cannot be before the start date');
  if (!(input.discountValue > 0)) throw AppError.badRequest('The discount must be more than zero');
  if (input.discountType === 'percentage' && input.discountValue > 100) throw AppError.badRequest('A percentage discount cannot be more than 100%');
  if (input.maxUses != null) {
    if (!Number.isInteger(input.maxUses) || input.maxUses < 1) throw AppError.badRequest('The usage limit must be a whole number of at least 1, or left empty for no limit');
    if (input.maxUses < currentUses) throw AppError.badRequest(`This code has already been used ${currentUses} times, so the limit cannot be lower than that`);
  }
  const serviceIds = [...new Set(input.serviceIds)];
  if (serviceIds.length === 0) throw AppError.badRequest('Choose at least one service or package the code applies to');
  const found = await prisma.serviceTariff.findMany({ where: { tenantId, id: { in: serviceIds } }, select: { id: true } });
  if (found.length !== serviceIds.length) throw AppError.badRequest('One of the chosen services was not found in this hospital');
  return { name, code, serviceIds };
}

function codeTaken(err: unknown, code: string): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    throw AppError.conflict(`The offer code ${code} is already used by another campaign`);
  }
  throw err;
}

const describe = (i: CampaignInput, code: string) =>
  `${code}: ${i.discountType === 'percentage' ? `${i.discountValue}%` : `₹${i.discountValue}`} off, ${niceDate(i.startDate)} to ${niceDate(i.endDate)}` +
  (i.maxUses ? `, up to ${i.maxUses} uses` : '');

export async function createCampaign(tenantId: string, userId: string, input: CampaignInput) {
  const { name, code, serviceIds } = await checkInput(tenantId, input);
  const created = await prisma.campaign
    .create({
      data: {
        tenantId,
        name,
        code,
        startDate: asDate(input.startDate),
        endDate: asDate(input.endDate),
        discountType: input.discountType,
        discountValue: input.discountValue,
        maxUses: input.maxUses ?? null,
        createdBy: userId,
        services: { create: serviceIds.map((serviceTariffId) => ({ serviceTariffId })) },
      },
      include: campaignInclude,
    })
    .catch((e) => codeTaken(e, code));
  await writeAudit({ tenantId, userId, action: 'create', entityType: 'campaign', entityId: created.id, description: `Campaign "${name}" created — ${describe(input, code)}` });
  return view(created, { uses: 0, revenue: 0, discount: 0 });
}

export async function updateCampaign(tenantId: string, userId: string, id: string, input: CampaignInput) {
  const before = await loadCampaign(tenantId, id);
  const uses = (await statsFor(tenantId, [id])).get(id)!.uses;
  const { name, code, serviceIds } = await checkInput(tenantId, input, uses);
  const updated = await prisma
    .$transaction(async (tx) => {
      await tx.campaignService.deleteMany({ where: { campaignId: id, serviceTariffId: { notIn: serviceIds } } });
      const have = new Set(before.services.map((s) => s.serviceTariffId));
      const add = serviceIds.filter((s) => !have.has(s));
      if (add.length) await tx.campaignService.createMany({ data: add.map((serviceTariffId) => ({ campaignId: id, serviceTariffId })) });
      return tx.campaign.update({
        where: { id },
        data: {
          name,
          code,
          startDate: asDate(input.startDate),
          endDate: asDate(input.endDate),
          discountType: input.discountType,
          discountValue: input.discountValue,
          maxUses: input.maxUses ?? null,
        },
        include: campaignInclude,
      });
    })
    .catch((e) => codeTaken(e, code));
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'campaign',
    entityId: id,
    description: `Campaign "${name}" changed — now ${describe(input, code)}`,
    oldValues: { code: before.code, startDate: dateOnly(before.startDate), endDate: dateOnly(before.endDate), discountType: before.discountType, discountValue: num(before.discountValue), maxUses: before.maxUses },
    newValues: { code, startDate: input.startDate, endDate: input.endDate, discountType: input.discountType, discountValue: input.discountValue, maxUses: input.maxUses ?? null },
  });
  return view(updated, (await statsFor(tenantId, [id])).get(id)!);
}

export async function setCampaignActive(tenantId: string, userId: string, id: string, active: boolean, reason?: string) {
  const c = await loadCampaign(tenantId, id);
  if (!active && !reason?.trim()) throw AppError.badRequest('Say why the campaign is being switched off');
  if (c.isActive === active) throw AppError.badRequest(active ? 'This campaign is already on' : 'This campaign is already switched off');
  const updated = await prisma.campaign.update({
    where: { id },
    data: { isActive: active, deactivatedReason: active ? null : reason!.trim() },
    include: campaignInclude,
  });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'campaign',
    entityId: id,
    description: `Campaign "${c.name}" (${c.code}) ${active ? 'switched back on' : 'switched off'}`,
    reason: active ? undefined : reason!.trim(),
  });
  return view(updated, (await statsFor(tenantId, [id])).get(id)!);
}

// ── Report ──────────────────────────────────────────────────────────────────

export async function campaignReport(tenantId: string, id: string) {
  const c = await loadCampaign(tenantId, id);
  const rows = await prisma.campaignRedemption.findMany({
    where: { tenantId, campaignId: id },
    orderBy: { createdAt: 'desc' },
    include: {
      bill: {
        select: {
          id: true,
          billNumber: true,
          status: true,
          totalAmount: true,
          createdAt: true,
          patient: { select: { firstName: true, lastName: true, mrn: true } },
        },
      },
    },
  });
  const uses = rows.map((r) => {
    const counted = r.removedAt == null && !NOT_COUNTED_BILL.includes(r.bill.status);
    return {
      id: r.id,
      usedAt: r.createdAt,
      billId: r.bill.id,
      billNumber: r.bill.billNumber,
      billStatus: r.bill.status,
      patientName: [r.bill.patient?.firstName, r.bill.patient?.lastName].filter(Boolean).join(' ') || '—',
      mrn: r.bill.patient?.mrn ?? null,
      eligibleAmount: num(r.eligibleAmount),
      discountAmount: num(r.discountAmount),
      billTotal: num(r.bill.totalAmount),
      counted,
      note: r.removedAt ? 'Code removed from the bill' : r.bill.status === 'cancelled' ? 'Bill cancelled — use given back' : null,
    };
  });
  const counted = uses.filter((u) => u.counted);
  const stats = {
    uses: counted.length,
    revenue: counted.reduce((t, u) => t + u.billTotal, 0),
    discount: counted.reduce((t, u) => t + u.discountAmount, 0),
  };
  return { campaign: view(c, stats), uses };
}

// ── At the billing counter ──────────────────────────────────────────────────

async function activeRedemption(tenantId: string, billId: string) {
  return prisma.campaignRedemption.findFirst({
    where: { tenantId, billId, removedAt: null },
    include: { campaign: { select: { id: true, code: true, name: true, discountType: true, discountValue: true } } },
  });
}

/** The code on a bill, if any, for the billing screen. */
export async function getBillPromo(tenantId: string, billId: string) {
  const r = await activeRedemption(tenantId, billId);
  if (!r) return null;
  return {
    code: r.campaign.code,
    campaignName: r.campaign.name,
    discountType: r.campaign.discountType,
    discountValue: num(r.campaign.discountValue),
    eligibleAmount: num(r.eligibleAmount),
    discountAmount: num(r.discountAmount),
    appliedAt: r.createdAt,
  };
}

export async function applyPromoCode(tenantId: string, userId: string, billId: string, rawCode: string) {
  const code = normaliseCode(rawCode);
  if (!code) throw AppError.badRequest('Enter an offer code');

  const bill = await prisma.bill.findFirst({ where: { id: billId, tenantId }, include: { billItems: true } });
  if (!bill) throw AppError.notFound('Bill not found');
  if (!OPEN_BILL.includes(bill.status)) {
    throw AppError.badRequest('An offer code can be applied only before the bill is paid');
  }

  const campaign = await prisma.campaign.findUnique({ where: { tenantId_code: { tenantId, code } }, include: campaignInclude });
  if (!campaign) throw AppError.badRequest(`There is no offer code ${code}`);
  if (!campaign.isActive) throw AppError.badRequest(`Offer code ${code} has been switched off`);

  const today = istDateStr();
  const start = dateOnly(campaign.startDate);
  const end = dateOnly(campaign.endDate);
  if (today < start) throw AppError.badRequest(`Offer code ${code} starts on ${niceDate(start)}`);
  if (today > end) throw AppError.badRequest(`Offer code ${code} ended on ${niceDate(end)}`);

  const existing = await activeRedemption(tenantId, billId);
  if (existing) {
    throw AppError.badRequest(
      existing.campaign.code === code
        ? `Offer code ${code} is already on this bill`
        : `This bill already uses offer code ${existing.campaign.code}. Remove it first to use ${code}`,
    );
  }

  const serviceIds = new Set(campaign.services.map((s) => s.serviceTariffId));
  const eligible = bill.billItems.filter((it) => it.serviceTariffId && serviceIds.has(it.serviceTariffId));
  if (eligible.length === 0) {
    const names = campaign.services.map((s) => s.serviceTariff.serviceName).join(', ');
    throw AppError.badRequest(`Offer code ${code} is not valid for the services on this bill. It applies to: ${names}`);
  }
  const eligibleAmount = r2(eligible.reduce((t, it) => t + it.quantity * num(it.unitPrice) - num(it.discountAmount), 0));
  if (eligibleAmount <= 0) throw AppError.badRequest(`The ${eligible.length === 1 ? 'service' : 'services'} this code applies to are already fully discounted on this bill`);
  const value = num(campaign.discountValue);
  const discountAmount = r2(campaign.discountType === 'percentage' ? (eligibleAmount * value) / 100 : Math.min(value, eligibleAmount));

  const label = campaign.discountType === 'percentage' ? `${value}%` : `₹${value}`;
  await prisma.$transaction(async (tx) => {
    // One code use at a time per campaign: two counters taking the last use
    // together get one of them.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`campaign:${campaign.id}`}))`;
    // And one code per bill, checked again under a lock on the bill.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`campaign-bill:${billId}`}))`;
    const again = await tx.campaignRedemption.findFirst({ where: { tenantId, billId, removedAt: null } });
    if (again) throw AppError.conflict('Another offer code was just put on this bill. Refresh and try again');
    if (campaign.maxUses != null) {
      const used = await tx.campaignRedemption.count({ where: countedWhere(campaign.id) });
      if (used >= campaign.maxUses) throw AppError.badRequest(`Offer code ${code} has been used its full ${campaign.maxUses} times`);
    }
    const discount = await tx.discount.create({
      data: {
        tenantId,
        billId,
        discountType: campaign.discountType,
        value: discountAmount,
        reason: `Offer code ${code} (${campaign.name}): ${label} off`,
        status: 'approved',
        requestedBy: userId,
        approvedBy: userId,
        decidedAt: new Date(),
        campaignId: campaign.id,
      },
    });
    await tx.campaignRedemption.create({
      data: { tenantId, campaignId: campaign.id, billId, discountId: discount.id, eligibleAmount, discountAmount, redeemedBy: userId },
    });
  });

  await recalculateBillTotalsPublic(billId);
  const after = await prisma.bill.findUniqueOrThrow({ where: { id: billId }, select: { totalAmount: true } });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'bill',
    entityId: billId,
    description: `Offer code ${code} applied to bill ${bill.billNumber}: ${label} off ₹${eligibleAmount} = ₹${discountAmount} off`,
    oldValues: { totalAmount: num(bill.totalAmount) },
    newValues: { totalAmount: num(after.totalAmount), campaignCode: code },
  });
  logger.info({ tenantId, billId, code, discountAmount }, 'Offer code applied');
  return { ...(await getBillPromo(tenantId, billId))!, billTotal: num(after.totalAmount) };
}

export async function removePromoCode(tenantId: string, userId: string, billId: string) {
  const bill = await prisma.bill.findFirst({ where: { id: billId, tenantId } });
  if (!bill) throw AppError.notFound('Bill not found');
  if (!OPEN_BILL.includes(bill.status)) throw AppError.badRequest('The offer code can be removed only before the bill is paid');
  const r = await activeRedemption(tenantId, billId);
  if (!r) throw AppError.badRequest('This bill has no offer code');

  await prisma.$transaction(async (tx) => {
    const res = await tx.campaignRedemption.updateMany({ where: { id: r.id, removedAt: null }, data: { removedAt: new Date(), removedBy: userId } });
    if (res.count === 0) throw AppError.conflict('The offer code was already removed');
    await tx.discount.deleteMany({ where: { billId, campaignId: r.campaignId } });
  });
  await recalculateBillTotalsPublic(billId);
  const after = await prisma.bill.findUniqueOrThrow({ where: { id: billId }, select: { totalAmount: true } });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'bill',
    entityId: billId,
    description: `Offer code ${r.campaign.code} removed from bill ${bill.billNumber} (₹${num(r.discountAmount)} discount taken off)`,
    oldValues: { totalAmount: num(bill.totalAmount) },
    newValues: { totalAmount: num(after.totalAmount) },
  });
  return { billTotal: num(after.totalAmount) };
}
