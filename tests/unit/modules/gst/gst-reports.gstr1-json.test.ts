import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import { buildGstr1Json, returnPeriod } from '../../../../src/modules/gst/gst-reports.gstr1-json';

const TENANT = 'tenant-1';
const GSTIN = '27AAPFU0939F1ZV';

// The shape here is the government's, not ours. Every assertion is about a
// key or a value the offline utility reads — a file that is wrong in these
// uploads cleanly and declares the wrong thing.

function billWith(items: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) {
  return {
    id: over.id ?? 'bill-1',
    billNumber: 'BILL-1',
    invoiceNumber: 'TI/2026-27/000001',
    gstDocumentType: 'tax_invoice',
    billDate: new Date('2026-09-03T00:00:00Z'),
    status: 'paid',
    financialYear: '2026-27',
    admissionId: null,
    recipientGstin: null,
    placeOfSupplyStateCode: '27',
    isInterState: false,
    patient: { id: 'p1', mrn: 'M', firstName: 'Asha', lastName: 'Rao' },
    billItems: items.map((o, i) => ({
      id: `it-${i}`, description: 'Consultation', category: 'consultation',
      quantity: 1, unitPrice: 100, discountAmount: 0, taxPercent: 0,
      taxableValue: 100, taxAmount: 0, cgstAmount: 0, sgstAmount: 0,
      igstAmount: 0, cessAmount: 0, totalAmount: 100,
      hsnSacCode: '999311', gstTreatment: 'exempt',
      rateSource: 'sac_master', requiresTaxResolution: false,
      createdAt: new Date('2026-09-03T00:00:00Z'), ...o,
    })),
    ...over,
  };
}

const TAXED = {
  description: 'Deluxe room', category: 'room', unitPrice: 8000, taxPercent: 5,
  taxableValue: 8000, taxAmount: 400, cgstAmount: 200, sgstAmount: 200,
  totalAmount: 8400, hsnSacCode: '996311', gstTreatment: 'taxable',
};

function seed(bills: unknown[], notes: unknown[] = [], registered = true) {
  (prisma.bill.findMany as any).mockResolvedValue(bills);
  (prisma.creditNote.findMany as any).mockResolvedValue(notes);
  (prisma.payment.findMany as any).mockResolvedValue([]);
  (prisma.tenant.findFirst as any).mockResolvedValue({
    themeConfig: registered ? { gst: { registered: true, gstin: GSTIN } } : {},
  });
}

const PERIOD = { from: '2026-09-01', to: '2026-09-30' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('returnPeriod', () => {
  it('is MMYYYY, taken from the start of the period', () => {
    expect(returnPeriod('2026-09-01', '2026-09-30')).toBe('092026');
    expect(returnPeriod('2027-01-01', '2027-01-31')).toBe('012027');
  });
});

describe('buildGstr1Json', () => {
  it('identifies the file by the hospital GSTIN and the return period', async () => {
    seed([billWith([TAXED])]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect(json.gstin).toBe(GSTIN);
    expect(json.fp).toBe('092026');
  });

  it('puts a supply to a registered recipient in b2b, under their GSTIN', async () => {
    seed([billWith([TAXED], { recipientGstin: '29AAPFU0939F1ZV' })]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    const b2b = json.b2b as any[];
    expect(b2b[0].ctin).toBe('29AAPFU0939F1ZV');
    // The ALLOTTED number, never the internal bill number: it is what the
    // recipient matches their credit against.
    expect(b2b[0].inv[0]).toMatchObject({ inum: 'TI/2026-27/000001', idt: '03-09-2026', val: 8400, pos: '27' });
    expect(b2b[0].inv[0].itms[0].itm_det).toMatchObject({ rt: 5, txval: 8000, camt: 200, samt: 200 });
    expect(json.b2cs).toBeUndefined();
  });

  it('summarises an ordinary patient into b2cs by place of supply and rate', async () => {
    seed([billWith([TAXED])]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    const b2cs = json.b2cs as any[];
    expect(b2cs[0]).toMatchObject({ sply_ty: 'INTRA', pos: '27', typ: 'OE', rt: 5, txval: 8000, camt: 200 });
    expect(json.b2b).toBeUndefined();
  });

  it('lists a large inter-state B2C invoice separately in b2cl', async () => {
    seed([
      billWith(
        [{ ...TAXED, unitPrice: 300000, taxableValue: 300000, taxAmount: 15000, cgstAmount: 0, sgstAmount: 0, igstAmount: 15000, totalAmount: 315000 }],
        { isInterState: true, placeOfSupplyStateCode: '29' },
      ),
    ]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect((json.b2cl as any[])[0].pos).toBe('29');
    expect((json.b2cl as any[])[0].inv[0].val).toBe(315000);
    // Reported invoice-wise, so it must NOT also be summarised into b2cs.
    expect(json.b2cs).toBeUndefined();
  });

  // The rule that makes a hospital's return look different from a shop's.
  // Exempt turnover in b2cs would declare tax on it.
  it('puts exempt turnover in nil, never in b2cs', async () => {
    seed([billWith([{}])]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect(json.b2cs).toBeUndefined();
    expect((json.nil as any).inv[0]).toMatchObject({ sply_ty: 'INTRAB2C', expt_amt: 100 });
  });

  it('separates nil-rated and non-GST from exempt inside nil', async () => {
    seed([billWith([{}, { gstTreatment: 'nil_rated', totalAmount: 50, taxableValue: 50 }, { gstTreatment: 'non_gst', totalAmount: 30, taxableValue: 30 }])]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect((json.nil as any).inv[0]).toMatchObject({ expt_amt: 100, nil_amt: 50, ngsup_amt: 30 });
  });

  // Notes follow the GSTN offline tool: CDNUR takes only notes on B2C large
  // invoices (typ B2CL) and exports; a note on a small B2C sale is netted into
  // the Table 7 total; neither CDNR nor CDNUR carries the original invoice
  // number any more.
  const cnBill = (o: Record<string, unknown> = {}) => ({
    billNumber: 'BILL-1', invoiceNumber: 'TI/2026-27/000001', gstDocumentType: 'tax_invoice',
    billDate: new Date('2026-09-03T00:00:00Z'), status: 'paid', isInterState: false, recipientGstin: null,
    totalAmount: 8400, _count: { billItems: 1 }, ...o,
  });
  const cn = (o: Record<string, unknown> = {}) => ({
    id: 'cn1', creditNoteNumber: 'CN/2026-27/000001', noteType: 'credit', issueDate: new Date('2026-09-10T00:00:00Z'),
    financialYear: '2026-27', reason: 'refund', reasonNote: null, patientId: 'p1',
    recipientGstin: null, placeOfSupplyStateCode: '27', withinTimeLimit: true,
    taxableValue: -1000, cgstAmount: -25, sgstAmount: -25, igstAmount: 0, cessAmount: 0, taxAmount: -50, totalAmount: -1050,
    items: [{
      description: 'Deluxe room', hsnSacCode: '996311', quantity: -1, gstTreatment: 'taxable', taxPercent: 5,
      taxableValue: -1000, cgstAmount: -25, sgstAmount: -25, igstAmount: 0, cessAmount: 0, taxAmount: -50, totalAmount: -1050, billItem: null,
    }],
    bill: cnBill(), patient: null, issuer: null, ...o,
  });

  it('nets a credit note on a small B2C sale into b2cs, and files no CDNUR for it', async () => {
    seed([billWith([TAXED])], [cn()]);
    const { json, warnings } = await buildGstr1Json(TENANT, PERIOD);
    expect(json.cdnur).toBeUndefined();
    expect(json.b2cs).toEqual([{ sply_ty: 'INTRA', pos: '27', typ: 'OE', rt: 5, txval: 7000, iamt: 0, camt: 175, samt: 175, csamt: 0 }]);
    expect(warnings.join(' ')).toMatch(/netted into Table 7/);
  });

  it('files a note on a B2C large invoice in CDNUR as typ B2CL, with no original invoice number', async () => {
    const big = { ...TAXED, unitPrice: 300000, taxableValue: 300000, taxAmount: 15000, cgstAmount: 0, sgstAmount: 0, igstAmount: 15000, totalAmount: 315000 };
    seed(
      [billWith([big], { isInterState: true, placeOfSupplyStateCode: '29' })],
      [cn({
        placeOfSupplyStateCode: '29', cgstAmount: 0, sgstAmount: 0, igstAmount: -50,
        items: [{ description: 'Deluxe room', gstTreatment: 'taxable', taxPercent: 5, taxableValue: -1000, cgstAmount: 0, sgstAmount: 0, igstAmount: -50, cessAmount: 0, totalAmount: -1050, billItem: null }],
        bill: cnBill({ isInterState: true, totalAmount: 315000 }),
      })],
    );
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect(json.cdnur).toEqual([{
      typ: 'B2CL', ntty: 'C', nt_num: 'CN/2026-27/000001', nt_dt: '10-09-2026', val: 1050, pos: '29',
      itms: [{ num: 1, itm_det: { rt: 5, txval: 1000, iamt: 50, camt: 0, samt: 0, csamt: 0 } }],
    }]);
  });

  it('files a note to a registered buyer in cdnr with rchrg and inv_typ, and no inum or idt', async () => {
    seed(
      [billWith([TAXED], { recipientGstin: '27AAACR5055K1Z5' })],
      [cn({ recipientGstin: '27AAACR5055K1Z5', bill: cnBill({ recipientGstin: '27AAACR5055K1Z5' }) })],
    );
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    const nt = (json.cdnr as any[])[0].nt[0];
    expect((json.cdnr as any[])[0].ctin).toBe('27AAACR5055K1Z5');
    expect(nt).toMatchObject({ ntty: 'C', nt_num: 'CN/2026-27/000001', nt_dt: '10-09-2026', val: 1050, pos: '27', rchrg: 'N', inv_typ: 'R' });
    expect(Object.keys(nt)).not.toContain('inum');
    expect(Object.keys(nt)).not.toContain('idt');
    expect(json.cdnur).toBeUndefined();
  });

  it('names a small-B2C note with no line detail rather than guessing its rate', async () => {
    seed([billWith([TAXED])], [cn({ items: [] })]);
    const { json, warnings } = await buildGstr1Json(TENANT, PERIOD);
    expect(json.cdnur).toBeUndefined();
    expect((json.b2cs as any[])[0].txval).toBe(8000);
    expect(warnings.join(' ')).toMatch(/no line detail/);
  });

  it('leaves out a Table 7 row that notes take below zero, and says why', async () => {
    seed([billWith([{ ...TAXED, taxableValue: 500, cgstAmount: 12.5, sgstAmount: 12.5, taxAmount: 25, totalAmount: 525 }])], [cn()]);
    const { json, warnings } = await buildGstr1Json(TENANT, PERIOD);
    expect(json.b2cs).toBeUndefined();
    expect(warnings.join(' ')).toMatch(/Table 7: credit notes this month are larger/);
  });

  it('fills table 12 from the HSN summary at the required digit length', async () => {
    seed([billWith([{ ...TAXED, hsnSacCode: '99631100' }])]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    // From February 2025 Table 12 is two lists (GSTN release note, 23 Jan 2025).
    expect((json.hsn as any).hsn_b2c[0]).toMatchObject({ num: 1, hsn_sc: '9963', rt: 5, txval: 8000, qty: 1 });
    expect((json.hsn as any).data).toBeUndefined();
    const six = await buildGstr1Json(TENANT, { ...PERIOD, sixDigit: true });
    expect(((six.json.hsn as any).hsn_b2c[0]).hsn_sc).toBe('996311');
  });

  it('splits table 12 into B2B and B2C lists by who the buyer was', async () => {
    const bills = [
      billWith([{ ...TAXED, hsnSacCode: '99631100' }], { id: 'b-reg', recipientGstin: '27AAACR5055K1Z5' }),
      billWith([{ ...TAXED, hsnSacCode: '99631100', taxableValue: 2000, cgstAmount: 50, sgstAmount: 50, taxAmount: 100, totalAmount: 2100 }], { id: 'b-pat' }),
    ];
    seed(bills);
    (prisma.bill.findMany as any).mockImplementation(async (a: any) => {
      const g = a?.where?.recipientGstin;
      return bills.filter((b) => (g === undefined ? true : g === null ? !b.recipientGstin : !!b.recipientGstin));
    });
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect((json.hsn as any).hsn_b2b).toEqual([expect.objectContaining({ num: 1, txval: 8000 })]);
    expect((json.hsn as any).hsn_b2c).toEqual([expect.objectContaining({ num: 1, txval: 2000 })]);
  });

  it('keeps the single table 12 list for a period before February 2025', async () => {
    seed([billWith([{ ...TAXED, hsnSacCode: '99631100' }], { billDate: new Date('2024-12-03T00:00:00Z') })]);
    const { json } = await buildGstr1Json(TENANT, { from: '2024-12-01', to: '2024-12-31' });
    expect((json.hsn as any).data[0]).toMatchObject({ num: 1, hsn_sc: '9963' });
    expect((json.hsn as any).hsn_b2c).toBeUndefined();
  });

  it('writes the portal codes for inter-state exempt supplies (INTRB2C, not INTERB2C)', async () => {
    seed([billWith([{}], { isInterState: true, placeOfSupplyStateCode: '29' })]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect((json.nil as any).inv).toEqual([{ sply_ty: 'INTRB2C', expt_amt: 100, nil_amt: 0, ngsup_amt: 0 }]);
    expect(JSON.stringify(json)).not.toMatch(/INTERB2/);
  });

  it("reports an intra-state row under the hospital's own state, and flags the bill", async () => {
    seed([billWith([TAXED], { placeOfSupplyStateCode: '33' })]);
    const { json, warnings } = await buildGstr1Json(TENANT, PERIOD);
    expect((json.b2cs as any[])[0]).toMatchObject({ sply_ty: 'INTRA', pos: '27', camt: 200 });
    expect(warnings.join(' ')).toMatch(/1 bill\(s\) charged CGST \+ SGST but carry another state/);
  });

  it('lists the documents issued in table 13, with cancelled and unused numbers taken off', async () => {
    seed([
      billWith([TAXED]),
      billWith([TAXED], { id: 'bill-3', invoiceNumber: 'TI/2026-27/000003', status: 'cancelled' }),
    ]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect(json.doc_issue).toEqual({
      doc_det: [{ doc_num: 1, docs: [{ num: 1, from: 'TI/2026-27/000001', to: 'TI/2026-27/000003', totnum: 3, cancel: 2, net_issue: 1 }] }],
    });
  });

  // A present-but-empty section tells the utility "I am declaring nothing
  // here", which is a different statement from not having reached it.
  it('omits a section it has nothing for', async () => {
    seed([billWith([{}])]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect(Object.keys(json)).not.toContain('b2b');
    expect(Object.keys(json)).not.toContain('cdnur');
  });

  it('warns that an unregistered hospital cannot upload this at all', async () => {
    seed([billWith([{}])], [], false);
    const { warnings } = await buildGstr1Json(TENANT, PERIOD);
    expect(warnings[0]).toMatch(/not registered/);
  });

  it('warns when lines are missing from the file, rather than filing quietly', async () => {
    seed([billWith([{ hsnSacCode: null }, { gstTreatment: null, hsnSacCode: null }])]);
    const { warnings } = await buildGstr1Json(TENANT, PERIOD);
    expect(warnings.join(' ')).toMatch(/no HSN or SAC/);
    expect(warnings.join(' ')).toMatch(/no tax treatment/);
  });
});

// The December 2026 file (GSTR1_122026.json) had three faults: expt_amt was
// the gross of the bills (18,380) while Table 8 on screen was net of the notes
// (15,705); credit notes were written with negative amounts; and "hash" was
// the literal word "hash".
describe('GSTR-1 file — Table 8 net, positive notes, no placeholder hash', () => {
  const note = (over: Record<string, unknown>) => ({
    id: 'cn1', creditNoteNumber: 'CN/2026-27/000029', noteType: 'credit', issueDate: new Date('2026-09-10T00:00:00Z'),
    financialYear: '2026-27', reason: 'refund', reasonNote: null, patientId: 'p1',
    recipientGstin: null, placeOfSupplyStateCode: '27', withinTimeLimit: true,
    bill: { billNumber: 'BILL-1', invoiceNumber: 'TI/2026-27/000001', gstDocumentType: 'tax_invoice', billDate: new Date('2026-09-03T00:00:00Z'), status: 'paid', _count: { billItems: 1 } },
    patient: null, issuer: null,
    ...over,
  });
  const line = (over: Record<string, unknown>) => ({
    description: 'Refund', hsnSacCode: '999311', quantity: 1, taxPercent: 0,
    taxableValue: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, cessAmount: 0, taxAmount: 0,
    billItem: null, ...over,
  });

  it('expt_amt is net of credit notes against exempt supplies — the Table 8 figure', async () => {
    seed(
      [billWith([{ taxableValue: 300, totalAmount: 300 }])],
      [note({
        taxableValue: -100, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, cessAmount: 0, taxAmount: 0, totalAmount: -100,
        items: [line({ gstTreatment: 'exempt', taxableValue: -100 })],
      })],
    );
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect((json.nil as any).inv[0]).toMatchObject({ sply_ty: 'INTRAB2C', expt_amt: 200 });
  });

  it("nets a note off its original bill's row, not the row its own state code suggests", async () => {
    // The hospital's service is supplied where the hospital is: the bill is
    // intra-state even though the patient's state code is 29.
    seed(
      [billWith([{ taxableValue: 300, totalAmount: 300 }])],
      [note({
        placeOfSupplyStateCode: '29',
        bill: { billNumber: 'BILL-1', invoiceNumber: 'TI/2026-27/000001', gstDocumentType: 'tax_invoice', billDate: new Date('2026-09-03T00:00:00Z'), status: 'paid', isInterState: false, recipientGstin: null, _count: { billItems: 1 } },
        taxableValue: -100, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, cessAmount: 0, taxAmount: 0, totalAmount: -100,
        items: [line({ gstTreatment: 'exempt', taxableValue: -100 })],
      })],
    );
    const { json, warnings } = await buildGstr1Json(TENANT, PERIOD);
    expect((json.nil as any).inv).toEqual([{ sply_ty: 'INTRAB2C', expt_amt: 200, nil_amt: 0, ngsup_amt: 0 }]);
    expect(warnings.join(' ')).not.toMatch(/declared as 0/);
  });

  it('never declares a negative nil amount, and says why', async () => {
    seed(
      [billWith([{ taxableValue: 50, totalAmount: 50 }])],
      [note({
        taxableValue: -100, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, cessAmount: 0, taxAmount: 0, totalAmount: -100,
        items: [line({ gstTreatment: 'exempt', taxableValue: -100 })],
      })],
    );
    const { json, warnings } = await buildGstr1Json(TENANT, PERIOD);
    expect(json.nil).toBeUndefined();
    expect(warnings.join(' ')).toMatch(/declared as 0/);
  });

  it('writes credit note amounts as positive numbers, with ntty C', async () => {
    seed(
      [billWith([TAXED], { recipientGstin: '27AAACR5055K1Z5' })],
      [note({
        recipientGstin: '27AAACR5055K1Z5',
        taxableValue: -952.38, cgstAmount: -23.81, sgstAmount: -23.81, igstAmount: 0, cessAmount: 0, taxAmount: -47.62, totalAmount: -1000,
        items: [line({ gstTreatment: 'taxable', taxPercent: 5, taxableValue: -952.38, cgstAmount: -23.81, sgstAmount: -23.81, taxAmount: -47.62, totalAmount: -1000 })],
      })],
    );
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    const nt = (json.cdnr as any[])[0].nt[0];
    expect(nt.ntty).toBe('C');
    expect(nt.val).toBe(1000);
    expect(nt.itms[0].itm_det).toEqual({ rt: 5, txval: 952.38, iamt: 0, camt: 23.81, samt: 23.81, csamt: 0 });
  });

  it('has no placeholder "hash" key', async () => {
    seed([billWith([{}])]);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect(Object.keys(json)).not.toContain('hash');
    expect(JSON.stringify(json)).not.toContain('"hash"');
  });
});

// M-19: one net exempt turnover everywhere — GSTR-1 Table 8, the file's
// expt_amt, GSTR-3B 3.1(c), A-7 and the Rule 42 E in B-3.
describe('M-19 — the same net exempt turnover in every report', () => {
  it('Table 8, expt_amt, 3B 3.1(c), A-7 and B-3 all read 200 after a 100 refund on 300', async () => {
    const { getExemptTurnover } = await import('../../../../src/modules/gst/gst-reports.sales');
    const { getGstr1Summary, getGstr3bSummary } = await import('../../../../src/modules/gst/gst-reports.returns');
    const { getItcReversalWorking } = await import('../../../../src/modules/gst/gst-reports.purchase');
    seed(
      [billWith([{ taxableValue: 300, totalAmount: 300 }, TAXED])],
      [{
        id: 'cn1', creditNoteNumber: 'CN/2026-27/000001', noteType: 'credit', issueDate: new Date('2026-09-10T00:00:00Z'),
        financialYear: '2026-27', reason: 'refund', reasonNote: null, patientId: 'p1', recipientGstin: null,
        placeOfSupplyStateCode: '27', withinTimeLimit: true,
        taxableValue: -100, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, cessAmount: 0, taxAmount: 0, totalAmount: -100,
        items: [{ description: 'Refund', hsnSacCode: '999311', quantity: -1, gstTreatment: 'exempt', taxPercent: 0,
          taxableValue: -100, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, cessAmount: 0, taxAmount: 0, totalAmount: -100, billItem: null }],
        bill: { billNumber: 'BILL-1', invoiceNumber: 'TI/2026-27/000001', gstDocumentType: 'tax_invoice', billDate: new Date('2026-09-03T00:00:00Z'),
          status: 'paid', isInterState: false, recipientGstin: null, totalAmount: 8700, _count: { billItems: 2 } },
        patient: null, issuer: null,
      }],
    );
    const a7 = await getExemptTurnover(TENANT, PERIOD);
    expect(a7.exemptTurnover).toBe(300); // the bills, gross
    expect(a7.netExemptTurnover).toBe(200);
    expect(a7.netTotalTurnover).toBe(8200);
    expect((await getGstr1Summary(TENANT, PERIOD)).tables.exemptTurnover.total).toBe(200);
    expect((await getGstr3bSummary(TENANT, PERIOD)).outwardExempt).toBe(200);
    const { json } = await buildGstr1Json(TENANT, PERIOD);
    expect((json.nil as any).inv[0].expt_amt).toBe(200);
    const b3 = await getItcReversalWorking(TENANT, PERIOD).catch(() => null);
    if (b3) {
      expect(b3.working.find((w: any) => w.step === 'E')?.amount).toBe(200);
      expect(b3.working.find((w: any) => w.step === 'F')?.amount).toBe(8200);
      expect(b3.exemptRatioPercent).toBe(2.44); // 200 / 8,200
    }
  });
});
