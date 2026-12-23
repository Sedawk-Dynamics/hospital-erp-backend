/**
 * Item 054: outside (partner) lab settlement.
 *
 *  - Partner labs, each with an agreed price per test.
 *  - Sending a lab order to a partner copies the agreed price onto every test
 *    (LabOrderItem.partnerCost), so a later price change never rewrites what an
 *    earlier month owed.
 *  - A monthly statement per partner: tests sent out, amount owed and paid, and
 *    the margin on each outsourced test (patient charge − partner cost).
 *  - Payments against a month, voided with a reason rather than deleted.
 *
 * Every change writes an audit row. Nothing here is hard-deleted.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { toCsv } from './lab-csv';
import { LIVE_BILL_STATUSES } from './lab-report-cards.service';

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v));

export const PAYMENT_MODES = ['cash', 'bank_transfer', 'upi', 'cheque', 'other'] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];

// ============================================================
// Partner labs
// ============================================================

export type PartnerLabInput = {
  name: string;
  contactPerson?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  notes?: string | null;
};

function cleanPartner(data: PartnerLabInput) {
  const blankToNull = (v?: string | null) => (v == null || v.trim() === '' ? null : v.trim());
  return {
    name: data.name.trim().replace(/\s+/g, ' '),
    contactPerson: blankToNull(data.contactPerson),
    phone: blankToNull(data.phone),
    email: blankToNull(data.email),
    address: blankToNull(data.address),
    notes: blankToNull(data.notes),
  };
}

async function assertNameFree(tenantId: string, name: string, exceptId?: string) {
  const clash = await prisma.partnerLab.findFirst({
    where: { tenantId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true, isActive: true },
  });
  if (clash) {
    throw AppError.conflict(
      clash.isActive
        ? `A partner lab named "${name}" already exists.`
        : `A partner lab named "${name}" already exists but is deactivated. Reactivate it instead of adding it again.`,
      'PARTNER_LAB_EXISTS',
    );
  }
}

async function getPartnerOrThrow(tenantId: string, id: string) {
  const partner = await prisma.partnerLab.findFirst({ where: { id, tenantId } });
  if (!partner) throw AppError.notFound('Partner lab not found');
  return partner;
}

export async function listPartnerLabs(tenantId: string, opts: { includeInactive?: boolean; search?: string } = {}) {
  const partners = await prisma.partnerLab.findMany({
    where: {
      tenantId,
      ...(opts.includeInactive ? {} : { isActive: true }),
      ...(opts.search ? { name: { contains: opts.search, mode: 'insensitive' as const } } : {}),
    },
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    include: { _count: { select: { rates: { where: { isActive: true } } } } },
  });
  return partners.map(({ _count, ...p }) => ({ ...p, activeRateCount: _count.rates }));
}

export async function createPartnerLab(tenantId: string, userId: string, data: PartnerLabInput) {
  const clean = cleanPartner(data);
  await assertNameFree(tenantId, clean.name);
  const created = await prisma.partnerLab.create({ data: { tenantId, ...clean, createdBy: userId } });
  await writeAudit({
    tenantId, userId, action: 'create', entityType: 'partner_lab', entityId: created.id,
    description: `Partner lab "${created.name}" added`, newValues: clean,
  });
  return created;
}

export async function updatePartnerLab(tenantId: string, id: string, userId: string, data: PartnerLabInput) {
  const before = await getPartnerOrThrow(tenantId, id);
  const clean = cleanPartner(data);
  await assertNameFree(tenantId, clean.name, id);
  const updated = await prisma.partnerLab.update({ where: { id }, data: clean });
  // The name is copied onto outsourced orders; keep that copy in step so the
  // Outsourced list and the statement never disagree about who did the test.
  if (before.name !== clean.name) {
    await prisma.labOrder.updateMany({ where: { tenantId, partnerLabId: id }, data: { thirdPartyLabName: clean.name } });
  }
  await writeAudit({
    tenantId, userId, action: 'update', entityType: 'partner_lab', entityId: id,
    description: `Partner lab "${clean.name}" updated`,
    oldValues: cleanPartner(before as PartnerLabInput), newValues: clean,
  });
  return updated;
}

export async function setPartnerLabActive(tenantId: string, id: string, userId: string, isActive: boolean, reason?: string) {
  const before = await getPartnerOrThrow(tenantId, id);
  if (before.isActive === isActive) return before;
  if (!isActive && (!reason || reason.trim().length < 3)) {
    throw AppError.badRequest('Give a reason for deactivating this partner lab.');
  }
  const updated = await prisma.partnerLab.update({ where: { id }, data: { isActive } });
  await writeAudit({
    tenantId, userId, action: 'update', entityType: 'partner_lab', entityId: id,
    description: `Partner lab "${before.name}" ${isActive ? 'reactivated' : 'deactivated'}`,
    reason: reason?.trim(), oldValues: { isActive: before.isActive }, newValues: { isActive },
  });
  return updated;
}

// ============================================================
// Agreed prices (per partner, per test)
// ============================================================

export async function listPartnerRates(tenantId: string, partnerLabId: string, opts: { includeInactive?: boolean } = {}) {
  await getPartnerOrThrow(tenantId, partnerLabId);
  const rates = await prisma.partnerLabTestRate.findMany({
    where: { tenantId, partnerLabId, ...(opts.includeInactive ? {} : { isActive: true }) },
    include: { test: { select: { id: true, testName: true, testCode: true, price: true, isActive: true } } },
    orderBy: { test: { testName: 'asc' } },
  });
  return rates.map((r) => {
    const patientPrice = r.test.price == null ? null : num(r.test.price);
    const price = num(r.price);
    return {
      id: r.id,
      testId: r.testId,
      testName: r.test.testName,
      testCode: r.test.testCode,
      testIsActive: r.test.isActive,
      price,
      patientPrice,
      margin: patientPrice == null ? null : round2(patientPrice - price),
      isActive: r.isActive,
      updatedAt: r.updatedAt,
    };
  });
}

export async function upsertPartnerRate(tenantId: string, partnerLabId: string, testId: string, userId: string, price: number) {
  const partner = await getPartnerOrThrow(tenantId, partnerLabId);
  if (!partner.isActive) throw AppError.badRequest(`"${partner.name}" is deactivated. Reactivate it before changing its prices.`);
  const test = await prisma.labTestCatalog.findFirst({ where: { id: testId, tenantId }, select: { id: true, testName: true } });
  if (!test) throw AppError.notFound('Lab test not found');
  const existing = await prisma.partnerLabTestRate.findUnique({ where: { partnerLabId_testId: { partnerLabId, testId } } });
  const amount = new Prisma.Decimal(price.toFixed(2));
  const saved = existing
    ? await prisma.partnerLabTestRate.update({ where: { id: existing.id }, data: { price: amount, isActive: true, updatedBy: userId } })
    : await prisma.partnerLabTestRate.create({ data: { tenantId, partnerLabId, testId, price: amount, createdBy: userId, updatedBy: userId } });
  await writeAudit({
    tenantId, userId, action: existing ? 'update' : 'create', entityType: 'partner_lab_rate', entityId: saved.id,
    description: `${partner.name}: agreed price for ${test.testName} set to ₹${amount.toFixed(2)}`,
    oldValues: existing ? { price: num(existing.price), isActive: existing.isActive } : undefined,
    newValues: { price: num(amount), isActive: true },
  });
  return saved;
}

export async function setPartnerRateActive(tenantId: string, partnerLabId: string, testId: string, userId: string, isActive: boolean) {
  await getPartnerOrThrow(tenantId, partnerLabId);
  const rate = await prisma.partnerLabTestRate.findFirst({
    where: { tenantId, partnerLabId, testId },
    include: { test: { select: { testName: true } }, partnerLab: { select: { name: true } } },
  });
  if (!rate) throw AppError.notFound('No agreed price for this test at this partner lab');
  if (rate.isActive === isActive) return rate;
  const updated = await prisma.partnerLabTestRate.update({ where: { id: rate.id }, data: { isActive, updatedBy: userId } });
  await writeAudit({
    tenantId, userId, action: 'update', entityType: 'partner_lab_rate', entityId: rate.id,
    description: `${rate.partnerLab.name}: agreed price for ${rate.test.testName} ${isActive ? 'reactivated' : 'deactivated'}`,
    oldValues: { isActive: rate.isActive }, newValues: { isActive },
  });
  return updated;
}

// ============================================================
// Sending an order out
// ============================================================

/**
 * Send an order to a partner lab, move it to another partner, or (partnerLabId
 * null) bring it back in-house. Every live test must have an agreed price at
 * the partner, or the statement could not say what is owed.
 */
export async function outsourceLabOrder(tenantId: string, orderId: string, userId: string, partnerLabId: string | null) {
  const order = await prisma.labOrder.findFirst({
    where: { id: orderId, tenantId },
    include: { labOrderItems: { include: { test: { select: { id: true, testName: true } } } } },
  });
  if (!order) throw AppError.notFound('Lab order not found');
  if (order.status === 'completed' || order.status === 'cancelled') {
    throw AppError.badRequest(`This order is already ${order.status} and can no longer be sent out or brought back.`);
  }
  const liveItems = order.labOrderItems.filter((i) => i.status !== 'cancelled');
  const before = { isThirdParty: order.isThirdParty, partnerLabId: order.partnerLabId, thirdPartyLabName: order.thirdPartyLabName };

  if (partnerLabId === null) {
    if (!order.isThirdParty) throw AppError.badRequest('This order is not outsourced.');
    await prisma.$transaction([
      prisma.labOrder.update({
        where: { id: orderId },
        data: { isThirdParty: false, partnerLabId: null, thirdPartyLabName: null, outsourcedAt: null, outsourcedBy: null },
      }),
      prisma.labOrderItem.updateMany({ where: { labOrderId: orderId }, data: { partnerCost: null } }),
    ]);
    await writeAudit({
      tenantId, userId, action: 'update', entityType: 'lab_order', entityId: orderId,
      description: `Order brought back in-house from ${order.thirdPartyLabName ?? 'a partner lab'}`,
      oldValues: before, newValues: { isThirdParty: false, partnerLabId: null },
    });
    return { orderId, partnerLabId: null };
  }

  const partner = await getPartnerOrThrow(tenantId, partnerLabId);
  if (!partner.isActive) throw AppError.badRequest(`"${partner.name}" is deactivated and cannot take new orders.`);
  if (liveItems.length === 0) throw AppError.badRequest('This order has no tests left to send out.');

  const rates = await prisma.partnerLabTestRate.findMany({
    where: { tenantId, partnerLabId, isActive: true, testId: { in: liveItems.map((i) => i.testId) } },
  });
  const priceByTest = new Map(rates.map((r) => [r.testId, r.price]));
  const missing = liveItems.filter((i) => !priceByTest.has(i.testId)).map((i) => i.test.testName);
  if (missing.length) {
    throw AppError.badRequest(
      `${partner.name} has no agreed price for: ${[...new Set(missing)].join(', ')}. Add the price under Partner labs first.`,
      'PARTNER_RATE_MISSING',
    );
  }

  const samePartner = order.partnerLabId === partnerLabId;
  await prisma.$transaction([
    prisma.labOrder.update({
      where: { id: orderId },
      data: {
        isThirdParty: true,
        partnerLabId,
        thirdPartyLabName: partner.name,
        // Moving to a new partner starts a new sending; re-saving the same one keeps the date it went.
        outsourcedAt: samePartner && order.outsourcedAt ? order.outsourcedAt : new Date(),
        outsourcedBy: samePartner && order.outsourcedBy ? order.outsourcedBy : userId,
      },
    }),
    ...liveItems.map((i) =>
      prisma.labOrderItem.update({ where: { id: i.id }, data: { partnerCost: priceByTest.get(i.testId)! } }),
    ),
  ]);
  const cost = round2(liveItems.reduce((t, i) => t + num(priceByTest.get(i.testId)), 0));
  await writeAudit({
    tenantId, userId, action: 'update', entityType: 'lab_order', entityId: orderId,
    description: `Order sent to partner lab ${partner.name} (${liveItems.length} test${liveItems.length === 1 ? '' : 's'}, ₹${cost.toFixed(2)})`,
    oldValues: before, newValues: { isThirdParty: true, partnerLabId, thirdPartyLabName: partner.name, partnerCost: cost },
  });
  return { orderId, partnerLabId, partnerCost: cost };
}

// ============================================================
// Monthly statement
// ============================================================

/** First and last instant of a "YYYY-MM" month in IST. */
export function istMonthWindow(month: string) {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw AppError.badRequest('Month must be in YYYY-MM format.');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const start = new Date(`${month}-01T00:00:00.000+05:30`);
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  const end = new Date(new Date(`${next}-01T00:00:00.000+05:30`).getTime() - 1);
  return { start, end };
}

export function currentIstMonth(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7);
}

export type StatementOrder = {
  id: string;
  createdAt: Date;
  outsourcedAt: Date | null;
  status: string;
  partnerLabId: string | null;
  patient: { firstName: string; lastName: string | null; mrn: string | null };
  labOrderItems: { id: string; status: string; partnerCost: unknown; test: { testName: string; price: unknown } }[];
};
export type StatementPayment = {
  id: string; partnerLabId: string; amount: unknown; paidOn: Date; mode: string;
  reference: string | null; notes: string | null; isVoided: boolean; voidReason: string | null; createdAt: Date;
};
export type StatementPartner = { id: string; name: string; isActive: boolean };

/**
 * Pure: turn a month's outsourced orders, bill charges and payments into a
 * statement. `chargeByItem` is the patient charge per order item from live
 * bills; a test not billed yet falls back to its list price and says so.
 */
export function buildPartnerStatement(input: {
  partners: StatementPartner[];
  orders: StatementOrder[];
  chargeByItem: Map<string, number>;
  payments: StatementPayment[];
}) {
  const lines: {
    partnerLabId: string; orderId: string; sentOn: Date; patientName: string; mrn: string | null;
    testName: string; orderStatus: string; charge: number | null; chargeSource: 'bill' | 'list' | 'none';
    partnerCost: number; margin: number | null;
  }[] = [];
  for (const o of input.orders) {
    if (!o.partnerLabId || o.status === 'cancelled') continue;
    for (const it of o.labOrderItems) {
      if (it.status === 'cancelled') continue;
      const billed = input.chargeByItem.get(it.id);
      const list = it.test.price == null ? null : num(it.test.price);
      const charge = billed ?? list;
      const cost = num(it.partnerCost);
      lines.push({
        partnerLabId: o.partnerLabId,
        orderId: o.id,
        sentOn: o.outsourcedAt ?? o.createdAt,
        patientName: [o.patient.firstName, o.patient.lastName].filter(Boolean).join(' '),
        mrn: o.patient.mrn,
        testName: it.test.testName,
        orderStatus: o.status,
        charge: charge == null ? null : round2(charge),
        chargeSource: billed != null ? 'bill' : list != null ? 'list' : 'none',
        partnerCost: round2(cost),
        margin: charge == null ? null : round2(charge - cost),
      });
    }
  }
  lines.sort((a, b) => a.sentOn.getTime() - b.sentOn.getTime());

  const livePayments = input.payments.filter((p) => !p.isVoided);
  const partners = input.partners
    .map((p) => {
      const mine = lines.filter((l) => l.partnerLabId === p.id);
      const owed = round2(mine.reduce((t, l) => t + l.partnerCost, 0));
      const paid = round2(livePayments.filter((x) => x.partnerLabId === p.id).reduce((t, x) => t + num(x.amount), 0));
      const charged = round2(mine.reduce((t, l) => t + (l.charge ?? 0), 0));
      return {
        partnerLabId: p.id,
        name: p.name,
        isActive: p.isActive,
        ordersSent: new Set(mine.map((l) => l.orderId)).size,
        testsSent: mine.length,
        owed,
        paid,
        balance: round2(owed - paid),
        charged,
        margin: round2(charged - owed),
      };
    })
    // Show a partner when there is anything for the month, and keep active
    // partners visible with zeros so an empty month reads as "nothing sent".
    .filter((p) => p.isActive || p.testsSent > 0 || p.paid > 0)
    .sort((a, b) => b.owed - a.owed || a.name.localeCompare(b.name));

  const totals = partners.reduce(
    (t, p) => ({
      testsSent: t.testsSent + p.testsSent, owed: t.owed + p.owed, paid: t.paid + p.paid,
      balance: t.balance + p.balance, charged: t.charged + p.charged, margin: t.margin + p.margin,
    }),
    { testsSent: 0, owed: 0, paid: 0, balance: 0, charged: 0, margin: 0 },
  );
  return {
    partners,
    totals: {
      testsSent: totals.testsSent,
      owed: round2(totals.owed),
      paid: round2(totals.paid),
      balance: round2(totals.balance),
      charged: round2(totals.charged),
      margin: round2(totals.margin),
    },
    lines,
    payments: input.payments.map((p) => ({ ...p, amount: round2(num(p.amount)) })),
  };
}

export async function getPartnerStatement(tenantId: string, query: { month?: string; partnerLabId?: string }) {
  const month = query.month || currentIstMonth();
  const { start, end } = istMonthWindow(month);
  if (query.partnerLabId) await getPartnerOrThrow(tenantId, query.partnerLabId);

  const [partners, orders, payments, unlinkedOrders] = await Promise.all([
    prisma.partnerLab.findMany({
      where: { tenantId, ...(query.partnerLabId ? { id: query.partnerLabId } : {}) },
      select: { id: true, name: true, isActive: true },
    }),
    prisma.labOrder.findMany({
      where: {
        tenantId,
        isThirdParty: true,
        status: { not: 'cancelled' },
        partnerLabId: query.partnerLabId ? query.partnerLabId : { not: null },
        outsourcedAt: { gte: start, lte: end },
      },
      select: {
        id: true, createdAt: true, outsourcedAt: true, status: true, partnerLabId: true,
        patient: { select: { firstName: true, lastName: true, mrn: true } },
        labOrderItems: { select: { id: true, status: true, partnerCost: true, test: { select: { testName: true, price: true } } } },
      },
    }),
    prisma.partnerLabPayment.findMany({
      where: { tenantId, periodMonth: month, ...(query.partnerLabId ? { partnerLabId: query.partnerLabId } : {}) },
      orderBy: { paidOn: 'asc' },
      select: {
        id: true, partnerLabId: true, amount: true, paidOn: true, mode: true, reference: true,
        notes: true, isVoided: true, voidReason: true, createdAt: true,
      },
    }),
    // Older orders marked outsourced with only a typed lab name: they cannot be
    // settled until linked to a partner, so the screen points at them.
    prisma.labOrder.count({
      where: {
        tenantId, isThirdParty: true, partnerLabId: null, status: { not: 'cancelled' },
        createdAt: { gte: start, lte: end },
      },
    }),
  ]);

  const itemIds = orders.flatMap((o) => o.labOrderItems.map((i) => i.id));
  const billLines = itemIds.length
    ? await prisma.billItem.findMany({
        where: {
          referenceType: 'lab_order_item',
          referenceId: { in: itemIds },
          bill: { tenantId, status: { in: [...LIVE_BILL_STATUSES] } },
        },
        select: { referenceId: true, totalAmount: true },
      })
    : [];
  const chargeByItem = new Map<string, number>();
  for (const b of billLines) {
    if (!b.referenceId) continue;
    chargeByItem.set(b.referenceId, (chargeByItem.get(b.referenceId) ?? 0) + num(b.totalAmount));
  }

  const built = buildPartnerStatement({
    partners, orders: orders as StatementOrder[], chargeByItem, payments: payments as StatementPayment[],
  });
  return { month, partnerLabId: query.partnerLabId ?? null, unlinkedOrders, ...built };
}

export async function exportPartnerStatementCsv(tenantId: string, query: { month?: string; partnerLabId?: string }) {
  const s = await getPartnerStatement(tenantId, query);
  const nameById = new Map(s.partners.map((p) => [p.partnerLabId, p.name]));
  const fmtDate = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const rows = [
    ...s.lines.map((l) => [
      fmtDate(l.sentOn), nameById.get(l.partnerLabId) ?? '', l.patientName, l.mrn, l.testName, l.orderStatus,
      l.charge, l.chargeSource === 'bill' ? 'billed' : l.chargeSource === 'list' ? 'list price (not billed yet)' : '',
      l.partnerCost, l.margin,
    ]),
    [],
    ['SUMMARY', 'Partner', 'Tests sent', 'Owed (INR)', 'Paid (INR)', 'Balance (INR)', 'Charged to patients (INR)', 'Margin (INR)'],
    ...s.partners.map((p) => ['', p.name, p.testsSent, p.owed, p.paid, p.balance, p.charged, p.margin]),
    ['', 'TOTAL', s.totals.testsSent, s.totals.owed, s.totals.paid, s.totals.balance, s.totals.charged, s.totals.margin],
  ];
  const slug = query.partnerLabId ? (nameById.get(query.partnerLabId) ?? 'partner').replace(/[^a-z0-9]+/gi, '-').toLowerCase() : 'all-partners';
  return {
    filename: `partner-lab-statement_${slug}_${s.month}.csv`,
    csv: toCsv(
      ['Sent on', 'Partner lab', 'Patient', 'MRN', 'Test', 'Order status', 'Patient charge (INR)', 'Charge basis', 'Partner cost (INR)', 'Margin (INR)'],
      rows,
    ),
  };
}

// ============================================================
// Payments
// ============================================================

export type PartnerPaymentInput = {
  month: string;
  amount: number;
  paidOn: string;
  mode: PaymentMode;
  reference?: string | null;
  notes?: string | null;
};

export async function recordPartnerPayment(tenantId: string, partnerLabId: string, userId: string, data: PartnerPaymentInput) {
  const partner = await getPartnerOrThrow(tenantId, partnerLabId);
  istMonthWindow(data.month); // validates the format
  if (data.month > currentIstMonth()) throw AppError.badRequest('You cannot pay a month that has not started yet.');
  // A bare date is the hospital's (IST) calendar day, not UTC midnight.
  const paidOn = new Date(/^\d{4}-\d{2}-\d{2}$/.test(data.paidOn) ? `${data.paidOn}T00:00:00.000+05:30` : data.paidOn);
  if (isNaN(paidOn.getTime())) throw AppError.badRequest('Enter a valid payment date.');
  if (paidOn.getTime() > Date.now() + 60_000) throw AppError.badRequest('The payment date cannot be in the future.');
  if (!(data.amount > 0)) throw AppError.badRequest('The amount must be more than zero.');

  const statement = await getPartnerStatement(tenantId, { month: data.month, partnerLabId });
  const row = statement.partners.find((p) => p.partnerLabId === partnerLabId);
  const balance = row?.balance ?? 0;
  if (round2(data.amount) > balance) {
    throw AppError.badRequest(
      balance <= 0
        ? `Nothing is owed to ${partner.name} for ${data.month}.`
        : `This pays ₹${round2(data.amount).toFixed(2)} but only ₹${balance.toFixed(2)} is owed to ${partner.name} for ${data.month}.`,
      'PARTNER_OVERPAYMENT',
    );
  }

  const payment = await prisma.partnerLabPayment.create({
    data: {
      tenantId, partnerLabId, periodMonth: data.month,
      amount: new Prisma.Decimal(round2(data.amount).toFixed(2)),
      paidOn, mode: data.mode,
      reference: data.reference?.trim() || null,
      notes: data.notes?.trim() || null,
      createdBy: userId,
    },
  });
  await writeAudit({
    tenantId, userId, action: 'create', entityType: 'partner_lab_payment', entityId: payment.id,
    description: `Paid ${partner.name} ₹${round2(data.amount).toFixed(2)} for ${data.month} (${data.mode})`,
    newValues: { month: data.month, amount: round2(data.amount), mode: data.mode, reference: payment.reference },
  });
  return payment;
}

export async function voidPartnerPayment(tenantId: string, paymentId: string, userId: string, reason: string) {
  const payment = await prisma.partnerLabPayment.findFirst({
    where: { id: paymentId, tenantId },
    include: { partnerLab: { select: { name: true } } },
  });
  if (!payment) throw AppError.notFound('Payment not found');
  if (payment.isVoided) throw AppError.badRequest('This payment is already voided.');
  if (!reason || reason.trim().length < 5) throw AppError.badRequest('Give a reason of at least 5 characters for voiding the payment.');
  const updated = await prisma.partnerLabPayment.update({
    where: { id: paymentId },
    data: { isVoided: true, voidReason: reason.trim(), voidedBy: userId, voidedAt: new Date() },
  });
  await writeAudit({
    tenantId, userId, action: 'update', entityType: 'partner_lab_payment', entityId: paymentId,
    description: `Voided payment of ₹${num(payment.amount).toFixed(2)} to ${payment.partnerLab.name} for ${payment.periodMonth}`,
    reason: reason.trim(), oldValues: { isVoided: false }, newValues: { isVoided: true },
  });
  return updated;
}
