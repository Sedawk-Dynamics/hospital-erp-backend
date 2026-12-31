import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';

// Item 086: one payment split across cash, UPI and card. Each line stays its
// own payment row (so Day End, Cash Counter and the Collection report split the
// money by method), and the lines share one id so they print as ONE receipt.

vi.mock('../../../../src/modules/billing/bill-payment-ledger', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    applyPaymentToBill: vi.fn(async () => ({ balanceDue: 0, status: 'paid' })),
  };
});

import { applyPaymentToBill } from '../../../../src/modules/billing/bill-payment-ledger';
import { createSplitPayment, getReceiptById } from '../../../../src/modules/billing/billing.service';

const T = 'tenant-1';
const U = 'cashier-1';
const BILL = '11111111-1111-4111-8111-111111111111';

const bill = (balanceDue: number, status = 'pending') => ({
  id: BILL,
  tenantId: T,
  billNumber: 'BILL-20261229-0001',
  patientId: 'patient-1',
  status,
  balanceDue,
  totalAmount: balanceDue,
});

let n = 0;
beforeEach(() => {
  vi.clearAllMocks();
  n = 0;
  vi.mocked(prisma.bill.findFirst).mockReset();
  vi.mocked(prisma.bill.findUnique).mockReset();
  vi.mocked(prisma.payment.create).mockReset();
  vi.mocked(prisma.receipt.create).mockReset();
  vi.mocked(prisma.payment.create).mockImplementation((async (args: any) => ({ id: `pay-${++n}`, ...args.data })) as never);
  vi.mocked(prisma.receipt.create).mockImplementation((async (args: any) => ({ id: `rcpt-${args.data.paymentId}`, ...args.data })) as never);
});

const created = () => vi.mocked(prisma.payment.create).mock.calls.map((c) => (c[0] as any).data);

describe('split payment on one bill (item 086)', () => {
  it('₹5,000 bill: ₹2,000 cash + ₹3,000 UPI is saved as two lines of one payment', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill(5000) as never);
    vi.mocked(prisma.bill.findUnique).mockResolvedValue(bill(5000) as never);
    vi.mocked(applyPaymentToBill).mockResolvedValueOnce({ balanceDue: 0, status: 'paid' } as never);

    const r = await createSplitPayment(T, U, {
      billId: BILL,
      splits: [
        { amount: 2000, paymentMethod: 'cash' },
        { amount: 3000, paymentMethod: 'upi', referenceNumber: ' UPI123 ' },
      ],
    });

    const rows = created();
    expect(rows.map((d) => [d.paymentMethod, d.amount])).toEqual([['cash', 2000], ['upi', 3000]]);
    // Same group id on both lines, so the receipt lists both.
    expect(rows[0].splitGroupId).toBeTruthy();
    expect(rows[1].splitGroupId).toBe(rows[0].splitGroupId);
    expect(rows[1].transactionId).toBe('UPI123');
    expect(rows.every((d) => d.processedBy === U && d.paymentType === 'regular')).toBe(true);
    // One receipt row per line (each line keeps its own number) ...
    expect(prisma.receipt.create).toHaveBeenCalledTimes(2);
    // ... and one receipt to print.
    expect(r.receiptId).toBe('rcpt-pay-1');
    expect(r.totalCollected).toBe(5000);
    expect(r.newBalance).toBe(0);
    expect(r.billStatus).toBe('paid');
  });

  it('₹3,000 cash + ₹1,000 card on a ₹5,000 bill leaves ₹1,000 as patient due', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill(5000) as never);
    vi.mocked(prisma.bill.findUnique).mockResolvedValue(bill(5000) as never);
    vi.mocked(applyPaymentToBill).mockResolvedValueOnce({ balanceDue: 1000, status: 'partially_paid' } as never);

    const r = await createSplitPayment(T, U, {
      billId: BILL,
      splits: [
        { amount: 3000, paymentMethod: 'cash' },
        { amount: 1000, paymentMethod: 'credit_card', referenceNumber: 'CARD-1' },
      ],
    });

    expect(r.totalCollected).toBe(4000);
    expect(r.newBalance).toBe(1000);
    expect(r.billStatus).toBe('partially_paid');
  });

  it('refuses lines that add up to more than the bill, and saves nothing', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill(5000) as never);

    await expect(
      createSplitPayment(T, U, {
        billId: BILL,
        splits: [
          { amount: 3000, paymentMethod: 'cash' },
          { amount: 2500, paymentMethod: 'upi', referenceNumber: 'U1' },
        ],
      }),
    ).rejects.toThrow(/more than the balance due/);
    expect(prisma.payment.create).not.toHaveBeenCalled();
  });

  it('adds money in paise: ₹0.10 + ₹0.20 settles a ₹0.30 balance', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill(0.3) as never);
    vi.mocked(prisma.bill.findUnique).mockResolvedValue(bill(0.3) as never);

    const r = await createSplitPayment(T, U, {
      billId: BILL,
      splits: [
        { amount: 0.1, paymentMethod: 'cash' },
        { amount: 0.2, paymentMethod: 'cash' },
      ],
    });
    expect(r.totalCollected).toBe(0.3);
  });

  it('refuses when another counter took money on the bill meanwhile', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill(5000) as never);
    // Inside the transaction the bill now owes only ₹1,000.
    vi.mocked(prisma.bill.findUnique).mockResolvedValue(bill(1000, 'partially_paid') as never);

    await expect(
      createSplitPayment(T, U, {
        billId: BILL,
        splits: [
          { amount: 2000, paymentMethod: 'cash' },
          { amount: 3000, paymentMethod: 'upi', referenceNumber: 'U1' },
        ],
      }),
    ).rejects.toThrow(/paid at another counter/);
    expect(prisma.payment.create).not.toHaveBeenCalled();
  });

  it('a single line is an ordinary payment with no group', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill(5000) as never);
    vi.mocked(prisma.bill.findUnique).mockResolvedValue(bill(5000) as never);

    await createSplitPayment(T, U, { billId: BILL, splits: [{ amount: 5000, paymentMethod: 'cash' }] });
    expect(created()[0].splitGroupId).toBeNull();
  });

  it('refuses a paid or cancelled bill', async () => {
    vi.mocked(prisma.bill.findFirst).mockResolvedValue(bill(0, 'paid') as never);
    await expect(
      createSplitPayment(T, U, { billId: BILL, splits: [{ amount: 1, paymentMethod: 'cash' }] }),
    ).rejects.toThrow(/already fully paid/);
  });
});

describe('the receipt of a split payment lists every line (item 086)', () => {
  it('returns all lines of the group, in receipt-number order', async () => {
    vi.mocked(prisma.receipt.findFirst).mockResolvedValueOnce({
      id: 'rcpt-2',
      receiptNumber: 'RCP-20261229-0002',
      payment: { id: 'pay-2', splitGroupId: 'grp-1', bill: { billNumber: 'BILL-1', patient: {} } },
    } as never);
    vi.mocked(prisma.payment.findMany).mockResolvedValueOnce([
      { id: 'pay-2', amount: 3000, paymentMethod: 'upi', transactionId: 'UPI123', status: 'completed', createdAt: new Date(), receipt: { receiptNumber: 'RCP-20261229-0002' } },
      { id: 'pay-1', amount: 2000, paymentMethod: 'cash', transactionId: null, status: 'completed', createdAt: new Date(), receipt: { receiptNumber: 'RCP-20261229-0001' } },
    ] as never);

    const r: any = await getReceiptById(T, 'rcpt-2');
    expect(vi.mocked(prisma.payment.findMany).mock.calls[0][0]!.where).toEqual({ tenantId: T, splitGroupId: 'grp-1' });
    expect(r.splitLines.map((l: any) => [l.receiptNumber, l.paymentMethod, l.amount])).toEqual([
      ['RCP-20261229-0001', 'cash', 2000],
      ['RCP-20261229-0002', 'upi', 3000],
    ]);
  });

  it('an ordinary receipt has no split lines', async () => {
    vi.mocked(prisma.receipt.findFirst).mockResolvedValueOnce({
      id: 'rcpt-9',
      receiptNumber: 'RCP-9',
      payment: { id: 'pay-9', splitGroupId: null, bill: { billNumber: 'BILL-9', patient: {} } },
    } as never);
    const r: any = await getReceiptById(T, 'rcpt-9');
    expect(r.splitLines).toBeNull();
    expect(prisma.payment.findMany).not.toHaveBeenCalled();
  });
});
