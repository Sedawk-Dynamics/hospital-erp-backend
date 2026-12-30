// ---------------------------------------------------------------------------
// The GSTR-1 offline-utility JSON.
//
// A-8 shows the return on screen; this is the file the accountant uploads. The
// shape is the government's, not ours — abbreviated keys, values as numbers,
// dates as dd-mm-yyyy — so it is built here rather than being bent out of the
// report shape at the last moment.
//
// Two rules that are not obvious and cost a rejected upload each:
//
//   - `gstin` and `fp` (the return period, MMYYYY) identify the file. A file
//     with the wrong period uploads cleanly into the wrong month.
//   - EXEMPT supplies do not belong in b2b or b2cs. They go in `nil`, and a
//     hospital's return is mostly `nil` — putting exempt turnover in b2cs
//     would declare tax on it.
//
// Only the sections this system can fill are emitted. An empty section is
// omitted rather than sent as an empty array: the utility treats a present-but-
// empty section as "I am declaring nothing here", which is a different
// statement from not having reached that section yet.
// ---------------------------------------------------------------------------

import { isB2cLarge } from '../../shared/b2cl-threshold';
import { r2 } from '../../shared/gst';
import { logger } from '../../config/logger';
import { prisma } from '../../config/database';
import { getSalesRegister, getHsnSummary, type SalesReportQuery, type SalesLine } from './gst-reports.sales';
import {
  getCreditNoteRegister, bucketHasValue, notesThatReduceOutward, noteExclusions,
} from './gst-reports.returns';

/** The government's date format inside the JSON. */
const gstDate = (d: Date) => {
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${d.getUTCFullYear()}`;
};

// "112026" → "Nov 2026" (gap 310). Lives with the period lock so the shared
// lock guard can use it without importing this module; re-exported for callers.
export { returnPeriodLabel } from '../../shared/gst-period-lock';

/** The return period the file declares itself for: MMYYYY. */
export function returnPeriod(from: string | undefined, to: string | undefined): string {
  const d = from ? new Date(`${from}T00:00:00Z`) : new Date();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${mm}${d.getUTCFullYear()}`;
}

const sum = (lines: SalesLine[], pick: (l: SalesLine) => number) =>
  r2(lines.reduce((t, l) => t + pick(l), 0));

/** Group the register's lines into the invoices the return reports. */
function invoicesOf(lines: SalesLine[]) {
  const byBill = new Map<string, SalesLine[]>();
  for (const l of lines) {
    const list = byBill.get(l.billId) ?? [];
    list.push(l);
    byBill.set(l.billId, list);
  }
  return [...byBill.values()];
}

/** One invoice's line items, grouped by rate as the utility expects. */
function itemsOf(lines: SalesLine[]) {
  const byRate = new Map<number, SalesLine[]>();
  for (const l of lines) {
    const list = byRate.get(l.taxRatePercent) ?? [];
    list.push(l);
    byRate.set(l.taxRatePercent, list);
  }
  return [...byRate.entries()].map(([rt, ls], i) => ({
    num: i + 1,
    itm_det: {
      rt,
      txval: sum(ls, (l) => l.taxableValue),
      iamt: sum(ls, (l) => l.igstAmount),
      camt: sum(ls, (l) => l.cgstAmount),
      samt: sum(ls, (l) => l.sgstAmount),
      csamt: sum(ls, (l) => l.cessAmount),
    },
  }));
}

/**
 * From the February 2025 return period Table 12 is two lists, `hsn_b2b` and
 * `hsn_b2c` (GSTN release note, 23 January 2025). Earlier periods keep the
 * single `data` list — the portal reads each period in its own format.
 */
export function hsnIsSplit(from: string | undefined): boolean {
  const d = from ? new Date(`${from}T00:00:00Z`) : new Date();
  return d.getTime() >= Date.UTC(2025, 1, 1);
}

/**
 * Table 13's "nature of document" codes, as the portal numbers them.
 * 1 invoices for outward supply (tax invoices and bills of supply alike),
 * 4 debit notes, 5 credit notes, 6 receipt vouchers, 8 refund vouchers.
 */
const DOC_NUM: Record<string, number> = {
  tax_invoice: 1,
  bill_of_supply: 1,
  invoice_cum_bill_of_supply: 1,
  debit_note: 4,
  credit_note: 5,
  receipt_voucher: 6,
  refund_voucher: 8,
};

/**
 * Table 13 — the documents issued in the period, series by series.
 *
 * Mandatory: the portal will not let a GSTR-1 with any supply in it proceed to
 * file with Table 13 empty. Each series reports its first and last number, the
 * size of that range, and how many in it are not live documents — cancelled,
 * or a number that was never used — so `net_issue` is what actually stands.
 */
export async function documentsIssued(tenantId: string, from?: string, to?: string) {
  const gte = from ? new Date(`${from}T00:00:00.000Z`) : undefined;
  const lte = to ? new Date(`${to}T23:59:59.999Z`) : undefined;
  const range = gte || lte ? { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } : undefined;
  const [bills, notes, vouchers] = await Promise.all([
    prisma.bill.findMany({
      where: { tenantId, invoiceNumber: { not: null }, ...(range ? { billDate: range } : {}) },
      select: { invoiceNumber: true, billOfSupplyNumber: true, gstDocumentType: true, status: true },
    }),
    prisma.creditNote.findMany({
      where: { tenantId, ...(range ? { issueDate: range } : {}) },
      select: { creditNoteNumber: true, noteType: true },
    }),
    prisma.payment.findMany({
      where: { tenantId, voucherNumber: { not: null }, ...(range ? { paymentDate: range } : {}) },
      select: { voucherNumber: true, voucherType: true, status: true },
    }),
  ]);

  // series key → the numbers issued in it
  const series = new Map<string, { docNum: number; docs: Map<number, { number: string; live: boolean }> }>();
  const push = (type: string | null | undefined, number: string | null | undefined, live: boolean) => {
    const docNum = DOC_NUM[type ?? ''];
    if (!docNum || !number) return;
    const parts = number.split('/');
    const seq = Number(parts.pop());
    if (!Number.isFinite(seq)) return;
    const key = `${docNum}|${parts.join('/')}`;
    const s = series.get(key) ?? { docNum, docs: new Map() };
    // A number seen twice counts once, live if either copy is.
    const prev = s.docs.get(seq);
    s.docs.set(seq, { number, live: live || !!prev?.live });
    series.set(key, s);
  };
  for (const b of bills ?? []) {
    const live = String(b.status) !== 'cancelled';
    push(b.gstDocumentType ?? 'tax_invoice', b.invoiceNumber, live);
    if (b.billOfSupplyNumber) push('bill_of_supply', b.billOfSupplyNumber, live);
  }
  for (const c of notes ?? []) push(c.noteType === 'debit' ? 'debit_note' : 'credit_note', c.creditNoteNumber, true);
  for (const v of vouchers ?? []) push(v.voucherType ?? 'receipt_voucher', v.voucherNumber, String(v.status) !== 'cancelled');

  const byNature = new Map<number, Array<{ from: string; to: string; totnum: number; cancel: number; net_issue: number }>>();
  for (const s of series.values()) {
    const seqs = [...s.docs.keys()].sort((a, b) => a - b);
    const first = seqs[0];
    const last = seqs[seqs.length - 1];
    const totnum = last - first + 1;
    const live = [...s.docs.values()].filter((d) => d.live).length;
    const list = byNature.get(s.docNum) ?? [];
    list.push({ from: s.docs.get(first)!.number, to: s.docs.get(last)!.number, totnum, cancel: totnum - live, net_issue: live });
    byNature.set(s.docNum, list);
  }
  return [...byNature.entries()]
    .sort(([a], [b]) => a - b)
    .map(([doc_num, docs]) => ({ doc_num, docs: docs.map((d, i) => ({ num: i + 1, ...d })) }));
}

/**
 * Build the GSTR-1 JSON for a period.
 *
 * `gstin` is the hospital's own registration — the file is rejected without it,
 * so an unregistered hospital gets a clear refusal rather than a file that
 * cannot be uploaded.
 */
export async function buildGstr1Json(
  tenantId: string,
  query: SalesReportQuery & {
    sixDigit?: boolean;
    /**
     * Leave out tables 9A, 9C and 10.
     *
     * Set when the amendment report rebuilds a PAST period to compare it: what
     * that month looks like today is the question, and folding amendments into
     * it would both answer a different one and make the two modules call each
     * other forever.
     */
    skipAmendments?: boolean;
  } = {},
) {
  const { getGstProfile } = await import('../hospital-settings/hospital-settings.service');
  const { getAdvancesReport } = await import('./gst-reports.service');
  const splitHsn = hsnIsSplit(query.from);
  const [profile, register, notes, hsn, advances, hsnB2b, hsnB2c, docs] = await Promise.all([
    getGstProfile(tenantId),
    getSalesRegister(tenantId, query),
    getCreditNoteRegister(tenantId, query),
    getHsnSummary(tenantId, query),
    // Table 11A. The summary has surfaced advances since it was written; the
    // file had no `at` block at all.
    getAdvancesReport(tenantId, query),
    splitHsn ? getHsnSummary(tenantId, { ...query, customerType: 'b2b' }) : null,
    splitHsn ? getHsnSummary(tenantId, { ...query, customerType: 'b2c' }) : null,
    // Table 13. Not reading it must not cost the accountant the whole file.
    documentsIssued(tenantId, query.from, query.to).catch((err) => {
      logger.warn({ err, tenantId }, 'Could not list the documents issued for GSTR-1 table 13');
      return null;
    }),
  ]);

  const taxable = register.rows.filter((l) => l.gstTreatment === 'taxable');
  const exemptLines = register.rows.filter(
    (l) => !!l.gstTreatment && l.gstTreatment !== 'taxable' && l.gstTreatment !== 'zero_rated',
  );

  // ── Place of supply ──
  //
  // A supply taxed as CGST + SGST is intra-state, and the portal rejects an
  // intra-state row whose place of supply is another state ("33" beside a
  // Uttarakhand GSTIN with central and state tax on it). A hospital's services
  // are supplied where they are performed (section 12(4) IGST Act), so an
  // intra-state row carries the hospital's own state. Bills where the code
  // typed on them disagrees are named in the warnings.
  const ownState = profile.stateCode ?? '';
  const posFor = (inter: boolean, recorded: string | null | undefined) =>
    inter ? (recorded ?? '') : ownState || (recorded ?? '');
  const posMismatchBills = new Set(
    register.rows
      .filter((l) => !l.isInterState && !!ownState && !!l.placeOfSupplyStateCode && l.placeOfSupplyStateCode !== ownState)
      .map((l) => l.billId),
  );

  // ── 4. B2B — one entry per recipient GSTIN, with their invoices under it ──
  const b2bByGstin = new Map<string, SalesLine[][]>();
  for (const inv of invoicesOf(taxable.filter((l) => !!l.recipientGstin))) {
    const gstin = inv[0].recipientGstin!;
    const list = b2bByGstin.get(gstin) ?? [];
    list.push(inv);
    b2bByGstin.set(gstin, list);
  }
  const b2b = [...b2bByGstin.entries()].map(([ctin, invoices]) => ({
    ctin,
    inv: invoices.map((inv) => {
      const f = inv[0];
      return {
        // The ALLOTTED number, never the internal bill number: it is what the
        // recipient will match their credit against.
        inum: f.invoiceNumber ?? f.billNumber,
        idt: gstDate(f.billDate),
        val: sum(inv, (l) => l.totalAmount),
        pos: posFor(f.isInterState, f.placeOfSupplyStateCode ?? profile.stateCode),
        rchrg: 'N',
        inv_typ: 'R',
        itms: itemsOf(inv),
      };
    }),
  }));

  // ── 5 and 7. B2C ──
  const b2cLines = taxable.filter((l) => !l.recipientGstin);
  // The WHOLE invoice's value decides Table 5 against Table 7, exempt lines
  // included — the same test A-5 makes, so the file and the screen agree.
  const invoiceValue = new Map<string, number>();
  for (const l of register.rows) invoiceValue.set(l.billId, r2((invoiceValue.get(l.billId) ?? 0) + l.totalAmount));
  const b2clInvoices = invoicesOf(b2cLines).filter(
    (inv) => isB2cLarge(inv[0].isInterState, invoiceValue.get(inv[0].billId) ?? 0, inv[0].billDate),
  );
  const b2clIds = new Set(b2clInvoices.map((inv) => inv[0].billId));

  const b2cl = [...new Set(b2clInvoices.map((inv) => inv[0].placeOfSupplyStateCode ?? ''))].map((pos) => ({
    pos,
    inv: b2clInvoices
      .filter((inv) => (inv[0].placeOfSupplyStateCode ?? '') === pos)
      .map((inv) => ({
        inum: inv[0].invoiceNumber ?? inv[0].billNumber,
        idt: gstDate(inv[0].billDate),
        val: sum(inv, (l) => l.totalAmount),
        itms: itemsOf(inv),
      })),
  }));

  const small = b2cLines.filter((l) => !b2clIds.has(l.billId));
  // Table 7 is a NET figure per place of supply and rate: credit and debit
  // notes on these small B2C sales are folded in here, not filed in 9B (the
  // portal's CDNUR takes only B2C large and export notes). Built as a running
  // total so the notes can be added further down.
  type Amounts = { txval: number; iamt: number; camt: number; samt: number; csamt: number };
  type B2csRow = { sply_ty: 'INTER' | 'INTRA'; pos: string; typ: 'OE'; rt: number } & Amounts;
  const b2csAcc = new Map<string, B2csRow>();
  const addB2cs = (inter: boolean, pos: string, rt: number, v: Amounts) => {
    const key = `${inter ? 'INTER' : 'INTRA'}:${pos}:${rt}`;
    const cur: B2csRow = b2csAcc.get(key) ?? {
      sply_ty: inter ? 'INTER' : 'INTRA', pos, typ: 'OE', rt, txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0,
    };
    cur.txval = r2(cur.txval + v.txval);
    cur.iamt = r2(cur.iamt + v.iamt);
    cur.camt = r2(cur.camt + v.camt);
    cur.samt = r2(cur.samt + v.samt);
    cur.csamt = r2(cur.csamt + v.csamt);
    b2csAcc.set(key, cur);
  };
  for (const l of small) {
    addB2cs(l.isInterState, posFor(l.isInterState, l.placeOfSupplyStateCode ?? profile.stateCode), l.taxRatePercent, {
      txval: l.taxableValue, iamt: l.igstAmount, camt: l.cgstAmount, samt: l.sgstAmount, csamt: l.cessAmount,
    });
  }

  // ── 8. Nil-rated, exempt and non-GST. Most of a hospital's return. ──
  //
  // NET of the credit and debit notes against these supplies — the same figure
  // A-8 shows in Table 8 (gap item 261). The file used to add up the bills
  // alone, so a cancelled exempt bill stayed in `expt_amt`: December declared
  // ₹18,380 where the screen and the books say ₹15,705 (item: GSTR-1 JSON).
  // The note selection is the one Table 8 uses (notesThatReduceOutward), and a
  // note's values are signed — negative for a credit note — so adding them
  // nets them off.
  const declarableNotes = notesThatReduceOutward(notes.rows);
  // The portal's own codes: INTRB2B / INTRB2C are INTER-state (to registered /
  // unregistered), INTRAB2B / INTRAB2C intra-state. The file used to write
  // "INTERB2B" and "INTERB2C", which are not codes at all — any inter-state
  // exempt supply made the upload fail.
  type Bucket = 'INTRAB2C' | 'INTRAB2B' | 'INTRB2C' | 'INTRB2B';
  const bucketOf = (inter: boolean, registered: boolean): Bucket =>
    inter ? (registered ? 'INTRB2B' : 'INTRB2C') : registered ? 'INTRAB2B' : 'INTRAB2C';
  const BUCKET_WORDS: Record<Bucket, string> = {
    INTRAB2C: 'intra-state to unregistered persons',
    INTRAB2B: 'intra-state to registered persons',
    INTRB2C: 'inter-state to unregistered persons',
    INTRB2B: 'inter-state to registered persons',
  };
  // A note is netted off the row its ORIGINAL supply was declared in. Only a
  // note with no bill behind it falls back to its own fields.
  const noteBucket = (c: (typeof notes.rows)[number]): Bucket => {
    const inter =
      c.againstBillInterState ??
      (!!c.placeOfSupplyStateCode && !!profile.stateCode && c.placeOfSupplyStateCode !== profile.stateCode);
    const registered = c.againstBillRegistered ?? !!c.recipientGstin;
    return bucketOf(inter, registered);
  };
  const nilRow = (sply_ty: Bucket) => {
    const lines = exemptLines.filter((l) => bucketOf(l.isInterState, !!l.recipientGstin) === sply_ty);
    const onNotes = declarableNotes.filter((c) => noteBucket(c) === sply_ty);
    const amount = (t: 'exempt' | 'nil_rated' | 'non_gst') =>
      r2(
        sum(lines.filter((l) => l.gstTreatment === t), (l) => l.taxableValue) +
          onNotes.reduce((s, c) => s + Number(c.byTreatment[t]?.taxableValue ?? 0), 0),
      );
    return { sply_ty, expt_amt: amount('exempt'), nil_amt: amount('nil_rated'), ngsup_amt: amount('non_gst') };
  };
  const nilNet = (['INTRB2B', 'INTRAB2B', 'INTRB2C', 'INTRAB2C'] as const).map(nilRow);
  // The portal takes no negative amount here. A bucket the notes take below
  // zero (a note this month against a supply filed in an earlier one) is
  // declared at 0 and named in the warnings, not sent as a figure that fails.
  const nilBelowZero = nilNet.filter((r) => r.expt_amt < 0 || r.nil_amt < 0 || r.ngsup_amt < 0);
  const nilRows = nilNet
    .map((r) => ({
      ...r,
      expt_amt: Math.max(0, r.expt_amt),
      nil_amt: Math.max(0, r.nil_amt),
      ngsup_amt: Math.max(0, r.ngsup_amt),
    }))
    .filter((r) => r.expt_amt > 0 || r.nil_amt > 0 || r.ngsup_amt > 0);

  // ── 9B. Credit and debit notes. Only ones against a numbered invoice can
  //        be filed: Table 9B keys on the ORIGINAL document. ──
  //        Notes against exempt / nil / non-GST bills are NOT Table 9B — they
  //        reduce Table 8 (gap item 261) — so only the taxable side is filed.
  const taxableSideOf = (c: (typeof notes.rows)[number]) =>
    r2(c.byTreatment.taxable.totalAmount + c.byTreatment.zero_rated.totalAmount);
  const hasTaxableSide = (c: (typeof notes.rows)[number]) =>
    bucketHasValue(c.byTreatment.taxable) || bucketHasValue(c.byTreatment.zero_rated);
  //        The same note selection as GSTR-3B and the A-8 summary: a note
  //        past the section 34 deadline, or one cancelling a voided sale that
  //        is already out of the register, is not declared (gap item 274).
  const declarable = notesThatReduceOutward(notes.rows);
  const excludedNotes = noteExclusions(notes.rows);
  const filable = declarable.filter((c) => c.reportable && hasTaxableSide(c));
  const exemptOnlyNotes = declarable.filter((c) => c.reportable && !hasTaxableSide(c)).length;

  /**
   * A note's items grouped by rate, one `itm_det` per rate.
   *
   * The rate used to be the literal `0` on every note — a declared rate of 0%
   * carrying Rs 12.97 of tax, which is a file the portal will not accept. The
   * rate was available all along: `CreditNoteItem.taxPercent` is a column, and
   * the register loaded the items and read only their count.
   */
  const noteByRate = (c: (typeof notes.rows)[number]) => {
    const byRate = new Map<
      number,
      { txval: number; iamt: number; camt: number; samt: number; csamt: number }
    >();
    for (const it of c.items ?? []) {
      if (it.gstTreatment !== 'taxable' && it.gstTreatment !== 'zero_rated') continue;
      const rt = Number(it.taxPercent ?? 0);
      const cur = byRate.get(rt) ?? { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 };
      cur.txval = r2(cur.txval + Number(it.taxableValue ?? 0));
      cur.iamt = r2(cur.iamt + Number(it.igstAmount ?? 0));
      cur.camt = r2(cur.camt + Number(it.cgstAmount ?? 0));
      cur.samt = r2(cur.samt + Number(it.sgstAmount ?? 0));
      cur.csamt = r2(cur.csamt + Number(it.cessAmount ?? 0));
      byRate.set(rt, cur);
    }
    // A legacy note with no line detail still has to appear, at its own header
    // figures — leaving it out of the return would be worse than reporting it
    // under a single rate.
    if (byRate.size === 0) {
      const t = c.byTreatment.taxable;
      byRate.set(0, {
        txval: t.taxableValue,
        iamt: t.igstAmount,
        camt: t.cgstAmount,
        samt: t.sgstAmount,
        csamt: t.cessAmount,
      });
    }
    return byRate;
  };
  /** Whether the note carries its own line detail (legacy notes do not). */
  const hasLineDetail = (c: (typeof notes.rows)[number]) =>
    (c.items ?? []).some((it) => it.gstTreatment === 'taxable' || it.gstTreatment === 'zero_rated');
  const noteItems = (c: (typeof notes.rows)[number]) =>
    // Amounts are POSITIVE: `ntty` already says whether the note reduces
    // ('C') or adds ('D'). The register keeps a credit note's values negative,
    // and the file used to pass them through as -952.38 — which the offline
    // tool rejects outright.
    [...noteByRate(c).entries()].map(([rt, v], i) => ({
      num: i + 1,
      itm_det: {
        rt,
        txval: r2(Math.abs(v.txval)),
        iamt: r2(Math.abs(v.iamt)),
        camt: r2(Math.abs(v.camt)),
        samt: r2(Math.abs(v.samt)),
        csamt: r2(Math.abs(v.csamt)),
      },
    }));

  // The note header the portal reads. There is no original invoice number or
  // date in it any more: GSTN de-linked notes from invoices, and the offline
  // tool's CDNR and CDNUR sheets have no such column.
  const noteCore = (c: (typeof notes.rows)[number]) => ({
    // 'C' for a credit note, 'D' for a debit note. It was hardcoded to 'C',
    // which was true only because no debit note could be raised.
    ntty: c.noteType === 'debit' ? 'D' : 'C',
    nt_num: c.creditNoteNumber,
    nt_dt: gstDate(c.issueDate),
    val: r2(Math.abs(taxableSideOf(c))),
    pos: posFor(!!c.againstBillInterState, c.placeOfSupplyStateCode ?? profile.stateCode),
  });

  // Which table a note to an UNREGISTERED person belongs in follows the sale it
  // reverses: a B2C large invoice (inter-state, above the threshold on the
  // bill's own date) goes to CDNUR as typ B2CL; every other B2C sale was
  // reported as a Table 7 total, so its note is netted into that total.
  const againstB2cLarge = (c: (typeof notes.rows)[number]) =>
    isB2cLarge(!!c.againstBillInterState, Number(c.againstBillTotal ?? 0), c.againstBillDate);
  const unregisteredNotes = filable.filter((c) => !c.recipientGstin);

  const cdnur = unregisteredNotes.filter(againstB2cLarge).map((c) => {
    const { ntty, nt_num, nt_dt, val, pos } = noteCore(c);
    return { typ: 'B2CL', ntty, nt_num, nt_dt, val, pos, itms: noteItems(c) };
  });

  const nettedIntoB2cs: string[] = [];
  const notNetted: string[] = [];
  for (const c of unregisteredNotes.filter((x) => !againstB2cLarge(x))) {
    // A legacy note with no line detail has no rate to net at. It is named,
    // not guessed at.
    if (!hasLineDetail(c)) {
      notNetted.push(c.creditNoteNumber);
      continue;
    }
    const inter = !!c.againstBillInterState;
    const pos = posFor(inter, c.placeOfSupplyStateCode ?? profile.stateCode);
    // Signed: a credit note's figures are negative in the register, so adding
    // them takes them off the sales.
    for (const [rt, v] of noteByRate(c)) addB2cs(inter, pos, rt, v);
    nettedIntoB2cs.push(c.creditNoteNumber);
  }

  // The portal accepts no negative amount in Table 7. A state and rate that
  // notes have taken below zero (a note this month on a sale filed in an
  // earlier one) is left out — the correction belongs in Table 10 against
  // that earlier month — and named in the warnings.
  const b2csAll = [...b2csAcc.values()];
  const b2csBelowZero = b2csAll.filter(
    (r) => r.txval < 0 || r.iamt < 0 || r.camt < 0 || r.samt < 0 || r.csamt < 0,
  );
  const b2cs = b2csAll.filter(
    (r) => !b2csBelowZero.includes(r) && (r.txval !== 0 || r.iamt !== 0 || r.camt !== 0 || r.samt !== 0 || r.csamt !== 0),
  );

  /**
   * Table 9B for REGISTERED recipients, keyed by their GSTIN.
   *
   * A note against a registered recipient used to be dropped on the floor: the
   * builder mapped only the unregistered ones into `cdnur` and had no `cdnr`
   * section at all, so a credit note to an insurer or a corporate simply
   * vanished from the return.
   */
  const cdnrByGstin = new Map<string, Array<Record<string, unknown>>>();
  for (const c of filable) {
    if (!c.recipientGstin) continue;
    const list = cdnrByGstin.get(c.recipientGstin) ?? [];
    // rchrg N: a hospital does not supply under reverse charge. inv_typ R: a
    // regular B2B supply (SEZ and deemed exports do not arise here).
    list.push({ ...noteCore(c), rchrg: 'N', inv_typ: 'R', itms: noteItems(c) });
    cdnrByGstin.set(c.recipientGstin, list);
  }
  const cdnr = [...cdnrByGstin.entries()].map(([ctin, nt]) => ({ ctin, nt }));

  // ── 11A. Advances received on which tax is due. ──
  const posCode = profile.stateCode ?? '';
  const due = advances.summary.taxDueOnAdvances;
  const at =
    due.taxableValue > 0
      ? [
          {
            pos: posCode,
            sply_ty: 'INTRA',
            itms: [
              {
                rt: r2((due.taxAmount / due.taxableValue) * 100),
                ad_amt: due.taxableValue,
                iamt: due.igstAmount,
                camt: due.cgstAmount,
                samt: due.sgstAmount,
                csamt: 0,
              },
            ],
          },
        ]
      : [];

  // 11B (txpd) is deliberately NOT emitted. An advance adjusted against an
  // invoice is recorded as an AMOUNT with no tax split of its own, and
  // inventing one by apportioning the period's average rate would put a figure
  // in a return that nothing here actually computed. The warning says so.

  // ── 12. HSN summary ──
  const hsnRowsOf = (list: typeof hsn.byCode) => list.map((c, i) => ({
    num: i + 1,
    hsn_sc: c.hsnSac,
    desc: c.description.slice(0, 30),
    // The line's real unit, not a blanket 'OTH'. The portal validates the
    // quantity against it, and a file that says 400 OTH where the register
    // says 400 tablets is a file an officer will query.
    uqc: c.uqc ?? 'OTH',
    qty: c.quantity,
    rt: c.ratePercent,
    txval: c.taxableValue,
    iamt: c.igstAmount,
    camt: c.cgstAmount,
    samt: c.sgstAmount,
    csamt: c.cessAmount,
  }));
  const hsnRows = hsnRowsOf(hsn.byCode);
  const hsnB2bRows = hsnB2b ? hsnRowsOf(hsnB2b.byCode) : [];
  const hsnB2cRows = hsnB2c ? hsnRowsOf(hsnB2c.byCode) : [];

  const json: Record<string, unknown> = {
    gstin: profile.gstin ?? '',
    fp: returnPeriod(query.from, query.to),
    // The offline utility's own version marker. Kept as data, not a guess at
    // runtime: the file is read by a tool that checks it.
    version: 'GST3.0.4',
    // No `hash`. It was the literal word "hash" — a placeholder, not a
    // checksum. Nothing here computes one, so the key is left out rather than
    // sent as a value that means nothing.
  };
  if (b2b.length) json.b2b = b2b;
  if (b2cl.length) json.b2cl = b2cl;
  if (b2cs.length) json.b2cs = b2cs;
  if (nilRows.length) json.nil = { inv: nilRows };
  if (cdnur.length) json.cdnur = cdnur;
  if (cdnr.length) json.cdnr = cdnr;
  // 11A — advances received on which tax is due. The summary has shown this on
  // screen since it was written and the file left it out entirely, so the one
  // figure the portal charges tax on before an invoice exists was declared
  // nowhere.
  if (at.length) json.at = at;
  if (splitHsn) {
    // Only a list with rows in it: an empty list is a statement the portal
    // reads ("no B2B supplies"), and is refused when B2B supplies exist.
    const h: Record<string, unknown> = {};
    if (hsnB2bRows.length) h.hsn_b2b = hsnB2bRows;
    if (hsnB2cRows.length) h.hsn_b2c = hsnB2cRows;
    if (Object.keys(h).length) json.hsn = h;
  } else if (hsnRows.length) {
    json.hsn = { data: hsnRows };
  }
  // 13 — documents issued. Mandatory once any supply is reported.
  if (docs && docs.length) json.doc_issue = { doc_det: docs };

  // ── 9A, 9C and 10 — amendments to returns already filed ─────────────────
  //
  // An amendment is declared in the CURRENT return, not by editing the
  // original, so it belongs in this file no matter which month it corrects.
  // Found by diffing every filed period against what that period looks like
  // today — see gst-reports.amendments.
  //
  // A document that was filed and has since disappeared is deliberately NOT
  // emitted: there is nothing to amend it to, and a fabricated zero-value
  // invoice with empty rate blocks is a row the portal rejects. It is named in
  // the warnings so the accountant handles it deliberately.
  const amendmentWarnings: string[] = [];
  if (!query.skipAmendments) {
    try {
      const { getGstr1Amendments } = await import('./gst-reports.amendments');
      // The month being filed is excluded at the source: a return cannot amend
      // itself, and its own supplies are already in the ordinary tables above.
      const a = await getGstr1Amendments(tenantId, {
        excludePeriod: returnPeriod(query.from, query.to),
      });
      if (a.sections.b2ba.length) json.b2ba = a.sections.b2ba;
      if (a.sections.cdnra.length) json.cdnra = a.sections.cdnra;
      if (a.sections.b2csa.length) json.b2csa = a.sections.b2csa;
      if (a.sections.vanished.length) {
        amendmentWarnings.push(
          `${a.sections.vanished.length} document(s) were filed in an earlier return and are no ` +
            'longer in it: ' +
            a.sections.vanished.slice(0, 5).join(', ') +
            (a.sections.vanished.length > 5 ? ' and others' : '') +
            '. They are not in this file — a cancelled invoice is amended to nil or reversed by a ' +
            'credit note, and which one is the accountant’s call. See the amendments report.',
        );
      }
    } catch (err) {
      // The file is still valid without them; failing the download over an
      // amendment nobody may have would be the wrong trade.
      logger.warn({ err, tenantId }, 'Could not fold amendments into the GSTR-1 file');
      amendmentWarnings.push('Amendments to earlier returns could not be checked — see the amendments report.');
    }
  }

  return {
    json,
    /** What the file does not contain, and why. Shown before it is downloaded. */
    warnings: [
      ...amendmentWarnings,
      ...(profile.registered ? [] : ['This hospital is not registered under GST — the file has no GSTIN and cannot be uploaded.']),
      ...(notes.rows.some((c) => !c.reportable)
        ? [`${notes.rows.filter((c) => !c.reportable).length} credit note(s) are against a bill that was never issued a number and cannot be reported.`]
        : []),
      ...(excludedNotes.outsideTimeLimit > 0
        ? [`${excludedNotes.outsideTimeLimit} note(s) were issued past the section 34 deadline and are not in the file — the tax on them cannot be reversed.`]
        : []),
      ...(nilBelowZero.length > 0
        ? [
            `Table 8: credit notes this month are larger than the exempt / nil-rated / non-GST sales in ` +
              `${nilBelowZero.map((r) => BUCKET_WORDS[r.sply_ty]).join(', ')} — declared as 0 in the file, because the portal ` +
              'accepts no negative amount there. Reduce the earlier month’s figure on the portal by hand.',
          ]
        : []),
      ...(nettedIntoB2cs.length > 0
        ? [
            `${nettedIntoB2cs.length} credit/debit note(s) on small B2C sales are netted into Table 7 (b2cs) in the file, ` +
              'as the portal requires — CDNUR (9B) takes only notes on B2C large invoices. On screen they show under 9B.',
          ]
        : []),
      ...(b2csBelowZero.length > 0
        ? [
            `Table 7: credit notes this month are larger than the B2C sales at ` +
              b2csBelowZero.map((r) => `place of supply ${r.pos} @ ${r.rt}%`).join(', ') +
              ' — left out of the file, because the portal accepts no negative amount there. ' +
              'Correct the earlier month’s Table 7 total through Table 10 on the portal.',
          ]
        : []),
      ...(notNetted.length > 0
        ? [
            `${notNetted.length} credit note(s) on small B2C sales have no line detail and are not in the file: ` +
              notNetted.slice(0, 5).join(', ') + (notNetted.length > 5 ? ' and others' : '') +
              '. Reduce the Table 7 total on the portal by hand.',
          ]
        : []),
      ...(posMismatchBills.size > 0
        ? [
            `${posMismatchBills.size} bill(s) charged CGST + SGST but carry another state as place of supply. ` +
              `The file reports them under the hospital’s own state (${ownState}), as an intra-state supply must be. ` +
              'Check the place of supply on those bills.',
          ]
        : []),
      ...(!docs
        ? ['Table 13 (documents issued) could not be read and is not in the file. The portal will not let the return be filed without it.']
        : []),
      ...(exemptOnlyNotes > 0
        ? [`${exemptOnlyNotes} credit/debit note(s) reverse only exempt, nil-rated or non-GST supplies. They are not Table 9B; they reduce Table 8 (shown in the GSTR-1 summary).`]
        : []),
      ...(hsn.unclassified.count > 0
        ? [`${hsn.unclassified.count} line(s) have no HSN or SAC and are missing from table 12. See the unmapped items report.`]
        : []),
      ...(register.rows.some((l) => !l.gstTreatment)
        ? ['Some lines have no tax treatment at all and are in no table. See the unmapped items report.']
        : []),
      // The one that gets a file REJECTED rather than merely queried. The
      // portal validates the rate against the slabs in force, so a line at 2%,
      // 10% or a post-2025 12% fails the upload — and the builder was emitting
      // them without a word.
      ...(() => {
        const bad = register.rows.filter((l) => l.illegalRate);
        if (bad.length === 0) return [];
        const rates = [...new Set(bad.map((l) => l.taxRatePercent))].sort((a, b) => a - b);
        return [
          `${bad.length} line(s) carry a rate that was not a legal slab on the bill's own date ` +
            `(${rates.map((r) => `${r}%`).join(', ')}, ` +
            `\u20B9${r2(bad.reduce((t, l) => t + l.taxAmount, 0))} of tax). ` +
            'The portal will reject the file. Correct them with a credit note and a fresh invoice ' +
            'at the right rate.',
        ];
      })(),
      ...(advances.summary.adjustedAgainstInvoices.amount > 0
        ? [
            `Table 11B (advances adjusted, \u20B9${advances.summary.adjustedAgainstInvoices.amount}) is not in the file: ` +
              'an adjustment is recorded as an amount with no tax split of its own. Enter it on the portal by hand.',
          ]
        : []),
    ],
  };
}
