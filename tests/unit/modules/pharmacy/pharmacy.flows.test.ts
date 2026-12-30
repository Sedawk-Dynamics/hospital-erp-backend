import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';

import {
  createPharmacySale,
  createReturn,
  processReturn,
  getWardLedger,
  getPurchaseReport,
  getReturnById,
  createFormularyItem,
} from '../../../../src/modules/pharmacy/pharmacy.service';

const TENANT_ID = 'tenant-1';
const USER_ID = 'user-1';
const ADMIN_ROLES = ['pharmacy_admin'];
const FUTURE = new Date('2030-12-31');

function model() {
  return {
    create: vi.fn(), createMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    upsert: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(),
    findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), aggregate: vi.fn(), count: vi.fn(),
  };
}
function txWith(overrides: Record<string, any> = {}) {
  const tx: any = {
    drugBatch: model(), drugFormulary: model(), drugReturn: model(), prescriptionItem: model(),
    wardStock: model(), wardStockLedger: model(), bill: model(), billItem: model(),
    payment: model(), refund: model(), admission: model(), patient: model(),
    dispensingRecord: model(), prescription: model(),
    // A reversal now issues a credit note inside the same transaction, and the
    // numbering reads the tenant's own series. Without these the note fails
    // silently — `issueCreditNoteBestEffort` swallows its errors by design, so
    // a missing model here would look like "no note was raised".
    creditNote: model(), creditNoteItem: model(),
    gstDocumentSeries: model(), tenant: model(),
    receipt: model(),
    ...overrides,
  };
  (prisma.$transaction as any).mockImplementation((fn: any) => fn(tx));
  return tx;
}

describe('Pharmacy — flow coverage (sale / returns / merge / reports)', () => {
  beforeEach(() => vi.clearAllMocks());

  // ── G7 split payment + G2 bill discount (createPharmacySale) ──
  describe('createPharmacySale (G7 / G2)', () => {
    function mockSaleBatch(tx: any, stock = 100) {
      tx.drugBatch.findFirst.mockResolvedValue({
        id: 'b1', batchNumber: 'BN1', quantityInStock: stock, isRecalled: false, expiryDate: FUTURE,
        drug: { drugName: 'Amox', price: 100, packSize: 1, looseUnitLabel: 'Tablet', dosageForm: 'tablet', taxPercent: 12 },
      });
      tx.bill.count.mockResolvedValue(0);
      tx.bill.create.mockResolvedValue({ id: 'bill-1' });
      tx.dispensingRecord.create.mockResolvedValue({ id: 'dr1' });
      tx.drugBatch.update.mockResolvedValue({});
      tx.billItem.create.mockResolvedValue({});
      tx.payment.create.mockResolvedValue({});
      // createPharmacySale returns getPharmacySale(...) — stub the re-fetch.
      (prisma.bill.findFirst as any).mockResolvedValue({ id: 'bill-1', billItems: [], payments: [], patient: {} });
      (prisma.tenant.findUnique as any).mockResolvedValue({ name: 'Hospital' });
    }

    it('records each tender of a split payment and settles in full', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      const tx = txWith();
      mockSaleBatch(tx);

      await createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1',
        items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack' }],
        payments: [{ method: 'cash', amount: 60 }, { method: 'upi', amount: 40 }],
      } as any);

      expect(tx.payment.create).toHaveBeenCalledTimes(2);
      const bill = tx.bill.create.mock.calls[0][0].data;
      expect(bill.totalAmount).toBe(100);
      expect(bill.amountPaid).toBe(100);
      expect(bill.balanceDue).toBe(0);
      expect(bill.status).toBe('paid');
    });

    it('trims change off the last tender (excess cash is not a credit)', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      const tx = txWith();
      mockSaleBatch(tx);

      await createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1',
        items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack' }],
        payments: [{ method: 'cash', amount: 100 }, { method: 'upi', amount: 40 }], // 140 for a 100 bill
      } as any);

      // upi tender fully trimmed → only the cash row survives, summing to 100.
      expect(tx.payment.create).toHaveBeenCalledTimes(1);
      expect(tx.payment.create.mock.calls[0][0].data.amount).toBe(100);
      expect(tx.bill.create.mock.calls[0][0].data.amountPaid).toBe(100);
    });

    it('applies a bill-level discount and reduces the total', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      const tx = txWith();
      mockSaleBatch(tx);

      await createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1',
        items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack' }],
        billDiscountPercent: 10,
      } as any);

      const bill = tx.bill.create.mock.calls[0][0].data;
      expect(bill.totalAmount).toBe(90);     // 100 − 10%
      expect(bill.discountAmount).toBe(10);
      expect(bill.amountPaid).toBe(90);      // default pay-in-full of the discounted total
    });

    it('rejects a sale that exceeds available stock', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      const tx = txWith();
      mockSaleBatch(tx, 0);
      await expect(createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1', items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack' }],
      } as any)).rejects.toThrow('Insufficient stock');
    });

    // G2 bullet 1: line-item AND bill-level discounts must combine without conflict.
    it('applies a per-item discount AND a bill discount together (no conflict)', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      const tx = txWith();
      mockSaleBatch(tx);

      await createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1',
        items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack', discountPercent: 10 }],
        billDiscountPercent: 10,
      } as any);

      const bill = tx.bill.create.mock.calls[0][0].data;
      // 100 − 10% item = 90, then − 10% bill = 81; total discount = 10 + 9 = 19.
      expect(bill.totalAmount).toBe(81);
      expect(bill.discountAmount).toBe(19);
      expect(bill.amountPaid).toBe(81);
    });

    // G7: Advance Deduction tender (IP only) — settle against the prepaid advance.
    it('settles the bill by deducting from the IP patient advance', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      // getPatientCreditStatus → admission with ₹1000 deposit, no open bills.
      (prisma.admission.findFirst as any).mockResolvedValue({ id: 'adm1', billingCategory: 'package', depositAmount: 1000 });
      (prisma.bill.aggregate as any).mockResolvedValue({ _sum: { totalAmount: 0, balanceDue: 0 } });
      const tx = txWith();
      mockSaleBatch(tx);
      tx.admission.findUnique.mockResolvedValue({ depositAmount: 1000 });

      await createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1',
        items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack' }],
        payments: [{ method: 'advance', amount: 100 }],
      } as any);

      // Advance consumed from the admission deposit.
      expect(tx.admission.update).toHaveBeenCalledTimes(1);
      expect(tx.admission.update.mock.calls[0][0].data.depositAmount).toEqual({ decrement: 100 });
      // Recorded as an 'advance' payment; bill fully settled.
      expect(tx.payment.create.mock.calls[0][0].data.paymentMethod).toBe('advance');
      const bill = tx.bill.create.mock.calls[0][0].data;
      expect(bill.amountPaid).toBe(100);
      expect(bill.status).toBe('paid');
    });

    // Gap 283: the advance used is linked to the deposit receipts it draws on,
    // oldest first, so the advances register shows it as adjusted.
    it('links the advance used to the deposit receipts it draws on', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      (prisma.admission.findFirst as any).mockResolvedValue({ id: 'adm1', billingCategory: 'package', depositAmount: 1000 });
      (prisma.bill.aggregate as any).mockResolvedValue({ _sum: { totalAmount: 0, balanceDue: 0 } });
      const tx = txWith();
      mockSaleBatch(tx);
      tx.admission.findUnique.mockResolvedValue({ depositAmount: 1000 });
      tx.payment.findMany
        .mockResolvedValueOnce([{ id: 'rc1', amount: 60 }, { id: 'rc2', amount: 500 }])
        .mockResolvedValueOnce([{ sourceAdvancePaymentId: 'rc1', amount: 20 }]);

      await createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1',
        items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack' }],
        payments: [{ method: 'advance', amount: 100 }],
      } as any);

      const rows = tx.payment.create.mock.calls.map((c: any[]) => c[0].data);
      expect(rows.map((r: any) => [r.sourceAdvancePaymentId, r.amount])).toEqual([['rc1', 40], ['rc2', 60]]);
      expect(rows.every((r: any) => r.paymentMethod === 'advance')).toBe(true);
    });

    it('rejects advance deduction when the patient has no IP admission', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      (prisma.admission.findFirst as any).mockResolvedValue(null);
      (prisma.bill.aggregate as any).mockResolvedValue({ _sum: {} });
      await expect(createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1',
        items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack' }],
        payments: [{ method: 'advance', amount: 100 }],
      } as any)).rejects.toThrow(/IP admission/i);
    });

    it('rejects an advance tender that exceeds the available balance', async () => {
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      (prisma.admission.findFirst as any).mockResolvedValue({ id: 'adm1', billingCategory: 'cash', depositAmount: 50 });
      (prisma.bill.aggregate as any).mockResolvedValue({ _sum: { totalAmount: 0, balanceDue: 0 } });
      await expect(createPharmacySale(TENANT_ID, USER_ID, {
        patientId: 'p1',
        items: [{ drugBatchId: 'b1', quantity: 1, unitPrice: 100, saleUnit: 'pack' }],
        payments: [{ method: 'advance', amount: 100 }],
      } as any)).rejects.toThrow(/Insufficient advance/i);
    });
  });

  // ── G5 vendor return (credit note) ────────────────────────
  describe('createReturn — vendor_return (G5)', () => {
    it('auto-computes the credit value from purchase price × qty and applies immediately', async () => {
      (prisma.supplier.findFirst as any).mockResolvedValue({ id: 's1', tenantId: TENANT_ID });
      (prisma.drugBatch.findFirst as any).mockResolvedValue({ id: 'b1', tenantId: TENANT_ID, purchasePrice: 30, quantityInStock: 100, batchNumber: 'BN1' });
      (prisma.drugReturn.create as any).mockImplementation((args: any) => Promise.resolve({ id: 'r1', ...args.data, drugBatch: { batchNumber: 'BN1', drug: { drugName: 'Amox' } } }));
      // Returns now apply immediately — createReturn finalizes via processReturn.
      (prisma.drugReturn.findFirst as any).mockResolvedValue({ id: 'r1', tenantId: TENANT_ID, status: 'pending', returnType: 'vendor_return', drugBatchId: 'b1', quantity: 5, refundAmount: null });
      const tx = txWith();
      tx.drugBatch.findUnique.mockResolvedValue({ quantityInStock: 100 });
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'r1', status: 'processed' });

      await createReturn(TENANT_ID, USER_ID, ADMIN_ROLES, {
        returnType: 'vendor_return', drugBatchId: 'b1', supplierId: 's1', quantity: 5, reason: 'expired', creditNoteNumber: 'CN-9',
      } as any);

      const created = (prisma.drugReturn.create as any).mock.calls[0][0].data;
      expect(created.creditNoteNumber).toBe('CN-9');
      expect(created.creditAmount).toBe(150); // 30 × 5
      // vendor return decrements stock on the immediate apply
      expect(tx.drugBatch.update).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { quantityInStock: { decrement: 5 } } });
    });

    it('requires a supplier for a vendor return', async () => {
      (prisma.drugBatch.findFirst as any).mockResolvedValue({ id: 'b1', tenantId: TENANT_ID, quantityInStock: 100 });
      await expect(createReturn(TENANT_ID, USER_ID, ADMIN_ROLES, {
        returnType: 'vendor_return', drugBatchId: 'b1', quantity: 5,
      } as any)).rejects.toThrow(/supplier this stock is going back to/i);
    });

    // processReturn floors the stock decrement at what the batch holds, so an
    // over-sized return used to be accepted, move only what was there, and still
    // raise a credit note for the full amount — money back for units that never
    // left the shelf.
    it('refuses to return more units than the batch holds', async () => {
      (prisma.supplier.findFirst as any).mockResolvedValue({ id: 's1', tenantId: TENANT_ID });
      (prisma.drugBatch.findFirst as any).mockResolvedValue({
        id: 'b1', tenantId: TENANT_ID, purchasePrice: 30, quantityInStock: 4, batchNumber: 'BN1',
      });

      await expect(createReturn(TENANT_ID, USER_ID, ADMIN_ROLES, {
        returnType: 'vendor_return', drugBatchId: 'b1', supplierId: 's1', quantity: 5,
      } as any)).rejects.toThrow('only has 4 units in stock');
      expect(prisma.drugReturn.create).not.toHaveBeenCalled();
    });

    it('allows returning the batch down to exactly zero', async () => {
      (prisma.supplier.findFirst as any).mockResolvedValue({ id: 's1', tenantId: TENANT_ID });
      (prisma.drugBatch.findFirst as any).mockResolvedValue({
        id: 'b1', tenantId: TENANT_ID, purchasePrice: 30, quantityInStock: 5, batchNumber: 'BN1',
      });
      (prisma.drugReturn.create as any).mockImplementation((args: any) => Promise.resolve({ id: 'r1', ...args.data, drugBatch: { batchNumber: 'BN1', drug: { drugName: 'Amox' } } }));
      (prisma.drugReturn.findFirst as any).mockResolvedValue({ id: 'r1', tenantId: TENANT_ID, status: 'pending', returnType: 'vendor_return', drugBatchId: 'b1', quantity: 5, refundAmount: null });
      const tx = txWith();
      tx.drugBatch.findUnique.mockResolvedValue({ quantityInStock: 5 });
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'r1', status: 'processed' });

      await createReturn(TENANT_ID, USER_ID, ADMIN_ROLES, {
        returnType: 'vendor_return', drugBatchId: 'b1', supplierId: 's1', quantity: 5,
      } as any);

      expect(tx.drugBatch.update).toHaveBeenCalledWith({
        where: { id: 'b1' }, data: { quantityInStock: { decrement: 5 } },
      });
    });
  });

  // ── Counter return: optional price/refund recorded on the return ──
  describe('createReturn — counter_return optional refund', () => {
    it('records the optional refund amount on a walk-in counter return', async () => {
      (prisma.drugFormulary.findFirst as any).mockResolvedValue({ id: 'd1', tenantId: TENANT_ID, drugName: 'Amox' });
      (prisma.drugReturn.create as any).mockImplementation((args: any) => Promise.resolve({ id: 'cr1', ...args.data }));
      (prisma.drugReturn.findFirst as any).mockResolvedValue({
        id: 'cr1', tenantId: TENANT_ID, status: 'pending', returnType: 'counter_return', drugId: 'd1', drugBatchId: null, batchNumber: null, quantity: 2,
      });
      const tx = txWith();
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'cr1', status: 'processed', refundAmount: 25 });

      await createReturn(TENANT_ID, USER_ID, ADMIN_ROLES, {
        returnType: 'counter_return', drugId: 'd1', quantity: 2, refundAmount: 25,
      } as any);

      expect((prisma.drugReturn.create as any).mock.calls[0][0].data.refundAmount).toBe(25);
    });
  });

  // ── §4.4: a line marked non-returnable on the bill blocks a patient return ──
  describe('createReturn — non-returnable guard', () => {
    it('refuses to return a dispensing line flagged non-returnable', async () => {
      (prisma.dispensingRecord.findFirst as any).mockResolvedValue({
        id: 'dr-nr', tenantId: TENANT_ID, drugBatchId: 'b1', patientId: 'p1',
        billId: 'bill-1', saleUnit: 'pack', quantityDispensed: 10, nonReturnable: true,
      });
      await expect(createReturn(TENANT_ID, USER_ID, ADMIN_ROLES, {
        returnType: 'patient_return', dispensingRecordId: 'dr-nr', quantity: 5,
      } as any)).rejects.toThrow(/non-returnable/i);
    });
  });

  // ── Patient return: staff-entered "money given" overrides billed price ──
  describe('createReturn — refund amount override (money given)', () => {
    it('uses the entered refund amount instead of the billed price', async () => {
      // Original sale: 10 units @ ₹20 (so billed price for 3 = ₹60), but staff
      // hands back ₹40.
      (prisma.dispensingRecord.findFirst as any).mockResolvedValue({
        id: 'dr1', drugBatchId: 'b1', patientId: 'p1', billId: 'bill-1', saleUnit: 'pack',
        quantityDispensed: 10, unitPrice: 20, discountPercent: 0,
      });
      (prisma.drugReturn.aggregate as any).mockResolvedValue({ _sum: { quantity: 0 } });
      (prisma.drugBatch.findFirst as any).mockResolvedValue({ id: 'b1', tenantId: TENANT_ID });
      (prisma.patient.findFirst as any).mockResolvedValue({ id: 'p1' });
      (prisma.drugReturn.create as any).mockImplementation((args: any) => Promise.resolve({ id: 'r1', ...args.data }));
      // immediate apply
      (prisma.drugReturn.findFirst as any).mockResolvedValue({
        id: 'r1', tenantId: TENANT_ID, status: 'pending', returnType: 'patient_return',
        drugBatchId: 'b1', quantity: 3, billId: 'bill-1', patientId: 'p1', refundAmount: 40,
      });
      const tx = txWith();
      tx.payment.findFirst.mockResolvedValue({ id: 'pay1', bill: { id: 'bill-1', amountPaid: 200, totalAmount: 200, status: 'paid' } });
      tx.admission.findFirst.mockResolvedValue(null);
      tx.refund.create.mockResolvedValue({ id: 'rf1' });
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'r1', status: 'processed' });

      await createReturn(TENANT_ID, USER_ID, ADMIN_ROLES, {
        returnType: 'patient_return', dispensingRecordId: 'dr1', quantity: 3, refundAmount: 40,
      } as any);

      // the DrugReturn is created with the entered amount, not the ₹60 billed price
      expect((prisma.drugReturn.create as any).mock.calls[0][0].data.refundAmount).toBe(40);
      // and a refund of that amount is booked against the bill (shows on the bill)
      expect(tx.refund.create.mock.calls[0][0].data.amount).toBe(40);
      expect(tx.bill.update).toHaveBeenCalled();
    });
  });

  // ── G5 / G14 processReturn (stock direction + refund routing) ──
  describe('processReturn — stock + refund routing', () => {
    it('decrements stock for a vendor return (stock leaves the shelf)', async () => {
      (prisma.drugReturn.findFirst as any).mockResolvedValue({
        id: 'r1', tenantId: TENANT_ID, status: 'pending', returnType: 'vendor_return', drugBatchId: 'b1', quantity: 5, refundAmount: null,
      });
      const tx = txWith();
      tx.drugBatch.findUnique.mockResolvedValue({ quantityInStock: 100 });
      tx.drugReturn.update.mockResolvedValue({});
      tx.drugBatch.update.mockResolvedValue({});
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'r1', status: 'processed' });

      const r = await processReturn(TENANT_ID, 'r1', USER_ID, { status: 'processed' });
      expect(r!.status).toBe('processed');
      expect(tx.drugBatch.update).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { quantityInStock: { decrement: 5 } } });
    });

    it('refunds cash for a patient return with no admission (G14)', async () => {
      (prisma.drugReturn.findFirst as any).mockResolvedValue({
        id: 'r1', tenantId: TENANT_ID, status: 'pending', returnType: 'patient_return', drugBatchId: 'b1', quantity: 5,
        billId: 'bill-1', patientId: 'p1', refundAmount: 50,
      });
      const tx = txWith();
      tx.drugReturn.update.mockResolvedValue({});
      tx.drugBatch.update.mockResolvedValue({});
      tx.payment.findFirst.mockResolvedValue({ id: 'pay1', bill: { id: 'bill-1', amountPaid: 100, totalAmount: 100, status: 'paid' } });
      tx.admission.findFirst.mockResolvedValue(null); // no admission → cash
      tx.refund.create.mockResolvedValue({ id: 'rf1' });
      tx.bill.update.mockResolvedValue({});
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'r1', status: 'processed', patientId: 'p1', refundId: 'rf1', patient: null });

      await processReturn(TENANT_ID, 'r1', USER_ID, { status: 'processed' });
      expect(tx.refund.create).toHaveBeenCalled();
      expect(tx.admission.update).not.toHaveBeenCalled(); // cash path never touches the advance
    });

    // Section 4.9 row 1 and acceptance scenario 16: a return reverses the
    // money AND the tax, "at the rate on the original invoice". Only a full
    // void ever raised a credit note, so the everyday counter return left the
    // tax declared on medicine the hospital had taken back.
    it('raises a credit note for the returned SHARE of the line', async () => {
      (prisma.drugReturn.findFirst as any).mockResolvedValue({
        id: 'r1', tenantId: TENANT_ID, status: 'pending', returnType: 'patient_return',
        drugBatchId: 'b1', quantity: 3, billId: 'bill-1', patientId: 'p1',
        refundAmount: 30, dispensingRecordId: 'disp-1', reason: 'wrong strength',
      });
      const tx = txWith();
      tx.drugReturn.update.mockResolvedValue({});
      tx.drugBatch.update.mockResolvedValue({});
      tx.payment.findFirst.mockResolvedValue({ id: 'pay1', bill: { id: 'bill-1', amountPaid: 100, totalAmount: 100, status: 'paid' } });
      tx.admission.findFirst.mockResolvedValue(null);
      tx.refund.create.mockResolvedValue({ id: 'rf1' });
      tx.bill.update.mockResolvedValue({});
      // The line the dispense was billed on: ten dispensed, three coming back.
      tx.billItem.findFirst.mockResolvedValue({ id: 'item-1', quantity: 10 });
      // What the note builder itself reads: the bill it credits, and the series
      // it takes its number from.
      tx.bill.findFirst.mockResolvedValue({
        id: 'bill-1', patientId: 'p1', billDate: new Date('2026-09-01T00:00:00Z'),
        supplierGstin: '27AAPFU0939F1ZV', recipientGstin: null, placeOfSupplyStateCode: '27',
      });
      tx.tenant.findUnique.mockResolvedValue({ hospitalCode: 'GC' });
      tx.gstDocumentSeries.upsert.mockResolvedValue({ prefix: 'GC/CN', lastNumber: 1 });
      tx.creditNote.create.mockResolvedValue({ id: 'cn1', creditNoteNumber: 'GC/CN/2026-27/000001', totalAmount: -30 });
      tx.billItem.findMany.mockResolvedValue([
        {
          id: 'item-1', description: 'Amox 500', hsnSacCode: '3004', quantity: 10,
          taxPercent: 5, taxableValue: 95.24, cgstAmount: 2.38, sgstAmount: 2.38,
          igstAmount: 0, cessAmount: 0, taxAmount: 4.76, totalAmount: 100,
          gstTreatment: 'taxable', unitPrice: 10, discountAmount: 0,
        },
      ]);
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'r1', status: 'processed', patient: null });

      await processReturn(TENANT_ID, 'r1', USER_ID, { status: 'processed' });

      // Keyed to the ONE line the dispense was billed on, not the whole bill.
      expect(tx.billItem.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            billId: 'bill-1',
            referenceType: 'dispensing_record',
            referenceId: 'disp-1',
          }),
        }),
      );
      // And it went on to build the note from that line.
      expect(tx.creditNote.create).toHaveBeenCalled();
    });

    it('does not credit a return that has no bill line behind it', async () => {
      (prisma.drugReturn.findFirst as any).mockResolvedValue({
        id: 'r1', tenantId: TENANT_ID, status: 'pending', returnType: 'patient_return',
        drugBatchId: 'b1', quantity: 3, billId: 'bill-1', patientId: 'p1',
        refundAmount: 30, dispensingRecordId: 'disp-1', reason: null,
      });
      const tx = txWith();
      tx.drugReturn.update.mockResolvedValue({});
      tx.drugBatch.update.mockResolvedValue({});
      tx.payment.findFirst.mockResolvedValue({ id: 'pay1', bill: { id: 'bill-1', amountPaid: 100, totalAmount: 100, status: 'paid' } });
      tx.admission.findFirst.mockResolvedValue(null);
      tx.refund.create.mockResolvedValue({ id: 'rf1' });
      tx.bill.update.mockResolvedValue({});
      // No line to key on — an IP pull, or a dispense billed before the
      // reference was recorded.
      tx.billItem.findFirst.mockResolvedValue(null);
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'r1', status: 'processed', patient: null });

      await processReturn(TENANT_ID, 'r1', USER_ID, { status: 'processed' });

      // The money still went back; crediting the WHOLE bill instead would
      // reverse tax on lines the patient kept.
      expect(tx.refund.create).toHaveBeenCalled();
      expect(tx.creditNote.create).not.toHaveBeenCalled();
    });

    it('credits advance for a package patient return (G14)', async () => {
      (prisma.drugReturn.findFirst as any).mockResolvedValue({
        id: 'r1', tenantId: TENANT_ID, status: 'pending', returnType: 'patient_return', drugBatchId: 'b1', quantity: 5,
        billId: 'bill-1', patientId: 'p1', refundAmount: 50,
      });
      const tx = txWith();
      tx.drugReturn.update.mockResolvedValue({});
      tx.drugBatch.update.mockResolvedValue({});
      tx.payment.findFirst.mockResolvedValue({ id: 'pay1', bill: { id: 'bill-1', amountPaid: 100, totalAmount: 100, status: 'paid' } });
      tx.admission.findFirst.mockResolvedValue({ id: 'adm1', billingCategory: 'package', depositAmount: 1000 });
      tx.refund.create.mockResolvedValue({ id: 'rf1' });
      tx.bill.update.mockResolvedValue({});
      tx.admission.update.mockResolvedValue({});
      tx.bill.findFirst.mockResolvedValue({ id: 'adv-bill', billNumber: 'ADV-p1' });
      tx.payment.create.mockResolvedValue({ id: 'held-1' });
      tx.drugReturn.findUnique.mockResolvedValue({ id: 'r1', status: 'processed', patientId: 'p1', refundId: 'rf1', patient: null });

      await processReturn(TENANT_ID, 'r1', USER_ID, { status: 'processed' });
      expect(tx.admission.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'adm1' } }));      // Gap 283: the credit is advance the hospital now holds — it gets a
      // receipt on the stay, and is not counted as cash collected.
      const held = tx.payment.create.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.paymentType === 'advance');
      expect(held).toMatchObject({ amount: 50, paymentMethod: 'advance', transactionId: 'IPDEPRCPT:adm1' });
      expect(tx.receipt.create).toHaveBeenCalled();
    });
  });

  // Emergency merge moved to modules/emergency (see emergency.service).

  // ── G13 ward ledger ───────────────────────────────────────
  describe('getWardLedger (G13)', () => {
    it('joins ledger rows with drug + patient detail', async () => {
      (prisma.wardStockLedger.findMany as any).mockResolvedValue([
        { id: 'l1', drugBatchId: 'b1', patientId: 'p1', movementType: 'dispensed', quantity: 2, createdAt: new Date(), reason: null },
      ]);
      (prisma.drugBatch.findMany as any).mockResolvedValue([{ id: 'b1', batchNumber: 'BN1', drug: { drugName: 'Amox' } }]);
      (prisma.patient.findMany as any).mockResolvedValue([{ id: 'p1', mrn: 'M1', firstName: 'A', lastName: 'B' }]);

      const r = await getWardLedger(TENANT_ID, { wardId: 'ward-1' });
      expect(r.items[0]).toMatchObject({ movementType: 'dispensed', drugName: 'Amox', quantity: 2, patientMrn: 'M1' });
    });
  });

  // ── G15 purchase report (with invoice trace) ──────────────
  describe('getPurchaseReport (G15)', () => {
    it('lists received batches with invoice number and totals', async () => {
      (prisma.drugBatch.findMany as any).mockResolvedValue([
        { id: 'b1', batchNumber: 'BN1', expiryDate: FUTURE, createdAt: new Date(), mrp: 50, purchasePrice: 30,
          purchaseDiscountPercent: 10, gstPercent: 12, quantityReceived: 100, freeQuantity: 10,
          invoiceNumber: 'INV-1', invoiceDate: new Date(), drug: { id: 'd1', drugName: 'Amox' }, supplier: { id: 's1', name: 'Acme' } },
      ]);
      const r = await getPurchaseReport(TENANT_ID, {});
      expect(r.items[0].invoiceNumber).toBe('INV-1');
      expect(r.totals.lineCount).toBe(1);
      expect(r.totals.totalQty).toBe(100);
    });
  });

  // ── G3 return receipt detail ──────────────────────────────
  describe('getReturnById (G3)', () => {
    it('returns the record with its original invoice number + hospital', async () => {
      (prisma.drugReturn.findFirst as any).mockResolvedValue({ id: 'r1', billId: 'bill-1', quantity: 5 });
      (prisma.bill.findFirst as any).mockResolvedValue({ billNumber: 'PH-1' });
      (prisma.tenant.findUnique as any).mockResolvedValue({ name: 'Hospital' });

      const r = await getReturnById(TENANT_ID, 'r1');
      expect(r.return.id).toBe('r1');
      expect(r.billNumber).toBe('PH-1');
      expect(r.hospital?.name).toBe('Hospital');
    });

    it('throws when the return is unknown', async () => {
      (prisma.drugReturn.findFirst as any).mockResolvedValue(null);
      await expect(getReturnById(TENANT_ID, 'nope')).rejects.toThrow('Drug return not found');
    });
  });

  // ── G1 duplicate-suspected guard on inward ────────────────
  describe('createFormularyItem — duplicate guard (G1)', () => {
    it('returns duplicate_suspected when a near-identical drug exists', async () => {
      // "Telmac 40 Tab" vs existing "Telmac 40" → high-confidence match, blocked.
      (prisma.drugFormulary.findMany as any).mockResolvedValue([
        { id: 'existing', drugName: 'Telmac 40', genericName: null, manufacturer: null, dosageForm: null, strength: null, packSize: null, price: null, drugMasterId: null, drugBatches: [] },
      ]);

      const r = await createFormularyItem(TENANT_ID, ADMIN_ROLES, { drugName: 'Telmac 40 Tab' } as any);
      expect(r.status).toBe('duplicate_suspected');
      expect((r as any).matches.length).toBeGreaterThan(0);
      // It must NOT create a new row when a duplicate is suspected.
      expect(prisma.drugFormulary.create).not.toHaveBeenCalled();
    });
  });
});
