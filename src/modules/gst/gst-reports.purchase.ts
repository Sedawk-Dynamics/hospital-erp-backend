// ---------------------------------------------------------------------------
// The purchase-side GST reports (Group B) — what the hospital can claim back.
//
// The purchase record in this system is the DRUG BATCH. A batch carries the
// supplier, their invoice number and date, the quantity, the purchase rate, the
// line discount and the GST rate — which is everything a purchase register
// needs. The tax AMOUNT is not stored, and is not invented here either: it is
// computed by `batchPurchaseEconomics`, the same helper the inward screen and
// the margin reports already use, so the register agrees with what the
// storekeeper saw when they received the goods.
//
// What this does NOT cover, and must not pretend to: purchases that never
// become a batch — equipment, utilities, rent, professional services, lab
// reagents bought outside the pharmacy. A hospital's real ITC is larger than
// this. Every report here says so in `coverage`, because an accountant who
// takes B-2 as the complete input credit will under-claim.
//
// B-3 is the one that matters. Section 17(2) says a business making both
// taxable and exempt supplies may keep only the share of its input credit that
// belongs to the taxable half — and for a hospital almost everything is exempt,
// so almost all of the credit goes back. Getting the exempt ratio wrong is the
// most expensive mistake available on this side of the return, which is why the
// ratio comes from A-7 rather than being estimated here.
// ---------------------------------------------------------------------------

import { prisma } from '../../config/database';
import { r2, checkGstin } from '../../shared/gst';
import { batchPurchaseEconomics } from '../pharmacy/pharmacy.service';
import { getExemptTurnover, type SalesReportQuery } from './gst-reports.sales';
import { financialYearFor } from './gst-document.service';

/** Under Rule 42, credit is also reversed for non-business use at this rate. */
const NON_BUSINESS_PERCENT = 5;

export interface PurchaseLine {
  batchId: string;
  supplierId: string | null;
  supplierName: string | null;
  supplierGstin: string | null;
  invoiceNumber: string | null;
  invoiceDate: Date | null;
  receivedAt: Date;
  drugName: string;
  hsnCode: string | null;
  batchNumber: string;
  quantity: number;
  freeQuantity: number;
  purchaseRate: number | null;
  discountPercent: number;
  taxableValue: number;
  gstRatePercent: number | null;
  taxAmount: number;
  /**
   * The head-wise split. Read off the batch where the inward captured it, and
   * otherwise derived: the supplier's state against the hospital's decides
   * whether the credit sits in IGST or splits between CGST and SGST. B-1's own
   * column list asks for all four and the register reported one lump `taxAmount`.
   */
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  supplierStateCode: string | null;
  isInterState: boolean;
  /** 'eligible' | 'ineligible' | 'partly' — section 17(5) and the room rule. */
  itcEligibility: string;
  itcBlockedReason: string | null;
  landingTotal: number;
}

function dateRange(query: SalesReportQuery) {
  return {
    from: query.from ? new Date(`${query.from}T00:00:00.000Z`) : undefined,
    to: query.to ? new Date(`${query.to}T23:59:59.999Z`) : undefined,
  };
}

/**
 * The head-wise split of the tax paid on one purchase.
 *
 * Read off the batch where the inward captured it. Where it did not — every
 * batch received before those columns existed — it is derived: the supplier's
 * state against the hospital's decides whether the whole amount is IGST or
 * splits between CGST and SGST, and the odd paisa goes to CGST, exactly as it
 * does on the outward side.
 *
 * A supplier with no state on file is treated as local, which is what the
 * register assumed for every purchase until now.
 */
function splitInput(
  taxAmount: number,
  batch: {
    inputCgst?: unknown; inputSgst?: unknown; inputIgst?: unknown;
    supplier?: { stateCode?: string | null; gstNumber?: string | null } | null;
  },
  homeState: string | null,
): {
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  supplierStateCode: string | null;
  isInterState: boolean;
} {
  const supplierState =
    batch.supplier?.stateCode ??
    (batch.supplier?.gstNumber && /^\d{2}/.test(batch.supplier.gstNumber)
      ? batch.supplier.gstNumber.slice(0, 2)
      : null);
  const interState = Boolean(homeState && supplierState && homeState !== supplierState);

  const stored =
    batch.inputCgst != null || batch.inputSgst != null || batch.inputIgst != null
      ? {
          cgstAmount: r2(Number(batch.inputCgst ?? 0)),
          sgstAmount: r2(Number(batch.inputSgst ?? 0)),
          igstAmount: r2(Number(batch.inputIgst ?? 0)),
        }
      : null;
  if (stored) return { ...stored, supplierStateCode: supplierState, isInterState: interState };

  if (interState) {
    return {
      cgstAmount: 0,
      sgstAmount: 0,
      igstAmount: r2(taxAmount),
      supplierStateCode: supplierState,
      isInterState: true,
    };
  }
  const half = r2(taxAmount / 2);
  return {
    // The odd paisa goes to CGST, consistently — the same rule the outward side
    // follows, so the two sides of the ledger round the same way.
    cgstAmount: r2(taxAmount - half),
    sgstAmount: half,
    igstAmount: 0,
    supplierStateCode: supplierState,
    isInterState: false,
  };
}

/** Just the three heads of a split, for rows that carry no state of their own. */
function headsOnly(s: ReturnType<typeof splitInput>) {
  return { cgstAmount: s.cgstAmount, sgstAmount: s.sgstAmount, igstAmount: s.igstAmount };
}

/**
 * Why the credit on a purchase cannot be taken, judged from the supplier alone.
 *
 * Section 16(2) allows credit only on a tax invoice from a REGISTERED supplier.
 * A purchase from a vendor with no GSTIN — or one that fails the checksum — was
 * counted as eligible credit in B-1, B-2, B-3 and GSTR-3B (gap item 272). It is
 * ineligible; B-4 still lists it so somebody chases the vendor.
 */
export function supplierGstinProblem(gstin: string | null | undefined): string | null {
  const g = (gstin ?? '').trim();
  if (!g) return 'Supplier has no GSTIN on file — no credit without a registered supplier\'s tax invoice (s.16(2))';
  const check = checkGstin(g);
  return check.valid ? null : `Supplier GSTIN is invalid (${check.reason ?? 'checksum'}) — credit cannot be claimed`;
}

/**
 * B-1 — GST Purchase Register. One row per batch received.
 *
 * Dated by the SUPPLIER'S invoice date where there is one, because that is the
 * date the credit belongs to; a batch keyed on when it was entered would move
 * credit into the month somebody got round to the paperwork.
 */
export async function getPurchaseRegister(
  tenantId: string,
  query: SalesReportQuery & { supplierId?: string } = {},
): Promise<{ period: { from: string | null; to: string | null }; rows: PurchaseLine[] }> {
  const { from, to } = dateRange(query);
  const window = from || to ? { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } : undefined;

  const batches = await prisma.drugBatch.findMany({
    where: {
      tenantId,
      // Opening stock is not a purchase (gap item 270). Older opening rows carry
      // no flag, only the OPENING batch with no supplier.
      isOpeningStock: false,
      NOT: { batchNumber: 'OPENING', supplierId: null },
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(window
        ? {
            OR: [
              { invoiceDate: window },
              // No supplier invoice date recorded — fall back to when it was
              // received, so the row is not lost from every period at once.
              { invoiceDate: null, createdAt: window },
            ],
          }
        : {}),
    },
    orderBy: [{ invoiceDate: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true, batchNumber: true, invoiceNumber: true, invoiceDate: true, createdAt: true,
      quantityReceived: true, freeQuantity: true, purchasePrice: true,
      purchaseDiscountPercent: true, gstPercent: true,
      itcEligibility: true, itcBlockedReason: true,
      inputCgst: true, inputSgst: true, inputIgst: true,
      drug: { select: { drugName: true, hsnCode: true } },
      supplier: { select: { id: true, name: true, gstNumber: true, stateCode: true } },
    },
  });

  // The hospital's own state, so an inter-state purchase can be told from an
  // intra-state one. Without it every purchase was assumed local.
  let homeState: string | null = null;
  try {
    const { getGstProfile } = await import('../hospital-settings/hospital-settings.service');
    homeState = (await getGstProfile(tenantId)).stateCode;
  } catch {
    /* unreadable profile → treat every purchase as intra-state, as before */
  }

  const rows = batches.map((b) => {
    const money = batchPurchaseEconomics(b);
    // What the hospital actually paid the supplier: the taxable value plus the
    // tax on it. `batchPurchaseEconomics` reports the per-unit landing cost,
    // which is that figure spread over the free units too — not the invoice.
    const landingTotal = r2((money.netPurchaseValue ?? 0) + (money.taxAmount ?? 0));
    return {
      batchId: b.id,
      supplierId: b.supplier?.id ?? null,
      supplierName: b.supplier?.name ?? null,
      supplierGstin: b.supplier?.gstNumber ?? null,
      invoiceNumber: b.invoiceNumber,
      invoiceDate: b.invoiceDate,
      receivedAt: b.createdAt,
      drugName: b.drug?.drugName ?? '',
      hsnCode: b.drug?.hsnCode ?? null,
      batchNumber: b.batchNumber,
      quantity: b.quantityReceived,
      freeQuantity: b.freeQuantity ?? 0,
      purchaseRate: money.netRate,
      discountPercent: Number(b.purchaseDiscountPercent ?? 0),
      taxableValue: money.netPurchaseValue ?? 0,
      gstRatePercent: b.gstPercent == null ? null : Number(b.gstPercent),
      taxAmount: money.taxAmount ?? 0,
      ...splitInput(money.taxAmount ?? 0, b, homeState),
      // A batch flagged eligible is overridden when the supplier cannot give a
      // valid tax invoice (gap item 272). A batch already blocked keeps its own
      // reason — 17(5) is the stronger statement.
      ...(() => {
        const stored = String(b.itcEligibility ?? 'eligible');
        const problem = (money.taxAmount ?? 0) > 0 ? supplierGstinProblem(b.supplier?.gstNumber) : null;
        if (problem && stored !== 'ineligible') {
          return { itcEligibility: 'ineligible', itcBlockedReason: problem };
        }
        return { itcEligibility: stored, itcBlockedReason: b.itcBlockedReason ?? null };
      })(),
      landingTotal,
    };
  });

  return { period: { from: query.from ?? null, to: query.to ?? null }, rows };
}

/** What a purchase register can and cannot see. Printed on every B report. */
const COVERAGE_NOTE =
  'Pharmacy and inventory purchases only — anything that does not arrive as a stock batch ' +
  '(equipment, rent, utilities, professional services) is not recorded in this system and is not included here.';

/**
 * B-2 — Input Tax Credit Summary. Rate-wise and supplier-wise.
 *
 * This is the credit BEFORE any reversal. What the hospital actually keeps is
 * B-3, and the two must never be confused: for a hospital the gap between them
 * is most of the number.
 */
export async function getItcSummary(
  tenantId: string,
  query: SalesReportQuery & { supplierId?: string } = {},
) {
  const { period, rows } = await getPurchaseRegister(tenantId, query);

  // Gap 271: each fold carries the CGST / SGST / IGST split, not just the
  // combined input tax — the credit ledgers are kept head by head.
  type Fold = {
    count: number; taxableValue: number; cgstAmount: number; sgstAmount: number;
    igstAmount: number; taxAmount: number; landingTotal: number;
  };
  const fold = <K extends string>(key: (l: PurchaseLine) => K) => {
    const m = new Map<K, Fold>();
    for (const l of rows) {
      const k = key(l);
      const cur = m.get(k) ?? {
        count: 0, taxableValue: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, taxAmount: 0, landingTotal: 0,
      };
      cur.count += 1;
      cur.taxableValue = r2(cur.taxableValue + l.taxableValue);
      cur.cgstAmount = r2(cur.cgstAmount + l.cgstAmount);
      cur.sgstAmount = r2(cur.sgstAmount + l.sgstAmount);
      cur.igstAmount = r2(cur.igstAmount + l.igstAmount);
      cur.taxAmount = r2(cur.taxAmount + l.taxAmount);
      cur.landingTotal = r2(cur.landingTotal + l.landingTotal);
      m.set(k, cur);
    }
    return m;
  };

  const byRate = [...fold((l) => String(l.gstRatePercent ?? 'unknown'))]
    .map(([rate, v]) => ({ ratePercent: rate === 'unknown' ? null : Number(rate), ...v }))
    .sort((a, b) => (b.ratePercent ?? -1) - (a.ratePercent ?? -1));

  const bySupplier = [...fold((l) => l.supplierId ?? 'none')]
    .map(([supplierId, v]) => {
      const first = rows.find((l) => (l.supplierId ?? 'none') === supplierId);
      return {
        supplierId: supplierId === 'none' ? null : supplierId,
        supplierName: first?.supplierName ?? null,
        supplierGstin: first?.supplierGstin ?? null,
        ...v,
      };
    })
    .sort((a, b) => b.taxAmount - a.taxAmount);

  const totals = {
    count: rows.length,
    taxableValue: r2(rows.reduce((t, l) => t + l.taxableValue, 0)),
    taxAmount: r2(rows.reduce((t, l) => t + l.taxAmount, 0)),
    cgstAmount: r2(rows.reduce((t, l) => t + l.cgstAmount, 0)),
    sgstAmount: r2(rows.reduce((t, l) => t + l.sgstAmount, 0)),
    igstAmount: r2(rows.reduce((t, l) => t + l.igstAmount, 0)),
    landingTotal: r2(rows.reduce((t, l) => t + l.landingTotal, 0)),
  };

  // ── The ladder ───────────────────────────────────────────────────────────
  //
  // This report used to stop at gross credit by rate and by supplier, which is
  // the rung that flatters the hospital: for a clinical establishment most of
  // that number is reversed again under Rule 42, and the accountant had to
  // assemble the real answer from B-2 and B-3 in their head.
  //
  //   Gross ITC → Ineligible → Reversals → Eligible → Claimed → Remaining
  //
  // Every rung names its source, because a figure an auditor cannot trace is a
  // figure they will re-derive from scratch.
  const gross = totals.taxAmount;

  const ineligibleRows = rows.filter((l) => l.itcEligibility === 'ineligible');
  const partlyRows = rows.filter((l) => l.itcEligibility === 'partly');
  // A "partly" line is half in and half out until somebody apportions it, and
  // guessing the share would be inventing a number. It is reported separately
  // and counted as ineligible in the running total, which is the conservative
  // direction: under-claiming costs money, over-claiming costs money AND
  // interest.
  const ineligible = r2(
    ineligibleRows.reduce((t, l) => t + l.taxAmount, 0) +
      partlyRows.reduce((t, l) => t + l.taxAmount, 0),
  );

  // Rule 42/43, from B-3 — the reversal that follows from the hospital's exempt
  // turnover. Read rather than recomputed so B-2 and B-3 can never disagree.
  let reversals = 0;
  let reversalNote = 'Rule 42/43 working could not be read';
  try {
    const working = await getItcReversalWorking(tenantId, query);
    reversals = working.reversal.total;
    // `exemptRatioPercent` is already a percentage. It was being multiplied by
    // a hundred again, which printed "exempt turnover 9817% of total".
    reversalNote = `Rule 42 D1 + D2 for the period (exempt turnover ${
      Math.round((working.exemptRatioPercent ?? 0) * 100) / 100
    }% of total)`;
  } catch {
    /* leave at zero and say so */
  }

  const eligible = r2(Math.max(0, gross - ineligible - reversals));

  return {
    period,
    byRate,
    bySupplier,
    totals,
    /**
     * What the hospital actually keeps, rung by rung, each with its source.
     *
     * `claimed` has no source in this system: nothing records what was actually
     * claimed in GSTR-3B, because that number is entered on the portal. It is
     * reported as null rather than as zero — a zero would read as "nothing was
     * claimed", which is a different and much more alarming statement.
     */
    ladder: [
      {
        key: 'gross',
        label: 'Gross ITC',
        amount: gross,
        source: 'B-1 purchase register — total tax on every purchase in the period',
      },
      {
        key: 'ineligible',
        label: 'Ineligible ITC',
        amount: ineligible,
        source:
          ineligibleRows.length + partlyRows.length === 0
            ? 'Nothing marked blocked under section 17(5) — no purchase in this period carries an eligibility flag'
            : `${ineligibleRows.length} blocked and ${partlyRows.length} partly-eligible purchase(s) under section 17(5)`,
      },
      {
        key: 'reversals',
        label: 'Rule 42 / 43 reversal',
        amount: reversals,
        source: reversalNote,
      },
      {
        key: 'eligible',
        label: 'Eligible ITC',
        amount: eligible,
        source: 'Gross less ineligible less the reversal',
      },
      {
        key: 'claimed',
        label: 'ITC claimed',
        amount: null as number | null,
        source:
          'Not recorded here — the figure is entered on the portal in GSTR-3B. ' +
          'Enter it against the filed period to complete the ladder.',
      },
      {
        key: 'remaining',
        label: 'Remaining',
        amount: null as number | null,
        source: 'Eligible less claimed, once the claimed figure is known',
      },
    ],
    /** Purchases with no rate recorded — their credit cannot be claimed as it stands. */
    withoutRate: rows.filter((l) => l.gstRatePercent == null).length,
    ineligibleCount: ineligibleRows.length,
    partlyEligibleCount: partlyRows.length,
    coverage: COVERAGE_NOTE,
  };
}

/**
 * B-4 — Supplier GSTIN Exception Report.
 *
 * Credit can only be claimed against a supplier who is registered and has
 * declared the supply. A purchase from a supplier with no GSTIN on file, or one
 * that is not a valid GSTIN, is credit at risk — and it is far cheaper to find
 * that during the month than in a notice two years later.
 */
export async function getSupplierGstinExceptions(
  tenantId: string,
  query: SalesReportQuery = {},
) {
  const { checkGstin } = await import('../../shared/gst');
  const { period, rows } = await getPurchaseRegister(tenantId, query);

  const bySupplier = new Map<
    string,
    { supplierId: string | null; supplierName: string | null; supplierGstin: string | null;
      problem: string; taxAtRisk: number; purchaseValue: number; batches: number }
  >();

  for (const l of rows) {
    const gstin = (l.supplierGstin ?? '').trim();
    const check = gstin ? checkGstin(gstin) : null;
    const problem = !gstin
      ? 'No GSTIN on file'
      : check?.valid === false
        ? `Invalid GSTIN — ${check.reason ?? 'failed the checksum'}`
        : null;
    if (!problem) continue;

    const key = l.supplierId ?? `unknown:${l.supplierName ?? ''}`;
    const cur = bySupplier.get(key) ?? {
      supplierId: l.supplierId,
      supplierName: l.supplierName,
      supplierGstin: gstin || null,
      problem,
      taxAtRisk: 0,
      purchaseValue: 0,
      batches: 0,
    };
    cur.taxAtRisk = r2(cur.taxAtRisk + l.taxAmount);
    cur.purchaseValue = r2(cur.purchaseValue + l.taxableValue);
    cur.batches += 1;
    bySupplier.set(key, cur);
  }

  const suppliers = [...bySupplier.values()].sort((a, b) => b.taxAtRisk - a.taxAtRisk);
  return {
    period,
    suppliers,
    totals: {
      suppliers: suppliers.length,
      batches: suppliers.reduce((t, s) => t + s.batches, 0),
      taxAtRisk: r2(suppliers.reduce((t, s) => t + s.taxAtRisk, 0)),
    },
    coverage: COVERAGE_NOTE,
  };
}

/**
 * B-3 — Rule 42 / 43 ITC Reversal Working.
 *
 * The calculation that decides how much of the month's input credit the
 * hospital actually keeps. Laid out as a WORKING, step by step with the rule's
 * own labels, so an auditor can follow it rather than re-do it.
 *
 * The honest part, and the reason every step is named: Rule 42 starts by
 * splitting the month's input tax into credit used exclusively for non-business
 * purposes (T1), exclusively for exempt supplies (T2), blocked under 17(5)
 * (T3), and exclusively for taxable supplies (T4). **This system does not
 * record that split** — a drug batch is not tagged with the use it will be put
 * to. So T1 to T4 are reported as zero and the whole of the month's input tax
 * is treated as common credit, which is the conservative reading: common credit
 * is what gets apportioned, so nothing is quietly kept that should have gone
 * back. Where a hospital can identify exclusive use, the figures have to be
 * adjusted by hand, and the report says so rather than presenting a number it
 * cannot support.
 */
/**
 * How many of Rule 43's sixty months a capital good still has to run.
 *
 * The credit on a capital good is spread across sixty months from the month it
 * was received; anything older than that has been fully absorbed and reverses
 * nothing more.
 */
function monthsLeftOf(receivedAt: Date, asAt: Date): number {
  const months =
    (asAt.getUTCFullYear() - receivedAt.getUTCFullYear()) * 12 +
    (asAt.getUTCMonth() - receivedAt.getUTCMonth());
  return Math.max(0, 60 - months);
}

export async function getItcReversalWorking(tenantId: string, query: SalesReportQuery = {}) {
  // The period, for the Rule 43 schedule and the annual true-up below.
  const { from, to } = dateRange(query);
  const window = from || to ? { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } : undefined;

  // Straight from the purchase register, NOT from B-2.
  //
  // B-2's ladder reads this working for its reversal rung, so taking B-2's
  // total here would be a cycle — and it was: `getItcSummary` awaited this
  // function while this function awaited `getItcSummary`, which hung and then
  // exhausted the heap. Both want the same figure and B-1 is where it comes
  // from, so both read B-1.
  const [register, turnover] = await Promise.all([
    getPurchaseRegister(tenantId, query),
    getExemptTurnover(tenantId, query),
  ]);

  // Rule 42's own names, kept so the working can be read beside the rule.
  const T = r2(register.rows.reduce((t, l) => t + l.taxAmount, 0));
  // Credit that is not available at all: blocked under 17(5), not yet
  // apportioned ("partly"), or from a supplier with no valid GSTIN. It is T3 —
  // out of the common credit before any apportionment, so it is neither kept
  // nor reversed a second time (gap item 272). It used to be counted as
  // eligible here, which flowed straight into GSTR-3B 4(A).
  const blockedRows = register.rows.filter((l) => l.itcEligibility === 'ineligible' || l.itcEligibility === 'partly');
  const usable = register.rows.filter((l) => !(l.itcEligibility === 'ineligible' || l.itcEligibility === 'partly'));
  const noGstinRows = register.rows.filter((l) => l.taxAmount > 0 && supplierGstinProblem(l.supplierGstin));
  // The same total, head by head. A reversal is applied proportionately across
  // the heads it came from, because the electronic credit ledger holds three
  // separate balances and IGST credit cannot be conjured out of CGST.
  const heads = {
    cgst: r2(usable.reduce((t, l) => t + l.cgstAmount, 0)),
    sgst: r2(usable.reduce((t, l) => t + l.sgstAmount, 0)),
    igst: r2(usable.reduce((t, l) => t + l.igstAmount, 0)),
  };
  const T1 = 0;
  const T2 = 0;
  const T3 = r2(blockedRows.reduce((t, l) => t + l.taxAmount, 0));
  const C1 = r2(T - (T1 + T2 + T3));
  const T4 = 0;
  const C2 = r2(C1 - T4);

  // Net of credit notes (M-19): the same exempt turnover GSTR-1 Table 8 and
  // GSTR-3B 3.1(c) declare. A refunded exempt bill is not exempt turnover.
  const E = turnover.netExemptTurnover ?? turnover.exemptTurnover;
  const F = turnover.netTotalTurnover ?? turnover.totalTurnover;
  // D1 — the exempt share of the common credit. This is the number.
  const D1 = F > 0 ? r2((E / F) * C2) : 0;
  // D2 — deemed 5% for non-business use. Nothing here is non-business: a
  // hospital's stock is bought for the hospital, so this stays at zero rather
  // than reversing credit on an assumption.
  const D2 = 0;
  const C3 = r2(C2 - (D1 + D2));

  // ── Step 11. Rule 43 — capital goods, spread over sixty months ──────────
  //
  // Rule 43 works like Rule 42 but over time: credit on a capital good is not
  // reversed at once, it is spread across sixty months and the exempt share of
  // each month's slice is reversed. Section 11.3 asks for it "as a separate
  // schedule", and there was none.
  //
  // WHAT THIS CAN AND CANNOT SEE. Capital goods reach this system as general
  // inventory — `inventory_items.category = 'equipment'` — and that stock record
  // holds a COST but no GST rate and no tax amount. So the schedule reports the
  // value received and the months remaining, and says plainly that the tax on
  // it is not recorded here. Inventing a rate to fill the column would put a
  // reversal in a return that nothing computed.
  const capitalGoods = await (async () => {
    try {
      const rows = await prisma.stockTransaction.findMany({
        where: {
          tenantId,
          transactionType: 'stock_in',
          inventoryItem: { category: 'equipment' },
          ...(window ? { createdAt: window } : {}),
        },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true, createdAt: true, quantity: true, totalCost: true,
          inventoryItem: { select: { itemName: true } },
          supplier: { select: { name: true, gstNumber: true } },
        },
      });
      const items = rows.map((w) => {
        const value = r2(Number(w.totalCost ?? 0));
        return {
          transactionId: w.id,
          receivedAt: w.createdAt,
          itemName: w.inventoryItem?.itemName ?? '',
          supplierName: w.supplier?.name ?? null,
          quantity: w.quantity,
          value,
          /** Rule 43's Tm — the sixtieth of the credit that belongs to a month. */
          monthsRemaining: monthsLeftOf(w.createdAt, to ?? new Date()),
          taxPaid: null as number | null,
        };
      });
      return {
        items,
        totalValue: r2(items.reduce((t, x) => t + x.value, 0)),
        /** Null, not zero — see the note. Zero would read as "no tax was paid". */
        totalTaxPaid: null as number | null,
        note:
          items.length === 0
            ? 'No capital goods were received in this period. Rule 43 has nothing to spread.'
            : 'Capital goods arrive as general inventory, which records a cost but no GST rate — ' +
              'so the tax to spread over sixty months is not held here. The values are listed for ' +
              'the accountant to apply Rule 43 against.',
      };
    } catch (err) {
      // A schedule that cannot be read must not fail the whole working.
      void err;
      return { items: [], totalValue: 0, totalTaxPaid: null as number | null, note: 'Capital goods could not be read.' };
    }
  })();

  // ── Step 12. The annual true-up ─────────────────────────────────────────
  //
  // Rule 42(2): the reversal is recomputed on the WHOLE year's figures before
  // the September return of the following year, because a month-by-month ratio
  // and a full-year ratio are not the same number. A hospital whose taxable
  // pharmacy income arrives unevenly reverses too much in some months and too
  // little in others, and the difference is payable with interest or claimable
  // back — which is why the report asks for it and why an accountant should not
  // have to assemble it by hand.
  //
  // Only computed when the period asked for is NOT already the full year: when
  // it is, this working IS the annual one and comparing it to itself says
  // nothing.
  const trueUp = await (async () => {
    if (!from || !to) return null;
    const fy = financialYearFor(from);
    const startYear = Number(fy.slice(0, 4));
    const yearFrom = `${startYear}-04-01`;
    const yearTo = `${startYear + 1}-03-31`;
    const askedForWholeYear =
      from.toISOString().slice(0, 10) <= yearFrom && to.toISOString().slice(0, 10) >= yearTo;
    if (askedForWholeYear) return null;

    try {
      const annual = await getExemptTurnover(tenantId, { ...query, from: yearFrom, to: yearTo });
      const annualRegister = await getPurchaseRegister(tenantId, { ...query, from: yearFrom, to: yearTo });
      const annualT = r2(annualRegister.rows
        .filter((l) => !(l.itcEligibility === 'ineligible' || l.itcEligibility === 'partly'))
        .reduce((t, l) => t + l.taxAmount, 0));
      const annualE = annual.netExemptTurnover ?? annual.exemptTurnover;
      const annualF = annual.netTotalTurnover ?? annual.totalTurnover;
      const annualRatio = annualF > 0 ? annualE / annualF : 0;
      const annualD1 = r2(annualT * annualRatio);
      return {
        financialYear: fy,
        period: { from: yearFrom, to: yearTo },
        annualCommonCredit: annualT,
        annualExemptRatioPercent: r2(annualRatio * 100),
        /** What the year's reversal SHOULD come to, on the full-year ratio. */
        annualReversalDue: annualD1,
        note:
          'Rule 42(2): recompute the reversal on the whole year before the September return of ' +
          'the following year. Compare this against the sum of the months actually reversed — ' +
          'short is payable with interest, over is claimable back.',
      };
    } catch (err) {
      void err;
      return null;
    }
  })();

  return {
    period: register.period,
    /** Every step, with the label the rule uses for it. */
    working: [
      { step: 'T', label: 'Total input tax in the period', amount: T,
        source: 'B-1 GST Purchase Register' },
      { step: 'T1', label: 'Used exclusively for non-business purposes', amount: T1,
        source: 'Not recorded — see the note' },
      { step: 'T2', label: 'Used exclusively for exempt supplies', amount: T2,
        source: 'Not recorded — see the note' },
      { step: 'T3', label: 'Blocked — section 17(5), or supplier without a valid GSTIN', amount: T3,
        source: blockedRows.length
          ? `${blockedRows.length} purchase(s) marked ineligible or partly eligible` +
            (noGstinRows.length ? `, ${noGstinRows.length} of them from a supplier with no valid GSTIN` : '')
          : 'Nothing blocked in this period' },
      { step: 'C1', label: 'Credit credited to the electronic credit ledger', amount: C1,
        source: 'T − (T1 + T2 + T3)' },
      { step: 'T4', label: 'Used exclusively for taxable supplies', amount: T4,
        source: 'Not recorded — see the note' },
      { step: 'C2', label: 'Common credit', amount: C2, source: 'C1 − T4' },
      { step: 'E', label: 'Exempt turnover in the period (net of credit notes)', amount: E,
        source: 'A-7 Exempt, Nil-rated and Non-GST Turnover — the GSTR-1 Table 8 figure' },
      { step: 'F', label: 'Total turnover in the period (net of credit notes)', amount: F,
        source: 'A-7 Exempt, Nil-rated and Non-GST Turnover' },
      { step: 'D1', label: 'Common credit attributable to exempt supplies — REVERSE', amount: D1,
        source: '(E ÷ F) × C2' },
      { step: 'D2', label: 'Deemed 5% for non-business use', amount: D2,
        source: `${NON_BUSINESS_PERCENT}% of C2, where any non-business use exists` },
      { step: 'C3', label: 'Credit the hospital keeps', amount: C3, source: 'C2 − (D1 + D2)' },
    ],
    exemptRatioPercent: F > 0 ? r2((E / F) * 100) : 0,
    /** Steps 11 and 12 of the section 11.3 working. */
    rule43: capitalGoods,
    annualTrueUp: trueUp,
    /** Credit that may be taken at all — T less what is blocked (T3). */
    creditAvailable: C1,
    /** Total input tax before anything is blocked. */
    totalInputTax: T,
    blockedCredit: { total: T3, purchases: blockedRows.length, fromSuppliersWithoutGstin: noGstinRows.length },
    /** The credit available, head by head. */
    creditAvailableByHead: heads,
    reversal: { total: r2(D1 + D2), d1: D1, d2: D2 },
    /** C3 — what the hospital actually keeps. */
    netCreditAvailable: C3,
    /**
     * C3 head by head, apportioned in the same ratio the credit arrived in.
     *
     * Rule 42 reverses a share of the COMMON credit, not a particular head, so
     * the reversal is spread across the three in the proportion they were
     * claimed. Doing it any other way would leave a head negative.
     */
    netCreditByHead:
      C1 > 0
        ? {
            cgst: r2((heads.cgst / C1) * C3),
            sgst: r2((heads.sgst / C1) * C3),
            igst: r2((heads.igst / C1) * C3),
          }
        : { cgst: 0, sgst: 0, igst: 0 },
    notes: [
      'Rule 42 requires input tax to be split by the use it is put to (T1–T4). This system does not record that split, so the whole of the month’s input tax is treated as common credit — the conservative reading. Adjust by hand where exclusive use can be identified.',
      COVERAGE_NOTE,
    ],
  };
}

/**
 * B-6 — Purchase Returns and Debit Notes.
 *
 * Credit already taken has to go back when the goods do. Two ways that happens
 * in this hospital, and they are kept apart because only one of them involves
 * the supplier at all:
 *
 *   - a VENDOR RETURN — stock sent back, against which the supplier raises a
 *     credit note. The input tax on what went back is reversed;
 *   - an EXPIRY WRITE-OFF — nothing goes back to anybody, but section 17(5)(h)
 *     blocks credit on goods written off, so the tax on them is reversed all
 *     the same. This is the one hospitals forget, and it is the one an auditor
 *     finds by comparing the expiry register to the reversal.
 *
 * The tax comes from the BATCH the goods were bought on, at the rate that was
 * paid — not at today's rate, and not at the rate the same drug is sold at.
 */
export async function getPurchaseReturns(
  tenantId: string,
  query: SalesReportQuery & { supplierId?: string } = {},
) {
  const { from, to } = dateRange(query);
  const window = from || to ? { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } : undefined;

  const returns = await prisma.drugReturn.findMany({
    where: {
      tenantId,
      returnType: 'vendor_return',
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(window ? { createdAt: window } : {}),
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, createdAt: true, quantity: true, reason: true, status: true,
      creditNoteNumber: true, creditAmount: true, batchNumber: true, expiryDate: true,
      // Stored at return time from the purchase batch (gap item 273).
      inputGstPercent: true, inputTaxableValue: true, inputCgst: true, inputSgst: true, inputIgst: true,
      drug: { select: { drugName: true, hsnCode: true } },
      // stateCode so a legacy return without a stored split can be told
      // intra- from inter-state (gap 273).
      supplier: { select: { id: true, name: true, gstNumber: true, stateCode: true } },
      drugBatch: {
        select: {
          purchasePrice: true, purchaseDiscountPercent: true, gstPercent: true,
          invoiceNumber: true, invoiceDate: true,
          drug: { select: { drugName: true, hsnCode: true } },
        },
      },
    },
  });

  // The hospital's state, for splitting a legacy return or write-off that has
  // no stored CGST/SGST/IGST (gap 273).
  let homeState: string | null = null;
  try {
    const { getGstProfile } = await import('../hospital-settings/hospital-settings.service');
    homeState = (await getGstProfile(tenantId)).stateCode;
  } catch {
    /* unreadable profile → intra-state, as the register assumes */
  }

  const rows = returns.map((r) => {
    const b = r.drugBatch;
    // Priced at what was PAID for these units, so the reversal matches the
    // credit that was taken. A vendor credit note, where one exists, is what
    // the supplier says — both are reported and any gap is visible.
    const netRate = b?.purchasePrice != null
      ? r2(Number(b.purchasePrice) * (1 - Number(b.purchaseDiscountPercent ?? 0) / 100))
      : null;
    // Prefer the figures stored on the return (gap item 273); older returns
    // fall back to the batch's rate and net purchase price.
    const storedTax = r.inputCgst != null || r.inputSgst != null || r.inputIgst != null
      ? r2(Number(r.inputCgst ?? 0) + Number(r.inputSgst ?? 0) + Number(r.inputIgst ?? 0))
      : null;
    const taxableValue = r.inputTaxableValue != null
      ? r2(Number(r.inputTaxableValue))
      : netRate != null ? r2(netRate * r.quantity) : 0;
    const rate = r.inputGstPercent != null
      ? Number(r.inputGstPercent)
      : b?.gstPercent == null ? null : Number(b.gstPercent);
    const taxToReverse = storedTax ?? (rate != null ? r2(taxableValue * (rate / 100)) : 0);
    const drug = r.drug ?? b?.drug ?? null;
    return {
      returnId: r.id,
      date: r.createdAt,
      status: String(r.status),
      supplierId: r.supplier?.id ?? null,
      supplierName: r.supplier?.name ?? null,
      supplierGstin: r.supplier?.gstNumber ?? null,
      drugName: drug?.drugName ?? '',
      hsnCode: drug?.hsnCode ?? null,
      batchNumber: r.batchNumber,
      expiryDate: r.expiryDate,
      quantity: r.quantity,
      reason: r.reason,
      /** The supplier's own credit note, where they have raised one. */
      supplierCreditNoteNumber: r.creditNoteNumber,
      supplierCreditAmount: r.creditAmount == null ? null : r2(Number(r.creditAmount)),
      purchaseInvoiceNumber: b?.invoiceNumber ?? null,
      purchaseInvoiceDate: b?.invoiceDate ?? null,
      taxableValue,
      gstRatePercent: rate,
      taxToReverse,
      // Gap 273: the head-wise split stored on the return from the purchase
      // batch; derived from the supplier's state for an older return.
      ...headsOnly(splitInput(taxToReverse, { ...r, supplier: r.supplier }, homeState)),
    };
  });

  // ── Expired PHARMACY batches ─────────────────────────────────────────────
  //
  // The write-off list below reads `stock_transactions`, which is the GENERAL
  // INVENTORY ledger. B-1 and B-2 — and therefore every figure of credit that
  // could be reversed — read `drug_batches`. The two sets do not intersect, so
  // the report that exists to catch a forgotten 17(5)(h) reversal was looking
  // at a table where the credit had never been claimed in the first place.
  //
  // This database proves it: zero `expired_removal` transactions of all time,
  // against expired drug batches sitting in stock.
  //
  // Dated by the batch's own expiry, because that is when the goods stopped
  // being usable and it is the only date the row carries. A batch that expired
  // before the period and is still in stock has already been reported in the
  // period it expired in.
  const expiredBatches = await prisma.drugBatch.findMany({
    where: {
      tenantId,
      quantityInStock: { gt: 0 },
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(window ? { expiryDate: window } : { expiryDate: { lt: new Date() } }),
    },
    orderBy: { expiryDate: 'asc' },
    select: {
      id: true, batchNumber: true, expiryDate: true, quantityInStock: true,
      purchasePrice: true, purchaseDiscountPercent: true, gstPercent: true,
      invoiceNumber: true, invoiceDate: true,
      drug: { select: { drugName: true, hsnCode: true } },
      supplier: { select: { id: true, name: true, gstNumber: true, stateCode: true } },
    },
  });

  const expiredPharmacy = expiredBatches.map((b) => {
    // Priced at what was PAID for the units still on the shelf, at the rate
    // that was paid — which is what makes this a reversal of the credit
    // actually taken rather than a valuation.
    const netRate =
      b.purchasePrice == null
        ? null
        : r2(Number(b.purchasePrice) * (1 - Number(b.purchaseDiscountPercent ?? 0) / 100));
    const taxableValue = netRate == null ? 0 : r2(netRate * b.quantityInStock);
    const rate = b.gstPercent == null ? null : Number(b.gstPercent);
    const tax = rate == null ? 0 : r2(taxableValue * (rate / 100));
    return {
      batchId: b.id,
      date: b.expiryDate,
      drugName: b.drug?.drugName ?? '',
      hsnCode: b.drug?.hsnCode ?? null,
      supplierName: b.supplier?.name ?? null,
      supplierGstin: b.supplier?.gstNumber ?? null,
      batchNumber: b.batchNumber,
      expiryDate: b.expiryDate,
      quantity: b.quantityInStock,
      purchaseInvoiceNumber: b.invoiceNumber,
      purchaseInvoiceDate: b.invoiceDate,
      taxableValue,
      gstRatePercent: rate,
      /** Section 17(5)(h): credit taken on goods written off has to go back. */
      taxToReverse: tax,
      // Split by the supplier's state: the batch's stored heads cover the
      // whole receipt, not the units still on the shelf (gap 273).
      ...headsOnly(splitInput(tax, { supplier: b.supplier }, homeState)),
    };
  });

  // Expiry write-offs on general inventory. Nothing goes back to the supplier,
  // but 17(5)(h) blocks the credit all the same.
  const writeOffs = await prisma.stockTransaction.findMany({
    where: {
      tenantId,
      transactionType: 'expired_removal',
      ...(window ? { createdAt: window } : {}),
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, createdAt: true, quantity: true, batchNumber: true, expiryDate: true,
      totalCost: true, notes: true,
      inventoryItem: { select: { itemName: true } },
      supplier: { select: { id: true, name: true } },
    },
  });

  const expired = writeOffs.map((w) => ({
    transactionId: w.id,
    date: w.createdAt,
    itemName: w.inventoryItem?.itemName ?? '',
    supplierName: w.supplier?.name ?? null,
    batchNumber: w.batchNumber,
    expiryDate: w.expiryDate,
    quantity: w.quantity,
    value: w.totalCost == null ? 0 : r2(Number(w.totalCost)),
    notes: w.notes,
  }));

  // Damaged / expired pharmacy stock written off (gap item 273). Each row
  // carries the input tax that has to go back under section 17(5)(h). Expired
  // write-offs reduce stock, so they no longer appear in expiredPharmacy above.
  const drugWriteOffs = await prisma.drugStockWriteOff.findMany({
    where: {
      tenantId,
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(window ? { createdAt: window } : {}),
    },
    orderBy: { createdAt: 'asc' },
  });
  const pharmacyWriteOffs = drugWriteOffs.map((w) => {
    const taxableValue = w.taxableValue == null ? 0 : r2(Number(w.taxableValue));
    const rate = w.gstPercent == null ? null : Number(w.gstPercent);
    const stored = w.inputCgst != null || w.inputSgst != null || w.inputIgst != null;
    // The stored heads are the reversal; a row without them falls back to the
    // value at the rate paid, so it is never silently zero (gap 273).
    const taxToReverse = stored
      ? r2(Number(w.inputCgst ?? 0) + Number(w.inputSgst ?? 0) + Number(w.inputIgst ?? 0))
      : rate != null ? r2(taxableValue * (rate / 100)) : 0;
    return {
      writeOffId: w.id,
      date: w.createdAt,
      writeOffType: w.writeOffType,
      drugName: w.drugName ?? '',
      batchNumber: w.batchNumber,
      quantity: w.quantity,
      reason: w.reason,
      purchaseInvoiceNumber: w.purchaseInvoiceNo,
      taxableValue,
      gstRatePercent: rate,
      // Gap 273: CGST / SGST / IGST as stored on the write-off.
      ...headsOnly(splitInput(taxToReverse, w, homeState)),
      taxToReverse,
    };
  });
  const sumOf = <T,>(list: T[], f: (x: T) => number) => r2(list.reduce((t, x) => t + f(x), 0));

  return {
    period: { from: query.from ?? null, to: query.to ?? null },
    returns: rows,
    pharmacyWriteOffs,
    /**
     * Expired PHARMACY batches — the ones B-1 actually claimed credit on, and
     * the ones the previous version of this report could never see.
     */
    expiredPharmacyBatches: expiredPharmacy,
    expiryWriteOffs: expired,
    totals: {
      returns: rows.length,
      returnedValue: r2(rows.reduce((t, x) => t + x.taxableValue, 0)),
      taxToReverse: r2(rows.reduce((t, x) => t + x.taxToReverse, 0)),
      /** Sent back with no credit note from the supplier — chase these. */
      withoutSupplierCreditNote: rows.filter((x) => !x.supplierCreditNoteNumber).length,
      expiryWriteOffs: expired.length,
      expiredValue: r2(expired.reduce((t, x) => t + x.value, 0)),
      expiredPharmacyBatches: expiredPharmacy.length,
      expiredPharmacyValue: r2(expiredPharmacy.reduce((t, x) => t + x.taxableValue, 0)),
      /** 17(5)(h) on pharmacy stock — the figure this report exists to find. */
      expiredPharmacyTaxToReverse: r2(expiredPharmacy.reduce((t, x) => t + x.taxToReverse, 0)),
      pharmacyWriteOffs: pharmacyWriteOffs.length,
      pharmacyWriteOffTaxToReverse: r2(pharmacyWriteOffs.reduce((t, x) => t + x.taxToReverse, 0)),
      // Gap 273: head-wise totals for each table, and the reversal across all
      // of them — vendor returns, write-offs and expired stock on the shelf.
      returnCgst: sumOf(rows, (x) => x.cgstAmount),
      returnSgst: sumOf(rows, (x) => x.sgstAmount),
      returnIgst: sumOf(rows, (x) => x.igstAmount),
      pharmacyWriteOffValue: sumOf(pharmacyWriteOffs, (x) => x.taxableValue),
      pharmacyWriteOffCgst: sumOf(pharmacyWriteOffs, (x) => x.cgstAmount),
      pharmacyWriteOffSgst: sumOf(pharmacyWriteOffs, (x) => x.sgstAmount),
      pharmacyWriteOffIgst: sumOf(pharmacyWriteOffs, (x) => x.igstAmount),
      expiredPharmacyCgst: sumOf(expiredPharmacy, (x) => x.cgstAmount),
      expiredPharmacySgst: sumOf(expiredPharmacy, (x) => x.sgstAmount),
      expiredPharmacyIgst: sumOf(expiredPharmacy, (x) => x.igstAmount),
      totalTaxToReverse: r2(
        sumOf(rows, (x) => x.taxToReverse) +
          sumOf(pharmacyWriteOffs, (x) => x.taxToReverse) +
          sumOf(expiredPharmacy, (x) => x.taxToReverse),
      ),
    },
    notes: [
      'Tax on a return is reversed at the rate PAID on the batch it was bought on, not at today’s rate.',
      'Expired PHARMACY batches carry a real tax figure: the batch knows the rate that was paid on it, which is the credit that has to go back under section 17(5)(h).',
      'The general-inventory write-offs below carry no tax figure — that stock record holds a cost but no GST rate. Section 17(5)(h) still blocks the credit, so the value is reported for the accountant to reverse against.',
      'An expired batch is dated by its EXPIRY, because that is when the goods stopped being usable and it is the only date the row carries.',
      COVERAGE_NOTE,
    ],
  };
}

