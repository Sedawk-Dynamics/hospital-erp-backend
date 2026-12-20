// Gap 287: Receivables separates the insurer's APPROVED receivable (the same
// figure, by the same helper, as Insurance → Outstanding) from what is still
// AWAITING a payer decision, and every headline opens the bills behind it.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import {
  classifyPayerOutstanding,
  getCreditSettlements,
  getReceivableLines,
} from '../../../../src/modules/billing/billing.service';
import { getOutstandingReport } from '../../../../src/modules/insurance/insurance.service';

const T = 'tenant-1';
const insurer = { id: 'ins-1', name: 'Star Health' };
const patient = { id: 'pat-1', firstName: 'Asha', lastName: 'Rao', mrn: 'MRN1', phone: '9000000000' };

// QA fixture: ₹1,000 bill with ₹800 approved (patient owes ₹200), and a ₹110
// bill whose claim is still with the payer.
const approvedClaim = {
  id: 'c-approved', claimNumber: 'CLM-1', status: 'approved', claimAmount: 1000, approvedAmount: 800,
  paidAmount: 0, writtenOffAmount: 0, disallowedAmount: 0, policy: { insurer, tpa: null },
};
const awaitingClaim = {
  id: 'c-awaiting', claimNumber: 'CLM-2', status: 'submitted', claimAmount: 110, approvedAmount: null,
  paidAmount: 0, writtenOffAmount: 0, disallowedAmount: 0, policy: { insurer, tpa: null },
};
const bills = [
  {
    id: 'b-1', billNumber: 'B-1', patientId: 'pat-1', patient, status: 'pending', createdAt: new Date('2026-11-01T05:00:00Z'),
    totalAmount: 1000, insuranceCoveredAmount: 800, patientPayableAmount: 200, insuranceClaims: [approvedClaim],
  },
  {
    id: 'b-2', billNumber: 'B-2', patientId: 'pat-1', patient, status: 'pending', createdAt: new Date('2026-11-05T05:00:00Z'),
    totalAmount: 110, insuranceCoveredAmount: 0, patientPayableAmount: 0, insuranceClaims: [awaitingClaim],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.bill.findMany).mockResolvedValue(bills as never);
  vi.mocked(prisma.insuranceClaim.findMany).mockImplementation((async (args: any) => {
    const wanted: string[] | undefined = args?.where?.status?.in;
    const all = [approvedClaim, awaitingClaim].map((c) => ({
      ...c, submissionDate: new Date(), approvalDate: null, patient: null, insuranceCase: null,
      policy: { id: 'pol', policyNumber: 'P1', insurer },
    }));
    return wanted ? all.filter((c) => wanted.includes(c.status)) : all;
  }) as never);
});

describe('classifyPayerOutstanding (gap 287)', () => {
  it('splits a payer outstanding into approved, awaiting and other — always adding back up', () => {
    expect(classifyPayerOutstanding(800, [approvedClaim as never])).toMatchObject({ approvedReceivable: 800, awaitingDecision: 0, otherPayer: 0, claimAboveBill: 0 });
    expect(classifyPayerOutstanding(110, [awaitingClaim as never])).toMatchObject({ approvedReceivable: 0, awaitingDecision: 110, otherPayer: 0, claimAboveBill: 0 });
    // A settled claim owes nothing by Insurance's definition; the ledger balance shows as "other".
    const r = classifyPayerOutstanding(50, [{ status: 'settled', claimAmount: 500, approvedAmount: 500, paidAmount: 450 }]);
    expect(r).toMatchObject({ approvedReceivable: 0, awaitingDecision: 0, otherPayer: 50 });
    // Void claims never count.
    expect(classifyPayerOutstanding(0, [{ status: 'cancelled', claimAmount: 900, approvedAmount: 900 }]).approvedReceivable).toBe(0);
  });
});

describe('ADMIN-287 retest: other payer balance can never go negative', () => {
  const add = (r: ReturnType<typeof classifyPayerOutstanding>) => r2(r.approvedReceivable + r.awaitingDecision + r.otherPayer);

  it('counts a pending claim at the payer share, not the co-pay the patient pays', () => {
    // ₹1,000 claimed, 20% co-pay: the payer row carries ₹800, and so does "awaiting".
    const r = classifyPayerOutstanding(800, [{ status: 'submitted', claimAmount: 1000, coveredAmount: 800 } as never]);
    expect(r).toMatchObject({ approvedReceivable: 0, awaitingDecision: 800, otherPayer: 0, claimAboveBill: 0 });
  });

  it('caps a claim larger than the bill and reports the excess apart', () => {
    const r = classifyPayerOutstanding(1000, [{ status: 'approved', claimAmount: 1200, approvedAmount: 1200, paidAmount: 0 }]);
    expect(r).toMatchObject({ approvedReceivable: 1000, awaitingDecision: 0, otherPayer: 0, approvedAboveBill: 200, claimAboveBill: 200 });
    expect(add(r)).toBe(1000);
  });

  it('caps two live claims on one bill that together exceed it', () => {
    const r = classifyPayerOutstanding(1000, [
      { status: 'approved', claimAmount: 600, approvedAmount: 600, paidAmount: 0 },
      { status: 'submitted', claimAmount: 600 },
    ]);
    expect(r).toMatchObject({ approvedReceivable: 600, awaitingDecision: 400, otherPayer: 0, approvedAboveBill: 0, claimAboveBill: 200 });
    expect(add(r)).toBe(1000);
  });

  it('never returns a negative figure, whatever the claims say', () => {
    for (const out of [0, 1, 99.99, 500, 1000]) {
      const r = classifyPayerOutstanding(out, [
        { status: 'approved', claimAmount: 900, approvedAmount: 900, paidAmount: 100 },
        { status: 'under_review', claimAmount: 700, coveredAmount: 650 } as never,
      ]);
      expect(Math.min(r.approvedReceivable, r.awaitingDecision, r.otherPayer, r.claimAboveBill)).toBeGreaterThanOrEqual(0);
      expect(add(r)).toBe(out);
    }
  });

  it('names the approved claims whose bill is already closed, explaining the Insurance difference', async () => {
    const closedClaim = {
      id: 'c-closed', claimNumber: 'CLM-9', status: 'approved', claimAmount: 500, approvedAmount: 420,
      paidAmount: 0, writtenOffAmount: 0,
      bill: { id: 'b-9', billNumber: 'B-9', status: 'paid', patient: { firstName: 'Ravi', lastName: 'K', mrn: 'MRN9' } },
    };
    const openClaim = { ...approvedClaim, bill: { id: 'b-1', billNumber: 'B-1', status: 'pending', patient } };
    vi.mocked(prisma.insuranceClaim.findMany).mockResolvedValue([openClaim, closedClaim] as never);

    const { stats } = await getCreditSettlements(T, {});
    expect(stats.insuranceOutstanding).toBe(1220);
    expect(stats.insuranceOnClosedBills).toMatchObject({ count: 1, amount: 420 });
    expect(stats.insuranceOnClosedBills.claims[0]).toMatchObject({ claimNumber: 'CLM-9', billNumber: 'B-9', billStatus: 'paid', outstanding: 420 });
    // Insurance → Outstanding = approved receivable + approved above the bill + claims on closed bills.
    expect(r2(stats.totalApprovedReceivable + stats.totalApprovedAboveBill + stats.insuranceOnClosedBills.amount))
      .toBe(stats.insuranceOutstanding);
  });
});

describe('Receivables approved vs awaiting decision (gap 287)', () => {
  it('shows ₹800 approved (= Insurance → Outstanding) and ₹110 awaiting as separate figures', async () => {
    const res = await getCreditSettlements(T, {});
    const row = res.settlements.find((s) => s.id === 'ins:ins-1')!;

    expect(row.outstandingAmount).toBe(910);
    expect(row.approvedReceivableAmount).toBe(800);
    expect(row.awaitingDecisionAmount).toBe(110);
    expect(row.otherPayerAmount).toBe(0);

    const out = await getOutstandingReport(T, {});
    expect(res.stats.totalApprovedReceivable).toBe(out.totalOutstanding);
    expect(res.stats.insuranceOutstanding).toBe(800);
  });

  it('totals still reconcile internally', async () => {
    const { stats } = await getCreditSettlements(T, {});
    expect(stats.totalOutstanding).toBe(1110);
    expect(stats.totalPatientOutstanding).toBe(200);
    expect(stats.totalPayerOutstanding).toBe(910);
    expect(stats.reconciliationDifference).toBe(0);
    expect(stats.payerReconciliationDifference).toBe(0);
    expect(r2(stats.totalPatientOutstanding + stats.totalApprovedReceivable + stats.totalAwaitingDecision + stats.totalOtherPayer))
      .toBe(stats.totalOutstanding);
  });

  it('each headline opens the bills behind it, and their sum is the headline', async () => {
    const { stats } = await getCreditSettlements(T, {});
    const cases: Array<[any, number]> = [
      ['billed', stats.totalClaim],
      ['received', stats.totalReceived],
      ['outstanding', stats.totalOutstanding],
      ['approvedReceivable', stats.totalApprovedReceivable],
      ['awaitingDecision', stats.totalAwaitingDecision],
      ['patientOutstanding', stats.totalPatientOutstanding],
      ['claimAboveBill', stats.totalClaimAboveBill],
    ];
    for (const [figure, headline] of cases) {
      const d = await getReceivableLines(T, { figure });
      expect(d.total, figure).toBe(headline);
    }
    const approved = await getReceivableLines(T, { figure: 'approvedReceivable' });
    expect(approved.lines.map((l) => l.billNumber)).toEqual(['B-1']);
    const awaiting = await getReceivableLines(T, { figure: 'awaitingDecision' });
    expect(awaiting.lines.map((l) => [l.billNumber, l.claimStatus])).toEqual([['B-2', 'submitted']]);
  });

  it('drill-downs honour the same payer-type and search filters as the list', async () => {
    const list = await getCreditSettlements(T, { type: 'patient' });
    const lines = await getReceivableLines(T, { type: 'patient', figure: 'outstanding' });
    expect(lines.total).toBe(list.stats.totalOutstanding);
    expect(lines.total).toBe(200);
    const none = await getReceivableLines(T, { search: 'nobody', figure: 'billed' });
    expect(none.count).toBe(0);
  });
});

function r2(n: number) {
  return Math.round(n * 100) / 100;
}
