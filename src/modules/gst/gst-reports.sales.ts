// ---------------------------------------------------------------------------
// The sales-side GST reports (Group A).
//
// A-1 is the backbone: one row per bill line, with the tax position frozen onto
// it at billing. **Every other sales report in this file is a fold of A-1** —
// not a second query with its own idea of what counts. That is deliberate and
// it is the whole design: the return has to tie back, and a summary assembled
// independently WILL eventually disagree with the register it claims to
// summarise. When it does, nobody can tell which one is wrong.
//
// So `salesLines()` is the only place that decides what is in the period, and
// A-2, A-3, A-4, A-5, A-7 and A-8 all take its output.
//
// What counts as a supply: a bill that has left draft. A draft is a basket, not
// a document. A CANCELLED bill still counts, because cancelling an issued bill
// raises a credit note (see credit-note.service) — the invoice stays declared
// and the note reverses it, which is what section 34 requires. Dropping the
// invoice instead would leave a hole in the series and a credit note reversing
// something the return never mentioned.
// ---------------------------------------------------------------------------

import { b2clThreshold, isB2cLarge } from '../../shared/b2cl-threshold';
import { prisma } from '../../config/database';
import { loadGstSlabs, isLegalSlabRate } from '../../shared/gst-slabs';
import { uqcForLine, UQC_CODES } from '../../shared/gst-uqc';
import { r2, hsnForReturn } from '../../shared/gst';
import { fullName } from '../../shared/person-name';
import { treatmentLabelFor } from '../billing/billing.gst-layout';

/** The advance bucket is a holding account, not a bill. It is never turnover. */
const ADVANCE_BUCKET_PREFIX = 'ADV-';

export interface SalesReportQuery {
  from?: string;
  to?: string;
  /** A bill item category — pharmacy, lab, room … */
  department?: string;
  documentType?: string;
  treatment?: string;
  /** 'b2b' = a recipient with a GSTIN; 'b2c' = everyone else. */
  customerType?: 'b2b' | 'b2c';
}

export interface SalesLine {
  billId: string;
  billNumber: string;
  invoiceNumber: string | null;
  documentType: string | null;
  billDate: Date;
  billStatus: string;
  financialYear: string | null;
  patientId: string | null;
  patientName: string | null;
  mrn: string | null;
  /** OP / IP — an admitted patient's supply follows different rules. */
  patientType: 'ip' | 'op';
  recipientGstin: string | null;
  /** The buyer's registered name; on a B2B invoice it is not the patient's. */
  recipientLegalName: string | null;
  placeOfSupplyStateCode: string | null;
  isInterState: boolean;
  itemId: string;
  description: string;
  department: string;
  hsnSac: string | null;
  gstTreatment: string | null;
  treatmentLabel: string | null;
  rateSource: string | null;
  requiresTaxResolution: boolean;
  /**
   * Who raised the document this line sits on.
   *
   * NOT strictly "who typed the rate" — a bill line carries no author of its
   * own. On a counter bill they are the same person, and on a ward ledger they
   * are the person accountable for the bill. C-5 says which it is rather than
   * implying a precision the data does not have.
   */
  raisedBy: string | null;
  quantity: number;
  unitPrice: number;
  discountAmount: number;
  taxRatePercent: number;
  taxableValue: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  cessAmount: number;
  taxAmount: number;
  totalAmount: number;
  /**
   * The rate on this line is not one the law recognised on the day it was
   * billed.
   *
   * Twenty-two of the twenty-three taxable lines in this hospital's register
   * are in that state: rates of 2%, 10% and 12% that reached invoices before
   * anything knew what a slab was. The finalisation gate stops new ones; this
   * is how the ones already issued become visible, because a return filed from
   * a register carrying them will be rejected and nothing was saying so.
   */
  illegalRate: boolean;
}

const n = (v: unknown) => r2(Number(v ?? 0));

function dateRange(query: SalesReportQuery) {
  return {
    from: query.from ? new Date(`${query.from}T00:00:00.000Z`) : undefined,
    // Inclusive of the closing day, which is what a person means by "to".
    to: query.to ? new Date(`${query.to}T23:59:59.999Z`) : undefined,
  };
}

/** The hospital's own state; null when the settings cannot be read. */
async function hospitalStateCode(tenantId: string): Promise<string | null> {
  try {
    const { getGstProfile } = await import('../hospital-settings/hospital-settings.service');
    return (await getGstProfile(tenantId)).stateCode ?? null;
  } catch {
    return null;
  }
}

/**
 * A-1 — GST Sales Register. One row per bill line.
 *
 * Read straight off the frozen columns rather than recomputed: the rate that
 * applied on the day the bill was raised is the rate that must be declared, and
 * re-deriving it from today's masters would silently restate a filed period
 * every time somebody edits a tax master.
 */
export async function getSalesRegister(
  tenantId: string,
  query: SalesReportQuery = {},
): Promise<{
  period: { from: string | null; to: string | null };
  rows: SalesLine[];
  summary: TurnoverSummary;
}> {
  const { from, to } = dateRange(query);
  const homeState = await hospitalStateCode(tenantId);

  const bills = await prisma.bill.findMany({
    where: {
      tenantId,
      status: { not: 'draft' },
      // Plain NOT, not the null-safe helper: `billNumber` is a required column,
      // and Prisma rejects a null check on one.
      NOT: { billNumber: { startsWith: ADVANCE_BUCKET_PREFIX } },
      ...(from || to ? { billDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
      ...(query.documentType ? { gstDocumentType: query.documentType } : {}),
      ...(query.customerType === 'b2b' ? { recipientGstin: { not: null } } : {}),
      ...(query.customerType === 'b2c' ? { recipientGstin: null } : {}),
    },
    orderBy: [{ billDate: 'asc' }, { billNumber: 'asc' }],
    select: {
      id: true, billNumber: true, invoiceNumber: true, gstDocumentType: true,
      billDate: true, status: true, financialYear: true, admissionId: true, encounterType: true,
      recipientGstin: true, recipientLegalName: true, placeOfSupplyStateCode: true, isInterState: true, supplierStateCode: true,
      patient: { select: { id: true, mrn: true, firstName: true, lastName: true } },
      generator: { select: { firstName: true, lastName: true } },
      billItems: {
        orderBy: { createdAt: 'asc' },
        where: {
          ...(query.department ? { category: query.department as never } : {}),
          ...(query.treatment ? { gstTreatment: query.treatment } : {}),
        },
      },
    },
  });

  // The slab windows, loaded once for the whole register rather than per line.
  // An unreadable or empty master means the check cannot be made, and
  // `isLegalSlabRate` answers true in that case by design — a report must not
  // start accusing every line because a reference table would not read.
  let slabs: Awaited<ReturnType<typeof loadGstSlabs>> = [];
  try {
    slabs = await loadGstSlabs();
  } catch {
    /* no slabs → nothing is flagged */
  }

  const rows: SalesLine[] = [];
  for (const b of bills) {
    for (const it of b.billItems) {
      rows.push({
        billId: b.id,
        billNumber: b.billNumber,
        invoiceNumber: b.invoiceNumber,
        documentType: b.gstDocumentType,
        billDate: b.billDate,
        billStatus: String(b.status),
        financialYear: b.financialYear,
        patientId: b.patient?.id ?? null,
        // Never `first + ' ' + last` — a patient with no surname prints "null".
        patientName: b.patient ? fullName(b.patient) : null,
        mrn: b.patient?.mrn ?? null,
        // A counter sale to an admitted patient records encounterType without
        // becoming the admission's running bill (gap item 267).
        patientType: (b.encounterType === 'ip' || b.encounterType === 'op' ? b.encounterType : b.admissionId ? 'ip' : 'op') as 'ip' | 'op',
        recipientGstin: b.recipientGstin,
        recipientLegalName: b.recipientLegalName ?? null,
        // #265: a document with no place of supply stamped (a counter sale, an
        // older consultation) was supplied at the hospital. Every report below
        // folds this one value, so none of them can answer differently.
        placeOfSupplyStateCode:
          b.placeOfSupplyStateCode ?? (b.isInterState ? null : (b.supplierStateCode ?? homeState)),
        isInterState: b.isInterState,
        itemId: it.id,
        description: it.description,
        department: String(it.category),
        hsnSac: it.hsnSacCode,
        gstTreatment: it.gstTreatment,
        treatmentLabel: treatmentLabelFor(it.gstTreatment),
        rateSource: it.rateSource,
        requiresTaxResolution: it.requiresTaxResolution,
        raisedBy: b.generator ? fullName(b.generator) : null,
        quantity: it.quantity,
        unitPrice: n(it.unitPrice),
        discountAmount: n(it.discountAmount),
        taxRatePercent: n(it.taxPercent),
        taxableValue: n(it.taxableValue),
        cgstAmount: n(it.cgstAmount),
        sgstAmount: n(it.sgstAmount),
        igstAmount: n(it.igstAmount),
        cessAmount: n(it.cessAmount),
        taxAmount: n(it.taxAmount),
        totalAmount: n(it.totalAmount),
        // Judged as at the BILL's date: a 12% line from June 2025 was correct
        // then and is not an error now.
        illegalRate:
          n(it.taxAmount) > 0 &&
          n(it.taxPercent) > 0 &&
          !isLegalSlabRate(slabs, n(it.taxPercent), b.billDate),
      });
    }
  }

  return { period: { from: query.from ?? null, to: query.to ?? null }, rows, summary: turnoverSummary(rows) };
}

// ── Folds of A-1 ───────────────────────────────────────────────────────────

/**
 * The headline figures of a set of lines, each under its own name.
 *
 * Gap item 278: A-1's header summed `taxableValue` over EVERY line and called
 * it "Taxable value", which for a hospital is mostly exempt turnover. Total
 * turnover, the taxable part and the exempt/nil/non-GST part are three
 * different numbers and are reported as three.
 */
export interface TurnoverSummary {
  lines: number;
  /** Value of every supply, before tax — taxable, exempt, nil, non-GST, zero-rated, unclassified. */
  totalTurnover: number;
  /** Lines with treatment 'taxable' (and zero-rated) only. */
  taxableValue: number;
  /** Exempt + nil-rated + non-GST. */
  exemptNilNonGst: number;
  unclassifiedValue: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  cessAmount: number;
  taxAmount: number;
  invoiceValue: number;
}

export function turnoverSummary(lines: SalesLine[]): TurnoverSummary {
  const s = (pick: (l: SalesLine) => number, only?: (l: SalesLine) => boolean) =>
    r2(lines.reduce((t, l) => (only && !only(l) ? t : t + pick(l)), 0));
  const isTaxable = (l: SalesLine) => l.gstTreatment === 'taxable' || l.gstTreatment === 'zero_rated';
  const isExempt = (l: SalesLine) =>
    l.gstTreatment === 'exempt' || l.gstTreatment === 'nil_rated' || l.gstTreatment === 'non_gst';
  return {
    lines: lines.length,
    totalTurnover: s((l) => l.taxableValue),
    taxableValue: s((l) => l.taxableValue, isTaxable),
    exemptNilNonGst: s((l) => l.taxableValue, isExempt),
    unclassifiedValue: s((l) => l.taxableValue, (l) => !l.gstTreatment),
    cgstAmount: s((l) => l.cgstAmount),
    sgstAmount: s((l) => l.sgstAmount),
    igstAmount: s((l) => l.igstAmount),
    cessAmount: s((l) => l.cessAmount),
    taxAmount: s((l) => l.taxAmount),
    invoiceValue: s((l) => l.totalAmount),
  };
}

export interface TaxTotals {
  count: number;
  taxableValue: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  cessAmount: number;
  taxAmount: number;
  totalAmount: number;
}

const ZERO: TaxTotals = {
  count: 0, taxableValue: 0, cgstAmount: 0, sgstAmount: 0,
  igstAmount: 0, cessAmount: 0, taxAmount: 0, totalAmount: 0,
};

/** Add a line into a running total, rounding at every step so money does not drift. */
export function addLine(acc: TaxTotals, l: SalesLine): TaxTotals {
  return {
    count: acc.count + 1,
    taxableValue: r2(acc.taxableValue + l.taxableValue),
    cgstAmount: r2(acc.cgstAmount + l.cgstAmount),
    sgstAmount: r2(acc.sgstAmount + l.sgstAmount),
    igstAmount: r2(acc.igstAmount + l.igstAmount),
    cessAmount: r2(acc.cessAmount + l.cessAmount),
    taxAmount: r2(acc.taxAmount + l.taxAmount),
    totalAmount: r2(acc.totalAmount + l.totalAmount),
  };
}

export function totalOf(lines: SalesLine[]): TaxTotals {
  return lines.reduce(addLine, { ...ZERO });
}

/** Group lines by a key, keeping the running totals rounded. */
function groupBy(lines: SalesLine[], key: (l: SalesLine) => string) {
  const out = new Map<string, { lines: SalesLine[]; totals: TaxTotals }>();
  for (const l of lines) {
    const k = key(l);
    const cur = out.get(k) ?? { lines: [], totals: { ...ZERO } };
    cur.lines.push(l);
    cur.totals = addLine(cur.totals, l);
    out.set(k, cur);
  }
  return out;
}

/**
 * A-2 — Rate-wise GST Summary. "How much GST do we owe this month."
 *
 * One row per rate, plus the same figures cut by department so the hospital can
 * see where its taxable income comes from. Both views fold the SAME lines, so
 * they cannot disagree with each other or with A-1.
 *
 * Grouped by treatment AND rate: exempt and taxable-at-0% are different answers
 * that share a number, and GSTR-3B reports them in different boxes.
 */
export async function getRateWiseSummary(tenantId: string, query: SalesReportQuery = {}) {
  const { period, rows } = await getSalesRegister(tenantId, query);

  const byRate = [...groupBy(rows, (l) => `${l.gstTreatment ?? 'unclassified'}:${l.taxRatePercent}`)]
    .map(([, v]) => ({
      treatment: v.lines[0].gstTreatment ?? 'unclassified',
      label: v.lines[0].treatmentLabel ?? 'Unclassified',
      ratePercent: v.lines[0].taxRatePercent,
      ...v.totals,
    }))
    // Highest rate first, so the taxed rows lead and the exempt block closes.
    .sort((a, b) => b.ratePercent - a.ratePercent || a.treatment.localeCompare(b.treatment));

  const byDepartment = [...groupBy(rows, (l) => l.department)]
    .map(([department, v]) => ({
      department,
      ...v.totals,
      byRate: [...groupBy(v.lines, (l) => `${l.gstTreatment ?? 'unclassified'}:${l.taxRatePercent}`)]
        .map(([, g]) => ({
          treatment: g.lines[0].gstTreatment ?? 'unclassified',
          ratePercent: g.lines[0].taxRatePercent,
          ...g.totals,
        }))
        .sort((a, b) => b.ratePercent - a.ratePercent),
    }))
    .sort((a, b) => b.totalAmount - a.totalAmount);

  const illegal = rows.filter((l) => l.illegalRate);
  return {
    period,
    byRate,
    byDepartment,
    totals: totalOf(rows),
    /** Total turnover vs taxable vs exempt, labelled separately (gap item 278). */
    turnover: turnoverSummary(rows),
    /**
     * Rates in this period that the law did not recognise on the day they were
     * billed. Filing from a register that carries them gets the return
     * rejected, so it is stated on the summary rather than left to be found.
     */
    illegalRates: {
      lines: illegal.length,
      taxableValue: r2(illegal.reduce((t, l) => t + l.taxableValue, 0)),
      taxAmount: r2(illegal.reduce((t, l) => t + l.taxAmount, 0)),
      rates: [...new Set(illegal.map((l) => l.taxRatePercent))].sort((a, b) => a - b),
      bills: [...new Set(illegal.map((l) => l.invoiceNumber ?? l.billNumber))].slice(0, 20),
    },
  };
}

type ReturnTotals = {
  count: number; quantity: number; taxableValue: number; cgstAmount: number; sgstAmount: number;
  igstAmount: number; cessAmount: number; taxAmount: number; totalAmount: number;
};
const emptyReturnTotals = (): ReturnTotals => ({
  count: 0, quantity: 0, taxableValue: 0, cgstAmount: 0, sgstAmount: 0,
  igstAmount: 0, cessAmount: 0, taxAmount: 0, totalAmount: 0,
});
function addReturnLine(t: ReturnTotals, l: {
  quantity: unknown; taxableValue: number; cgstAmount: number; sgstAmount: number;
  igstAmount: number; cessAmount: number; taxAmount: number;
}): ReturnTotals {
  return {
    count: t.count + 1,
    quantity: r2(t.quantity + Number(l.quantity ?? 0)),
    taxableValue: r2(t.taxableValue + l.taxableValue),
    cgstAmount: r2(t.cgstAmount + l.cgstAmount),
    sgstAmount: r2(t.sgstAmount + l.sgstAmount),
    igstAmount: r2(t.igstAmount + l.igstAmount),
    cessAmount: r2(t.cessAmount + l.cessAmount),
    taxAmount: r2(t.taxAmount + l.taxAmount),
    totalAmount: r2(t.totalAmount + l.taxableValue + l.taxAmount),
  };
}

/**
 * A-3's returns block (M-02 issue 3). Reads the same notes A-6 lists and
 * nets only the ones A-6 and GSTR-1 net (inside the section 34 time limit,
 * original sale still in the register), so a note is never taken off twice.
 * Values stay negative — a return reduces the sale.
 */
async function hsnReturns(tenantId: string, query: SalesReportQuery, sixDigit: boolean) {
  const { getCreditNoteRegister, notesThatReduceOutward } = await import('./gst-reports.returns');
  const { rows: notes } = await getCreditNoteRegister(tenantId, { from: query.from, to: query.to });
  // A-3 run for B2B or B2C only (the Table 12 split) takes that side's notes.
  const sideNotes = notes.filter((nt) =>
    query.customerType === 'b2b' ? !!nt.recipientGstin
      : query.customerType === 'b2c' ? !nt.recipientGstin
        : true,
  );
  const netted = notesThatReduceOutward(sideNotes);
  const byKey = new Map<string, { hsnSac: string; description: string; ratePercent: number; notes: Set<string>; t: ReturnTotals }>();
  let uncoded = emptyReturnTotals();
  let unitemised = emptyReturnTotals();
  for (const nt of netted) {
    if (!nt.items.length) {
      unitemised = addReturnLine(unitemised, { ...nt, quantity: 0 });
      continue;
    }
    for (const it of nt.items) {
      const code = hsnForReturn(it.hsnSacCode, sixDigit);
      if (!code) { uncoded = addReturnLine(uncoded, it); continue; }
      const rate = Number(it.taxPercent ?? 0);
      const key = `${code}:${rate}`;
      const row = byKey.get(key) ?? { hsnSac: code, description: it.description, ratePercent: rate, notes: new Set<string>(), t: emptyReturnTotals() };
      row.t = addReturnLine(row.t, it);
      row.notes.add(nt.creditNoteNumber);
      byKey.set(key, row);
    }
  }
  const byCode = [...byKey.values()]
    .map((r) => ({
      hsnSac: r.hsnSac,
      description: r.description,
      ratePercent: r.ratePercent,
      taxFree: isTaxFreeRate(r.ratePercent),
      creditNotes: [...r.notes],
      lines: r.t.count,
      quantity: r.t.quantity,
      taxableValue: r.t.taxableValue,
      cgstAmount: r.t.cgstAmount,
      sgstAmount: r.t.sgstAmount,
      igstAmount: r.t.igstAmount,
      cessAmount: r.t.cessAmount,
      taxAmount: r.t.taxAmount,
      totalAmount: r.t.totalAmount,
    }))
    .sort((a, b) => a.hsnSac.localeCompare(b.hsnSac) || b.ratePercent - a.ratePercent);
  const sum = (rows: typeof byCode) => rows.reduce(
    (t, r) => addReturnLine(t, r), emptyReturnTotals(),
  );
  return {
    /** Credit notes in the period that reduce sales. */
    noteCount: netted.length,
    /** Listed in A-6 but not netted: outside the time limit or the sale already voided. */
    notNetted: sideNotes.length - netted.length,
    byCode,
    totals: sum(byCode),
    taxableTotals: sum(byCode.filter((r) => !r.taxFree)),
    taxFreeTotals: sum(byCode.filter((r) => r.taxFree)),
    /** Returned lines with no HSN / SAC — like their sales, they cannot go on a code row. */
    uncoded,
    /** Old notes saved without lines: their code cannot be known. */
    unitemised,
  };
}

/** A line or row billed at 0% carried no GST, whatever its treatment label says. */
const isTaxFreeRate = (rate: number | null | undefined) => !(Number(rate ?? 0) > 0);

/**
 * A-3 — HSN / SAC Summary, the shape GSTR-1 Table 12 wants.
 *
 * Reported CODE-wise, not item-wise, and truncated to the number of digits the
 * hospital's turnover obliges it to report: 6 above ₹5 crore, 4 below. Lines
 * with no code are collected separately rather than folded into a blank row —
 * they are the ones the hospital still has to classify, and hiding them inside
 * the table is how they reach a return unnoticed.
 */
export async function getHsnSummary(
  tenantId: string,
  query: SalesReportQuery & { sixDigit?: boolean } = {},
) {
  const { period, rows } = await getSalesRegister(tenantId, query);
  const sixDigit = query.sixDigit === true;

  const coded = rows.filter((l) => !!hsnForReturn(l.hsnSac, sixDigit));
  const uncoded = rows.filter((l) => !hsnForReturn(l.hsnSac, sixDigit));

  // Grouped by code, rate AND unit. Table 12 reports a quantity against a UQC,
  // so a code sold in tablets and in bottles is two rows — summing them would
  // report a quantity in no unit at all, which is the state this report was in.
  const byCode = [...groupBy(
    coded,
    (l) => `${hsnForReturn(l.hsnSac, sixDigit)}:${l.taxRatePercent}:${uqcForLine(l)}`,
  )]
    .map(([, v]) => ({
      hsnSac: hsnForReturn(v.lines[0].hsnSac, sixDigit)!,
      description: v.lines[0].description,
      ratePercent: v.lines[0].taxRatePercent,
      /**
       * The government's own unit code — section 11.2's A-3 column list asks
       * for it by name, and the portal will not accept a Table 12 row without
       * one. A service has no physical unit and takes NOS, one of each.
       */
      uqc: uqcForLine(v.lines[0]),
      uqcLabel: UQC_CODES[uqcForLine(v.lines[0])] ?? 'Others',
      // Table 12 asks for quantity as well as value.
      quantity: v.lines.reduce((t, l) => t + l.quantity, 0),
      /**
       * M-02: a 0% row carried no GST — a nil-rated, exempt or non-GST sale.
       * It stays in Table 12 (which lists every code), but it is not
       * 'taxable value', so the screen shows it apart from the taxed rows.
       */
      taxFree: isTaxFreeRate(v.lines[0].taxRatePercent),
      ...v.totals,
    }))
    .sort((a, b) => a.hsnSac.localeCompare(b.hsnSac) || b.ratePercent - a.ratePercent);

  return {
    period,
    /** 6 digits above ₹5 crore aggregate turnover, 4 below. */
    reportingDigits: sixDigit ? 6 : 4,
    byCode,
    /** Every coded line, taxed and tax-free — what Table 12 adds up to. */
    totals: totalOf(coded),
    /** M-02: only the rows that carried GST (rate above 0%). Ties to A-1's taxed lines. */
    taxableTotals: totalOf(coded.filter((l) => !isTaxFreeRate(l.taxRatePercent))),
    /** M-02: the 0% rows — nil-rated, exempt and non-GST sales with a code. */
    taxFreeTotals: totalOf(coded.filter((l) => isTaxFreeRate(l.taxRatePercent))),
    /**
     * M-02 issue 3: the returns and credit notes of the same period, grouped
     * by the same code and rate as the sales rows, so each can be read against
     * its sale. Shown beside the sales; byCode itself stays as billed.
     */
    returns: await hsnReturns(tenantId, query, sixDigit),
    /** Billed with no code at all — these belong in C-3, not in a return. */
    unclassified: totalOf(uncoded),
  };
}

/**
 * A-4 — B2B Invoice Register. Invoice-wise, for recipients with a GSTIN.
 *
 * GSTR-1 Table 4 is invoice-level, not line-level: the counterparty claims
 * credit against the invoice, so the register has to add up to what they see.
 */
export async function getB2bRegister(tenantId: string, query: SalesReportQuery = {}) {
  const { period, rows } = await getSalesRegister(tenantId, { ...query, customerType: 'b2b' });

  const invoices = [...groupBy(rows, (l) => l.billId)].map(([billId, v]) => {
    const f = v.lines[0];
    return {
      billId,
      billNumber: f.billNumber,
      invoiceNumber: f.invoiceNumber,
      documentType: f.documentType,
      billDate: f.billDate,
      recipientGstin: f.recipientGstin,
      recipientLegalName: f.recipientLegalName,
      placeOfSupplyStateCode: f.placeOfSupplyStateCode,
      isInterState: f.isInterState,
      patientName: f.patientName,
      ...v.totals,
    };
  });

  return {
    period,
    invoices,
    totals: totalOf(rows),
    /**
     * Table 4 / GSTR-9 4B is the TAXABLE part only. An exempt line to a
     * registered recipient is Table 8 / 5D, and counting it here as well put
     * the same supply in two tables (gap item 277).
     */
    taxableTotals: totalOf(rows.filter(isTaxableLine)),
    exemptTotals: totalOf(rows.filter((l) => !isTaxableLine(l))),
    turnover: turnoverSummary(rows),
  };
}

/** Treatment 'taxable' — what Tables 4/5/7 and GSTR-9 4A/4B report (zero-rated is 4C/4D). */
const isTaxableLine = (l: SalesLine) => l.gstTreatment === 'taxable';

/**
 * A-5 — B2C Summary. Ordinary patients, by place of supply and rate.
 *
 * GSTR-1 reports small B2C supplies in summary (Table 7) and large inter-State
 * ones invoice-wise (Table 5), so the two are separated here rather than left
 * for the accountant to sort out.
 */

export async function getB2cSummary(tenantId: string, query: SalesReportQuery = {}) {
  const { period, rows } = await getSalesRegister(tenantId, { ...query, customerType: 'b2c' });

  const byBill = [...groupBy(rows, (l) => l.billId)];
  const largeInterState = byBill
    .filter(([, v]) => isB2cLarge(v.lines[0].isInterState, v.totals.totalAmount, v.lines[0].billDate))
    .map(([billId, v]) => {
      const f = v.lines[0];
      return {
        billId, billNumber: f.billNumber, invoiceNumber: f.invoiceNumber,
        billDate: f.billDate, placeOfSupplyStateCode: f.placeOfSupplyStateCode,
        patientName: f.patientName, ...v.totals,
      };
    });
  const largeIds = new Set(largeInterState.map((i) => i.billId));

  const small = rows.filter((l) => !largeIds.has(l.billId));
  // Keyed by treatment as well: an exempt line at 0% and a taxable line at 0%
  // are different supplies, and the screen labelled both "Taxable" (gap 278).
  const summary = [...groupBy(
    small,
    (l) => `${l.placeOfSupplyStateCode ?? '-'}:${l.taxRatePercent}:${l.gstTreatment ?? 'unclassified'}`,
  )]
    .map(([, v]) => ({
      placeOfSupplyStateCode: v.lines[0].placeOfSupplyStateCode,
      ratePercent: v.lines[0].taxRatePercent,
      isInterState: v.lines[0].isInterState,
      treatment: v.lines[0].gstTreatment ?? 'unclassified',
      treatmentLabel: v.lines[0].treatmentLabel ?? 'Unclassified',
      ...v.totals,
    }))
    .sort((a, b) => b.ratePercent - a.ratePercent);

  return {
    period,
    /** Table 5 — inter-State B2C above the invoice-wise threshold. */
    largeInterState,
    /** Table 7 — everything else, summarised. */
    summary,
    // Rs 1 lakh from 1 Aug 2024 (Rs 2.5 lakh before); each invoice is judged by its own date.
    threshold: b2clThreshold(period.to ?? period.from),
    totals: totalOf(rows),
    /** Tables 5 and 7 / GSTR-9 4A — taxable supplies only (gap item 277). */
    taxableTotals: totalOf(rows.filter(isTaxableLine)),
    exemptTotals: totalOf(rows.filter((l) => !isTaxableLine(l))),
    turnover: turnoverSummary(rows),
  };
}

/**
 * A-7 — Exempt, Nil-rated and Non-GST turnover.
 *
 * For a hospital this is the largest number on the sales side, and it is the
 * INPUT to the Rule 42/43 reversal in B-3 — get it wrong and the hospital
 * either over-claims input credit or gives away credit it was entitled to. It
 * must never be mixed up with taxable turnover, so the three are reported
 * separately rather than as one "not taxed" figure.
 */
export async function getExemptTurnover(tenantId: string, query: SalesReportQuery = {}) {
  const { period, rows } = await getSalesRegister(tenantId, query);

  const bucket = (t: string) => totalOf(rows.filter((l) => l.gstTreatment === t));
  const taxable = totalOf(rows.filter((l) => l.gstTreatment === 'taxable'));
  const exempt = bucket('exempt');
  const nilRated = bucket('nil_rated');
  const nonGst = bucket('non_gst');
  const zeroRated = bucket('zero_rated');
  const unclassified = totalOf(rows.filter((l) => !l.gstTreatment));

  // The ratio Rule 42 turns on. Exempt turnover over total turnover — the share
  // of input credit the hospital may not keep.
  const exemptTurnover = r2(
    exempt.taxableValue + nilRated.taxableValue + nonGst.taxableValue,
  );
  const totalTurnover = r2(exemptTurnover + taxable.taxableValue + zeroRated.taxableValue);

  // M-19: the same figures NET of the credit and debit notes against them —
  // the notes GSTR-1 Table 8 and GSTR-3B 3.1(c) take off, chosen the same way
  // (notesThatReduceOutward). Rule 42 turns on this ratio, so a refunded or
  // cancelled exempt bill must not stay in E. The gross figures above stay as
  // they are: Table 8, 3B and GSTR-9 read them and apply the notes themselves.
  const notesNetted = { exempt: 0, nilRated: 0, nonGst: 0, taxable: 0, zeroRated: 0, count: 0 };
  try {
    const { getCreditNoteRegister, notesThatReduceOutward } = await import('./gst-reports.returns');
    const register = await getCreditNoteRegister(tenantId, query);
    for (const c of notesThatReduceOutward(register?.rows ?? [])) {
      const v = (t: string) => Number((c.byTreatment as Record<string, { taxableValue?: number }>)[t]?.taxableValue ?? 0);
      notesNetted.exempt = r2(notesNetted.exempt + v('exempt'));
      notesNetted.nilRated = r2(notesNetted.nilRated + v('nil_rated'));
      notesNetted.nonGst = r2(notesNetted.nonGst + v('non_gst'));
      notesNetted.taxable = r2(notesNetted.taxable + v('taxable'));
      notesNetted.zeroRated = r2(notesNetted.zeroRated + v('zero_rated'));
      notesNetted.count += 1;
    }
  } catch {
    // No notes readable: the net figures equal the gross ones, never worse.
  }
  const netExemptTurnover = r2(exemptTurnover + notesNetted.exempt + notesNetted.nilRated + notesNetted.nonGst);
  const netTotalTurnover = r2(
    netExemptTurnover + taxable.taxableValue + notesNetted.taxable + zeroRated.taxableValue + notesNetted.zeroRated,
  );

  return {
    period,
    taxable,
    exempt,
    nilRated,
    nonGst,
    zeroRated,
    unclassified,
    /** GROSS — the bills alone. Table 8, 3B and GSTR-9 net the notes off these themselves. */
    exemptTurnover,
    totalTurnover,
    exemptRatio: totalTurnover > 0 ? r2((exemptTurnover / totalTurnover) * 100) : 0,
    /** The notes against each kind of supply this period (negative = reduction). */
    notesNetted,
    /** NET of notes — equals GSTR-1 Table 8 and GSTR-3B 3.1(c) + 3.1(e). Rule 42's E. */
    netExemptTurnover,
    /** NET of notes — Rule 42's F. Zero-rated supplies count as taxable for this purpose. */
    netTotalTurnover,
    /** Rule 42's E/F, on the net figures. */
    netExemptRatio: netTotalTurnover > 0 ? r2((netExemptTurnover / netTotalTurnover) * 100) : 0,
    byDepartment: [...groupBy(rows, (l) => l.department)]
      .map(([department, v]) => ({
        department,
        exempt: r2(
          v.lines
            .filter((l) => l.gstTreatment && l.gstTreatment !== 'taxable' && l.gstTreatment !== 'zero_rated')
            .reduce((t, l) => t + l.taxableValue, 0),
        ),
        taxable: r2(
          v.lines.filter((l) => l.gstTreatment === 'taxable').reduce((t, l) => t + l.taxableValue, 0),
        ),
      }))
      .sort((a, b) => b.exempt + b.taxable - (a.exempt + a.taxable)),
  };
}
