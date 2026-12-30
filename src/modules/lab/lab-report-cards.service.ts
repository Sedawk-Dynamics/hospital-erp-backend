/**
 * Item 054 / 315: the three Lab Reports cards — Test Volume, Turnaround (TAT)
 * and Revenue. Each card is one query over a date range plus a pure builder,
 * so the arithmetic is testable without a database.
 *
 * Dates are IST calendar days (the hospital's day), inclusive at both ends.
 */
import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { istDayEnd, istDayStart } from '../../shared/date.utils';
import { toCsv } from './lab-csv';

export type ReportRange = { fromDate?: string; toDate?: string };

const MAX_RANGE_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v));

/** Today's IST date as YYYY-MM-DD. */
function istToday(now = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Resolve the window. Missing ends default to "this month so far". A reversed
 * or over-long range is a mistake the user should see, not silently fix.
 */
export function resolveRange(range: ReportRange, now = new Date()) {
  const today = istToday(now);
  const fromDate = range.fromDate || `${today.slice(0, 7)}-01`;
  const toDate = range.toDate || today;
  const dateOk = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(`${d}T00:00:00Z`).getTime());
  if (!dateOk(fromDate) || !dateOk(toDate)) {
    throw AppError.badRequest('Dates must be in YYYY-MM-DD format.');
  }
  const start = istDayStart(fromDate);
  const end = istDayEnd(toDate);
  if (start > end) throw AppError.badRequest('The "from" date is after the "to" date.');
  if ((end.getTime() - start.getTime()) / DAY_MS > MAX_RANGE_DAYS) {
    throw AppError.badRequest(`Pick a range of ${MAX_RANGE_DAYS} days or less.`);
  }
  return { fromDate, toDate, start, end };
}

// ============================================================
// Test Volume
// ============================================================

export type VolumeItem = {
  status: string;
  test: { id: string; testName: string; testCode: string | null; sampleType: string | null };
  labOrder: { isThirdParty: boolean };
};

export function buildVolumeReport(items: VolumeItem[]) {
  const byTest = new Map<string, {
    testId: string; testName: string; testCode: string | null; sampleType: string | null;
    total: number; completed: number; pending: number; inHouse: number; outsourced: number;
  }>();
  for (const it of items) {
    if (it.status === 'cancelled') continue;
    const row = byTest.get(it.test.id) ?? {
      testId: it.test.id, testName: it.test.testName, testCode: it.test.testCode, sampleType: it.test.sampleType,
      total: 0, completed: 0, pending: 0, inHouse: 0, outsourced: 0,
    };
    row.total += 1;
    if (it.status === 'completed') row.completed += 1; else row.pending += 1;
    if (it.labOrder.isThirdParty) row.outsourced += 1; else row.inHouse += 1;
    byTest.set(it.test.id, row);
  }
  const rows = [...byTest.values()].sort((a, b) => b.total - a.total || a.testName.localeCompare(b.testName));
  const totals = rows.reduce(
    (t, r) => ({
      total: t.total + r.total, completed: t.completed + r.completed, pending: t.pending + r.pending,
      inHouse: t.inHouse + r.inHouse, outsourced: t.outsourced + r.outsourced,
    }),
    { total: 0, completed: 0, pending: 0, inHouse: 0, outsourced: 0 },
  );
  return { rows, totals, distinctTests: rows.length };
}

export async function getTestVolumeReport(tenantId: string, range: ReportRange) {
  const r = resolveRange(range);
  const items = await prisma.labOrderItem.findMany({
    where: {
      status: { not: 'cancelled' },
      labOrder: { tenantId, status: { not: 'cancelled' }, createdAt: { gte: r.start, lte: r.end } },
    },
    select: {
      status: true,
      test: { select: { id: true, testName: true, testCode: true, sampleType: true } },
      labOrder: { select: { isThirdParty: true } },
    },
  });
  return { fromDate: r.fromDate, toDate: r.toDate, ...buildVolumeReport(items as VolumeItem[]) };
}

// ============================================================
// Turnaround (TAT)
// ============================================================

export type TatOrder = {
  createdAt: Date;
  labSamples: { collectedAt: Date | null }[];
  labReport: { publishedAt: Date | null } | null;
  labOrderItems: { status: string; test: { id: string; testName: string; turnaroundHours: number | null } }[];
};

function percentile(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/**
 * Turnaround is sample collection → report published. An order with no
 * recorded collection (a walk-in sample, an outside report) starts the clock
 * at the order, which is what the patient actually waited.
 */
export function buildTatReport(orders: TatOrder[]) {
  const byTest = new Map<string, { testName: string; limit: number | null; tats: number[]; breaches: number }>();
  const all: number[] = [];
  let breaches = 0;
  let measured = 0;
  for (const o of orders) {
    const published = o.labReport?.publishedAt;
    if (!published) continue;
    const collected = o.labSamples
      .map((s) => s.collectedAt)
      .filter((d): d is Date => !!d)
      .sort((a, b) => a.getTime() - b.getTime())[0];
    const start = collected ?? o.createdAt;
    const hours = Math.max(0, (published.getTime() - start.getTime()) / 3_600_000);
    measured += 1;
    all.push(hours);
    for (const item of o.labOrderItems) {
      if (item.status === 'cancelled') continue;
      const row = byTest.get(item.test.id) ?? { testName: item.test.testName, limit: item.test.turnaroundHours ?? null, tats: [], breaches: 0 };
      row.tats.push(hours);
      if (row.limit && hours > row.limit) {
        row.breaches += 1;
        breaches += 1;
      }
      byTest.set(item.test.id, row);
    }
  }
  const rows = [...byTest.entries()]
    .map(([testId, v]) => {
      const s = [...v.tats].sort((a, b) => a - b);
      const avg = s.reduce((a, b) => a + b, 0) / s.length;
      return {
        testId,
        testName: v.testName,
        count: s.length,
        avgHours: round2(avg),
        medianHours: round2(percentile(s, 0.5)),
        p95Hours: round2(percentile(s, 0.95)),
        targetHours: v.limit,
        breaches: v.breaches,
        breachRate: round2((v.breaches / s.length) * 100),
      };
    })
    .sort((a, b) => b.count - a.count || a.testName.localeCompare(b.testName));
  const sortedAll = [...all].sort((a, b) => a - b);
  const testsMeasured = rows.reduce((t, r) => t + r.count, 0);
  return {
    rows,
    summary: {
      ordersMeasured: measured,
      avgHours: measured ? round2(sortedAll.reduce((a, b) => a + b, 0) / measured) : 0,
      medianHours: round2(percentile(sortedAll, 0.5)),
      p95Hours: round2(percentile(sortedAll, 0.95)),
      breaches,
      breachRate: testsMeasured ? round2((breaches / testsMeasured) * 100) : 0,
    },
  };
}

export async function getTatReport(tenantId: string, range: ReportRange) {
  const r = resolveRange(range);
  // Window on when the result reached the patient (published), which is the
  // end the TAT is reported against.
  const orders = await prisma.labOrder.findMany({
    where: { tenantId, status: { not: 'cancelled' }, labReport: { publishedAt: { gte: r.start, lte: r.end } } },
    select: {
      createdAt: true,
      labSamples: { select: { collectedAt: true } },
      labReport: { select: { publishedAt: true } },
      labOrderItems: { select: { status: true, test: { select: { id: true, testName: true, turnaroundHours: true } } } },
    },
  });
  return { fromDate: r.fromDate, toDate: r.toDate, ...buildTatReport(orders as TatOrder[]) };
}

// ============================================================
// Revenue
// ============================================================

export type RevenueLine = {
  totalAmount: unknown;
  referenceId: string | null;
  bill: { totalAmount: unknown; amountPaid: unknown };
};
export type RevenueItemInfo = {
  id: string;
  partnerCost: unknown;
  test: { id: string; testName: string };
  labOrder: { isThirdParty: boolean };
};

/**
 * Billed = the lab line on a live bill. Collected = the line's share of what
 * was paid on its bill: a bill that also carries a consultation is paid as a
 * whole, so the payment is spread over its lines in proportion. Outstanding =
 * billed − collected. Partner cost = what outsourced tests cost the hospital.
 */
export function buildRevenueReport(lines: RevenueLine[], items: RevenueItemInfo[]) {
  const itemById = new Map(items.map((i) => [i.id, i]));
  const byTest = new Map<string, {
    testId: string; testName: string; tests: number; billed: number; collected: number;
    outstanding: number; outsourced: number; partnerCost: number; net: number;
  }>();
  for (const l of lines) {
    const info = l.referenceId ? itemById.get(l.referenceId) : undefined;
    const testId = info?.test.id ?? 'unknown';
    const billed = num(l.totalAmount);
    const billTotal = num(l.bill.totalAmount);
    const paidShare = billTotal > 0 ? Math.min(1, Math.max(0, num(l.bill.amountPaid) / billTotal)) : 0;
    const collected = billed * paidShare;
    const cost = info?.labOrder.isThirdParty ? num(info.partnerCost) : 0;
    const row = byTest.get(testId) ?? {
      testId, testName: info?.test.testName ?? 'Unlinked lab charge',
      tests: 0, billed: 0, collected: 0, outstanding: 0, outsourced: 0, partnerCost: 0, net: 0,
    };
    row.tests += 1;
    row.billed += billed;
    row.collected += collected;
    if (info?.labOrder.isThirdParty) row.outsourced += 1;
    row.partnerCost += cost;
    byTest.set(testId, row);
  }
  const rows = [...byTest.values()]
    .map((r) => ({
      ...r,
      billed: round2(r.billed),
      collected: round2(r.collected),
      outstanding: round2(r.billed - r.collected),
      partnerCost: round2(r.partnerCost),
      net: round2(r.billed - r.partnerCost),
    }))
    .sort((a, b) => b.billed - a.billed || a.testName.localeCompare(b.testName));
  const totals = rows.reduce(
    (t, r) => ({
      tests: t.tests + r.tests, billed: t.billed + r.billed, collected: t.collected + r.collected,
      outstanding: t.outstanding + r.outstanding, partnerCost: t.partnerCost + r.partnerCost, net: t.net + r.net,
    }),
    { tests: 0, billed: 0, collected: 0, outstanding: 0, partnerCost: 0, net: 0 },
  );
  return {
    rows,
    totals: {
      tests: totals.tests,
      billed: round2(totals.billed),
      collected: round2(totals.collected),
      outstanding: round2(totals.outstanding),
      partnerCost: round2(totals.partnerCost),
      net: round2(totals.net),
    },
  };
}

/** Bills that still count as revenue. Drafts are not issued; cancelled and refunded bills earned nothing. */
export const LIVE_BILL_STATUSES = ['pending', 'partially_paid', 'paid'] as const;

export async function getRevenueReport(tenantId: string, range: ReportRange) {
  const r = resolveRange(range);
  const lines = await prisma.billItem.findMany({
    where: {
      referenceType: 'lab_order_item',
      bill: { tenantId, status: { in: [...LIVE_BILL_STATUSES] }, billDate: { gte: r.start, lte: r.end } },
    },
    select: { totalAmount: true, referenceId: true, bill: { select: { totalAmount: true, amountPaid: true } } },
  });
  const ids = [...new Set(lines.map((l) => l.referenceId).filter((x): x is string => !!x))];
  const items = ids.length
    ? await prisma.labOrderItem.findMany({
        where: { id: { in: ids }, labOrder: { tenantId } },
        select: { id: true, partnerCost: true, test: { select: { id: true, testName: true } }, labOrder: { select: { isThirdParty: true } } },
      })
    : [];
  return { fromDate: r.fromDate, toDate: r.toDate, ...buildRevenueReport(lines as RevenueLine[], items as RevenueItemInfo[]) };
}

// ============================================================
// CSV export
// ============================================================

export type ReportKind = 'test-volume' | 'tat' | 'revenue';

export async function exportReportCsv(tenantId: string, kind: ReportKind, range: ReportRange) {
  if (kind === 'test-volume') {
    const d = await getTestVolumeReport(tenantId, range);
    return {
      filename: `lab-test-volume_${d.fromDate}_to_${d.toDate}.csv`,
      csv: toCsv(
        ['Test', 'Code', 'Sample', 'Total', 'Completed', 'Pending', 'In-house', 'Outsourced'],
        [
          ...d.rows.map((r) => [r.testName, r.testCode, r.sampleType, r.total, r.completed, r.pending, r.inHouse, r.outsourced]),
          ['TOTAL', '', '', d.totals.total, d.totals.completed, d.totals.pending, d.totals.inHouse, d.totals.outsourced],
        ],
      ),
    };
  }
  if (kind === 'tat') {
    const d = await getTatReport(tenantId, range);
    return {
      filename: `lab-turnaround_${d.fromDate}_to_${d.toDate}.csv`,
      csv: toCsv(
        ['Test', 'Tests measured', 'Average (h)', 'Median (h)', '95th percentile (h)', 'Target (h)', 'Over target', 'Over target %'],
        d.rows.map((r) => [r.testName, r.count, r.avgHours, r.medianHours, r.p95Hours, r.targetHours, r.breaches, r.breachRate]),
      ),
    };
  }
  const d = await getRevenueReport(tenantId, range);
  return {
    filename: `lab-revenue_${d.fromDate}_to_${d.toDate}.csv`,
    csv: toCsv(
      ['Test', 'Tests billed', 'Billed (INR)', 'Collected (INR)', 'Outstanding (INR)', 'Outsourced', 'Partner cost (INR)', 'Net after partner cost (INR)'],
      [
        ...d.rows.map((r) => [r.testName, r.tests, r.billed, r.collected, r.outstanding, r.outsourced, r.partnerCost, r.net]),
        ['TOTAL', d.totals.tests, d.totals.billed, d.totals.collected, d.totals.outstanding, '', d.totals.partnerCost, d.totals.net],
      ],
    ),
  };
}
