import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { isAdvanceBucket } from '../../shared/charge-bill';
import { canBillOt } from '../compliance/ot-rules';
import { nextBillNumberInSeries } from '../../shared/bill-number';
import { getPaginationParams } from '../../shared/pagination';
import { fullName } from '../../shared/person-name';
import { notStartingWith } from '../../shared/prisma-where';
import {
  getISTDateStr,
  formatDateTimeIST,
  istDayNumber,
  istDayRange,
  istDayStart,
  istDayEnd,
  istDateStr,
} from '../../shared/date.utils';
import { normalizeAdmissionType, type AdmissionType } from '../../shared/admission-type';
import { writeAudit } from '../../shared/audit';
import {
  supplyKindForCategory,
  supplyKindForInventoryCategory,
  itemTaxContext,
  tariffTaxContext,
  type SupplyKind,
} from '../../shared/gst-determination';
import { formatDrugQty, UNIT_SELECT } from '../pharmacy/pharmacy.units';
import { WHO_CAN_FIX } from '../gst/gst-retired-rate';
import { roundOffTotal, isInterState } from '../../shared/gst';
import { DIAGNOSTIC_UNAPPROVED_REASON, radiologyApprovalProblem, radiologyTaxFacts } from '../../shared/radiology-gst';
import {
  assertSupplyTypeFitsLines,
  assertTaxedServicesHaveSac,
  placeOfSupplyFor,
  equalHalvesFor,
  resplitLine,
  sacWarningFor,
  serviceLinesWithoutSac,
  supplyTypeOf,
} from './billing.gst-checks';
import { assertPeriodOpen } from '../../shared/gst-period-lock';
import { taxResolverFor, billItemTaxFields } from '../gst/gst-resolver.service';
import { issueDocumentForBill, allotDocumentNumber } from '../gst/gst-document.service';
import { issueCreditNoteBestEffort } from '../gst/credit-note.service';
import {
  advancePaymentTaxFields,
  issueRefundVoucherBestEffort,
  type AdvancePurpose,
} from '../gst/advance-gst.service';
import { getGstProfile } from '../hospital-settings/hospital-settings.service';
import {
  DEFAULT_DISCOUNT_APPROVAL,
  discountNeedsApproval,
  mergeDiscountApproval,
  type DiscountApprovalSettings,
} from '../../shared/discount-approval';
import {
  ACTIVE_ADMISSION_STATUS,
  ACTIVE_ADMISSION_STATUSES,
  isActiveAdmission,
} from '../../shared/admission-status';
import type {
  CreateServiceTariffInput,
  UpdateServiceTariffInput,
  CreateBillInput,
  AddBillItemInput,
  UpdateBillItemInput,
  CreatePaymentInput,
  CreateRefundInput,
  ApplyDiscountInput,
  GetBillsQuery,
  GetPaymentsQuery,
} from './billing.validation';
import {
  applyPaymentToBill,
  computeBillBalance,
  computeBillPaid,
  computePatientPaidForBills,
  collectionDocumentNumber,
  getBillBalanceBreakdowns,
  isAdvanceApplication,
} from './bill-payment-ledger';
import {
  CLAIM_RECEIVABLE_STATUSES,
  CLAIM_VOID_STATUSES,
  claimAwaitingDecision,
  claimOutstanding,
  computeClaimTotals,
  isVoidClaim,
  type ClaimMoneyFields,
} from '../insurance/insurance.metrics';

/**
 * Map validation category values to ServiceTariffCategory enum values.
 * Validation has 'imaging' which maps to 'radiology' in the schema,
 * and 'nursing' which doesn't exist in schema enum (maps to 'other').
 */
function mapToServiceTariffCategory(cat: string): string {
  const mapping: Record<string, string> = {
    consultation: 'consultation',
    surgery: 'surgery',
    room: 'room',
    lab: 'lab',
    imaging: 'radiology',
    pharmacy: 'pharmacy',
    procedure: 'procedure',
    nursing: 'other',
    other: 'other',
  };
  return mapping[cat] ?? 'other';
}

/**
 * Best-effort map an imaging modality/service name to the ImagingType enum so
 * radiology admins can add a modality by name (e.g. "MRI", "PET-CT") without
 * picking an enum. Falls back to 'other' for anything unrecognized.
 */
function deriveImagingModality(name: string): string {
  const n = (name || '').toLowerCase();
  if (/\becg\b|electrocardiogram/.test(n)) return 'ecg';
  if (/\becho\b|echocardiogram|2d ?echo/.test(n)) return 'echo';
  if (/\bmri\b|magnetic resonance/.test(n)) return 'mri';
  if (/\bct\b|cat scan|computed tomograph/.test(n)) return 'ct_scan';
  if (/x-?ray|radiograph/.test(n)) return 'xray';
  if (/ultrasound|\busg\b|sonograph|doppler/.test(n)) return 'ultrasound';
  return 'other';
}

/**
 * Map validation payment method to PaymentMethod enum.
 * Validation allows 'bank_transfer' and 'wallet' which don't exist in schema.
 */
function mapPaymentMethod(method: string): string {
  const mapping: Record<string, string> = {
    cash: 'cash',
    credit_card: 'credit_card',
    debit_card: 'debit_card',
    bank_transfer: 'net_banking',
    // `net_banking` is the enum's own value and what every client actually
    // sends — only the legacy `bank_transfer` alias was listed, so a net-banking
    // payment fell through to `other` and was reported as such on the day-end
    // sheet and in every payment-mode breakdown.
    net_banking: 'net_banking',
    upi: 'upi',
    cheque: 'cheque',
    insurance: 'insurance',
    wallet: 'other',
    other: 'other',
  };
  return mapping[method] ?? 'other';
}

/**
 * Convert Decimal to number for arithmetic.
 */
function toNumber(val: Decimal | number | null | undefined): number {
  if (val == null) return 0;
  if (typeof val === 'number') return val;
  return val.toNumber();
}

/**
 * Round to paise. A dozen functions in this file declare this locally; those
 * shadow this one with an identical implementation, so nothing changes for them
 * — this exists so code outside those bodies has it too.
 */
const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The next `BILL-YYYYMMDD-XXXX`.
 *
 * Delegates to the shared allocator, which reads the maximum ACROSS ALL
 * TENANTS. This used to scope both the maximum and its duplicate re-check to
 * one tenant — and `bill_number` is unique globally, so two hospitals billing
 * on the same day both computed `…-0001` and the second insert violated the
 * index. The tenant-scoped re-check could never catch it either: it was looking
 * in the one place the clash could not be.
 */
async function generateBillNumber(_tenantId: string): Promise<string> {
  return nextBillNumberInSeries(prisma, 'BILL');
}

/**
 * Generate a unique receipt number.
 * Format: RCP-YYYYMMDD-XXXX
 *
 * `db` lets callers pass the active transaction client. This MATTERS for split
 * payments: multiple receipts are created inside one $transaction, so the number
 * generator must read the transaction's own uncommitted rows — reading the
 * global (committed) state would hand every split the same number and violate
 * the `Receipt.receiptNumber` unique constraint on the 2nd split.
 */
async function generateReceiptNumber(
  _tenantId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<string> {
  const prefix = `RCP-${getISTDateStr()}-`;

  // Read the day's highest number ACROSS ALL TENANTS, because that is the scope
  // `Receipt.receiptNumber`'s unique index actually has. Reading it per tenant
  // handed a second hospital a number a first one already held: the insert
  // violated the global index, and in Postgres that ABORTS the transaction, so
  // a split payment lost every leg rather than just misnaming one receipt.
  // Reproduced with two real tenants — `npm run db:check-split-payment`.
  //
  // Same bug and same fix as `shared/bill-number.ts`, which this deliberately
  // mirrors; bills were corrected when it was found on the ward charge paths
  // and receipts were missed.
  //
  // Ordering by the string is numeric ordering because the sequence is padded
  // to a fixed width.
  const latestReceipt = await db.receipt.findFirst({
    where: { receiptNumber: { startsWith: prefix } },
    orderBy: { receiptNumber: 'desc' },
    select: { receiptNumber: true },
  });

  const lastNumber = latestReceipt?.receiptNumber
    ? parseInt(latestReceipt.receiptNumber.split('-').pop() || '0', 10) || 0
    : 0;

  // No re-check against the number just computed: it came from the maximum, so
  // it cannot already exist. The check that used to sit here was scoped to one
  // tenant, could therefore never fire, and would have recursed for ever if it
  // had — it recomputed the same number from the same rows.
  return `${prefix}${String(lastNumber + 1).padStart(4, '0')}`;
}

/**
 * Recalculate bill totals from items.
 */
async function recalculateBillTotals(billId: string) {
  const items = await prisma.billItem.findMany({
    where: { billId },
  });

  let subtotal = 0;
  let totalTax = 0;
  let totalDiscount = 0;
  // The same tax, broken out the way every GST return asks for it. Summed from
  // the lines for the same reason the total is: the lines are where the tax was
  // actually decided, and a header figure that is maintained separately drifts.
  let taxableValue = 0;
  let cgstAmount = 0;
  let sgstAmount = 0;
  let igstAmount = 0;
  let cessAmount = 0;
  // The authoritative figure. Each line already knows what it comes to — the
  // per-line maths is where a tax-exclusive service (tax added on top) and a
  // tax-inclusive medicine price (tax embedded in the MRP) differ. Summing the
  // line totals is the one formula that is right for both, and it is the same
  // rule the IP bill document prints by: Σ item.totalAmount − header discount,
  // never re-adding tax.
  let lineTotals = 0;

  for (const item of items) {
    const itemSubtotal = item.quantity * toNumber(item.unitPrice);
    const itemDiscount = toNumber(item.discountAmount);
    const itemTax = toNumber(item.taxAmount);

    subtotal += itemSubtotal;
    totalDiscount += itemDiscount;
    totalTax += itemTax;
    lineTotals += toNumber(item.totalAmount);
    taxableValue += toNumber(item.taxableValue);
    cgstAmount += toNumber(item.cgstAmount);
    sgstAmount += toNumber(item.sgstAmount);
    igstAmount += toNumber(item.igstAmount);
    cessAmount += toNumber(item.cessAmount);
  }

  // A concession granted at the counter is a BILL-LEVEL discount: it lives as a
  // `Discount` row, not on any line item. Recomputing from the items alone
  // silently erased it — and this runs on every charge added or removed, every
  // deposit applied, every doctor visit recorded. On an IP stay, where charges
  // accrue daily, a concession given on day one was guaranteed to vanish and
  // the patient got billed the full amount again.
  // Only an APPROVED concession reduces what the patient owes. A pending one is
  // a request awaiting a second pair of eyes and must change no figure until
  // somebody decides on it — otherwise the gate would be decorative, the money
  // already off the bill before anyone looked.
  const billLevel = await prisma.discount.aggregate({
    where: { billId, status: 'approved' },
    _sum: { value: true },
  });
  const billLevelDiscount = toNumber(billLevel._sum.value);
  totalDiscount += billLevelDiscount;

  // For an all-exclusive bill this is arithmetically identical to the old
  // `subtotal − discount + tax`, because each line total IS its net plus its
  // tax. It only diverges where a line carries its tax inside the price.
  const exact = Math.max(0, r2(lineTotals - billLevelDiscount));

  // Section 6.9: round the grand total to the nearest rupee and store the
  // difference as a visible round-off line. `roundOffTotal` has existed in
  // shared/gst.ts since this work started and nothing called it — `round_off`
  // was 0 on all 180 bills in this database while ten of them carried a
  // non-whole-rupee total.
  //
  // The round-off never touches the tax figures: those are what get reported,
  // and moving them to make a total look tidy is how a return stops tying back
  // to the register.
  let roundOff = 0;
  let total = exact;
  try {
    // The bill knows its own tenant — this function is called from a dozen
    // places and several of them do not have one in hand.
    const owner = await prisma.bill.findUnique({
      where: { id: billId },
      select: { tenantId: true },
    });
    const profile = await getGstProfile(owner!.tenantId);
    if (profile.registered && profile.roundOffToRupee) {
      const r = roundOffTotal(exact);
      total = r.rounded;
      roundOff = r.roundOff;
    }
  } catch {
    // No profile, no rounding. The exact figure is always a safe answer.
  }

  // Through the same ledger definition every other path settles by. Summing
  // completed payments raw counted a REFUND payout as money coming in — a
  // ₹1,000 bill refunded ₹400 read as ₹1,400 paid the next time any charge was
  // posted to it — and counted advance-bucket rows that belong to no bill.
  // Refunds net off what a bill has been paid, but they cannot drive it below
  // zero. A returned deposit was attached to a bill holding no payment of its
  // own, so this read -120, and `total - totalPaid` below then presented an
  // EMPTY bill as 120 owed — a refund cannot create a debt. The clamp makes a
  // stray refund harmless instead of billable.
  const totalPaid = Math.max(0, await computeBillPaid(prisma, billId));

  // Determine status based on payment. draft / cancelled / refunded are states
  // a recalculation does not move a bill out of; the rest mirror
  // applyPaymentToBill exactly, so the two can never disagree about a bill.
  const bill = await prisma.bill.findUnique({
    where: { id: billId },
    select: { status: true, insuranceCoveredAmount: true, patientPayableAmount: true },
  });
  const settled: string[] = ['draft', 'cancelled', 'refunded'];

  // The balance comes from the one shared formula (gap item 286). This used to
  // be `total - paid` even on an insurer-split bill, so the next charge posted
  // to a TPA bill made the patient "owe" the insurer's share until a payment
  // re-settled it, and lists disagreed with the bill depending on which path
  // touched it last.
  const insurerShare = toNumber(bill?.insuranceCoveredAmount);
  const patientPaid = insurerShare > 0 ? await computePatientPaidForBills(prisma, [billId]) : 0;
  const balanceDue = computeBillBalance(
    insurerShare > 0
      ? {
          total,
          insurerShare,
          patientShare: toNumber(bill?.patientPayableAmount),
          payments: patientPaid,
          insurerPaid: r2(totalPaid - patientPaid),
        }
      : { total, payments: totalPaid },
  ).balance;
  const status =
    bill && !settled.includes(bill.status)
      ? totalPaid >= total && total > 0
        ? 'paid'
        : totalPaid > 0
          ? 'partially_paid'
          : 'pending'
      : undefined;

  const updateData: any = {
    subtotal,
    taxAmount: totalTax,
    discountAmount: totalDiscount,
    totalAmount: total,
    amountPaid: totalPaid,
    balanceDue,
    taxableValue: r2(taxableValue),
    cgstAmount: r2(cgstAmount),
    sgstAmount: r2(sgstAmount),
    igstAmount: r2(igstAmount),
    cessAmount: r2(cessAmount),
    roundOff,
  };

  if (status) {
    updateData.status = status;
  }

  await prisma.bill.update({
    where: { id: billId },
    data: updateData,
  });
}

/**
 * Re-total a bill from its own line items, for callers outside this module.
 *
 * Any module that writes BillItem rows directly (the OT kit reconciliation, for
 * one) must settle the header through this rather than adding to the stored
 * figures by hand — incrementing ignores bill-level concessions and re-inflates
 * a bill that has already been part-paid.
 */
export async function recalculateBillTotalsPublic(billId: string): Promise<void> {
  await recalculateBillTotals(billId);
}

/**
 * A patient's advance money lives on a sentinel `ADV-…` bill so it can reuse the
 * Payment/Receipt machinery. It is a holding bucket, not something anyone was
 * ever billed for, so it must be kept out of every bill list and revenue total —
 * left in, it showed up in the Pending List as a phantom bill and inflated the
 * day-end "Bills Generated" count and "Total Billed" figure.
 */
const NOT_ADVANCE_BUCKET = {
  billNumber: { not: { startsWith: 'ADV-' } },
} as const;

/**
 * Issue the receipt for a payment, inside the caller's transaction.
 *
 * Idempotent: `Receipt.paymentId` is unique, so a second call for the same
 * payment returns the receipt that already exists rather than blowing up. That
 * matters for the gateway paths, which can be driven twice by a webhook retry.
 */
async function issueReceiptForPayment(
  tx: Prisma.TransactionClient,
  tenantId: string,
  paymentId: string,
  amount: number,
) {
  const existing = await tx.receipt.findUnique({ where: { paymentId } });
  if (existing) return existing;

  const receiptNumber = await generateReceiptNumber(tenantId, tx);
  return tx.receipt.create({
    data: { tenantId, receiptNumber, paymentId, receiptDate: new Date(), amount },
  });
}

/**
 * Settle a payment that an online gateway has confirmed.
 *
 * The single entry point for every gateway callback — the Razorpay webhook, the
 * checkout `handler` callback, and the patient portal's own verify route. They
 * all used to settle by hand, and the webhook version was wrong twice over:
 *
 *  1. It never checked whether the payment was already `completed`. Razorpay
 *     retries a webhook until it gets a 2xx and re-sends on replay, so one
 *     payment could be credited to the bill two or three times.
 *  2. It computed `balance = totalAmount − discountAmount − paid`, but
 *     `totalAmount` is already net of discount, so every discounted bill paid
 *     online was marked `paid` while the concession amount was still owed.
 *
 * Returning `alreadySettled` lets the caller log a replay instead of treating it
 * as new money. Callers must still respond 2xx — a replay is not an error.
 */
export async function settleGatewayPayment(
  paymentId: string,
  gatewayPaymentId?: string,
  webhookPayload?: unknown,
): Promise<{ alreadySettled: boolean; billId: string | null }> {
  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { id: paymentId } });
    if (!payment) return { alreadySettled: false, billId: null };

    if (payment.status === 'completed') {
      // Keep the gateway reference fresh, but touch no money.
      if (gatewayPaymentId && payment.transactionId !== gatewayPaymentId) {
        await tx.payment.update({
          where: { id: paymentId },
          data: { transactionId: gatewayPaymentId },
        });
      }
      return { alreadySettled: true, billId: payment.billId };
    }

    await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: 'completed',
        ...(gatewayPaymentId ? { transactionId: gatewayPaymentId } : {}),
      },
    });

    // Every counter payment gets a receipt; the gateway paths never did, so a
    // patient who paid online had nothing in the Receipts tab to download.
    await issueReceiptForPayment(tx, payment.tenantId, paymentId, toNumber(payment.amount));

    await applyPaymentToBill(tx, payment.billId);

    if (webhookPayload !== undefined) {
      await tx.paymentTransfer.updateMany({
        where: { paymentId },
        data: { webhookPayload: webhookPayload as any },
      });
    }

    return { alreadySettled: false, billId: payment.billId };
  });
}

// --- Collection Summary ---

export async function getCollectionSummary(
  tenantId: string,
  query: { startDate?: string; endDate?: string },
) {
  const where: any = { tenantId, status: 'completed' };

  // IST calendar-day bounds. Passing the bare date string to `new Date()` gave
  // midnight UTC for BOTH ends, so a single-day query (startDate === endDate,
  // which is what the Cash Counter sends every time it loads) asked for a
  // one-millisecond window and reported zero collection all day.
  if (query.startDate) {
    where.paymentDate = { ...where.paymentDate, gte: istDayStart(query.startDate) };
  }
  if (query.endDate) {
    where.paymentDate = { ...where.paymentDate, lte: istDayEnd(query.endDate) };
  }

  const payments = await prisma.payment.findMany({ where });

  let totalCollection = 0;
  let cash = 0;
  let card = 0;
  let upi = 0;
  let bankTransfer = 0;
  let cheque = 0;

  const emptyMethods = () => ({
    total: 0,
    cash: 0,
    card: 0,
    upi: 0,
    bankTransfer: 0,
    cheque: 0,
    insurance: 0,
    other: 0,
  });
  const bySource = {
    online: emptyMethods(),
    frontdesk: emptyMethods(),
    unknown: emptyMethods(),
  };

  const addToBucket = (
    bucket: ReturnType<typeof emptyMethods>,
    method: string,
    amt: number,
  ) => {
    bucket.total += amt;
    switch (method) {
      case 'cash': bucket.cash += amt; break;
      case 'credit_card':
      case 'debit_card': bucket.card += amt; break;
      case 'upi': bucket.upi += amt; break;
      case 'net_banking': bucket.bankTransfer += amt; break;
      case 'cheque': bucket.cheque += amt; break;
      case 'insurance': bucket.insurance += amt; break;
      default: bucket.other += amt; break;
    }
  };

  // Money handed back is not takings. Refund payouts are completed payments
  // like any other, so counting them here would inflate the day's collection by
  // the very amount that left the drawer.
  let refunds = 0;
  // Held money moved onto a bill. The money arrived once, as the advance
  // receipt; counting the application too reported the same advance twice
  // (gap item 361).
  let advanceAdjusted = 0;

  for (const p of payments) {
    const amt = toNumber(p.amount);
    if (p.paymentType === 'refund') {
      refunds += amt;
      continue;
    }
    if (isAdvanceApplication(p)) {
      advanceAdjusted += amt;
      continue;
    }
    totalCollection += amt;
    switch (p.paymentMethod) {
      case 'cash': cash += amt; break;
      case 'credit_card':
      case 'debit_card': card += amt; break;
      case 'upi': upi += amt; break;
      case 'net_banking': bankTransfer += amt; break;
      case 'cheque': cheque += amt; break;
    }

    const sourceKey: 'online' | 'frontdesk' | 'unknown' =
      p.paymentSource === 'online' ? 'online' : p.paymentSource === 'frontdesk' ? 'frontdesk' : 'unknown';
    addToBucket(bySource[sourceKey], p.paymentMethod, amt);
  }

  // Bill-level aggregation
  const billWhere: any = { tenantId };
  if (query.startDate) {
    billWhere.createdAt = { ...billWhere.createdAt, gte: istDayStart(query.startDate) };
  }
  if (query.endDate) {
    billWhere.createdAt = { ...billWhere.createdAt, lte: istDayEnd(query.endDate) };
  }

  const bills = await prisma.bill.findMany({
    where: { ...billWhere, ...NOT_ADVANCE_BUCKET, status: { not: 'draft' } },
    select: { totalAmount: true, amountPaid: true, balanceDue: true },
  });

  const totalBill = bills.reduce((s, b) => s + toNumber(b.totalAmount), 0);
  const totalPaid = bills.reduce((s, b) => s + toNumber(b.amountPaid), 0);
  const totalCredit = bills.reduce((s, b) => s + toNumber(b.balanceDue), 0);

  return {
    totalCollection,
    cash,
    card,
    upi,
    bankTransfer,
    cheque,
    // What went back out, and what the counter is actually holding once it has.
    refunds,
    netCollection: r2(totalCollection - refunds),
    totalBill,
    totalPaid,
    totalCredit,
    netAdvanceAdjusted: r2(advanceAdjusted),
    bySource,
  };
}

// --- Credit Settlements ---

/**
 * Aggregates open A/R into three buckets:
 *   • insurance — bill has an InsuranceClaim; group by Insurer.name.
 *   • corporate — bill's claim links to a TpaProvider; group by TPA.name.
 *     (We treat TPA as the corporate counterparty since the schema has no
 *     dedicated Corporate table.)
 *   • patient — no claim; one row per patient with outstanding self-pay.
 */
/**
 * One receivable row per bill, with one definition per figure (gap item 287):
 *
 *   billed      bill total after concessions
 *   received    cash actually received (patient + insurer, net of refunds)
 *   adjusted    deposit / advance moved onto the bill
 *   disallowed  what the insurer refused (claim settlements)
 *   writtenOff  approved claim write-offs
 *   outstanding billed - received - adjusted - disallowed - writtenOff
 *
 * so every total on the Receivables tab reconciles to the rupee. The old rows
 * summed `balanceDue`, which on a TPA bill is only the PATIENT share, against
 * a billed figure that included the insurer's — 45.2L billed less 6.3L received
 * could never come to the 19.7L shown as outstanding.
 */
export function receivableFigures(
  b: { total: number; payments: number; insurerPaid: number; refunds: number; advanceApplied: number; advanceRefunds?: number },
  claims: Array<{ disallowedAmount?: unknown; writtenOffAmount?: unknown }>,
) {
  // A refund of an applied deposit reverses the ADJUSTMENT, not cash received;
  // netting it off `received` showed −₹100 received after a deposit return.
  const advanceRefunds = r2(Math.min(b.refunds, b.advanceRefunds ?? 0));
  const billed = r2(b.total);
  const received = r2(b.payments + b.insurerPaid - (b.refunds - advanceRefunds));
  const adjusted = r2(b.advanceApplied - advanceRefunds);
  const disallowed = r2(claims.reduce((sum, c) => sum + Number(c.disallowedAmount ?? 0), 0));
  const writtenOff = r2(claims.reduce((sum, c) => sum + Number(c.writtenOffAmount ?? 0), 0));
  const outstanding = r2(Math.max(0, billed - received - adjusted - disallowed - writtenOff));
  return { billed, received, adjusted, disallowed, writtenOff, outstanding };
}

/**
 * One bill's receivable split between the two parties who owe it (gap item
 * 287). On a bill with a recorded insurer share the insurer row carries ONLY
 * that share (the approved / covered amount) less insurer money, and the
 * patient row carries the rest — a ₹1,000 bill with ₹800 approved used to put
 * the whole ₹1,000 on the insurer while Insurance → Outstanding said ₹800.
 * Each half reconciles on its own, so the payer rows add up to the header.
 *
 * With a claim but no recorded split the whole bill stays with the payer, as
 * before: there is no figure to divide it by.
 */
export function receivableSplit(
  b: {
    total: number; payments: number; advanceApplied: number; refunds: number; advanceRefunds?: number;
    insurerPaid: number; paid: number; insurerShare: number;
  },
  claims: Array<{ disallowedAmount?: unknown; writtenOffAmount?: unknown }>,
  opts: { hasClaim?: boolean } = {},
): { insurer: ReturnType<typeof receivableFigures> | null; patient: ReturnType<typeof receivableFigures> | null } {
  const share = r2(Math.min(Math.max(0, b.insurerShare), b.total));
  if (share <= 0) {
    const whole = receivableFigures(b, opts.hasClaim ? claims : []);
    return opts.hasClaim ? { insurer: whole, patient: null } : { insurer: null, patient: whole };
  }
  const patientNet = r2(b.payments + b.advanceApplied - b.refunds);
  const insurerNet = r2(b.paid - patientNet);
  return {
    insurer: receivableFigures(
      { total: share, payments: 0, insurerPaid: insurerNet, refunds: 0, advanceApplied: 0 },
      claims,
    ),
    patient: receivableFigures(
      {
        total: r2(b.total - share), payments: b.payments, insurerPaid: 0, refunds: b.refunds,
        advanceApplied: b.advanceApplied, advanceRefunds: b.advanceRefunds,
      },
      [],
    ),
  };
}

/**
 * Gap 287: a payer line's outstanding, split by where its claim stands, using
 * the Insurance module's own definitions (insurance.metrics) so the figures
 * are the same numbers Insurance shows:
 *
 *   approvedReceivable  claimOutstanding() over approved / part-approved /
 *                       part-settled claims — Insurance → Outstanding
 *   awaitingDecision    the payer's covered share of claims still with the
 *                       payer for a decision (claimAwaitingDecision() status)
 *   otherPayer          whatever of the bill-ledger outstanding neither covers
 *                       (no live claim decision behind it)
 *
 * The three always add up to the line's outstanding, so the payer total still
 * reconciles to the rupee — and none of them can go below zero (ADMIN-287).
 *
 * ADMIN-287 retest: "other payer balance −₹2,25,591". Two things made the
 * claim figures larger than what the payer still owes on the bill:
 *   - a pending claim was counted at its full claimed amount, which includes
 *     the co-pay and deductible the PATIENT pays, while the payer row only
 *     carries the payer's covered share of the bill;
 *   - a claim (or two live claims together) larger than the bill.
 * So a pending claim now counts at its covered share, and the claim figures
 * are capped at the line's outstanding (approved first, then awaiting). What a
 * claim says above that is reported apart as `claimAboveBill` — never inside
 * the sum — so staff can open those claims and correct them.
 */
export function classifyPayerOutstanding(
  outstanding: number,
  claims: Array<ClaimMoneyFields & { coveredAmount?: unknown }>,
) {
  const live = claims.filter((c) => !isVoidClaim(String(c.status)));
  const approvedRaw = r2(live.reduce((sum, c) => sum + claimOutstanding(c), 0));
  const awaitingRaw = r2(
    live.reduce((sum, c) => {
      const claimed = claimAwaitingDecision(c);
      if (claimed <= 0) return sum;
      const covered = Number(c.coveredAmount ?? 0);
      return sum + (Number.isFinite(covered) && covered > 0 ? Math.min(covered, claimed) : claimed);
    }, 0),
  );
  const room = Math.max(0, r2(outstanding));
  const approvedReceivable = r2(Math.min(approvedRaw, room));
  const awaitingDecision = r2(Math.min(awaitingRaw, r2(room - approvedReceivable)));
  return {
    approvedReceivable,
    awaitingDecision,
    otherPayer: r2(room - approvedReceivable - awaitingDecision),
    /** Approved-but-unpaid claim money above what the bill still owes (part of Insurance → Outstanding). */
    approvedAboveBill: r2(approvedRaw - approvedReceivable),
    /** Every claim rupee (approved or pending payer share) above what the bill still owes. Not in any sum. */
    claimAboveBill: r2(approvedRaw + awaitingRaw - approvedReceivable - awaitingDecision),
  };
}

/** Every headline figure on the Receivables tab — each opens the bills behind it (gap 287). */
export const RECEIVABLE_FIGURES = [
  'billed', 'received', 'adjusted', 'disallowed', 'writtenOff', 'outstanding',
  'approvedReceivable', 'awaitingDecision', 'otherPayer', 'patientOutstanding', 'claimAboveBill',
] as const;
export type ReceivableFigure = (typeof RECEIVABLE_FIGURES)[number];

/** One bill's share owed by one party — the unit every Receivables total is summed from. */
export interface ReceivableLine {
  billId: string;
  billNumber: string;
  billDate: Date;
  patient: { id: string; firstName: string | null; lastName: string | null; mrn: string | null } | null;
  providerKey: string;
  providerType: 'insurance' | 'corporate' | 'patient';
  providerName: string;
  providerContact?: string;
  claimId: string | null;
  claimNumber: string | null;
  claimStatus: string | null;
  billed: number;
  received: number;
  adjusted: number;
  disallowed: number;
  writtenOff: number;
  outstanding: number;
  approvedReceivable: number;
  awaitingDecision: number;
  otherPayer: number;
  /** ADMIN-287: approved claim money above what the bill still owes. */
  approvedAboveBill: number;
  /** ADMIN-287: claim money (approved or pending) above what the bill still owes — reported, never summed. */
  claimAboveBill: number;
}

interface ReceivableQuery {
  type?: 'insurance' | 'corporate' | 'patient';
  search?: string;
}

/**
 * The receivable lines of every open bill: one per party that still owes on
 * it. getCreditSettlements groups them; getReceivableLines lists them for the
 * headline drill-downs — so a headline and the bills it opens can never be
 * summed two different ways (gap 287).
 */
async function loadReceivableLines(tenantId: string, query: ReceivableQuery): Promise<ReceivableLine[]> {
  // Every issued bill still open for SOMEONE. `balanceDue > 0` used to be the
  // filter, which dropped a TPA bill as soon as the patient had paid their
  // share — while the insurer still owed the rest.
  const openBills = await prisma.bill.findMany({
    where: {
      tenantId,
      ...NOT_ADVANCE_BUCKET,
      status: { in: ['pending', 'partially_paid'] },
    },
    include: {
      patient: { select: { id: true, firstName: true, lastName: true, mrn: true, phone: true } },
      insuranceClaims: {
        // Rejected claims owe nothing; cancelled and resubmitted (superseded)
        // claims are void and their replacement carries the money (gap 291).
        where: { status: { notIn: ['rejected', ...CLAIM_VOID_STATUSES] as any } },
        include: {
          policy: {
            include: {
              insurer: { select: { id: true, name: true } },
              tpa: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
    orderBy: { createdAt: 'asc' },
  });
  const breakdowns = await getBillBalanceBreakdowns(prisma, openBills);

  const lines: ReceivableLine[] = [];
  for (const bill of openBills) {
    const bd = breakdowns.get(bill.id);
    if (!bd) continue;
    const claims = bill.insuranceClaims ?? [];
    const claim = claims[0];
    const payer = claim?.policy?.tpa
      ? { key: `tpa:${claim.policy.tpa.id}`, providerType: 'corporate' as const, providerName: claim.policy.tpa.name }
      : claim?.policy?.insurer
        ? { key: `ins:${claim.policy.insurer.id}`, providerType: 'insurance' as const, providerName: claim.policy.insurer.name }
        : null;
    // Each party is chased for its own share (gap item 287).
    // A claim naming no payer has no row to carry an insurer share, so that
    // bill stays whole on the patient row rather than dropping out.
    const split = receivableSplit(payer ? bd : { ...bd, insurerShare: 0 }, claims, { hasClaim: !!payer });
    const p = bill.patient;
    const base = {
      billId: bill.id,
      billNumber: bill.billNumber,
      billDate: bill.createdAt,
      patient: p ? { id: p.id, firstName: p.firstName, lastName: p.lastName, mrn: p.mrn } : null,
    };

    if (payer && split.insurer && split.insurer.outstanding >= 0.01) {
      lines.push({
        ...base,
        providerKey: payer.key,
        providerType: payer.providerType,
        providerName: payer.providerName,
        claimId: claim?.id ?? null,
        claimNumber: claim?.claimNumber ?? null,
        claimStatus: claim ? String(claim.status) : null,
        ...split.insurer,
        ...classifyPayerOutstanding(split.insurer.outstanding, claims as unknown as ClaimMoneyFields[]),
      });
    }
    // Nothing left to chase from the patient on this bill.
    if (split.patient && split.patient.outstanding >= 0.01) {
      // A temporary patient has only a first name by design, and the template
      // literal stringified the missing surname: this row read "Walkin null".
      lines.push({
        ...base,
        providerKey: `pat:${bill.patientId}`,
        providerType: 'patient',
        providerName: fullName(p, 'Patient'),
        providerContact: p?.phone ?? undefined,
        claimId: null,
        claimNumber: null,
        claimStatus: null,
        ...split.patient,
        approvedReceivable: 0,
        awaitingDecision: 0,
        otherPayer: 0,
        approvedAboveBill: 0,
        claimAboveBill: 0,
      });
    }
  }

  // The same type / payer-name filters the grouped list applies.
  const q = query.search?.trim().toLowerCase();
  return lines.filter(
    (l) => (!query.type || l.providerType === query.type) && (!q || l.providerName.toLowerCase().includes(q)),
  );
}

/** What one line contributes to a headline figure. */
function receivableLineFigure(l: ReceivableLine, figure: ReceivableFigure): number {
  if (figure === 'patientOutstanding') return l.providerType === 'patient' ? l.outstanding : 0;
  return l[figure];
}

export async function getCreditSettlements(
  tenantId: string,
  query: {
    type?: 'insurance' | 'corporate' | 'patient';
    status?: string;
    page?: number;
    limit?: number;
    search?: string;
  },
) {
  const { skip, take, page, limit } = getPaginationParams(query as any);
  const lines = await loadReceivableLines(tenantId, query);

  type Row = {
    id: string;
    providerType: 'insurance' | 'corporate' | 'patient';
    providerName: string;
    providerContact?: string;
    totalAdmissions: number;
    claimAmount: number;
    receivedAmount: number;
    adjustedAmount: number;
    disallowedAmount: number;
    writtenOffAmount: number;
    outstandingAmount: number;
    /**
     * Gap 287: the payer outstanding split by claim stage, with the Insurance
     * module's definitions. approved + awaiting + other = outstanding.
     */
    approvedReceivableAmount: number;
    awaitingDecisionAmount: number;
    otherPayerAmount: number;
    /** ADMIN-287: claim figures above what the bills still owe (not part of outstanding). */
    claimAboveBillAmount: number;
    oldestBillDate?: Date;
  };
  const grouped: Record<string, Row> = {};

  for (const l of lines) {
    const g = (grouped[l.providerKey] ??= {
      id: l.providerKey,
      providerType: l.providerType,
      providerName: l.providerName,
      providerContact: l.providerContact,
      totalAdmissions: 0,
      claimAmount: 0,
      receivedAmount: 0,
      adjustedAmount: 0,
      disallowedAmount: 0,
      writtenOffAmount: 0,
      outstandingAmount: 0,
      approvedReceivableAmount: 0,
      awaitingDecisionAmount: 0,
      otherPayerAmount: 0,
      claimAboveBillAmount: 0,
      oldestBillDate: l.billDate,
    });
    g.totalAdmissions += 1;
    g.claimAmount = r2(g.claimAmount + l.billed);
    g.receivedAmount = r2(g.receivedAmount + l.received);
    g.adjustedAmount = r2(g.adjustedAmount + l.adjusted);
    g.disallowedAmount = r2(g.disallowedAmount + l.disallowed);
    g.writtenOffAmount = r2(g.writtenOffAmount + l.writtenOff);
    g.outstandingAmount = r2(g.outstandingAmount + l.outstanding);
    g.approvedReceivableAmount = r2(g.approvedReceivableAmount + l.approvedReceivable);
    g.awaitingDecisionAmount = r2(g.awaitingDecisionAmount + l.awaitingDecision);
    g.otherPayerAmount = r2(g.otherPayerAmount + l.otherPayer);
    g.claimAboveBillAmount = r2(g.claimAboveBillAmount + l.claimAboveBill);
    if (l.billDate < (g.oldestBillDate ?? new Date())) g.oldestBillDate = l.billDate;
  }

  const settlements = Object.values(grouped)
    .map((r) => {
      const ageDays = r.oldestBillDate
        ? Math.floor((Date.now() - r.oldestBillDate.getTime()) / (1000 * 60 * 60 * 24))
        : 0;
      return {
        ...r,
        ageDays,
        tenantId,
        createdAt: formatDateTimeIST(r.oldestBillDate ?? new Date()),
        updatedAt: formatDateTimeIST(new Date()),
      };
    })
    .sort((a, b) => b.outstandingAmount - a.outstandingAmount);

  const total = settlements.length;
  const paginated = settlements.slice(skip, skip + take);

  const sumLines = (figure: ReceivableFigure) => r2(lines.reduce((s, l) => s + receivableLineFigure(l, figure), 0));
  const totalClaim = sumLines('billed');
  const totalReceived = sumLines('received');
  const totalAdjusted = sumLines('adjusted');
  const totalDisallowed = sumLines('disallowed');
  const totalWrittenOff = sumLines('writtenOff');
  const totalOutstanding = sumLines('outstanding');
  const totalPatientOutstanding = sumLines('patientOutstanding');
  const totalApprovedReceivable = sumLines('approvedReceivable');
  const totalAwaitingDecision = sumLines('awaitingDecision');
  const totalOtherPayer = sumLines('otherPayer');
  const totalClaimAboveBill = sumLines('claimAboveBill');
  const totalApprovedAboveBill = r2(lines.reduce((s, l) => s + l.approvedAboveBill, 0));
  const totalPayerOutstanding = r2(totalOutstanding - totalPatientOutstanding);

  // Cancelled bills are not receivables; reported beside the reconciliation so
  // nobody goes looking for them inside it.
  const [cancelledAgg, receivableClaims] = await Promise.all([
    prisma.bill.aggregate({
      where: { tenantId, ...NOT_ADVANCE_BUCKET, status: 'cancelled' },
      _sum: { totalAmount: true },
      _count: { _all: true },
    }),
    // Gap 287: the Insurance → Outstanding figure itself, for the cross-check
    // line — summed by the same helper Insurance uses.
    prisma.insuranceClaim.findMany({
      where: { tenantId, status: { in: [...CLAIM_RECEIVABLE_STATUSES] } },
      select: {
        status: true, claimAmount: true, approvedAmount: true, paidAmount: true, writtenOffAmount: true,
        id: true, claimNumber: true,
        bill: {
          select: {
            id: true, billNumber: true, status: true,
            patient: { select: { firstName: true, lastName: true, mrn: true } },
          },
        },
      },
    }),
  ]);

  const stats = {
    totalProviders: total,
    totalClaim,
    totalReceived,
    totalAdjusted,
    totalDisallowed,
    totalWrittenOff,
    totalOutstanding,
    totalCancelled: r2(toNumber(cancelledAgg?._sum?.totalAmount)),
    cancelledCount: (cancelledAgg as any)?._count?._all ?? 0,
    /** billed - received - adjusted - disallowed - written off - outstanding. Always 0. */
    reconciliationDifference: r2(totalClaim - totalReceived - totalAdjusted - totalDisallowed - totalWrittenOff - totalOutstanding),
    // Gap 287: outstanding = patient + approved receivable + awaiting decision + other payer.
    totalPatientOutstanding,
    totalPayerOutstanding,
    totalApprovedReceivable,
    totalAwaitingDecision,
    totalOtherPayer,
    /** payer outstanding - approved - awaiting - other. Always 0. */
    payerReconciliationDifference: r2(totalPayerOutstanding - totalApprovedReceivable - totalAwaitingDecision - totalOtherPayer),
    /** Insurance → Outstanding over all live claims (ignores the payer-type / search filters). */
    insuranceOutstanding: computeClaimTotals(receivableClaims ?? []).outstanding,
    /** ADMIN-287: claim figures above what the open bills still owe — reported, not summed. */
    totalClaimAboveBill,
    /** ADMIN-287: the approved part of that, which Insurance → Outstanding does count. */
    totalApprovedAboveBill,
    /** ADMIN-287: approved, unpaid claims whose bill is no longer open — the rest of the Insurance difference. */
    insuranceOnClosedBills: claimsOnClosedBills(receivableClaims ?? []),
  };

  return { settlements: paginated, total, page, limit, stats };
}

/**
 * ADMIN-287: Insurance → Outstanding counts an approved, unpaid claim even when
 * its bill is already paid or closed, so Receivables (open bills only) can
 * never show it. Named here, claim by claim, so the difference between the two
 * screens is explained instead of being a bare number.
 */
function claimsOnClosedBills(
  claims: Array<ClaimMoneyFields & {
    id?: string; claimNumber?: string | null;
    bill?: { id: string; billNumber: string; status: unknown; patient?: { firstName: string | null; lastName: string | null; mrn: string | null } | null } | null;
  }>,
) {
  const OPEN = new Set(['pending', 'partially_paid']);
  const rows = claims
    .filter((c) => !OPEN.has(String(c.bill?.status ?? '')))
    .map((c) => ({
      claimId: c.id ?? null,
      claimNumber: c.claimNumber ?? null,
      claimStatus: String(c.status),
      billId: c.bill?.id ?? null,
      billNumber: c.bill?.billNumber ?? null,
      billStatus: c.bill ? String(c.bill.status) : null,
      patientName: c.bill?.patient ? fullName(c.bill.patient, 'Patient') : null,
      mrn: c.bill?.patient?.mrn ?? null,
      outstanding: claimOutstanding(c),
    }))
    .filter((r) => r.outstanding >= 0.01)
    .sort((a, b) => b.outstanding - a.outstanding);
  return {
    count: rows.length,
    amount: r2(rows.reduce((s, r) => s + r.outstanding, 0)),
    claims: rows.slice(0, 50),
  };
}

/**
 * Gap 287: the bills behind one Receivables headline figure, with the same
 * type / search filters as the list, so the drill-down total IS the headline.
 */
export async function getReceivableLines(
  tenantId: string,
  query: ReceivableQuery & { figure?: ReceivableFigure },
) {
  const figure: ReceivableFigure = query.figure ?? 'outstanding';
  const lines = await loadReceivableLines(tenantId, query);
  const rows = lines
    .map((l) => ({
      ...l,
      amount: receivableLineFigure(l, figure),
      ageDays: Math.floor((Date.now() - l.billDate.getTime()) / (1000 * 60 * 60 * 24)),
    }))
    // "Billed" lists every line; the others only lines that contribute.
    .filter((l) => figure === 'billed' || Math.abs(l.amount) >= 0.01);
  return {
    figure,
    count: rows.length,
    total: r2(rows.reduce((s, l) => s + l.amount, 0)),
    lines: rows,
  };
}

/**
 * Bills behind a single provider/patient bucket — used by the credit
 * settlement drill-down so the cashier can pick which invoices to clear.
 */
/**
 * The open bills belonging to ONE payer.
 *
 * `providerId` is `ins:<insurerId>` | `tpa:<tpaId>` | `pat:<patientId>` — the
 * key the receivables list hands back. Extracted so that reading a payer's
 * bills and settling against them can never disagree about which bills are
 * theirs; settleCredit used to build no filter at all.
 */
function creditProviderBillWhere(tenantId: string, providerId: string) {
  const [kind, id] = providerId.split(':');
  if (!id) throw AppError.badRequest('Invalid provider key');

  // Patient rows chase the patient balance; payer rows chase what the payer
  // still owes, which a zero PATIENT balance does not rule out (gap item 287).
  const base: any = {
    tenantId,
    ...NOT_ADVANCE_BUCKET,
    status: { in: ['pending', 'partially_paid'] },
    ...(kind === 'pat' ? { balanceDue: { gt: 0 } } : {}),
  };

  if (kind === 'ins') return { ...base, insuranceClaims: { some: { policy: { insurerId: id } } } };
  if (kind === 'tpa') return { ...base, insuranceClaims: { some: { policy: { tpaId: id } } } };
  // A patient also owes their share of an insurer-split bill (gap item 287) —
  // the Receivables patient row now carries it, so its drill-down must list
  // it. A claim with no recorded split still belongs wholly to the payer.
  if (kind === 'pat') {
    return {
      ...base,
      patientId: id,
      OR: [{ insuranceClaims: { none: {} } }, { insuranceCoveredAmount: { gt: 0 } }],
    };
  }
  throw AppError.badRequest('Unknown provider kind');
}

export async function getCreditSettlementBills(
  tenantId: string,
  providerId: string,
) {
  const where = creditProviderBillWhere(tenantId, providerId);

  const bills = await prisma.bill.findMany({
    where,
    include: {
      patient: { select: { id: true, firstName: true, lastName: true, mrn: true, phone: true } },
      insuranceClaims: {
        take: 1,
        include: { policy: { include: { insurer: true, tpa: true } } },
      },
    },
    orderBy: { createdAt: 'asc' },
  });

  const breakdowns = await getBillBalanceBreakdowns(prisma, bills);
  return bills.map((b) => ({
    id: b.id,
    billNumber: b.billNumber,
    patient: b.patient,
    totalAmount: toNumber(b.totalAmount),
    amountPaid: toNumber(b.amountPaid),
    balanceDue: toNumber(b.balanceDue),
    balanceBreakdown: breakdowns.get(b.id) ?? null,
    createdAt: b.createdAt,
    ageDays: Math.floor((Date.now() - b.createdAt.getTime()) / (1000 * 60 * 60 * 24)),
    insurer: b.insuranceClaims[0]?.policy?.insurer?.name ?? null,
    tpa: b.insuranceClaims[0]?.policy?.tpa?.name ?? null,
  }));
}

export async function settleCredit(
  tenantId: string,
  userId: string,
  providerId: string,
  data: { amount: number; method?: string; notes?: string },
) {
  if (!(data.amount > 0)) throw AppError.badRequest('Settlement amount must be greater than zero');

  // Only THIS payer's bills. The provider key was accepted and then thrown
  // away: the query filtered on nothing but "unpaid", so recording that an
  // insurer had paid ₹50,000 spread that money over the oldest open bills in
  // the whole hospital — including self-pay patients who owe it themselves and
  // other insurers' claims. Money landed on the wrong accounts entirely.
  const bills = await prisma.bill.findMany({
    where: creditProviderBillWhere(tenantId, providerId),
    orderBy: { createdAt: 'asc' },
  });

  // What THIS payer owes on each bill, from the shared breakdown (gap items
  // 286, 287): a patient owes their balance; an insurer owes its outstanding
  // share (or the whole unpaid bill where no split was recorded).
  const isPayer = !providerId.startsWith('pat:');
  const breakdowns = await getBillBalanceBreakdowns(prisma, bills);
  const owedBy = (billId: string, fallback: number) => {
    const bd = breakdowns.get(billId);
    if (!bd) return fallback;
    if (!isPayer) return bd.balance;
    return bd.insurerShare > 0 ? bd.insurerOutstanding : bd.totalOutstanding;
  };

  const totalOutstanding = r2(bills.reduce((s, b) => s + owedBy(b.id, toNumber(b.balanceDue)), 0));
  if (data.amount > totalOutstanding) {
    throw AppError.badRequest(
      `This payer owes ${totalOutstanding}; cannot settle ${data.amount} against them.`,
    );
  }

  let remaining = data.amount;

  for (const bill of bills) {
    if (remaining <= 0) break;
    const balance = owedBy(bill.id, toNumber(bill.balanceDue));
    if (balance <= 0) continue;
    const payAmount = r2(Math.min(remaining, balance));
    // Insurer money on a split bill is recorded as an insurer remittance, so
    // it settles the insurer's share and never the patient's.
    const splitPayer = isPayer && (breakdowns.get(bill.id)?.insurerShare ?? 0) > 0;

    const receiptNumber = await generateReceiptNumber(tenantId);

    await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          tenantId,
          billId: bill.id,
          patientId: bill.patientId,
          amount: payAmount,
          paymentMethod: (splitPayer ? 'insurance' : mapPaymentMethod(data.method || 'bank_transfer')) as any,
          notes: data.notes || `Credit settlement for ${providerId}`,
          status: 'completed',
          paymentDate: new Date(),
          processedBy: userId,
        },
      });

      await tx.receipt.create({
        data: {
          tenantId,
          receiptNumber,
          paymentId: payment.id,
          receiptDate: new Date(),
          amount: payAmount,
        },
      });

      // Settle from the ledger the payment above just joined, not from the
      // figure read before this loop started — same stale-read class as the
      // counter payment path.
      await applyPaymentToBill(tx, bill.id);
    });

    remaining -= payAmount;
  }

  const settledAmount = r2(data.amount - remaining);
  logger.info({ tenantId, providerId, settledAmount }, 'Credit settled against payer');
  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'payment',
    entityId: providerId,
    description: `Credit settlement of ₹${settledAmount} recorded against ${providerId} across ${bills.length} open bill(s)`,
    reason: data.notes,
    newValues: { providerId, amount: settledAmount, method: data.method ?? 'bank_transfer' },
  });

  return { settledAmount, provider: providerId };
}

// --- Service Tariffs ---

/**
 * Approve a service tariff's GST classification — the auditor's sign-off.
 *
 * `gstApproved` is READ in two places and was WRITTEN nowhere, which made it
 * permanently false on every tariff. That is not merely a missing feature: the
 * IP charge path reads
 *
 *     itemRatePercent: tariff.gstApproved ? tariff.gstRatePercent : (data.taxRate ?? null)
 *
 * so because approval was impossible, the tariff's own configured rate was
 * DISCARDED on every charge and a rate from the request stood in its place.
 * The one control the report puts on classification — "the hospital's auditor
 * signs off the mapping" — was inert, and the field it hangs on made things
 * worse rather than doing nothing.
 *
 * Deliberately its own function rather than a field on update: approving a
 * classification is a different act from editing a price, done by a different
 * person, and it records who and when.
 */
export async function setServiceTariffGstApproval(
  tenantId: string,
  userId: string,
  tariffId: string,
  approved: boolean,
) {
  const tariff = await prisma.serviceTariff.findFirst({ where: { id: tariffId, tenantId } });
  if (!tariff) throw AppError.notFound('Service tariff not found');

  // Approving a classification that carries a rate the law does not recognise
  // would be signing off an invoice the portal will reject.
  let legalRate = true;
  if (approved && Number(tariff.gstRatePercent) > 0) {
    const { checkSlabRate, describeSlabs } = await import('../../shared/gst-slabs');
    const { legal, slabs } = await checkSlabRate(Number(tariff.gstRatePercent));
    legalRate = legal;
    if (!legal) {
      throw AppError.badRequest(
        `${Number(tariff.gstRatePercent)}% is not a legal GST slab, so this classification ` +
          `cannot be approved. Legal rates today are ${describeSlabs(slabs)}.`,
      );
    }
  }
  if (approved && !tariff.gstTreatment) {
    throw AppError.badRequest(
      'Set the tax treatment (taxable / exempt / nil-rated) before approving this classification.',
    );
  }
  // #358: a scan's purpose and its rate have to say the same thing.
  if (approved && String(tariff.category) === 'radiology') {
    const problem = radiologyApprovalProblem(tariff, legalRate);
    if (problem) throw AppError.badRequest(`${tariff.serviceName} cannot be approved. ${problem}.`);
  }

  const updated = await prisma.serviceTariff.update({
    where: { id: tariffId },
    data: { gstApproved: approved },
    select: {
      id: true, serviceName: true, sacCode: true, gstTreatment: true,
      gstRatePercent: true, isCosmetic: true, gstApproved: true,
    },
  });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'service_tariff',
    entityId: tariffId,
    description: approved
      ? `GST classification of ${updated.serviceName} approved — ${updated.gstTreatment ?? 'no treatment'} ${Number(updated.gstRatePercent)}%${updated.sacCode ? `, SAC ${updated.sacCode}` : ''}`
      : `GST approval of ${updated.serviceName} withdrawn`,
    oldValues: { gstApproved: tariff.gstApproved },
    newValues: {
      gstApproved: approved, gstTreatment: updated.gstTreatment, gstRatePercent: Number(updated.gstRatePercent),
      sacCode: updated.sacCode, isCosmetic: updated.isCosmetic,
    },
  });
  logger.info(
    { tenantId, tariffId, approved, by: userId },
    approved ? 'Service tariff GST classification approved' : 'Service tariff GST approval withdrawn',
  );
  return updated;
}

export interface RadiologyApprovalResult {
  approved: Array<{ id: string; serviceName: string }>;
  skipped: Array<{ id: string; serviceName: string | null; reason: string }>;
}

/**
 * #358: the finance / GST admin approves the studies THEY selected as diagnostic,
 * exempt at 0%. Row by row: one that cannot be a diagnostic 0% (marked cosmetic,
 * or carrying a rate) is left alone and named, never quietly zeroed.
 */
export async function approveRadiologyDiagnostic(
  tenantId: string,
  userId: string,
  tariffIds: string[],
): Promise<RadiologyApprovalResult> {
  const ids = [...new Set(tariffIds)];
  if (!ids.length) throw AppError.badRequest('Select at least one study to approve');
  const tariffs = await prisma.serviceTariff.findMany({ where: { tenantId, id: { in: ids }, category: 'radiology' } });
  const byId = new Map(tariffs.map((t) => [t.id, t]));
  const out: RadiologyApprovalResult = { approved: [], skipped: [] };

  for (const id of ids) {
    const t = byId.get(id);
    if (!t) {
      out.skipped.push({ id, serviceName: null, reason: 'Not a radiology study of this hospital' });
      continue;
    }
    if (t.isCosmetic) {
      out.skipped.push({ id, serviceName: t.serviceName, reason: 'Marked cosmetic / non-medical: approve it with its own rate and SAC' });
      continue;
    }
    const problem = radiologyApprovalProblem(t, true);
    if (problem) {
      out.skipped.push({ id, serviceName: t.serviceName, reason: problem });
      continue;
    }
    if (t.gstApproved && t.gstTreatment) {
      out.skipped.push({ id, serviceName: t.serviceName, reason: 'Already approved' });
      continue;
    }
    // Conditional on what was read: if somebody re-classified the row meanwhile,
    // this approval is not of that.
    const done = await prisma.serviceTariff.updateMany({
      where: { id, tenantId, isCosmetic: false, gstRatePercent: 0, gstTreatment: t.gstTreatment },
      data: { gstTreatment: t.gstTreatment ?? 'exempt', gstApproved: true },
    });
    if (done.count === 0) {
      out.skipped.push({ id, serviceName: t.serviceName, reason: 'Changed by someone else — refresh and check it again' });
      continue;
    }
    out.approved.push({ id, serviceName: t.serviceName });
    // Gap item 279: a study approved with no treatment becomes exempt — a
    // treatment change, so it goes in the item change log too.
    if (!t.gstTreatment) {
      const { recordItemRateChange } = await import('../gst/gst-rate-log');
      await recordItemRateChange({
        tenantId, itemType: 'service', itemId: id, itemName: t.serviceName, changedBy: userId,
        before: { rate: Number(t.gstRatePercent ?? 0), code: t.sacCode, treatment: null },
        after: { rate: Number(t.gstRatePercent ?? 0), code: t.sacCode, treatment: 'exempt' },
        reason: 'Approved as a diagnostic scan',
      });
    }
    await writeAudit({
      tenantId,
      userId,
      action: 'update',
      entityType: 'service_tariff',
      entityId: id,
      description: `${t.serviceName} approved as a diagnostic scan — exempt, GST 0%`,
      oldValues: { gstApproved: t.gstApproved, gstTreatment: t.gstTreatment },
      newValues: { gstApproved: true, gstTreatment: t.gstTreatment ?? 'exempt', gstRatePercent: 0 },
    });
  }
  logger.info({ tenantId, by: userId, approved: out.approved.length, skipped: out.skipped.length }, 'Radiology GST approved as diagnostic');
  return out;
}

/**
 * #358: what may be SAVED on a radiology study. Incomplete is allowed — it just
 * cannot be approved — but a contradiction or an illegal value is not.
 */
async function assertRadiologyClassification(t: {
  serviceName?: string | null; isCosmetic?: boolean | null; gstTreatment?: string | null;
  gstRatePercent?: unknown; sacCode?: string | null;
}) {
  const rate = Number(t.gstRatePercent ?? 0);
  const sac = String(t.sacCode ?? '').trim();
  if (sac && !/^\d{6}$/.test(sac)) throw AppError.badRequest('A SAC code is 6 digits');
  if (!t.isCosmetic) {
    if (rate > 0 || t.gstTreatment === 'taxable') {
      throw AppError.badRequest('A diagnostic scan is exempt (0%). Mark it cosmetic / non-medical to set a GST rate.');
    }
    return;
  }
  if (t.gstTreatment && t.gstTreatment !== 'taxable') {
    throw AppError.badRequest('A cosmetic / non-medical scan is taxable: its treatment cannot be exempt, nil-rated or non-GST.');
  }
  if (rate > 0) {
    const { checkSlabRate, describeSlabs } = await import('../../shared/gst-slabs');
    const { legal, slabs } = await checkSlabRate(rate);
    if (!legal) throw AppError.badRequest(`${rate}% is not a legal GST slab. Legal rates today are ${describeSlabs(slabs)}.`);
  }
}

/**
 * Gap 352: ₹0 is a real price only where "no charge" means something — a
 * surgery or procedure. Elsewhere a zero tariff is still refused, and OT
 * component charges belong on surgery/procedure tariffs alone.
 */
const OT_PRICED_CATEGORIES = new Set(['surgery', 'procedure']);
const OT_COMPONENT_FIELDS = ['otTheatreCharge', 'otSurgeonCharge', 'otAnaesthesiaCharge', 'otAssistantCharge'] as const;
function assertTariffPricing(category: string, basePrice: unknown, data: Record<string, unknown>) {
  const otPriced = OT_PRICED_CATEGORIES.has(category);
  if (basePrice !== undefined && Number(basePrice) === 0 && !otPriced) {
    throw AppError.badRequest('Base price must be positive');
  }
  if (!otPriced && OT_COMPONENT_FIELDS.some((f) => data[f] != null)) {
    throw AppError.badRequest('Theatre / surgeon / anaesthesia charges apply to surgery and procedure tariffs only');
  }
}
function otComponentData(data: Record<string, unknown>) {
  const out: Record<string, number | null> = {};
  for (const f of OT_COMPONENT_FIELDS) if (data[f] !== undefined) out[f] = data[f] as number | null;
  return out;
}
/**
 * Gap 352 (retest): when any component is configured, Complete bills the
 * components and never the base price — so the base price is kept equal to
 * their total. Otherwise the tariff list showed ₹18,000 while the case billed
 * ₹15,000 (theatre + surgeon). Null when no component is set.
 */
export function otComponentTotal(components: Record<string, unknown>): number | null {
  const set = OT_COMPONENT_FIELDS.map((f) => components[f]).filter((v) => v !== null && v !== undefined && v !== '');
  if (!set.length) return null;
  return Math.round(set.reduce((sum: number, v) => sum + Number(v), 0) * 100) / 100;
}

export async function createServiceTariff(tenantId: string, data: CreateServiceTariffInput) {
  assertTariffPricing(mapToServiceTariffCategory(data.category), data.basePrice, data as Record<string, unknown>);
  // Check for duplicate serviceCode within tenant
  if (data.code) {
    const existing = await prisma.serviceTariff.findFirst({
      where: { tenantId, serviceCode: data.code },
    });

    if (existing) {
      throw AppError.conflict('A service tariff with this code already exists');
    }
  }
  if (mapToServiceTariffCategory(data.category) === 'radiology') {
    await assertRadiologyClassification({
      isCosmetic: (data as any).isCosmetic,
      gstTreatment: (data as any).gstTreatment,
      gstRatePercent: data.taxRate ?? 0,
      sacCode: (data as any).sacCode,
    });
  }

  const tariff = await prisma.serviceTariff.create({
    data: {
      tenantId,
      serviceName: data.name,
      serviceCode: data.code,
      category: mapToServiceTariffCategory(data.category) as any,
      basePrice: otComponentTotal(data as Record<string, unknown>) ?? data.basePrice,
      gstRatePercent: data.taxRate ?? 0,
      // The tariff's GST classification, which nothing could set. `sacCode`,
      // `gstTreatment` and `isCosmetic` are columns the resolution chain reads —
      // the SAC decides the rate for a service, and the cosmetic flag is the
      // whole of how a hospital tells an exempt procedure from an 18% one — and
      // neither create nor update ever wrote any of them.
      sacCode: (data as any).sacCode ?? null,
      gstTreatment: (data as any).gstTreatment ?? null,
      isCosmetic: (data as any).isCosmetic ?? false,
      // G-3: when this classification starts to apply.
      gstEffectiveFrom: (data as any).gstEffectiveFrom ? new Date((data as any).gstEffectiveFrom) : null,
      modality:
        (data as any).modality ??
        (mapToServiceTariffCategory(data.category) === 'radiology'
          ? deriveImagingModality(data.name)
          : null),
      isActive: data.isActive ?? true,
      ...otComponentData(data as Record<string, unknown>),
    },
  });

  logger.info({ tenantId, tariffId: tariff.id }, 'Service tariff created');
  // Gap item 279: every GST rate / SAC / treatment change leaves an audit row.
  void import('../gst/gst-rate-log').then((m) => m.recordItemRateChange({
    tenantId, itemType: 'service', itemId: tariff.id, itemName: tariff.serviceName, before: null,
    after: { rate: Number(tariff.gstRatePercent), code: tariff.sacCode, treatment: tariff.gstTreatment },
    reason: m.pickRateChangeReason(data, 'Service tariff created'),
  })).catch(() => undefined);
  return tariff;
}

export async function getServiceTariffs(tenantId: string, query: any) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.category) where.category = mapToServiceTariffCategory(query.category);
  if (query.isActive !== undefined) where.isActive = query.isActive;

  if (query.search) {
    where.OR = [
      { serviceName: { contains: query.search, mode: 'insensitive' } },
      { serviceCode: { contains: query.search, mode: 'insensitive' } },
    ];
  }

  const [tariffs, total] = await Promise.all([
    prisma.serviceTariff.findMany({
      where,
      skip,
      take,
      orderBy: { serviceName: 'asc' },
    }),
    prisma.serviceTariff.count({ where }),
  ]);

  return { tariffs, total, page, limit };
}

export async function updateServiceTariff(
  tenantId: string,
  id: string,
  data: UpdateServiceTariffInput,
  userId?: string,
) {
  const existing = await prisma.serviceTariff.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Service tariff not found');
  }

  // Check for duplicate code if code is being changed
  if (data.code && data.code !== existing.serviceCode) {
    const duplicate = await prisma.serviceTariff.findFirst({
      where: { tenantId, serviceCode: data.code, id: { not: id } },
    });
    if (duplicate) {
      throw AppError.conflict('A service tariff with this code already exists');
    }
  }

  const updateData: any = {};
  if (data.name !== undefined) updateData.serviceName = data.name;
  if (data.code !== undefined) updateData.serviceCode = data.code;
  if (data.category !== undefined) updateData.category = mapToServiceTariffCategory(data.category);
  if (data.basePrice !== undefined) updateData.basePrice = data.basePrice;
  // Gap 352: zero price / OT components only on surgery & procedure tariffs.
  assertTariffPricing(
    data.category !== undefined ? mapToServiceTariffCategory(data.category) : String(existing.category),
    data.basePrice,
    data as Record<string, unknown>,
  );
  Object.assign(updateData, otComponentData(data as Record<string, unknown>));
  {
    const merged: Record<string, unknown> = {};
    for (const f of OT_COMPONENT_FIELDS) merged[f] = f in updateData ? updateData[f] : (existing as any)[f];
    const componentTotal = otComponentTotal(merged);
    if (componentTotal !== null) updateData.basePrice = componentTotal;
  }
  if (data.taxRate !== undefined) updateData.gstRatePercent = data.taxRate;
  // The GST classification. Changing any of it WITHDRAWS the approval: an
  // auditor signed off the classification that was there, not whatever it
  // becomes afterwards.
  const gstFields = ['sacCode', 'gstTreatment', 'isCosmetic'] as const;
  let classificationChanged = data.taxRate !== undefined && data.taxRate !== Number(existing.gstRatePercent);
  for (const f of gstFields) {
    if ((data as any)[f] === undefined) continue;
    updateData[f] = (data as any)[f];
    if ((data as any)[f] !== (existing as any)[f]) classificationChanged = true;
  }
  // G-3: moving the effective date is a change to the classification too.
  if ((data as any).gstEffectiveFrom !== undefined) {
    const next = (data as any).gstEffectiveFrom ? new Date((data as any).gstEffectiveFrom) : null;
    updateData.gstEffectiveFrom = next;
    const prev = (existing as any).gstEffectiveFrom as Date | null;
    if ((prev?.getTime() ?? null) !== (next?.getTime() ?? null)) classificationChanged = true;
  }
  if (classificationChanged && existing.gstApproved) updateData.gstApproved = false;
  // #358: only when the classification itself moves — an old row that carries a
  // rate on a diagnostic study can still have its price or name edited.
  if (classificationChanged && (updateData.category ?? String(existing.category)) === 'radiology') {
    await assertRadiologyClassification({
      isCosmetic: updateData.isCosmetic ?? existing.isCosmetic,
      gstTreatment: updateData.gstTreatment !== undefined ? updateData.gstTreatment : existing.gstTreatment,
      gstRatePercent: updateData.gstRatePercent ?? existing.gstRatePercent,
      sacCode: updateData.sacCode !== undefined ? updateData.sacCode : existing.sacCode,
    });
  }
  if (data.isActive !== undefined) updateData.isActive = data.isActive;
  if ((data as any).modality !== undefined) {
    updateData.modality = (data as any).modality;
  } else if (data.name !== undefined && existing.category === ('radiology' as any)) {
    // Re-derive the modality when a radiology service is renamed.
    updateData.modality = deriveImagingModality(data.name) as any;
  }

  const tariff = await prisma.serviceTariff.update({
    where: { id },
    data: updateData,
  });

  logger.info({ tenantId, tariffId: id }, 'Service tariff updated');
  // #264: switching a service off or on is logged with who did it.
  if (data.isActive !== undefined && data.isActive !== existing.isActive) {
    void writeAudit({
      tenantId,
      userId,
      action: 'update',
      entityType: 'service_tariff',
      entityId: id,
      description: `${data.isActive ? 'Reactivated' : 'Deactivated'} service ${tariff.serviceName}`,
      oldValues: { isActive: existing.isActive },
      newValues: { isActive: data.isActive },
    });
  }
  // Gap item 279: every GST rate / SAC / treatment change leaves an audit row.
  void import('../gst/gst-rate-log').then((m) => m.recordItemRateChange({
    tenantId, itemType: 'service', itemId: id, itemName: tariff.serviceName,
    before: { rate: Number(existing.gstRatePercent), code: existing.sacCode, treatment: existing.gstTreatment },
    after: { rate: Number(tariff.gstRatePercent), code: tariff.sacCode, treatment: tariff.gstTreatment },
    reason: m.pickRateChangeReason(data, 'Service tariff edited'),
  })).catch(() => undefined);
  return tariff;
}

export async function deleteServiceTariff(tenantId: string, id: string) {
  const existing = await prisma.serviceTariff.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Service tariff not found');
  }

  // The BillItem → ServiceTariff relation is optional (onDelete: SetNull), so
  // removing a tariff keeps historical bill lines intact (they just lose the
  // catalog link). Hard-delete so it disappears from the modality catalog.
  await prisma.serviceTariff.delete({ where: { id } });

  logger.info({ tenantId, tariffId: id }, 'Service tariff deleted');
  return { id };
}

// --- Bills ---

export async function createBill(tenantId: string, userId: string, data: CreateBillInput) {
  // Verify patient exists
  const patient = await prisma.patient.findFirst({
    where: { id: data.patientId, tenantId },
  });

  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  const billNumber = await generateBillNumber(tenantId);

  const bill = await prisma.bill.create({
    data: {
      tenantId,
      billNumber,
      patientId: data.patientId,
      visitId: data.visitId,
      admissionId: data.admissionId,
      billDate: new Date(),
      status: 'draft',
      generatedBy: userId,
      subtotal: 0,
      taxAmount: 0,
      discountAmount: 0,
      totalAmount: 0,
      insuranceCoveredAmount: 0,
      patientPayableAmount: 0,
      amountPaid: 0,
      balanceDue: 0,
    },
    include: {
      patient: {
        select: { id: true, mrn: true, firstName: true, lastName: true },
      },
    },
  });

  logger.info({ tenantId, billId: bill.id, billNumber }, 'Bill created');
  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'bill',
    entityId: bill.id,
    description: `Bill ${billNumber} raised for ${fullName(patient)} (${patient.mrn ?? 'no MRN'})`,
    newValues: { billNumber, patientId: data.patientId, status: 'draft' },
  });
  return bill;
}

export async function getBills(tenantId: string, query: GetBillsQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId, ...NOT_ADVANCE_BUCKET };

  if (query.patientId) where.patientId = query.patientId;
  if (query.status) where.status = query.status;
  // A draft is still being assembled at the counter, not an issued bill
  // (gap item 288). An explicit `status` wins.
  else if (query.finalised === 'true') where.status = { not: 'draft' };
  // IP vs OP: IP bills are admission-scoped (admissionId set); OP are not.
  if (query.billType === 'ip') where.admissionId = { not: null };
  else if (query.billType === 'op') {
    where.admissionId = null;
    // Nor an IP running bill that lost its admission link, nor the lab /
    // imaging bill raised on an IP stay's visit (gap item 288). Null-safe: a
    // counter bill has no visit at all.
    where.AND = [
      { billNumber: { not: { startsWith: 'IPW-' } } },
      { OR: [{ visitId: null }, { visit: { visitType: 'op' } }] },
    ];
  }

  if (query.fromDate) {
    where.createdAt = { ...where.createdAt, gte: istDayStart(query.fromDate) };
  }
  if (query.toDate) {
    where.createdAt = { ...where.createdAt, lte: istDayEnd(query.toDate) };
  }

  if (query.search) {
    where.OR = [
      { billNumber: { contains: query.search, mode: 'insensitive' } },
      { patient: { firstName: { contains: query.search, mode: 'insensitive' } } },
      { patient: { lastName: { contains: query.search, mode: 'insensitive' } } },
      { patient: { mrn: { contains: query.search, mode: 'insensitive' } } },
    ];
  }

  const [bills, total] = await Promise.all([
    prisma.bill.findMany({
      where,
      skip,
      take,
      include: {
        patient: {
          select: { id: true, mrn: true, firstName: true, lastName: true, phone: true },
        },
        // IP context + insurance category so the billing counter knows an IP
        // patient is "insurance"/"corporate" and can offer Transfer-to-TPA.
        admission: {
          select: {
            id: true, billingCategory: true, status: true, depositAmount: true,
            ward: { select: { name: true } },
            bed: { select: { bedNumber: true } },
          },
        },
        // Latest claim (if transferred to TPA) → covered / paid / outstanding.
        insuranceClaims: {
          select: {
            id: true, claimNumber: true, status: true, claimAmount: true,
            approvedAmount: true, coveredAmount: true, patientShare: true,
            paidAmount: true, outstandingAmount: true,
            policy: { select: { id: true, policyNumber: true, insurer: { select: { name: true } }, tpa: { select: { name: true } } } },
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.bill.count({ where }),
  ]);

  // Every list shows the same balance, with what it is made of (gap item 286).
  const breakdowns = await getBillBalanceBreakdowns(prisma, bills);
  const withBalance = bills.map((b) => ({ ...b, balanceBreakdown: breakdowns.get(b.id) ?? null }));

  return { bills: withBalance, total, page, limit };
}

export async function getBillById(tenantId: string, id: string) {
  const bill = await prisma.bill.findFirst({
    where: { id, tenantId },
    include: {
      patient: {
        select: {
          id: true,
          mrn: true,
          firstName: true,
          lastName: true,
          phone: true,
          email: true,
          addressLine1: true,
          city: true,
        },
      },
      billItems: {
        include: {
          serviceTariff: {
            select: { id: true, serviceName: true, serviceCode: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      },
      payments: {
        orderBy: { createdAt: 'desc' },
      },
      insuranceClaims: {
        select: { id: true, claimNumber: true, status: true },
        orderBy: { createdAt: 'desc' },
      },
    },
  });

  if (!bill) {
    throw AppError.notFound('Bill not found');
  }

  const breakdowns = await getBillBalanceBreakdowns(prisma, [bill]);
  return { ...bill, ...billReopenState(bill), balanceBreakdown: breakdowns.get(bill.id) ?? null };
}

type BillReopenStateInput = {
  status: string;
  amountPaid: Decimal | number | string;
  payments: Array<{ status: string; amount: Decimal | number | string }>;
  insuranceClaims: Array<{ status: string; claimNumber?: string | null }>;
};

/**
 * One definition of whether an issued bill may return to draft. This is sent
 * with the bill and reused by the mutation, so the screen never advertises an
 * action that the server is guaranteed to reject.
 */
function billReopenState(bill: BillReopenStateInput): {
  canReopen: boolean;
  reopenBlockedReason: string | null;
} {
  if (bill.status === 'draft') {
    return { canReopen: false, reopenBlockedReason: 'This bill is already open for editing.' };
  }

  if (bill.status !== 'pending') {
    return {
      canReopen: false,
      reopenBlockedReason: `A ${bill.status.replace(/_/g, ' ')} bill cannot be reopened.`,
    };
  }

  // Rejected/cancelled claims no longer have a live financial workflow. Every
  // other state — especially approved/settled — must keep the issued bill
  // immutable so its TPA ledger continues to reconcile.
  const activeClaim = bill.insuranceClaims.find(
    (claim) => claim.status !== 'rejected' && claim.status !== 'cancelled',
  );
  if (activeClaim) {
    const claimLabel = activeClaim.claimNumber ? ` ${activeClaim.claimNumber}` : '';
    return {
      canReopen: false,
      reopenBlockedReason:
        `This bill is linked to TPA claim${claimLabel} (${activeClaim.status.replace(/_/g, ' ')}). ` +
        'Use the IP ledger for new charges or the insurance adjustment flow; the issued bill cannot be changed.',
    };
  }

  // Failed/reversed attempts do not represent money held by the hospital.
  // Pending or completed rows do, including an applied admission advance even
  // when amountPaid was later redistributed by an insurance split.
  const activePayment = bill.payments.find(
    (payment) =>
      payment.status !== 'failed' &&
      payment.status !== 'reversed' &&
      Number(payment.amount) > 0,
  );
  if (Number(bill.amountPaid) > 0 || activePayment) {
    return {
      canReopen: false,
      reopenBlockedReason:
        'This bill already has a payment or applied advance. Reverse it before reopening the bill.',
    };
  }

  return { canReopen: true, reopenBlockedReason: null };
}

/**
 * The date the return period is judged on: the bill's own date, not today.
 *
 * A bill raised in September belongs to September however long afterwards
 * somebody tries to edit it — which is the whole point of locking a period.
 */
async function billDateOf(tenantId: string, billId: string): Promise<Date | null> {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    select: { billDate: true },
  });
  return bill?.billDate ?? null;
}

export async function addBillItem(tenantId: string, billId: string, data: AddBillItemInput) {
  // Section 6.10 — a bill inside a filed-and-locked return period cannot be
  // changed. The correction is a credit note in the current period.
  await assertPeriodOpen(tenantId, (await billDateOf(tenantId, billId)), 'a charge on this bill');
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
  });

  if (!bill) {
    throw AppError.notFound('Bill not found');
  }

  if (bill.status !== 'draft') {
    throw AppError.badRequest('Can only add items to draft bills');
  }

  // If service tariff is provided, verify it exists
  let tariff: Awaited<ReturnType<typeof prisma.serviceTariff.findFirst>> = null;
  if (data.serviceTariffId) {
    tariff = await prisma.serviceTariff.findFirst({
      where: { id: data.serviceTariffId, tenantId },
    });
    if (!tariff) {
      throw AppError.notFound('Service tariff not found');
    }
  }

  const unitPrice = data.unitPrice;
  const quantity = data.quantity;
  const discountAmount = data.discount ?? 0;
  const discountPercent = unitPrice > 0 ? (discountAmount / (quantity * unitPrice)) * 100 : 0;

  // The rate comes from the tariff the line is for, not from the request.
  // A rate typed at the counter is how this hospital ended up with
  // registration fees at 10%, procedures at 2% and "other" at 2% — none of
  // which are rates that exist in law. `data.taxRate` is still accepted for a
  // free-text line with no tariff behind it, but such a line is flagged for
  // resolution rather than quietly billed.
  const resolver = await taxResolverFor(tenantId, bill.billDate ?? new Date());
  const priced = resolver.price(
    {
      kind: tariff ? supplyKindForCategory(String(tariff.category)) : 'other',
      // G-3: SAC, treatment and rate come from the service tariff.
      ...tariffTaxContext(tariff, bill.billDate ?? new Date()),
      ...(tariff ? {} : { itemRatePercent: data.taxRate ?? null }),
    },
    { unitPrice, quantity, discountAmount },
  );

  const item = await prisma.billItem.create({
    data: {
      billId,
      serviceTariffId: data.serviceTariffId,
      description: data.description,
      category: tariff ? (String(tariff.category) as any) : 'other',
      quantity,
      unitPrice,
      discountPercent,
      discountAmount,
      ...billItemTaxFields(priced),
    },
  });

  // Recalculate bill totals
  await recalculateBillTotals(billId);

  logger.info({ tenantId, billId, itemId: item.id }, 'Bill item added');
  return item;
}

// Front-desk edit of a draft bill's line — change any of description / qty /
// unit price / discount / tax, then recompute the line and the bill totals.
export async function updateBillItem(
  tenantId: string,
  billId: string,
  itemId: string,
  data: UpdateBillItemInput,
) {
  // Section 6.10 — a bill inside a filed-and-locked return period cannot be
  // changed. The correction is a credit note in the current period.
  await assertPeriodOpen(tenantId, (await billDateOf(tenantId, billId)), 'a charge on this bill');
  const bill = await prisma.bill.findFirst({ where: { id: billId, tenantId } });
  if (!bill) throw AppError.notFound('Bill not found');
  if (bill.status !== 'draft') throw AppError.badRequest('Can only edit items on draft bills');

  const item = await prisma.billItem.findFirst({ where: { id: itemId, billId } });
  if (!item) throw AppError.notFound('Bill item not found');

  const quantity = data.quantity ?? item.quantity;
  const unitPrice = data.unitPrice ?? Number(item.unitPrice);
  const discountAmount = data.discount ?? Number(item.discountAmount);
  const discountPercent = unitPrice > 0 ? (discountAmount / (quantity * unitPrice)) * 100 : 0;

  // Editing quantity or price re-prices the line, and the tax has to follow it.
  // The classification the line was WRITTEN with is kept — its code, treatment
  // and the rule that decided them — so an edit changes the money without
  // silently re-classifying the supply.
  const resolver = await taxResolverFor(tenantId, bill.billDate ?? new Date());
  const priced = resolver.price(
    {
      kind: supplyKindForCategory(String(item.category)),
      hsnCode: item.hsnSacCode,
      itemRatePercent: data.taxRate ?? Number(item.taxPercent),
      itemTreatment: (item.gstTreatment as any) ?? (Number(item.taxPercent) > 0 ? 'taxable' : null),
      itemApproved: true,
      taxInclusive: item.taxInclusive,
    },
    { unitPrice, quantity, discountAmount },
  );
  // A line held for its GST stays held: changing the price is not an answer to
  // "which rate" — otherwise an edit would release a cosmetic scan at 0%.
  const stillHeld = item.requiresTaxResolution === true && !(Number(data.taxRate ?? 0) > 0);

  const updated = await prisma.billItem.update({
    where: { id: itemId },
    data: {
      description: data.description ?? item.description,
      quantity,
      unitPrice,
      discountPercent,
      discountAmount,
      ...billItemTaxFields(priced),
      ...(stillHeld
        ? { requiresTaxResolution: true, rateSource: item.rateSource, taxReason: item.taxReason }
        : // Which rule decided the line has not changed, so a warning that hangs
          // on it must not disappear because somebody corrected a quantity.
          item.taxReason === DIAGNOSTIC_UNAPPROVED_REASON
          ? { taxReason: item.taxReason }
          : {}),
    },
  });

  await recalculateBillTotals(billId);
  logger.info({ tenantId, billId, itemId }, 'Bill item updated');
  return updated;
}

export async function removeBillItem(tenantId: string, billId: string, itemId: string) {
  // Section 6.10 — a bill inside a filed-and-locked return period cannot be
  // changed. The correction is a credit note in the current period.
  await assertPeriodOpen(tenantId, (await billDateOf(tenantId, billId)), 'a charge on this bill');
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
  });

  if (!bill) {
    throw AppError.notFound('Bill not found');
  }

  if (bill.status !== 'draft') {
    throw AppError.badRequest('Can only remove items from draft bills');
  }

  const item = await prisma.billItem.findFirst({
    where: { id: itemId, billId },
  });

  if (!item) {
    throw AppError.notFound('Bill item not found');
  }

  await prisma.billItem.delete({ where: { id: itemId } });

  // Recalculate bill totals
  await recalculateBillTotals(billId);

  logger.info({ tenantId, billId, itemId }, 'Bill item removed');
}

/**
 * Refuse a bill whose taxable lines carry a rate the law does not recognise.
 *
 * Shared by the two paths that issue a document: `finalizeBill` for everything
 * the front desk and the ward raise, and the pharmacy counter sale, which
 * writes a paid bill directly and never passes through here.
 *
 * Silent when the slab master is empty — a check that cannot be made must not
 * start refusing every bill in the hospital.
 */
export async function assertRatesAreLegalSlabs(billId: string, billDate: Date): Promise<void> {
  const { loadGstSlabs, isLegalSlabRate, slabsOn, describeSlabs } = await import(
    '../../shared/gst-slabs'
  );
  let slabs;
  try {
    slabs = await loadGstSlabs();
  } catch (err) {
    logger.warn({ err, billId }, 'GST slab master unreadable — the rate check is skipped');
    return;
  }
  const legal = slabsOn(slabs, billDate);
  if (legal.length === 0) return;

  const taxed = await prisma.billItem.findMany({
    where: { billId, gstTreatment: 'taxable' },
    select: { description: true, taxPercent: true, category: true },
  });

  const offending = new Map<number, string[]>();
  let medicine = false;
  for (const it of taxed) {
    const rate = Number(it.taxPercent ?? 0);
    if (rate <= 0) continue;
    if (isLegalSlabRate(slabs, rate, billDate)) continue;
    const names = offending.get(rate) ?? [];
    if (names.length < 3) names.push(it.description);
    offending.set(rate, names);
    if (it.category === 'pharmacy' || it.category === 'consumable') medicine = true;
  }
  if (offending.size === 0) return;

  const listed = [...offending.entries()]
    .map(([rate, names]) => `${rate}% (${names.join(', ')})`)
    .join('; ');
  throw AppError.badRequest(
    `This bill carries a GST rate that is not a legal slab on ${billDate
      .toISOString()
      .slice(0, 10)}: ${listed}. Legal rates on that date are ${describeSlabs(legal)}. ` +
      "Correct the item's classification before finalizing." +
      // #262: name who can, and that the draft must be re-priced afterwards.
      (medicine ? ` For a medicine: ${WHO_CAN_FIX}, then refresh the GST on this draft.` : ''),
  );
}

/**
 * Name and number a bill that was created already-payable.
 *
 * `finalizeBill` is the front door: draft in, numbered document out. Three
 * high-volume paths never use it — the front-desk consultation bill, and the
 * patient portal's two — because they create the bill at `status: 'pending'`
 * with its lines already on it and nothing left to finalise. So they issued no
 * document type and no invoice number at all: forty-eight `BILL-` rows in this
 * database are non-draft and unnumbered, which is forty-eight supplies the
 * hospital cannot put in a return.
 *
 * BEST EFFORT, deliberately, and this is the one place that judgement differs
 * from `finalizeBill`. There the refusals come BEFORE money is demanded, so
 * refusing is the safe answer. Here the bill already exists and the patient may
 * already be paying; failing the consultation because a registration fee is
 * configured at a retired slab would take the busiest desk in the hospital down
 * over a settings row. So a bill that cannot be issued cleanly is left
 * unnumbered and logged — and an unnumbered non-draft bill is exactly what C-3
 * and C-4 exist to surface.
 */
export async function issueDocumentForExistingBill(
  tenantId: string,
  billId: string,
): Promise<{ documentType: string; invoiceNumber: string | null } | null> {
  try {
    const bill = await prisma.bill.findFirst({
      where: { id: billId, tenantId },
      select: {
        id: true, billDate: true, invoiceNumber: true, status: true,
        recipientGstin: true,
        billItems: {
          select: {
            taxAmount: true, gstTreatment: true, taxPercent: true, description: true, category: true, hsnSacCode: true,
          },
        },
      },
    });
    // Already numbered, gone, or still a draft that finalizeBill will handle.
    if (!bill || bill.invoiceNumber || bill.status === 'draft' || bill.status === 'cancelled') return null;

    const profile = await getGstProfile(tenantId);
    if (!profile.registered) return null;

    // #264: the callers check this before they create the bill, so this only
    // fires for a line that reached one some other way. It stays unnumbered.
    assertTaxedServicesHaveSac(bill.billItems, profile.registered);
    await assertRatesAreLegalSlabs(billId, bill.billDate);

    return await prisma.$transaction(async (tx) => {
      const issued = await issueDocumentForBill(
        tx,
        tenantId,
        {
          id: bill.id,
          billDate: bill.billDate,
          recipientGstin: bill.recipientGstin,
          invoiceNumber: bill.invoiceNumber,
        },
        bill.billItems,
        { registered: profile.registered },
      );
      // #265: a consultation or registration is supplied at the hospital. Stamped
      // like a finalised bill, so every register shows the same place of supply.
      await tx.bill.update({
        where: { id: bill.id },
        data: {
          supplierGstin: profile.gstin,
          supplierStateCode: profile.stateCode,
          placeOfSupplyStateCode: profile.stateCode ?? null,
          isInterState: false,
        },
      });
      return issued;
    });
  } catch (err) {
    logger.warn({ err, tenantId, billId }, 'Could not issue a GST document for this bill');
    return null;
  }
}

/**
 * SACs the bill's uncoded services could take NOW from the master each was
 * billed from (#264) - taxed AND exempt: an exempt line needs its code too, for
 * the printed invoice and the GSTR-1 HSN/SAC summary. Only taxed ones block. The admin fixes a missing code on the service, not on
 * every draft already holding it — so a draft picks the fix up when it is issued
 * instead of staying blocked on a code that has since been set.
 */
async function currentServiceCodes(
  tenantId: string,
  items: Array<{
    id: string; description?: string | null; category?: unknown; hsnSacCode?: string | null; taxPercent?: unknown;
    taxAmount?: unknown; gstTreatment?: string | null; serviceTariffId?: string | null;
    referenceType?: string | null; referenceId?: string | null;
  }>,
  registered: boolean,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const blocked = items.filter(
    (i) => serviceLinesWithoutSac([{ ...i, category: String(i.category ?? '') }], registered).length > 0,
  );
  if (!blocked.length) return out;

  const otIds = [
    ...new Set(blocked.filter((i) => i.referenceType?.startsWith('ot_request') && i.referenceId).map((i) => i.referenceId!)),
  ];
  const otTariff = new Map<string, string>();
  if (otIds.length) {
    const reqs = await prisma.otRequest.findMany({
      where: { tenantId, id: { in: otIds }, serviceTariffId: { not: null } },
      select: { id: true, serviceTariffId: true },
    });
    for (const r of reqs) if (r.serviceTariffId) otTariff.set(r.id, r.serviceTariffId);
  }
  const tariffOf = new Map<string, string>();
  for (const i of blocked) {
    const t = i.serviceTariffId ?? (i.referenceId ? otTariff.get(i.referenceId) : undefined);
    if (t) tariffOf.set(i.id, t);
  }
  if (tariffOf.size) {
    const tariffs = await prisma.serviceTariff.findMany({
      where: { tenantId, id: { in: [...new Set(tariffOf.values())] } },
      select: { id: true, sacCode: true },
    });
    const sac = new Map(tariffs.map((t) => [t.id, t.sacCode?.trim() || null]));
    for (const [itemId, tariffId] of tariffOf) {
      const code = sac.get(tariffId);
      if (code) out.set(itemId, code);
    }
  }
  if (blocked.some((i) => String(i.category) === 'registration')) {
    const { getRegistrationFeeSettings } = await import('../hospital-settings/hospital-settings.service');
    const code = (await getRegistrationFeeSettings(tenantId)).sacCode;
    if (code) for (const i of blocked) if (String(i.category) === 'registration') out.set(i.id, code);
  }
  return out;
}

export async function finalizeBill(tenantId: string, userId: string, billId: string) {
  // Section 6.10 — a bill inside a filed-and-locked return period cannot be
  // changed. The correction is a credit note in the current period.
  await assertPeriodOpen(tenantId, (await billDateOf(tenantId, billId)), 'this bill');
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    include: { billItems: true },
  });

  if (!bill) {
    throw AppError.notFound('Bill not found');
  }

  if (bill.status !== 'draft') {
    throw AppError.badRequest('Only draft bills can be finalized');
  }

  if (bill.billItems.length === 0) {
    throw AppError.badRequest('Cannot finalize a bill with no items');
  }

  // A concession still awaiting approval is not yet off the bill. Finalising
  // now would present the patient a figure that is about to change the moment
  // somebody approves it — and collecting against it would then leave the bill
  // over-paid.
  const undecided = await prisma.discount.count({ where: { billId, status: 'pending' } });
  if (undecided > 0) {
    throw AppError.badRequest(
      'A concession on this bill is awaiting approval. Get it approved or rejected before finalizing.',
    );
  }

  // A taxable line that only a category default made taxable is a GUESSED
  // rate. Finalising is the moment a draft becomes a demand for money, and a
  // guessed tax rate is not something to demand money against — the item needs
  // classifying first. Exempt fallbacks pass, because exempt is the correct
  // default for healthcare rather than a guess.
  const unresolvedCount = await prisma.billItem.count({
    where: { billId, requiresTaxResolution: true },
  });
  if (unresolvedCount > 0) {
    // Only fetched to name them — the counter needs to know WHICH lines to fix,
    // not just that some exist.
    const unresolved = await prisma.billItem.findMany({
      where: { billId, requiresTaxResolution: true },
      select: { description: true },
      take: 3,
    });
    const names = unresolved.map((u) => u.description).join(', ');
    throw AppError.badRequest(
      `${unresolvedCount} line(s) on this bill have no GST classification: ${names}${
        unresolvedCount > 3 ? '…' : ''
      }. Set an HSN or SAC code on the item, or have the rate approved, before finalizing.`,
    );
  }

  // A rate that is not a slab is an invoice the portal will reject.
  //
  // Deciding WHICH rate applies and deciding whether that rate EXISTS are
  // different questions, and only the second catches a rate typed onto a
  // master years ago and never revisited. This database carries pharmacy lines
  // at 10% and 12%; 12% was retired on 22 September 2025 and 10% has never been
  // a GST slab at all. Nothing refused them, because nothing knew what the
  // slabs were.
  //
  // Checked AS AT the bill's own date, so a bill corrected from before the
  // cut-over is still judged by the rates that applied when it was raised. A
  // line carrying no tax is not checked: zero is the absence of a rate, not a
  // rate charged, and exempt lines sit there legitimately in every period.
  await assertRatesAreLegalSlabs(billId, bill.billDate);

  const profile = await getGstProfile(tenantId);

  // #264: a taxed service with no SAC refuses the bill. Every check sits above
  // the first write below, so a refused bill is left exactly as it was.
  const newCodes = await currentServiceCodes(tenantId, bill.billItems as any[], profile.registered);
  assertTaxedServicesHaveSac(
    bill.billItems.map((i) => ({ ...i, category: String(i.category), hsnSacCode: newCodes.get(i.id) ?? i.hsnSacCode })),
    profile.registered,
  );

  // #265: health services are supplied where they are performed, so the place of
  // supply is the hospital's state whoever the buyer is. Only the bill's own
  // explicit exception moves it. A document already numbered (a reopened bill)
  // keeps the place of supply and split it was issued with.
  const issuedBefore = !!bill.invoiceNumber;
  const supplyType = supplyTypeOf(bill.supplyType);
  if (!issuedBefore && supplyType !== 'performed_at_hospital') {
    assertSupplyTypeFitsLines(
      supplyType,
      bill.billItems.map((i) => ({ ...i, category: String(i.category) })),
      { admissionId: bill.admissionId },
    );
    if (supplyType === 'off_site_service' && bill.recipientGstin?.slice(0, 2) !== bill.supplyDestinationStateCode) {
      throw AppError.conflict(
        "This bill is an off-site service but its buyer's GSTIN is not registered in the destination state. Correct the buyer or the place of supply before issuing it.",
        'SUPPLY_TYPE_CONFLICT',
      );
    }
  }
  const placeOfSupply = issuedBefore
    ? (bill.placeOfSupplyStateCode ?? profile.stateCode)
    : placeOfSupplyFor(bill, profile.stateCode);
  const interState = issuedBefore
    ? Boolean(bill.isInterState)
    : profile.registered && isInterState(profile.stateCode, placeOfSupply);

  for (const it of bill.billItems) {
    const code = newCodes.get(it.id);
    const split = resplitLine(it as any, interState);
    // #312: equal halves on a document going out for the first time. A reopened
    // invoice keeps the figures it was already issued with.
    const halves = issuedBefore ? null : equalHalvesFor({ ...(it as any), ...(split ?? {}) });
    if (split || halves || code) {
      await prisma.billItem.update({
        where: { id: it.id },
        data: { ...(split ?? {}), ...(halves ?? {}), ...(code ? { hsnSacCode: code } : {}) },
      });
    }
  }

  // Recalculate final totals
  await recalculateBillTotals(billId);

  const updatedBill = await prisma.$transaction(async (tx) => {
    const items = await tx.billItem.findMany({
      where: { billId },
      select: { taxAmount: true, gstTreatment: true },
    });
    // Name and number the document. What it is called follows from its lines;
    // the number comes from the hospital's own series for this financial year.
    await issueDocumentForBill(
      tx,
      tenantId,
      {
        id: billId,
        billDate: bill.billDate,
        recipientGstin: (bill as any).recipientGstin ?? null,
        invoiceNumber: (bill as any).invoiceNumber ?? null,
      },
      items,
      { registered: profile.registered },
    );

    return tx.bill.update({
    where: { id: billId },
    data: {
      status: 'pending',
      // Finalising is the moment a draft becomes a demand for money — record
      // who did it, which the column exists for and nothing was setting.
      approvedBy: userId,
      // Snapshot the hospital's own identity onto the document. It was raised
      // under this registration, and an old bill has to stay explainable even
      // after the hospital's details change.
      supplierGstin: (issuedBefore ? bill.supplierGstin : null) ?? profile.gstin,
      supplierStateCode: (issuedBefore ? bill.supplierStateCode : null) ?? profile.stateCode,
      placeOfSupplyStateCode: placeOfSupply ?? null,
      isInterState: interState,
    },
    include: {
      patient: {
        select: { id: true, mrn: true, firstName: true, lastName: true },
      },
      billItems: true,
    },
    });
  });

  logger.info(
    {
      tenantId,
      billId,
      totalAmount: updatedBill.totalAmount,
      documentType: (updatedBill as any).gstDocumentType,
      invoiceNumber: (updatedBill as any).invoiceNumber,
    },
    'Bill finalized',
  );
  void writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'bill',
    entityId: billId,
    description: `Bill ${updatedBill.billNumber} finalized — ₹${toNumber(updatedBill.totalAmount)} payable across ${updatedBill.billItems.length} line(s)`,
    oldValues: { status: 'draft' },
    newValues: {
      status: 'pending',
      totalAmount: toNumber(updatedBill.totalAmount),
      itemCount: updatedBill.billItems.length,
    },
  });
  // G-3: a service line with no SAC is issued but flagged — see serviceLinesWithoutSac.
  const sacWarning = sacWarningFor(serviceLinesWithoutSac(updatedBill.billItems as any[], profile.registered));
  if (sacWarning) logger.warn({ tenantId, billId }, sacWarning);
  // #358: a diagnostic scan whose GST nobody has approved yet is billed exempt —
  // allowed, but said.
  const unapprovedScans = [
    ...new Set(
      (updatedBill.billItems as any[])
        .filter((i) => i.taxReason === DIAGNOSTIC_UNAPPROVED_REASON)
        .map((i) => String(i.description)),
    ),
  ];
  const scanWarning =
    profile.registered && unapprovedScans.length
      ? `GST not set for ${unapprovedScans.slice(0, 3).join(', ')}${unapprovedScans.length > 3 ? '…' : ''}: billed as exempt. ` +
        'Ask the finance / GST admin to approve it in Radiology → Settings or Settings → GST classification.'
      : null;
  return { ...updatedBill, gstWarnings: [sacWarning, scanWarning].filter((w): w is string => !!w) };
}

/**
 * Undo an accidental finalize: `pending` → `draft` so the counter can keep
 * adding items to the same bill instead of abandoning it and starting a new
 * one. Only safe while nothing has been collected against it — once a payment
 * (or an insurance claim) exists the bill has left the counter's hands and must
 * be adjusted/cancelled through the normal routes instead. Reversed/failed
 * payment history and rejected/cancelled claims are not financial commitments,
 * so those historical rows do not keep an otherwise clean bill locked.
 */
/**
 * Finalize from the counter. For a stay's bill, the money already held for the
 * stay (admission deposit + Collect Advance) is applied straight away, up to
 * the bill's balance, so the issued bill shows it as paid and what is left is
 * cash due or refund due (gap item 335). The plain finalizeBill stays free of
 * this so the advance-adjust path cannot recurse into it.
 */
export async function finalizeBillAtCounter(tenantId: string, userId: string, billId: string) {
  const finalized = await finalizeBill(tenantId, userId, billId);
  if (!finalized?.admissionId) return finalized;
  let advanceApplied = 0;
  try {
    const res = await applyHeldMoneyToBill(tenantId, userId, finalized.admissionId, finalized.patientId, billId);
    advanceApplied = res.applied;
  } catch (err) {
    logger.warn({ tenantId, billId, err }, 'Could not apply the stay advance while finalizing');
  }
  const fresh = await prisma.bill.findFirst({ where: { id: billId, tenantId } });
  return { ...(fresh ?? finalized), advanceApplied, gstWarnings: finalized.gstWarnings };
}

export async function reopenBill(tenantId: string, billId: string) {
  // Section 6.10 — a bill inside a filed-and-locked return period cannot be
  // changed. The correction is a credit note in the current period.
  await assertPeriodOpen(tenantId, (await billDateOf(tenantId, billId)), 'this bill');
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    include: {
      payments: { select: { status: true, amount: true } },
      insuranceClaims: { select: { status: true, claimNumber: true } },
    },
  });

  if (!bill) {
    throw AppError.notFound('Bill not found');
  }

  if (bill.status === 'draft') {
    return bill; // already editable — idempotent
  }

  const reopenState = billReopenState(bill);
  if (!reopenState.canReopen) {
    throw AppError.badRequest(reopenState.reopenBlockedReason ?? 'This bill cannot be reopened.');
  }

  const updated = await prisma.bill.update({
    where: { id: billId },
    data: { status: 'draft' },
    include: {
      patient: { select: { id: true, mrn: true, firstName: true, lastName: true } },
      billItems: true,
    },
  });

  logger.info({ tenantId, billId }, 'Bill reopened for editing');
  void writeAudit({
    tenantId,
    action: 'update',
    entityType: 'bill',
    entityId: billId,
    description: `Bill ${updated.billNumber} reopened for editing — pulled back from pending to draft`,
    oldValues: { status: 'pending' },
    newValues: { status: 'draft' },
  });
  return updated;
}

// --- Payments ---

export async function createPayment(
  tenantId: string,
  userId: string,
  data: CreatePaymentInput,
) {
  const bill = await prisma.bill.findFirst({
    where: { id: data.billId, tenantId },
  });

  if (!bill) {
    throw AppError.notFound('Bill not found');
  }

  if (bill.status === 'draft') {
    throw AppError.badRequest(
      'This bill is still open for charges. Generate / refresh the bill first — that pulls the pending charges on and finalizes it for payment.',
    );
  }

  if (bill.status === 'paid') {
    throw AppError.badRequest('Bill is already fully paid');
  }

  if (bill.status === 'cancelled') {
    throw AppError.badRequest('Cannot pay a cancelled bill');
  }

  const balanceDue = toNumber(bill.balanceDue);
  if (data.amount > balanceDue) {
    throw AppError.badRequest(
      `Payment amount (${data.amount}) exceeds the balance due (${balanceDue})`,
    );
  }

  const receiptNumber = await generateReceiptNumber(tenantId);
  const mappedPaymentMethod = mapPaymentMethod(data.paymentMethod) as any;

  // Create payment and receipt in a transaction
  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.payment.create({
      data: {
        tenantId,
        billId: data.billId,
        patientId: bill.patientId,
        amount: data.amount,
        paymentMethod: mappedPaymentMethod,
        paymentSource: 'frontdesk',
        transactionId: data.referenceNumber,
        notes: data.notes,
        status: 'completed',
        paymentDate: new Date(),
        // Who took the money. Every other payment path already recorded this;
        // the main counter path — by far the highest volume — did not, so the
        // busiest cash records had no cashier attached to them.
        processedBy: userId,
      },
    });

    // Create receipt
    const receipt = await tx.receipt.create({
      data: {
        tenantId,
        receiptNumber,
        paymentId: payment.id,
        receiptDate: new Date(),
        amount: data.amount,
      },
    });

    await applyPaymentToBill(tx, data.billId);

    return { payment, receipt };
  });

  logger.info(
    { tenantId, billId: data.billId, paymentId: result.payment.id, amount: data.amount },
    'Payment recorded',
  );
  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'payment',
    entityId: result.payment.id,
    description:
      `₹${data.amount} collected on bill ${bill.billNumber} by ${mappedPaymentMethod.replace(/_/g, ' ')}` +
      ` — receipt ${result.receipt.receiptNumber}`,
    newValues: {
      billId: data.billId,
      amount: data.amount,
      paymentMethod: mappedPaymentMethod,
      referenceNumber: data.referenceNumber ?? null,
      receiptNumber: result.receipt.receiptNumber,
    },
  });
  return result;
}

export async function getPayments(tenantId: string, query: GetPaymentsQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.patientId) where.patientId = query.patientId;
  if (query.billId) where.billId = query.billId;
  if (query.paymentMethod) where.paymentMethod = mapPaymentMethod(query.paymentMethod);

  if (query.fromDate) {
    where.paymentDate = { ...where.paymentDate, gte: istDayStart(query.fromDate) };
  }
  if (query.toDate) {
    where.paymentDate = { ...where.paymentDate, lte: istDayEnd(query.toDate) };
  }

  // The Cash Counter has a search box and it did nothing at all. `search` is
  // part of the shared pagination schema so it reached the service, and the
  // service simply never looked at it — no client-side filter either, so the
  // list came back whole and typing a bill number changed nothing on screen.
  //
  // Matched against what a cashier actually has in front of them: the bill
  // number, the patient's name or MRN, and the payment's own reference — a UPI
  // or card reference is often the only thing on the slip they are holding.
  if (query.search?.trim()) {
    const q = query.search.trim();
    where.OR = [
      { bill: { billNumber: { contains: q, mode: 'insensitive' } } },
      { transactionId: { contains: q, mode: 'insensitive' } },
      { gatewayReference: { contains: q, mode: 'insensitive' } },
      { receipt: { receiptNumber: { contains: q, mode: 'insensitive' } } },
      { voucherNumber: { contains: q, mode: 'insensitive' } },
      { patient: { mrn: { contains: q, mode: 'insensitive' } } },
      { patient: { firstName: { contains: q, mode: 'insensitive' } } },
      { patient: { lastName: { contains: q, mode: 'insensitive' } } },
    ];
  }

  // The Collection report (gap item 361): a deposit set against a bill is not
  // new money — it was collected once, as the advance receipt. Each clause is
  // null-safe: most payments carry no reference or notes, and a bare
  // `NOT (col LIKE ...)` drops every one of those rows.
  if (query.collectionOnly === 'true') {
    where.AND = [
      { OR: [{ sourceAdvancePaymentId: null }, { paymentType: 'refund' }] },
      { OR: [{ paymentType: { not: 'advance' } }, { transactionId: null }, { NOT: { transactionId: { startsWith: 'IPDEP:' } } }] },
      { OR: [{ paymentType: { not: 'advance' } }, { paymentMethod: { not: 'advance' } }] },
      { OR: [{ paymentType: { not: 'regular' } }, { notes: null }, { notes: { not: 'Adjusted from advance' } }] },
    ];
  }

  const [payments, total] = await Promise.all([
    prisma.payment.findMany({
      where,
      skip,
      take,
      include: {
        bill: {
          select: { id: true, billNumber: true, totalAmount: true },
        },
        patient: {
          select: { id: true, mrn: true, firstName: true, lastName: true },
        },
        // The Cash Counter lists who took each payment — with manual entry that
        // attribution is the control, so it belongs on the row itself.
        processor: { select: { id: true, firstName: true, lastName: true } },
        receipt: { select: { receiptNumber: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.payment.count({ where }),
  ]);

  return {
    // Each row names its OWN document (gap item 361). Two deposits sit on the
    // same ADV- holding bill, so the bill number repeated across both.
    payments: payments.map((p) => ({
      ...p,
      documentNumber: collectionDocumentNumber(p),
      isAdjustment: isAdvanceApplication(p),
    })),
    total,
    page,
    limit,
  };
}

// --- Refunds ---

export async function createRefund(
  tenantId: string,
  userId: string,
  data: CreateRefundInput,
) {
  const payment = await prisma.payment.findFirst({
    where: { id: data.paymentId, tenantId, status: 'completed' },
    include: { bill: true },
  });

  if (!payment) {
    throw AppError.notFound('Payment not found or not completed');
  }

  const paymentAmount = toNumber(payment.amount);
  if (data.amount > paymentAmount) {
    throw AppError.badRequest('Refund amount cannot exceed the payment amount');
  }

  // Check for existing refunds on this payment
  const existingRefunds = await prisma.refund.findMany({
    where: { paymentId: data.paymentId, status: { in: ['requested', 'approved'] } },
  });

  const totalRefunded = existingRefunds.reduce((sum: number, r: { amount: Decimal }) => sum + toNumber(r.amount), 0);
  if (totalRefunded + data.amount > paymentAmount) {
    throw AppError.badRequest(
      'Total refund amount cannot exceed the payment amount. Already refunded: ' + totalRefunded,
    );
  }

  const refund = await prisma.refund.create({
    data: {
      tenantId,
      paymentId: data.paymentId,
      billId: payment.billId,
      patientId: payment.patientId,
      amount: data.amount,
      reason: data.reason,
      status: 'requested',
      requestedBy: userId,
    },
  });

  logger.info(
    { tenantId, refundId: refund.id, paymentId: data.paymentId, amount: data.amount },
    'Refund request created',
  );
  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'refund',
    entityId: refund.id,
    description:
      `Refund of ₹${data.amount} requested against a ₹${paymentAmount} payment` +
      (payment.bill ? ` on bill ${payment.bill.billNumber}` : ''),
    reason: data.reason,
    newValues: {
      amount: data.amount,
      paymentId: data.paymentId,
      billId: payment.billId,
      status: 'requested',
    },
  });
  return refund;
}

export async function approveRefund(tenantId: string, refundId: string, approvedBy: string) {
  const refund = await prisma.refund.findFirst({
    where: { id: refundId, tenantId, status: 'requested' },
    include: { bill: true, payment: true },
  });

  if (!refund) {
    throw AppError.notFound('Refund not found or not in pending status');
  }

  // The other order of the same mistake: a refund requested while the payment
  // was live, then approved after it was reversed. Paying out against money the
  // ledger no longer counts as collected drives the bill negative just the same.
  if (refund.payment?.status === 'reversed') {
    throw AppError.badRequest(
      'The payment behind this refund has been reversed, so there is nothing to refund.',
    );
  }

  const refundAmount = toNumber(refund.amount);
  // Hand the money back the way it came in, so the drawer and the card/UPI
  // settlement each reconcile against their own line.
  const refundMethod = (refund.payment?.paymentMethod ?? 'cash') as any;

  const result = await prisma.$transaction(async (tx) => {
    const updatedRefund = await tx.refund.update({
      where: { id: refundId },
      data: {
        status: 'approved',
        approvedBy,
        processedAt: new Date(),
      },
    });

    // Cash actually leaving the counter. Approving a refund used to adjust the
    // bill and nothing else, so a ₹500 note handed back across the counter left
    // no record anywhere — Day End's refund line was structurally always ₹0 and
    // the drawer could never be tallied against the system.
    //
    // `paymentType: 'refund'` keeps it out of `computeBillPaid`'s collected sum
    // and out of Collected on the reports; the bill's own reduction comes from
    // the Refund row, so the money is counted once, not twice.
    const payout = await tx.payment.create({
      data: {
        tenantId,
        billId: refund.billId,
        patientId: refund.patientId,
        amount: refundAmount,
        paymentMethod: refundMethod,
        paymentSource: 'frontdesk',
        paymentType: 'refund',
        status: 'completed',
        paymentDate: new Date(),
        processedBy: approvedBy,
        notes: `Refund against payment ${refund.paymentId} — ${refund.reason}`,
      },
    });

    // The patient signs for money going out just as they do for money coming in.
    const payoutReceipt = await issueReceiptForPayment(tx, tenantId, payout.id, refundAmount);

    // Settle from the ledger rather than from the figure read before the
    // transaction opened. The status rules are the ones this function has
    // always applied: nothing left paid means the bill is refunded, an open
    // balance means partially paid, and anything else is left alone.
    const bill = refund.bill!;
    const newPaidAmount = await computeBillPaid(tx, bill.id);
    const totalAmount = toNumber(bill.totalAmount);
    const newBalanceDue = totalAmount - newPaidAmount;

    let newStatus = bill.status;
    if (newPaidAmount <= 0) {
      newStatus = 'refunded';
    } else if (newBalanceDue > 0) {
      newStatus = 'partially_paid';
    }

    await tx.bill.update({
      where: { id: bill.id },
      data: {
        amountPaid: newPaidAmount,
        balanceDue: newBalanceDue,
        status: newStatus,
      },
    });

    // The money has gone back; the tax on it has to go back too, or the
    // hospital keeps owing the department output tax on a supply it reversed.
    //
    // A refund here is a rupee amount with no link to any line — that is what
    // the Refund model records — so the share it represents of the whole bill
    // is the only thing that can be known. A full refund credits everything; a
    // part refund credits that proportion of every line, which keeps each
    // line's own rate and split intact rather than guessing a blended one.
    const refundedAmount = toNumber(refund.amount);
    const share = totalAmount > 0 ? Math.min(1, refundedAmount / totalAmount) : 0;
    if (share > 0) {
      const lines = await tx.billItem.findMany({
        where: { billId: bill.id },
        select: { id: true },
      });
      await issueCreditNoteBestEffort(tx, tenantId, {
        billId: bill.id,
        reason: 'sales_return',
        reasonNote: refund.reason,
        refundId: refund.id,
        issuedBy: approvedBy,
        lines: lines.map((l: { id: string }) => ({ billItemId: l.id, share })),
      });
    }

    return { updatedRefund, payout, payoutReceipt, newPaidAmount, newStatus };
  });

  logger.info(
    { tenantId, refundId, approvedBy, amount: refund.amount, payoutId: result.payout.id },
    'Refund approved and paid out',
  );
  void writeAudit({
    tenantId,
    userId: approvedBy,
    action: 'update',
    entityType: 'refund',
    entityId: refundId,
    description:
      `Refund of ₹${refundAmount} approved and paid out by ${String(refundMethod).replace(/_/g, ' ')}` +
      (refund.bill ? ` on bill ${refund.bill.billNumber}` : '') +
      ` — receipt ${result.payoutReceipt.receiptNumber}`,
    oldValues: { status: 'requested', billAmountPaid: toNumber(refund.bill?.amountPaid) },
    newValues: {
      status: 'approved',
      payoutPaymentId: result.payout.id,
      payoutReceiptNumber: result.payoutReceipt.receiptNumber,
      billAmountPaid: result.newPaidAmount,
      billStatus: result.newStatus,
    },
  });

  // Callers (and the Refunds tab) expect the refund row itself.
  return result.updatedRefund;
}

// --- Discounts ---

/**
 * Raise the credit note a concession on an ISSUED bill owes.
 *
 * A discount on a DRAFT is pricing: no document exists yet, and the invoice is
 * eventually issued for the net. A discount after the invoice has been issued
 * is something else entirely — the supply was declared at one value and the
 * patient is being charged another, and section 34 says the difference travels
 * on a credit note. Without one the hospital declares tax on money it never
 * collected, with nothing on paper to explain the gap.
 *
 * Two things this does NOT do, both deliberate:
 *
 *   - it does not touch the frozen line tax. The invoice said what it said, and
 *     restating it would rewrite a document already with the patient. The
 *     credit note carries the reversal instead, which is the instrument for it.
 *   - it does not act on a PENDING concession. The figure below comes from
 *     approved `Discount` rows only, so a concession awaiting a second pair of
 *     eyes raises nothing until somebody decides on it — the same rule that
 *     keeps it off the patient's total.
 *
 * Credited in INCREMENTS. A concession raised from 1,000 to 1,500 owes a note
 * for 500, not a second one for 1,500, so the amount already credited is
 * subtracted first. That also makes this safe to call from every writer after
 * every recalculation: with nothing new to credit it does nothing.
 */
async function creditPostSupplyConcession(
  tenantId: string,
  billId: string,
  opts: { issuedBy?: string | null; note?: string | null } = {},
): Promise<void> {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    select: {
      id: true,
      invoiceNumber: true,
      billItems: { select: { id: true, totalAmount: true } },
      creditNotes: { select: { reason: true, totalAmount: true } },
    },
  });
  // Never issued, never a document. There is nothing to reverse.
  if (!bill?.invoiceNumber) return;

  const [approved, invoiced] = [
    await prisma.discount.aggregate({
      where: { billId, status: 'approved' },
      _sum: { value: true },
    }),
    bill.billItems.reduce((t, it) => t + toNumber(it.totalAmount), 0),
  ];
  const concession = toNumber(approved._sum.value);
  if (concession <= 0 || invoiced <= 0) return;

  // Credit note totals are stored NEGATIVE, so that summing a patient's
  // documents nets to their real position. Take the size of what has been
  // credited, not its sign.
  const alreadyCredited = bill.creditNotes
    .filter((c) => c.reason === 'post_supply_discount')
    .reduce((t, c) => t + Math.abs(toNumber(c.totalAmount)), 0);

  const increment = r2(concession - alreadyCredited);
  if (increment <= 0.005) {
    if (increment < -0.005) {
      // A concession that has been REDUCED after being credited. Putting the
      // money back on an issued invoice is a debit note, not a credit note,
      // and inventing one here would be the wrong document. Logged so the
      // accountant raises it rather than the system guessing.
      logger.warn(
        { tenantId, billId, concession, alreadyCredited },
        'A concession on an issued bill was reduced below what has been credited — that needs a debit note',
      );
    }
    return;
  }

  // Apportioned across every line by value, so each line's own rate and split
  // scale with it. A blended rate on a mixed bill — a taxable room beside an
  // exempt surgery — would reverse tax the exempt half never carried.
  const share = Math.min(1, increment / invoiced);
  await prisma.$transaction(async (tx) => {
    await issueCreditNoteBestEffort(tx, tenantId, {
      billId,
      reason: 'post_supply_discount',
      reasonNote: opts.note ?? 'Concession granted after the invoice was issued',
      issuedBy: opts.issuedBy ?? null,
      lines: bill.billItems.map((it) => ({ billItemId: it.id, share })),
    });
  });
}

export async function applyDiscount(
  tenantId: string,
  billId: string,
  data: ApplyDiscountInput,
  userId?: string,
) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
  });

  if (!bill) {
    throw AppError.notFound('Bill not found');
  }

  if (bill.status !== 'draft' && bill.status !== 'pending') {
    throw AppError.badRequest('Can only apply discounts to draft or pending bills');
  }

  const subtotal = toNumber(bill.subtotal);
  let discountValue: number;
  if (data.discountType === 'percentage') {
    if (data.discountValue > 100) {
      throw AppError.badRequest('Percentage discount cannot exceed 100%');
    }
    discountValue = subtotal * (data.discountValue / 100);
  } else {
    discountValue = data.discountValue;
    if (discountValue > subtotal) {
      throw AppError.badRequest('Fixed discount cannot exceed the subtotal');
    }
  }

  // The same gate the counter's own concession field goes through. Without it
  // this endpoint was a second door into the same table: it took `billing:update`
  // rather than `billing:approve`, wrote the row at its default status of
  // `approved`, and the money came off at once however large the concession —
  // which makes the limit on the other path a matter of which endpoint you call.
  const approvalPolicy = await getDiscountApprovalSettings(tenantId);
  const needsApproval = discountNeedsApproval(approvalPolicy, discountValue, subtotal);

  const discount = await prisma.discount.create({
    data: {
      tenantId,
      billId,
      discountType: data.discountType as any,
      value: discountValue,
      reason: data.reason,
      status: needsApproval ? 'pending' : 'approved',
      requestedBy: userId,
      approvedBy: needsApproval ? null : userId,
      decidedAt: needsApproval ? null : new Date(),
    },
  });

  // One definition of what a bill comes to. This used to recompute the total
  // here as `subtotal − discount + tax`, which is only right when every line
  // adds its tax on top — a bill carrying a tax-INCLUSIVE medicine price had
  // the GST already inside the MRP added a second time. recalculateBillTotals
  // sums the line totals and folds in the bill-level Discount rows, so the
  // three places that used to hold this arithmetic can no longer drift apart.
  await recalculateBillTotals(billId);
  // A concession on an already-issued invoice owes a credit note. Safe to call
  // unconditionally: a concession still awaiting approval has moved no money,
  // so there is nothing yet to credit.
  await creditPostSupplyConcession(tenantId, billId, { issuedBy: userId, note: data.reason });

  logger.info(
    { tenantId, billId, discountValue, needsApproval },
    needsApproval ? 'Discount awaiting approval' : 'Discount applied',
  );
  // The caller needs to know whether the money actually came off, so it can say
  // "sent for approval" rather than implying it is done.
  return Object.assign(discount, { discountPendingApproval: needsApproval });
}

// --- Patient Charges (auto-pull from clinical sources) ---

export type ChargeSource =
  | 'consultation'
  | 'lab'
  | 'pharmacy'
  | 'imaging'
  | 'room'
  | 'ot'
  | 'all';

interface ChargeRow {
  source: 'consultation' | 'lab' | 'pharmacy' | 'imaging' | 'room' | 'ot';
  referenceType: string;
  referenceId: string;
  description: string;
  quantity: number;
  unitPrice: number;
  totalAmount: number;
  /**
   * A rate the caller worked out, offered to the engine as the item's own
   * classification. Null where the caller has none — a surgery whose tariff
   * the auditor has not approved, say — and the chain resolves it from the
   * code instead, which is the order the report asks for.
   */
  taxRate: number | null;
  /**
   * True when `unitPrice` ALREADY contains the tax — pharmacy prices are MRP,
   * which is tax-inclusive by law. Such a line shows the embedded GST as a
   * breakup; it must never have tax added on top of it.
   */
  taxInclusive?: boolean;
  /**
   * The rest of what the tax rules need, carried on the row.
   *
   * Several of these were already being SET by the charge builders — the
   * pharmacy rows have set `isTakeHome` since TTO was wired up — but the type
   * never declared them, so nothing downstream could read one without a cast
   * and nobody noticed they were being dropped in transit.
   */
  hsnCode?: string | null;
  sacCode?: string | null;
  /** Widened to `string` because the OT builder reads it straight off a tariff. */
  gstTreatment?: string | null;
  gstApproved?: boolean;
  /** Inventory subtype for pharmacy goods (medicine, consumable, retail product). */
  supplyKind?: SupplyKind;
  /** The patient has an active admission — IP, emergency or day care. */
  patientAdmitted?: boolean;
  /** Used ON the patient as part of the treatment, rather than sold to them. */
  issuedForTreatment?: boolean;
  /** Discharge medicine. The patient carries it out, so it looks like a sale. */
  isTakeHome?: boolean;
  /** A non-therapeutic procedure — taxable whatever the surgery list says. */
  isCosmetic?: boolean;
  /** #358: the picked study has left the catalogue — its tax cannot be re-read. */
  gstUnknown?: boolean;
  category: string;
  occurredAt: string;
  /** Raw ISO timestamp for chronological sorting (occurredAt is display-only). */
  occurredAtISO: string;
  status: string;
  alreadyBilled: boolean;
  billItemId?: string;
  billId?: string;
  /**
   * False when this counter may not bill the line itself. Lab and radiology
   * charges are the department's own: an OP patient pays at their counter, an
   * admitted one has it posted to the stay ledger when the department accepts.
   * The row stays VISIBLE — the front desk still needs the running picture of
   * what a patient has had — but it cannot be selected.
   */
  pullable?: boolean;
  /** Shown against a row that cannot be selected, so "why not" is answerable. */
  notPullableReason?: string;
  /**
   * What the room rule needs to decide, carried on the row.
   *
   * `pullChargesToBill` has always read `c.dailyRate`, `c.bedType` and
   * `c.wardType` — and nothing ever set them. So every room line reached
   * `determineTax` with a daily rate of ZERO, fell under the Rs 5,000
   * threshold, and came out exempt. A deluxe room at Rs 6,000 a day, which the
   * GST report's own worked example bills at 5% for Rs 900 of tax on a
   * three-day stay, was billed at nil.
   *
   * `unitPrice` IS the per-day rate on a room row (quantity is days), so
   * `dailyRate` mirrors it; the two are kept separate because only a room row
   * has a meaningful per-day figure.
   */
  dailyRate?: number;
  bedType?: string | null;
  wardType?: string | null;
}

/**
 * Healthcare in India is GST-EXEMPT by default.
 *
 * Treatment, consultation, diagnostics and therapeutic procedures by a clinical
 * establishment are exempt under Notification 12/2017-Central Tax (Rate) — a
 * hospital issues a BILL OF SUPPLY for them, not a tax invoice. So the honest
 * default for every service is zero, and tax is the exception a hospital opts
 * into on the specific tariff that carries it.
 *
 * The exceptions that do exist, and how each is handled here:
 *   • Non-ICU room rent above ₹5,000/day → 5% — see {@link roomTaxRate}.
 *   • Cosmetic (non-therapeutic) surgery → 18% — set on that tariff.
 *   • Medicines → 5/12/18% by HSN, and MRP is tax-INCLUSIVE — read off the
 *     dispensed batch, never guessed.
 *
 * This is deliberately not a "best guess". Inventing a rate would overcharge a
 * patient for tax the hospital never owed; showing none where a hospital has
 * configured none is both correct and what the law expects.
 */
const CHARGE_TAX_RATES: Record<string, number> = {
  consultation: 0,
  lab: 0,
  pharmacy: 0,
  imaging: 0,
  room: 0,
  ot: 0,
};

/** ChargeSource → the ServiceTariff category that prices (and taxes) it. */
const SOURCE_TARIFF_CATEGORY: Record<string, string> = {
  consultation: 'consultation',
  lab: 'lab',
  imaging: 'radiology',
  room: 'room',
  ot: 'surgery',
  pharmacy: 'pharmacy',
};

/**
 * Non-ICU room rent above this per-day figure attracts GST — and on the WHOLE
 * day's rent, not merely the part above the line. At or below it, and in ICU at
 * any rate, room rent is exempt.
 */
const ROOM_GST_THRESHOLD_PER_DAY = 5000;
const ROOM_GST_RATE_ABOVE_THRESHOLD = 5;

/** ICU/NICU/PICU rent is exempt whatever it costs. */
function isIcuAccommodation(bedType?: string | null, wardType?: string | null): boolean {
  const b = String(bedType ?? '').toLowerCase();
  const w = String(wardType ?? '').toLowerCase();
  return b === 'icu' || w === 'icu' || w === 'nicu' || w === 'picu';
}

/**
 * GST on a day of room rent, by the rule that actually applies in India rather
 * than by whatever the room category averages out to.
 *
 * Getting this from a category default was wrong in a way that costs patients
 * money: a hospital whose tariffs are mostly deluxe AC rooms at 5% would have
 * had that 5% applied to a ₹1,500 general-ward bed billed off the ward's own
 * daily charge — rent that is plainly exempt.
 */
function roomTaxRate(
  dailyRate: number,
  opts: { bedType?: string | null; wardType?: string | null; configuredRate?: number | null },
): number {
  if (isIcuAccommodation(opts.bedType, opts.wardType)) return 0;
  if (dailyRate <= ROOM_GST_THRESHOLD_PER_DAY) return 0;
  // Above the line: the hospital's own configured rate for that room if it set
  // one, else the statutory 5%.
  return opts.configuredRate != null && opts.configuredRate > 0
    ? opts.configuredRate
    : ROOM_GST_RATE_ABOVE_THRESHOLD;
}

/**
 * Per-category GST read from the tenant's ServiceTariff master.
 *
 * Only a category whose active tariffs ALL agree on one rate yields a default —
 * a mixed category (a surgery list holding both exempt therapeutic procedures
 * and taxable cosmetic ones) falls back to exempt rather than picking the
 * commoner of the two and taxing the wrong half. A charge that resolves to one
 * specific tariff always uses that tariff's own rate, which is the precise
 * answer and beats any default.
 */
async function buildServiceTaxRates(tenantId: string): Promise<Record<string, number>> {
  const tariffs = await prisma.serviceTariff.findMany({
    where: { tenantId, isActive: true },
    select: { category: true, gstRatePercent: true },
  });

  const seen = new Map<string, Set<number>>();
  for (const t of tariffs) {
    const cat = String(t.category);
    const set = seen.get(cat) ?? new Set<number>();
    set.add(toNumber(t.gstRatePercent));
    seen.set(cat, set);
  }

  const rates: Record<string, number> = {};
  for (const [source, category] of Object.entries(SOURCE_TARIFF_CATEGORY)) {
    const set = seen.get(category);
    rates[source] = set && set.size === 1 ? [...set][0]! : (CHARGE_TAX_RATES[source] ?? 0);
  }
  return rates;
}

/**
 * Lookup of bill_items already created against a (referenceType, referenceId)
 * tuple for this patient. Used to mark auto-pulled charges so the UI can
 * grey them out (and so we don't double-bill).
 */
async function indexBilledReferences(tenantId: string, patientId: string) {
  const items = await prisma.billItem.findMany({
    where: {
      bill: { tenantId, patientId, status: { not: 'cancelled' } },
      referenceType: { not: null },
      referenceId: { not: null },
    },
    select: {
      id: true,
      billId: true,
      referenceType: true,
      referenceId: true,
    },
  });
  const map = new Map<string, { billItemId: string; billId: string }>();
  for (const it of items) {
    if (it.referenceType && it.referenceId) {
      map.set(`${it.referenceType}:${it.referenceId}`, {
        billItemId: it.id,
        billId: it.billId,
      });
    }
  }
  return map;
}

/**
 * OT (surgery) charges — completed/scheduled surgeries with a billing amount
 * set. Mirrors the other charge sources so a surgery can be pulled onto the
 * patient's bill (idempotent via referenceType 'ot_request').
 */
/** The part of a surgery tariff the tax rules need. */
type OtTariff = {
  id: string;
  sacCode: string | null;
  gstTreatment: string | null;
  gstRatePercent: Prisma.Decimal | number | null;
  isCosmetic: boolean;
  gstApproved: boolean;
} | null | undefined;

/**
 * What an OT charge tells the tax engine about itself.
 *
 * Section 4.6 is the whole reason this exists: "the same theatre, the same
 * surgeon and the same consumables can be exempt or taxable depending on WHY
 * the procedure was done." The tariff is where that answer lives — it carries
 * the SAC, the treatment, the rate and the auditor's sign-off — and an OT
 * charge had no way to reach it, so `supplyKindForCategory('surgery')` sent
 * every one of them down the healthcare branch and out as exempt.
 *
 * A request with no tariff keeps resolving exactly as it did: through the
 * category average, and failing that to exempt, which is the correct default
 * for a therapeutic procedure.
 */
function otTaxFacts(
  tariff: OtTariff,
  taxRates: Record<string, number>,
): {
  taxRate: number | null;
  sacCode: string | null;
  gstTreatment: string | null;
  gstApproved: boolean;
  isCosmetic: boolean;
} {
  if (!tariff) {
    return {
      taxRate: taxRates.ot ?? CHARGE_TAX_RATES.ot,
      sacCode: null,
      gstTreatment: null,
      gstApproved: false,
      isCosmetic: false,
    };
  }
  return {
    // G-3: the tariff's own rate wherever it is classified (approval decides
    // only whether an uncoded taxable line is flagged); unclassified, the
    // chain resolves through the SAC and flags anything it has to guess at.
    taxRate: tariff.gstTreatment ? toNumber(tariff.gstRatePercent) : null,
    sacCode: tariff.sacCode,
    gstTreatment: tariff.gstTreatment,
    gstApproved: tariff.gstApproved,
    isCosmetic: tariff.isCosmetic,
  };
}

async function getOtCharges(
  tenantId: string,
  patientId: string,
  billedIndex: Map<string, { billItemId: string; billId: string }>,
  taxRates: Record<string, number>,
): Promise<ChargeRow[]> {
  const requests = await prisma.otRequest.findMany({
    where: {
      tenantId,
      patientId,
      status: { notIn: ['cancelled'] as any },
    },
    include: {
      surgeon: { include: { user: { select: { firstName: true, lastName: true } } } },
      doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
      // The surgery's own classification. Section 4.6 turns on it: therapeutic
      // is exempt, cosmetic is 18%, "the same theatre, the same surgeon and the
      // same consumables". Without it every OT charge resolved through the
      // category — 'surgery' maps to the healthcare kind 'procedure' — and came
      // out exempt whatever the surgery was.
      serviceTariff: {
        select: { id: true, sacCode: true, gstTreatment: true, gstRatePercent: true, isCosmetic: true, gstApproved: true },
      },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  // Gap 352 (retest): the same resolver Complete and "Add to Ledger" use — the
  // amount typed on the case, else the tariff's components, else its single
  // price (₹0 = an explicit no-charge line). Reading billingAmount alone left
  // tariff-priced surgeries out of the feed and billed components as one line.
  const { resolveOtCharge, otChargeLineDescription } = await import('../compliance/ot-rules');
  const quotes = await Promise.all(requests.map((r) => resolveOtCharge(tenantId, r)));
  const rows: ChargeRow[] = [];
  requests.forEach((r, i) => {
    const quote = quotes[i];
    if (!quote) return; // no configured price — nothing to bill
    const sUser = r.surgeon?.user ?? r.doctor?.user;
    const surgeon = sUser ? `Dr. ${fullName(sUser)}` : null;
    for (const line of quote.lines) {
      const billed = billedIndex.get(`${line.referenceType}:${r.id}`);
      // A surgery that has not happened costs nothing yet.
      if (!billed && r.status !== 'completed') continue;
      rows.push({
        source: 'ot' as const,
        referenceType: line.referenceType,
        referenceId: r.id,
        description: otChargeLineDescription(line, r.procedureName, surgeon),
        quantity: 1,
        unitPrice: line.amount,
        totalAmount: line.amount,
        ...otTaxFacts(r.serviceTariff, taxRates),
        category: 'surgery',
        occurredAt: formatDateTimeIST(r.scheduledDate ?? r.createdAt),
        occurredAtISO: new Date(r.scheduledDate ?? r.createdAt).toISOString(),
        status: r.status,
        alreadyBilled: !!billed,
        billItemId: billed?.billItemId,
        billId: billed?.billId,
        // Never swept up by Generate Bill or a discharge (see billOtRequest).
        pullable: false,
        notPullableReason: billed ? 'Billed as surgery' : 'Add it under Surgery cost',
      });
    }
  });
  return rows;
}

async function getConsultationCharges(
  tenantId: string,
  patientId: string,
  billedIndex: Map<string, { billItemId: string; billId: string }>,
  taxRates: Record<string, number>,
): Promise<ChargeRow[]> {
  const visits = await prisma.visit.findMany({
    where: { tenantId, patientId },
    include: {
      doctor: {
        select: {
          consultationFee: true,
          freeFollowUpDays: true,
          departmentId: true,
          user: { select: { firstName: true, lastName: true } },
          specialization: true,
        },
      },
      appointment: {
        select: { id: true, doctorId: true, appointmentDate: true, consultationType: true, createdAt: true },
      },
      // Does this visit back an admission? Used to skip the admission's own
      // anchor visit below.
      admission: { select: { id: true } },
    },
    orderBy: { visitDate: 'desc' },
    take: 50,
  });

  const billable = visits
    .filter((v) => v.visitType === 'op' || v.visitType === 'ip')
    // An admission creates a Visit purely to anchor the stay — nobody has
    // consulted at that point. Charging a consultation for it put a phantom
    // "Consultation — Doctor" line on the ledger the instant an IP / Emergency
    // / Day Care patient was admitted, and would have double-charged once the
    // doctor actually recorded a round (recordDoctorVisit posts its own fee).
    //
    // The OP→IP flow REUSES the OP visit and flips it to `ip`, and that one is
    // a real consultation — it is told apart by having an appointment behind
    // it, which an admission-created visit never does.
    .filter((v) => !(v.admission && !v.appointmentId));

  // Gap #019/#331: a consultation pulled onto a bill is priced by the same
  // follow-up rules as one billed at the desk. One already billed keeps its line.
  const { resolveConsultationFee } = await import('../hospital-settings/follow-up-rules.service');
  const fees = await Promise.all(
    billable.map(async (v) => {
      const listFee = toNumber(v.doctor?.consultationFee ?? 0);
      const alreadyBilled =
        billedIndex.has(`visit:${v.id}`) ||
        (!!v.appointmentId && billedIndex.has(`appointment:${v.appointmentId}`));
      const isOutpatient = v.visitType === 'op' || !!v.appointmentId;
      if (alreadyBilled || !isOutpatient || !v.doctor || !v.doctorId) return { fee: listFee, label: null };
      const resolution = await resolveConsultationFee(
        tenantId,
        {
          appointmentId: v.appointmentId,
          visitId: v.id,
          patientId,
          doctorId: v.doctorId,
          consultationType: v.appointment?.consultationType,
          date: v.appointment?.appointmentDate ?? v.visitDate,
          createdAt: v.appointment?.createdAt ?? v.createdAt,
          doctor: v.doctor,
        },
        { ungoverned: 'list_fee' },
      );
      return {
        fee: resolution.fee,
        label: resolution.kind === 'paid_follow_up' ? resolution.label : null,
      };
    }),
  );

  return billable
    .map((v, i) => {
      const { fee, label } = fees[i];
      const doctorName = v.doctor?.user
        ? `Dr. ${fullName(v.doctor.user)}`
        : 'Doctor';
      const billed =
      billedIndex.get(`visit:${v.id}`) ??
      (v.appointmentId ? billedIndex.get(`appointment:${v.appointmentId}`) : undefined);

      return {
        source: 'consultation' as const,
        referenceType: 'visit',
        referenceId: v.id,
        description: `Consultation — ${doctorName} (${formatDateTimeIST(v.visitDate)})${label ? ` — ${label}` : ''}`,
        quantity: 1,
        unitPrice: fee,
        totalAmount: fee,
        taxRate: taxRates.consultation ?? CHARGE_TAX_RATES.consultation,
        category: 'consultation',
        occurredAt: formatDateTimeIST(v.visitDate),
        occurredAtISO: new Date(v.visitDate).toISOString(),
        status: v.status,
        alreadyBilled: !!billed,
        billItemId: billed?.billItemId,
        billId: billed?.billId,
      };
    })
    // A zero-rupee consultation is not a charge — it means the doctor has no
    // fee configured, or none is attached yet. Listing it as a pending charge
    // is noise on the ledger and prints a ₹0.00 line on the patient's bill.
    // (The old condition `unitPrice > 0 || !alreadyBilled` kept exactly those.)
    .filter((r) => r.totalAmount > 0);
}

async function getLabCharges(
  tenantId: string,
  patientId: string,
  billedIndex: Map<string, { billItemId: string; billId: string }>,
  taxRates: Record<string, number>,
): Promise<ChargeRow[]> {
  const orders = await prisma.labOrder.findMany({
    where: {
      tenantId,
      patientId,
      status: { notIn: ['cancelled'] as any },
    },
    include: {
      labOrderItems: {
        include: {
          test: { select: { id: true, testName: true, testCode: true, price: true } },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });

  const rows: ChargeRow[] = [];
  for (const order of orders) {
    for (const item of order.labOrderItems) {
      if (!item.test) continue;
      const price = toNumber(item.test.price);
      const billed = billedIndex.get(`lab_order_item:${item.id}`);
      rows.push({
        source: 'lab',
        referenceType: 'lab_order_item',
        referenceId: item.id,
        description: `Lab: ${item.test.testName}${item.test.testCode ? ` (${item.test.testCode})` : ''}`,
        quantity: 1,
        unitPrice: price,
        totalAmount: price,
        taxRate: taxRates.lab ?? CHARGE_TAX_RATES.lab,
        category: 'lab',
        occurredAt: formatDateTimeIST(order.createdAt),
        occurredAtISO: new Date(order.createdAt).toISOString(),
        status: item.status,
        alreadyBilled: !!billed,
        billItemId: billed?.billItemId,
        billId: billed?.billId,
        pullable: false,
        notPullableReason: billed
          ? 'Billed by the laboratory'
          : 'The laboratory bills this when it accepts the order',
      });
    }
  }
  return rows;
}

async function getPharmacyCharges(
  tenantId: string,
  patientId: string,
  billedIndex: Map<string, { billItemId: string; billId: string }>,
  taxRates: Record<string, number>,
): Promise<ChargeRow[]> {
  const records = await prisma.dispensingRecord.findMany({
    // A voided sale is not a charge.
    where: { tenantId, patientId, cancelledAt: null },
    select: {
      id: true,
      quantityDispensed: true,
      dispensedAt: true,
      // Discharge medication — the patient carries it out. The engine has read
      // `isTakeHome` since it was written and NOTHING ever set it, so the
      // hospital's answer to decision 2 ("taxable unless the auditor confirms
      // otherwise") could not take effect: a TTO pack pulled onto an IP bill
      // came out exempt with the rest of the ward's medicine.
      isTto: true,
      drugBatch: {
        select: {
          batchNumber: true,
          sellingPrice: true,
          purchasePrice: true,
          // The batch's own GST, derived from the drug's HSN code at inward.
          gstPercent: true,
          // The drug's HSN travels with the charge. Without it a pulled
          // medicine reaches the engine with no code, so it resolves through
          // the category default and the line carries no HSN at all — which is
          // what keeps it out of GSTR-1's table 12. It does NOT make a ward
          // medicine taxable: the composite rule is resolved before the master.
          drug: {
            select: {
              drugName: true, price: true, taxPercent: true, hsnCode: true,
              gstTreatment: true, category: true,
              ...UNIT_SELECT,
            },
          },
        },
      },
    },
    orderBy: { dispensedAt: 'desc' },
    take: 200,
  });

  return records.map((r) => {
    const unit =
      toNumber((r.drugBatch as any)?.sellingPrice) ||
      toNumber((r.drugBatch as any)?.drug?.price) ||
      toNumber((r.drugBatch as any)?.purchasePrice);
    const total = unit * r.quantityDispensed;
    const drugName = (r.drugBatch as any)?.drug?.drugName ?? 'Medication';
    const batchTag = (r.drugBatch as any)?.batchNumber ? ` (Batch ${(r.drugBatch as any).batchNumber})` : '';
    const billed = billedIndex.get(`dispensing_record:${r.id}`);
    // The drug's real GST — set from its HSN code at inward — not a blanket
    // 12%. The batch's rate is the one the stock was actually received under;
    // the formulary's is the drug-level default.
    const batchGst = (r.drugBatch as any)?.gstPercent;
    const drugGst = (r.drugBatch as any)?.drug?.taxPercent;
    const fallbackTaxRate =
      batchGst != null
        ? toNumber(batchGst)
        : drugGst != null
          ? toNumber(drugGst)
          : (taxRates.pharmacy ?? CHARGE_TAX_RATES.pharmacy);
    const drug = (r.drugBatch as any)?.drug;
    // #262: the item's own positive rate is its classification (G-1), here as
    // at the counter. Dropping it for any coded drug let a pull or a draft
    // refresh move a medicine still at 12% onto its HSN heading's 5% unseen;
    // it now keeps its rate and the finalise check names it.
    const ownTax = itemTaxContext(drug);
    const ownRate = ownTax.itemTreatment === 'taxable' ? ownTax.itemRatePercent : null;
    return {
      source: 'pharmacy' as const,
      referenceType: 'dispensing_record',
      referenceId: r.id,
      // 345: the unit the pharmacy's own bill and ledger print.
      description: `${drugName}${batchTag} — ${formatDrugQty(r.quantityDispensed, drug)}`,
      quantity: r.quantityDispensed,
      unitPrice: unit,
      totalAmount: total,
      // A code or an explicit treatment is authoritative. The old batch rate
      // is used only for uncoded legacy stock, never allowed to freeze a rate
      // after the HSN master changes.
      taxRate: ownRate ?? (drug?.hsnCode || drug?.gstTreatment ? null : fallbackTaxRate),
      hsnCode: drug?.hsnCode ?? null,
      gstTreatment: ownTax.itemTreatment ?? null,
      supplyKind: supplyKindForInventoryCategory(drug?.category),
      // Medicine prices are MRP. The pharmacy counter already treats them as
      // tax-inclusive and shows the embedded GST as a breakup; the hospital
      // bill used to add the rate ON TOP of the same MRP, so a ₹100 strip cost
      // ₹100 at the counter and ₹112 on an IP bill for the identical item.
      taxInclusive: true,
      // What the patient carries out is a supply to them, not part of the
      // treatment — so it does not join the composite. The engine still lets
      // the hospital's `dischargeMedicinesTaxable` setting have the last word.
      isTakeHome: r.isTto === true,
      category: 'pharmacy',
      occurredAt: formatDateTimeIST(r.dispensedAt),
      occurredAtISO: new Date(r.dispensedAt).toISOString(),
      status: 'dispensed',
      alreadyBilled: !!billed,
      billItemId: billed?.billItemId,
      billId: billed?.billId,
    };
  });
}

async function getImagingCharges(
  tenantId: string,
  patientId: string,
  billedIndex: Map<string, { billItemId: string; billId: string }>,
  taxRates: Record<string, number>,
): Promise<ChargeRow[]> {
  const requests = await prisma.imagingRequest.findMany({
    where: { tenantId, patientId, status: { not: 'cancelled' as any } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });

  // Pricing for imaging: lookup tariff by category=radiology and try to match
  // by imagingType. Fallback to a configurable baseline.
  const tariffs = await prisma.serviceTariff.findMany({
    where: { tenantId, category: 'radiology', isActive: true },
    select: {
      id: true, serviceName: true, serviceCode: true, basePrice: true, gstRatePercent: true,
      sacCode: true, gstTreatment: true, gstApproved: true, isCosmetic: true, gstEffectiveFrom: true,
    },
  });

  const tariffById = new Map(tariffs.map((t) => [t.id, t]));
  const tariffByCode = new Map<string, (typeof tariffs)[number]>();
  for (const t of tariffs) {
    // #358: a cosmetic / non-medical scan is billed only when it was picked; a
    // modality name must never resolve a diagnostic order onto one.
    if (t.isCosmetic) continue;
    if (t.serviceCode) tariffByCode.set(t.serviceCode.toLowerCase(), t);
    tariffByCode.set(t.serviceName.toLowerCase(), t);
  }

  return requests.map((req) => {
    const typeLabel = `${req.imagingType}${req.bodyPart ? ` — ${req.bodyPart}` : ''}`;
    const tariff =
      (req.serviceTariffId ? tariffById.get(req.serviceTariffId) : undefined) ||
      tariffByCode.get(req.imagingType.toLowerCase()) ||
      tariffByCode.get(typeLabel.toLowerCase());
    const price = toNumber(tariff?.basePrice ?? 0);
    // #358: the same facts the accept step bills with. A picked study that has
    // since left the catalogue is not re-read as a diagnostic one: the refresh
    // leaves that line as it was billed.
    const pickedMissing = !!req.serviceTariffId && !tariffById.has(req.serviceTariffId);
    const facts = radiologyTaxFacts(tariff, new Date());
    const billed = billedIndex.get(`imaging_request:${req.id}`);
    return {
      source: 'imaging' as const,
      referenceType: 'imaging_request',
      referenceId: req.id,
      description: `Imaging: ${typeLabel}`,
      quantity: 1,
      unitPrice: price,
      totalAmount: price,
      taxRate: facts.taxRate,
      sacCode: facts.sacCode,
      gstTreatment: facts.gstTreatment,
      gstApproved: facts.gstApproved,
      isCosmetic: facts.isCosmetic,
      ...(pickedMissing ? { gstUnknown: true } : {}),
      category: 'radiology',
      occurredAt: formatDateTimeIST(req.createdAt),
      occurredAtISO: new Date(req.createdAt).toISOString(),
      status: req.status,
      alreadyBilled: !!billed,
      billItemId: billed?.billItemId,
      billId: billed?.billId,
      pullable: false,
      notPullableReason: billed
        ? 'Billed by radiology'
        : 'Radiology bills this when it accepts the request',
    };
  });
}

async function getRoomCharges(
  tenantId: string,
  patientId: string,
  billedIndex: Map<string, { billItemId: string; billId: string }>,
  taxRates: Record<string, number>,
  opts: { admissionId?: string } = {},
): Promise<ChargeRow[]> {
  const admissions = await prisma.admission.findMany({
    // One stay's bill must never pick up another stay's bed days (gap 339).
    where: { tenantId, patientId, ...(opts.admissionId ? { id: opts.admissionId } : {}) },
    select: {
      id: true,
      visitId: true,
      admissionDate: true,
      dischargeDate: true,
      status: true,
      bedId: true,
      wardId: true,
    },
    orderBy: { admissionDate: 'desc' },
    take: 20,
  });
  if (admissions.length === 0) return [];

  // Bed-occupancy history: every approved bed/ward move for these stays. Each
  // transfer is a boundary between one bed's charges and the next, so a patient
  // who moves beds mid-stay is billed each bed for the days it was actually
  // occupied — NOT the current bed's rate applied retroactively to the whole stay.
  const transfers = await prisma.patientTransfer.findMany({
    where: {
      tenantId,
      visitId: { in: admissions.map((a) => a.visitId) },
      status: { in: ['approved', 'completed'] as any },
      transferType: { in: ['bed_to_bed', 'ward_to_ward'] as any },
    },
    select: {
      id: true,
      visitId: true,
      fromBedId: true,
      toBedId: true,
      fromWardId: true,
      toWardId: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  const transfersByVisit = new Map<string, typeof transfers>();
  for (const t of transfers) {
    const list = transfersByVisit.get(t.visitId) ?? [];
    list.push(t);
    transfersByVisit.set(t.visitId, list);
  }

  // Resolve bed/ward details for every bed/ward that appears anywhere in the
  // timeline (current + historical) — a past bed may differ from the current one.
  const bedIds = new Set<string>();
  const wardIds = new Set<string>();
  for (const a of admissions) {
    if (a.bedId) bedIds.add(a.bedId);
    if (a.wardId) wardIds.add(a.wardId);
  }
  for (const t of transfers) {
    for (const b of [t.fromBedId, t.toBedId]) if (b) bedIds.add(b);
    for (const w of [t.fromWardId, t.toWardId]) if (w) wardIds.add(w);
  }
  const [beds, wards, roomTariffs] = await Promise.all([
    bedIds.size
      ? prisma.bed.findMany({ where: { id: { in: [...bedIds] } }, select: { id: true, bedNumber: true, bedType: true } })
      : Promise.resolve([]),
    wardIds.size
      ? prisma.ward.findMany({ where: { id: { in: [...wardIds] } }, select: { id: true, name: true, wardType: true, dailyCharge: true } })
      : Promise.resolve([]),
    // Per-day room rate from ServiceTariff (category=room), matched by bedType.
    prisma.serviceTariff.findMany({ where: { tenantId, category: 'room', isActive: true } }),
  ]);
  const bedById = new Map(beds.map((b) => [b.id, b]));
  const wardById = new Map(wards.map((w) => [w.id, w]));

  // The ward's admin-set per-day charge wins; otherwise the room ServiceTariff
  // matched by the bed's type (fallback: first active room tariff).
  //
  // Returns the tax alongside the rate: when a specific room tariff prices the
  // bed, that same tariff also says what GST it carries. A ward's own daily
  // charge has no tariff behind it, so it falls back to the room category rate.
  const rateFor = (
    bedId: string | null,
    wardId: string | null,
  ): { price: number; taxRate: number; bedType: string | null; wardType: string | null } => {
    const bedType = bedId ? bedById.get(bedId)?.bedType ?? null : null;
    const wardType = wardId ? wardById.get(wardId)?.wardType ?? null : null;
    const wardRate = toNumber((wardId ? wardById.get(wardId)?.dailyCharge : null) ?? 0);
    if (wardRate > 0) {
      return {
        price: wardRate,
        taxRate: roomTaxRate(wardRate, { bedType, wardType }),
        bedType,
        wardType,
      };
    }
    const tariff =
      roomTariffs.find((t) => (t.serviceCode ?? '').toLowerCase() === String(bedType ?? '').toLowerCase()) ||
      roomTariffs[0];
    const price = toNumber(tariff?.basePrice ?? 0);
    return {
      price,
      taxRate: roomTaxRate(price, {
        bedType,
        wardType,
        configuredRate: tariff ? toNumber(tariff.gstRatePercent) : null,
      }),
      bedType,
      wardType,
    };
  };

  type Seg = { bedId: string | null; wardId: string | null; startDay: number; startAt: Date; refId: string };
  const rows: ChargeRow[] = [];

  // Days already on a bill per occupancy segment. A room line is pulled with
  // the days occupied SO FAR; keying "billed" on the segment alone then hid
  // every later day for good, so the desk added the bed charge by hand (gap
  // item 338). Top-up lines carry `<segment>#<days already billed>`.
  const billedRoomLines = await prisma.billItem.findMany({
    where: {
      referenceType: 'admission',
      bill: { tenantId, patientId, status: { not: 'cancelled' } },
    },
    select: { id: true, billId: true, referenceId: true, quantity: true },
  });
  const billedDays = new Map<string, number>();
  for (const it of billedRoomLines ?? []) {
    const base = String(it.referenceId ?? '').split('#')[0];
    billedDays.set(base, (billedDays.get(base) ?? 0) + Number(it.quantity ?? 0));
  }

  for (const adm of admissions) {
    const tlist = transfersByVisit.get(adm.visitId) ?? [];
    const end = adm.dischargeDate ? new Date(adm.dischargeDate) : new Date();
    const endDay = istDayNumber(end);
    const admDay = istDayNumber(adm.admissionDate);

    // Ordered occupancy segments. Segment 0 = the bed held at admission (the
    // first transfer's `from`, or the current bed when there were no moves).
    // Each subsequent transfer opens a new segment at its timestamp; its own
    // id keys the charge so it bills — and marks billed — independently.
    const segs: Seg[] = [];
    if (tlist.length === 0) {
      segs.push({ bedId: adm.bedId, wardId: adm.wardId, startDay: admDay, startAt: adm.admissionDate, refId: adm.id });
    } else {
      segs.push({ bedId: tlist[0].fromBedId, wardId: tlist[0].fromWardId, startDay: admDay, startAt: adm.admissionDate, refId: adm.id });
      for (const t of tlist) {
        segs.push({ bedId: t.toBedId, wardId: t.toWardId, startDay: istDayNumber(t.createdAt), startAt: t.createdAt, refId: `${adm.id}:${t.id}` });
      }
    }

    segs.forEach((seg, i) => {
      // Calendar-day allocation at IST midnight: a segment owns the days from its
      // start up to (but not including) the next segment's start — so the day of a
      // transfer belongs to the new bed. The last segment runs inclusively to
      // discharge/now. Days with no bed assigned aren't billable → skipped.
      const nextStart = i < segs.length - 1 ? segs[i + 1].startDay : null;
      const days = nextStart !== null ? nextStart - seg.startDay : endDay - seg.startDay + 1;
      if (days <= 0 || !seg.bedId) return;

      const { price: unit, taxRate, bedType, wardType } = rateFor(seg.bedId, seg.wardId);
      const wardName = (seg.wardId ? wardById.get(seg.wardId)?.name : null) ?? 'Ward';
      const bedNumber = (seg.bedId ? bedById.get(seg.bedId)?.bedNumber : null) ?? '-';
      const billed = billedIndex.get(`admission:${seg.refId}`);
      const alreadyDays = billed ? Math.max(billedDays.get(seg.refId) ?? 0, 0) : 0;
      // Days occupied since the last pull are billed as their own top-up line,
      // so no day is billed twice and none is lost.
      const topUp = billed && alreadyDays > 0 && alreadyDays < days ? days - alreadyDays : 0;
      const qty = topUp > 0 ? topUp : days;
      const label = `Room (${wardName} / Bed ${bedNumber})`;
      rows.push({
        source: 'room' as const,
        referenceType: 'admission',
        referenceId: topUp > 0 ? `${seg.refId}#${alreadyDays}` : seg.refId,
        description: topUp > 0
          ? `${label} \u2014 ${topUp} more day${topUp === 1 ? '' : 's'} (days ${alreadyDays + 1}-${days})`
          : `${label} \u2014 ${days} day${days === 1 ? '' : 's'}`,
        quantity: qty,
        unitPrice: unit,
        totalAmount: unit * qty,
        taxRate,
        // The room rule decides from the DAILY rate, the bed and the ward — not
        // from the line total, and not from a rate somebody worked out here.
        // Without these three the engine saw a daily rate of zero and made every
        // room exempt.
        dailyRate: unit,
        bedType,
        wardType,
        category: 'room',
        occurredAt: formatDateTimeIST(seg.startAt),
        occurredAtISO: new Date(seg.startAt).toISOString(),
        status: adm.status,
        alreadyBilled: !!billed && topUp === 0,
        billItemId: topUp > 0 ? undefined : billed?.billItemId,
        billId: topUp > 0 ? undefined : billed?.billId,
      });
    });
  }

  return rows;
}

/**
 * Unified "what hasn't been billed yet" feed for a patient. Front-desk uses
 * this on the Billing tab to auto-pull line items across modules into a
 * single bill, and to flag charges that are already on a bill.
 */
export async function getPatientCharges(
  tenantId: string,
  query: { patientId: string; source?: ChargeSource; includeBilled?: boolean; admissionId?: string },
) {
  const patient = await prisma.patient.findFirst({
    where: { id: query.patientId, tenantId },
  });
  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  const source = query.source ?? 'all';
  const billedIndex = await indexBilledReferences(tenantId, query.patientId);
  // Per-category GST from the tenant's ServiceTariff master, resolved once for
  // the whole feed rather than per charge.
  const taxRates = await buildServiceTaxRates(tenantId);

  let rows: ChargeRow[] = [];
  if (source === 'consultation' || source === 'all') {
    rows = rows.concat(await getConsultationCharges(tenantId, query.patientId, billedIndex, taxRates));
  }
  if (source === 'lab' || source === 'all') {
    rows = rows.concat(await getLabCharges(tenantId, query.patientId, billedIndex, taxRates));
  }
  if (source === 'pharmacy' || source === 'all') {
    rows = rows.concat(await getPharmacyCharges(tenantId, query.patientId, billedIndex, taxRates));
  }
  if (source === 'imaging' || source === 'all') {
    rows = rows.concat(await getImagingCharges(tenantId, query.patientId, billedIndex, taxRates));
  }
  if (source === 'room' || source === 'all') {
    rows = rows.concat(
      await getRoomCharges(tenantId, query.patientId, billedIndex, taxRates, { admissionId: query.admissionId }),
    );
  }
  if (source === 'ot' || source === 'all') {
    rows = rows.concat(await getOtCharges(tenantId, query.patientId, billedIndex, taxRates));
  }

  if (!query.includeBilled) {
    rows = rows.filter((r) => !r.alreadyBilled);
  }

  // A stay's ledger and bill read only that stay's charges: from its admission
  // day to its discharge day (gap items 339, 340). Without this a re-admission
  // picked up the previous stay's unbilled lines.
  if (query.admissionId) {
    const stay = await prisma.admission.findFirst({
      where: { id: query.admissionId, tenantId, patientId: query.patientId },
      select: { admissionDate: true, dischargeDate: true },
    });
    if (stay) {
      const from = istDayStart(istDateStr(stay.admissionDate)).getTime();
      const to = stay.dischargeDate ? istDayEnd(istDateStr(stay.dischargeDate)).getTime() : Infinity;
      rows = rows.filter((r) => {
        if (r.source === 'room') return true; // already scoped to the stay
        const at = new Date(r.occurredAtISO).getTime();
        return Number.isNaN(at) || (at >= from && at <= to);
      });
    }
  }

  // Totals by source for the auto-pull UI summary strip.
  const summary = {
    consultation: 0,
    lab: 0,
    pharmacy: 0,
    imaging: 0,
    room: 0,
    ot: 0,
    grandTotal: 0,
    count: rows.length,
  };
  for (const r of rows) {
    summary[r.source] += r.totalAmount;
    summary.grandTotal += r.totalAmount;
  }

  return { charges: rows, summary };
}

/**
 * Push an OT surgery's charge onto a hospital bill for the patient, optionally
 * collecting full payment. Creates a dedicated, finalized surgery invoice and
 * is idempotent — if the surgery was already billed (a bill_item with
 * referenceType 'ot_request' exists on a non-cancelled bill) that bill is
 * reused instead of creating a duplicate. Keeps OtRequest.billingStatus in sync.
 */
/** One unbilled order on the counter worklist. */
export interface PendingOrderRow {
  key: string;
  source: 'lab' | 'imaging' | 'ot';
  referenceType: string;
  referenceId: string;
  description: string;
  amount: number;
  taxRate: number;
  orderedAt: string;
  orderedAtISO: string;
  status: string;
  patient: { id: string; firstName: string; lastName: string | null; mrn: string } | null;
  /** Surgeries only: the stay whose ledger its cost is added on. */
  admissionId?: string | null;
}

/**
 * Everything the hospital has done that nobody has billed yet, across all
 * patients — the counter's "what still needs a bill" worklist.
 *
 * The Order List panel used to fake this by pulling the last 30 lab orders and
 * the last 30 imaging requests straight from those modules with no billing
 * filter at all, under a heading that read "Pending Orders Awaiting Billing".
 * Already-billed work therefore sat in the list inviting the desk to bill it
 * again; the charges feed then correctly refused, so it read as a broken button.
 *
 * Same idea as `getPatientCharges` but tenant-wide rather than per patient, and
 * only the sources that represent a discrete order somebody raised: lab,
 * imaging and OT. Room and consultation accrue automatically and pharmacy is
 * dispensed at its own counter, so none of them belong on a "chase this" list.
 */
export async function getPendingOrders(
  tenantId: string,
  query: { source?: 'lab' | 'imaging' | 'ot' | 'all'; search?: string; limit?: number } = {},
) {
  const source = query.source ?? 'all';
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 300);
  const want = (s: string) => source === 'all' || source === s;

  const [labItems, imagingReqs, otReqs] = await Promise.all([
    want('lab')
      ? prisma.labOrderItem.findMany({
          where: {
            labOrder: { tenantId, status: { notIn: ['cancelled'] as any } },
            status: { notIn: ['cancelled'] as any },
          },
          include: {
            test: { select: { testName: true, testCode: true, price: true } },
            labOrder: {
              select: {
                createdAt: true,
                patient: { select: { id: true, firstName: true, lastName: true, mrn: true } },
              },
            },
          },
          orderBy: { id: 'desc' },
          take: limit,
        })
      : Promise.resolve([]),
    want('imaging')
      ? prisma.imagingRequest.findMany({
          where: { tenantId, status: { not: 'cancelled' as any } },
          include: { patient: { select: { id: true, firstName: true, lastName: true, mrn: true } } },
          orderBy: { createdAt: 'desc' },
          take: limit,
        })
      : Promise.resolve([]),
    want('ot')
      ? prisma.otRequest.findMany({
          where: { tenantId, status: 'completed' },
          include: {
            patient: { select: { id: true, firstName: true, lastName: true, mrn: true } },
            visit: { select: { admission: { select: { id: true, status: true } } } },
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
        })
      : Promise.resolve([]),
  ]);

  // One lookup for every reference we are about to consider, so "already
  // billed" is decided by the same (referenceType, referenceId) tuple the
  // charges feed and the auto-pull dedupe use.
  const refIds = [
    ...labItems.map((i) => i.id),
    ...imagingReqs.map((r) => r.id),
    ...otReqs.map((r) => r.id),
  ];
  const billed = refIds.length
    ? await prisma.billItem.findMany({
        where: {
          bill: { tenantId, status: { not: 'cancelled' } },
          referenceId: { in: refIds },
          referenceType: { in: ['lab_order_item', 'imaging_request', 'ot_request'] },
        },
        select: { referenceType: true, referenceId: true },
      })
    : [];
  const billedKeys = new Set(billed.map((b) => `${b.referenceType}:${b.referenceId}`));

  const taxRates = await buildServiceTaxRates(tenantId);


  const rows: PendingOrderRow[] = [];

  for (const item of labItems) {
    if (billedKeys.has(`lab_order_item:${item.id}`)) continue;
    const p = item.labOrder?.patient;
    const at = item.labOrder?.createdAt ?? new Date();
    rows.push({
      key: `lab:${item.id}`,
      source: 'lab',
      referenceType: 'lab_order_item',
      referenceId: item.id,
      description: `Lab: ${item.test?.testName ?? 'Test'}${item.test?.testCode ? ` (${item.test.testCode})` : ''}`,
      amount: toNumber(item.test?.price),
      taxRate: taxRates.lab ?? CHARGE_TAX_RATES.lab,
      orderedAt: formatDateTimeIST(at),
      orderedAtISO: new Date(at).toISOString(),
      status: String(item.status),
      patient: p ? { id: p.id, firstName: p.firstName, lastName: p.lastName, mrn: p.mrn } : null,
    });
  }

  for (const req of imagingReqs) {
    if (billedKeys.has(`imaging_request:${req.id}`)) continue;
    const p = req.patient;
    rows.push({
      key: `imaging:${req.id}`,
      source: 'imaging',
      referenceType: 'imaging_request',
      referenceId: req.id,
      description: `Imaging: ${req.imagingType}${req.bodyPart ? ` — ${req.bodyPart}` : ''}`,
      amount: 0, // priced from the radiology tariff when it is pulled onto a bill
      taxRate: taxRates.imaging ?? CHARGE_TAX_RATES.imaging,
      orderedAt: formatDateTimeIST(req.createdAt),
      orderedAtISO: new Date(req.createdAt).toISOString(),
      status: String(req.status),
      patient: p ? { id: p.id, firstName: p.firstName, lastName: p.lastName, mrn: p.mrn } : null,
    });
  }

  // Gap 352 (retest): price each surgery the way Complete will — the typed
  // amount, else the tariff's components / single price. A ₹0 tariff is an
  // explicit no-charge line; a surgery with no price at all is left out.
  const { resolveOtCharge: resolveOtQuote } = await import('../compliance/ot-rules');
  const otQuotes = new Map(
    await Promise.all(otReqs.map(async (r) => [r.id, await resolveOtQuote(tenantId, r)] as const)),
  );
  for (const req of otReqs) {
    if (billedKeys.has(`ot_request:${req.id}`)) continue;
    const otQuote = otQuotes.get(req.id);
    const stay = req.visit?.admission;
    // With no price yet, only a patient still here is worth chasing.
    if (!otQuote && !(stay && isActiveAdmission(stay.status))) continue;
    const p = req.patient;
    rows.push({
      key: `ot:${req.id}`,
      source: 'ot',
      referenceType: 'ot_request',
      referenceId: req.id,
      description: `Surgery — ${req.procedureName}${!otQuote ? ' — choose the price' : otQuote.noCharge ? ' — ₹0 — no charge' : ''}`,
      amount: otQuote?.amount ?? 0,
      admissionId: stay?.id ?? null,
      taxRate: taxRates.ot ?? CHARGE_TAX_RATES.ot,
      orderedAt: formatDateTimeIST(req.createdAt),
      orderedAtISO: new Date(req.createdAt).toISOString(),
      status: String(req.status),
      patient: p ? { id: p.id, firstName: p.firstName, lastName: p.lastName, mrn: p.mrn } : null,
    });
  }

  const search = query.search?.trim().toLowerCase();
  const filtered = search
    ? rows.filter((r) => {
        const name = fullName(r.patient).toLowerCase();
        return (
          name.includes(search) ||
          (r.patient?.mrn ?? '').toLowerCase().includes(search) ||
          r.description.toLowerCase().includes(search)
        );
      })
    : rows;

  filtered.sort((a, b) => b.orderedAtISO.localeCompare(a.orderedAtISO));

  return {
    orders: filtered,
    summary: {
      count: filtered.length,
      lab: filtered.filter((r) => r.source === 'lab').length,
      imaging: filtered.filter((r) => r.source === 'imaging').length,
      ot: filtered.filter((r) => r.source === 'ot').length,
      totalAmount: r2(filtered.reduce((s, r) => s + r.amount, 0)),
    },
  };
}

export async function billOtRequest(
  tenantId: string,
  otRequestId: string,
  userId: string,
  opts: { collectPayment?: boolean; paymentMethod?: string; serviceTariffId?: string } = {},
) {
  const include = {
      surgeon: { include: { user: { select: { firstName: true, lastName: true } } } },
      doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
      // The surgery's own classification. Section 4.6 turns on it: therapeutic
      // is exempt, cosmetic is 18%, "the same theatre, the same surgeon and the
      // same consumables". Without it every OT charge resolved through the
      // category — 'surgery' maps to the healthcare kind 'procedure' — and came
      // out exempt whatever the surgery was.
      serviceTariff: {
        select: { id: true, sacCode: true, gstTreatment: true, gstRatePercent: true, isCosmetic: true, gstApproved: true },
      },
  } as const;
  let req = await prisma.otRequest.findFirst({ where: { id: otRequestId, tenantId }, include });
  if (!req) throw AppError.notFound('OT request not found');
  if (req.status === 'cancelled') throw AppError.badRequest('This surgery was cancelled, so it cannot be billed.');
  // Gap 352: the same resolver Complete uses — the amount typed on the case,
  // else the tariff's component charges (theatre/surgeon/anaesthesia/assistant),
  // else its single price. ₹0 is a real "no charge" price and still posts a line.
  const { resolveOtCharge, otChargeLineDescription, OT_CHARGE_REFERENCE_TYPES } = await import(
    '../compliance/ot-rules'
  );
  // Idempotency: reuse the bill if this surgery was already billed.
  const existingItem = await prisma.billItem.findFirst({
    where: {
      referenceType: { in: [...OT_CHARGE_REFERENCE_TYPES] },
      referenceId: otRequestId,
      bill: { tenantId, status: { not: 'cancelled' } },
    },
    select: { billId: true },
  });

  // A price picked from the list replaces any amount typed on the surgery.
  if (opts.serviceTariffId && !existingItem) {
    const picked = await prisma.serviceTariff.findFirst({
      where: { id: opts.serviceTariffId, tenantId, isActive: true, category: { in: ['surgery', 'procedure'] } },
      select: { id: true },
    });
    if (!picked) throw AppError.badRequest('Choose a surgery price from the hospital price list');
    req = await prisma.otRequest.update({
      where: { id: otRequestId },
      data: { serviceTariffId: picked.id, billingAmount: null },
      include,
    });
  }
  const quote = await resolveOtCharge(tenantId, req);
  if (!quote) throw AppError.badRequest('Choose the surgery price from the hospital price list first');
  const amount = quote.amount;
  // A price matched by name is linked too, so the bill lines carry its GST.
  if (!existingItem && quote.serviceTariffId && quote.serviceTariffId !== req.serviceTariffId) {
    req = await prisma.otRequest.update({
      where: { id: otRequestId },
      data: { serviceTariffId: quote.serviceTariffId },
      include,
    });
  }

  // If the patient is currently admitted, the surgery belongs on the admission's
  // running IP bill (one consolidated bill, settled at discharge) — NOT a
  // standalone OP invoice — so it appears on the IP ledger alongside every other
  // charge for the stay.
  const activeAdmission = await prisma.admission.findFirst({
    where: { tenantId, patientId: req.patientId, status: ACTIVE_ADMISSION_STATUS },
    orderBy: { admissionDate: 'desc' },
    select: { id: true },
  });

  const sUser = req.surgeon?.user ?? req.doctor?.user;
  const surgeon = sUser ? `Dr. ${fullName(sUser)}` : null;
  const otTaxRates = await buildServiceTaxRates(tenantId);
  const otTax = otTaxFacts((req as { serviceTariff?: OtTariff }).serviceTariff, otTaxRates);
  // One line per component (gap 352); the first carries the 'ot_request' anchor.
  const otCharges = quote.lines.map((line) => ({
    referenceType: line.referenceType,
    referenceId: otRequestId,
    description: otChargeLineDescription(line, req.procedureName, surgeon),
    quantity: 1,
    unitPrice: line.amount,
    ...otTax,
    category: 'surgery',
  }));

  let billId: string;
  if (existingItem) {
    billId = existingItem.billId;
  } else if (activeAdmission) {
    // IP: add onto the running (draft) IP bill and leave it running — payment is
    // taken with the consolidated bill at discharge, so no finalize / no charge here.
    const ipBill = await getOrCreateRunningIpBill(tenantId, activeAdmission.id, userId);
    billId = ipBill.id;
    if (ipBill.status === 'draft') {
      await pullChargesToBill(tenantId, billId, otCharges, { fromOt: true });
    } else {
      // The stay's bill was already generated: open it for this line only.
      await assertChargesCanBeIssued(tenantId, otCharges);
      await prisma.bill.update({ where: { id: billId }, data: { status: 'draft' } });
      try {
        await pullChargesToBill(tenantId, billId, otCharges, { fromOt: true });
      } finally {
        await prisma.bill.update({ where: { id: billId }, data: { status: ipBill.status } });
        await recalculateBillTotals(billId);
      }
    }
    await refreshInsuranceSplit(tenantId, userId, activeAdmission.id, billId);
  } else {
    // OP: a dedicated, finalized surgery invoice (optionally collect payment below).
    // #264: checked before the bill exists, so a refusal leaves the surgery
    // unbilled and the desk can post it again once the code is set.
    await assertChargesCanBeIssued(tenantId, otCharges);
    const bill = await createBill(tenantId, userId, { patientId: req.patientId, visitId: req.visitId ?? undefined });
    await pullChargesToBill(tenantId, bill.id, otCharges, { fromOt: true });
    await finalizeBill(tenantId, userId, bill.id);
    billId = bill.id;
  }

  // Optionally collect full payment of the outstanding balance.
  let paid = false;
  const billBefore = await prisma.bill.findUnique({ where: { id: billId } });
  if (opts.collectPayment && billBefore && billBefore.status !== 'paid' && billBefore.status !== 'draft') {
    const due = toNumber(billBefore.balanceDue);
    if (due > 0) {
      await createPayment(tenantId, userId, {
        billId,
        amount: due,
        paymentMethod: (opts.paymentMethod ?? 'cash') as any,
      });
      paid = true;
    }
  }

  const finalBill = await prisma.bill.findUnique({ where: { id: billId } });
  const billingStatus =
    finalBill?.status === 'paid'
      ? 'paid'
      : finalBill?.status === 'partially_paid'
        ? 'partially_paid'
        : 'pending';
  await prisma.otRequest.update({ where: { id: otRequestId }, data: { billingStatus } });

  if (!existingItem) {
    await writeAudit({
      tenantId,
      userId,
      action: 'update',
      entityType: 'ot_request',
      entityId: otRequestId,
      description: `Surgery cost ₹${amount.toLocaleString('en-IN')} for "${req.procedureName}" added to bill ${finalBill?.billNumber ?? ''} (${quote.label})`,
    });
  }
  logger.info({ tenantId, otRequestId, billId, paid }, 'OT surgery pushed to bill');
  return {
    billId,
    billNumber: finalBill?.billNumber ?? null,
    billStatus: finalBill?.status ?? null,
    totalAmount: toNumber(finalBill?.totalAmount ?? amount),
    /** This surgery's charge — totalAmount is the whole (possibly running IP) bill. */
    chargeAmount: amount,
    noCharge: quote.noCharge,
    amountPaid: toNumber(finalBill?.amountPaid ?? 0),
    balanceDue: toNumber(finalBill?.balanceDue ?? 0),
    paid,
  };
}

export interface DiagnosticChargeInput {
  referenceType: 'lab_order_item' | 'imaging_request';
  referenceId: string;
  description: string;
  quantity?: number;
  unitPrice: number;
  serviceTariffId?: string | null;
  /**
   * The test's or study's own SAC. A lab order can hold six different tests,
   * so the code travels per LINE — one rate stamped across a whole order is
   * only ever right by luck.
   */
  sacCode?: string | null;
  gstTreatment?: string | null;
  /** #358: the study's own rate, sign-off and purpose (radiology). */
  taxRate?: number | null;
  gstApproved?: boolean;
  isCosmetic?: boolean;
  /** #358: what to say about this line's GST where it is accepted. */
  gstWarning?: string | null;
}

export interface DiagnosticBillSummary {
  /** Which settlement route applied. */
  mode: 'ip' | 'op';
  admissionId: string | null;
  admissionType: AdmissionType | null;
  billId: string;
  billNumber: string;
  billStatus: string;
  /** What THIS order contributes to the bill (the rest may be other charges). */
  chargeAmount: number;
  totalAmount: number;
  amountPaid: number;
  balanceDue: number;
  /** True when every line was already on a bill and nothing new was posted. */
  alreadyBilled: boolean;
  /** #358: GST warnings on the lines of this order. */
  gstWarnings?: string[];
  /**
   * #264 / #358: the charge IS on a draft bill, but that bill was refused — why.
   * Nothing can be collected against it until the reason is dealt with.
   */
  issueBlockedReason?: string | null;
}

/**
 * Where a diagnostic order settles. An active admission — of ANY type: ip,
 * emergency or daycare, they all run the one IP flow — means the ledger.
 * Matched on the order's own visit first, then on any active admission for the
 * patient, because a ward lab order is often raised against the OP visit that
 * preceded the admission.
 */
export async function resolveDiagnosticPayer(
  tenantId: string,
  patientId: string,
  visitId?: string | null,
): Promise<{ mode: 'ip' | 'op'; admissionId: string | null; admissionType: AdmissionType | null }> {
  const byVisit = visitId
    ? await prisma.admission.findFirst({
        where: { tenantId, visitId, status: ACTIVE_ADMISSION_STATUS },
        orderBy: { admissionDate: 'desc' },
        select: { id: true },
      })
    : null;
  const admission =
    byVisit ??
    (await prisma.admission.findFirst({
      where: { tenantId, patientId, status: ACTIVE_ADMISSION_STATUS },
      orderBy: { admissionDate: 'desc' },
      select: { id: true },
    }));

  if (!admission) return { mode: 'op', admissionId: null, admissionType: null };

  // admission_type is a raw VarChar column (migration-free), so it is read out
  // of band rather than through the generated client.
  let admissionType: AdmissionType = 'ip';
  try {
    const rows = await prisma.$queryRaw<Array<{ admission_type: string | null }>>`
      SELECT admission_type FROM admissions WHERE id = ${admission.id}::text LIMIT 1
    `;
    admissionType = normalizeAdmissionType(rows[0]?.admission_type);
  } catch (err) {
    logger.warn({ err, admissionId: admission.id }, 'Could not read admission_type — defaulting to ip');
  }

  return { mode: 'ip', admissionId: admission.id, admissionType };
}

/**
 * Resolve the payer mode for a whole page of patients at once.
 *
 * The lab / radiology worklist has to say, on the row, whether a patient is
 * admitted — that is what tells the admin whether accepting will ask for money
 * or post to the stay ledger, and they need it before they open anything. Doing
 * it per row would be an N+1 on every list paint, so both admission lookups run
 * once for the page.
 */
export async function resolveDiagnosticPayers(
  tenantId: string,
  patientIds: string[],
): Promise<Map<string, { mode: 'ip' | 'op'; admissionId: string; admissionType: AdmissionType }>> {
  const out = new Map<
    string,
    { mode: 'ip' | 'op'; admissionId: string; admissionType: AdmissionType }
  >();
  const ids = [...new Set(patientIds.filter(Boolean))];
  if (!ids.length) return out;

  const admissions = await prisma.admission.findMany({
    where: { tenantId, patientId: { in: ids }, status: ACTIVE_ADMISSION_STATUS },
    orderBy: { admissionDate: 'desc' },
    select: { id: true, patientId: true },
  });
  if (!admissions.length) return out;

  // admission_type is a raw VarChar column (migration-free).
  let typeById = new Map<string, AdmissionType>();
  try {
    const rows = await prisma.$queryRaw<Array<{ id: string; admission_type: string | null }>>`
      SELECT id, admission_type FROM admissions
       WHERE id = ANY(${admissions.map((a) => a.id)}::text[])
    `;
    typeById = new Map(rows.map((r) => [r.id, normalizeAdmissionType(r.admission_type)]));
  } catch (err) {
    logger.warn({ err, tenantId }, 'Could not read admission_type for the page — defaulting to ip');
  }

  for (const a of admissions) {
    // findMany returns newest first, so the first hit per patient wins.
    if (out.has(a.patientId)) continue;
    out.set(a.patientId, {
      mode: 'ip',
      admissionId: a.id,
      admissionType: typeById.get(a.id) ?? 'ip',
    });
  }
  return out;
}

/**
 * Post a diagnostic order's charges and hand back the bill the department will
 * collect against (OP) or that the stay will settle (IP).
 *
 * Idempotent across the WHOLE tenant, not just per bill: a reference already
 * sitting on any non-cancelled bill is skipped. `pullChargesToBill` only dedupes
 * within one bill, so without this the same test could be charged twice on two
 * different bills — once by the front desk pulling pending orders, once here.
 */
export async function billDiagnosticOrder(
  tenantId: string,
  userId: string,
  opts: {
    source: 'lab' | 'imaging';
    patientId: string;
    visitId?: string | null;
    charges: DiagnosticChargeInput[];
  },
): Promise<DiagnosticBillSummary | null> {
  const charges = opts.charges.filter((c) => c.referenceId);
  if (!charges.length) return null;

  const taxRates = await buildServiceTaxRates(tenantId);
  const category = opts.source === 'lab' ? 'lab' : 'radiology';
  // The department-wide rate, kept only as the FALLBACK for a test that has no
  // code of its own. It used to be stamped identically onto every line of an
  // order, so a six-test panel could not carry six answers.
  const fallbackRate =
    opts.source === 'lab'
      ? (taxRates.lab ?? CHARGE_TAX_RATES.lab)
      : (taxRates.imaging ?? CHARGE_TAX_RATES.imaging);
  /** Medical laboratory and diagnostic-imaging services — exempt. */
  const DIAGNOSTIC_SAC = '999316';

  // What is already on a bill somewhere in this tenant.
  const existing = await prisma.billItem.findMany({
    where: {
      referenceType: charges[0]!.referenceType,
      referenceId: { in: charges.map((c) => c.referenceId) },
      bill: { tenantId, status: { not: 'cancelled' } },
    },
    select: { referenceId: true, billId: true, totalAmount: true },
  });
  const billedRefs = new Set(existing.map((e) => e.referenceId!));
  const fresh = charges.filter((c) => !billedRefs.has(c.referenceId));

  const payer = await resolveDiagnosticPayer(tenantId, opts.patientId, opts.visitId);

  let billId: string | null = existing[0]?.billId ?? null;
  let issueBlockedReason: string | null = null;

  if (fresh.length) {
    const lines = fresh.map((c) => ({
      referenceType: c.referenceType,
      referenceId: c.referenceId,
      description: c.description,
      quantity: c.quantity ?? 1,
      unitPrice: c.unitPrice,
      // Per line: the test's own code first, the diagnostics code second, and
      // the department fallback only where neither exists.
      // #358: never the diagnostic code on a scan that is not diagnostic.
      sacCode: c.sacCode ?? (c.isCosmetic ? null : DIAGNOSTIC_SAC),
      // The test's OWN classification, where the catalogue carries one. Both
      // producers populate `gstTreatment` and it was read nowhere. "Taxable" with
      // no rate behind it is not an answer (it billed at 0%) — the SAC decides.
      gstTreatment:
        c.gstTreatment === 'taxable' && !c.isCosmetic && !(Number(c.taxRate ?? 0) > 0)
          ? null
          : (c.gstTreatment ?? null),
      gstApproved: c.gstApproved ?? false,
      isCosmetic: c.isCosmetic ?? false,
      // NOT the department average.
      //
      // `pullChargesToBill` feeds `taxRate` to the engine as `itemRatePercent`
      // with a treatment derived from it, and step 5 (the item master) is
      // resolved BEFORE step 6 (the SAC master). So stamping the category
      // average here made it outrank every test's own SAC code — the exact
      // inversion the resolution chain exists to prevent, and the report calls
      // it out by name: "the rate comes from the individual test's own SAC
      // code. The category default is only the fallback."
      //
      // The fallback now applies only where the line has no treatment of its
      // own AND no code to resolve one from.
      taxRate: c.taxRate !== undefined ? c.taxRate : c.gstTreatment || c.sacCode ? null : fallbackRate,
      category,
      patientAdmitted: payer.mode === 'ip',
      issuedForTreatment: payer.mode === 'ip',
    }));

    if (payer.mode === 'ip') {
      // The stay's running draft bill — no finalize, no counter payment. It is
      // settled once at discharge with everything else.
      const ipBill = await getOrCreateRunningIpBill(tenantId, payer.admissionId!, userId);
      await pullChargesToBill(tenantId, ipBill.id, lines, { fromDiagnostics: true });
      billId = ipBill.id;
    } else {
      // OP: keep adding to the order's own bill while it is still a draft;
      // otherwise raise the department's dedicated invoice and finalize it so
      // the counter can collect and print against it.
      const reusable = billId
        ? await prisma.bill.findFirst({ where: { id: billId, tenantId, status: 'draft' }, select: { id: true } })
        : null;
      if (reusable) {
        await pullChargesToBill(tenantId, reusable.id, lines, { fromDiagnostics: true });
        billId = reusable.id;
      } else {
        const bill = await createBill(tenantId, userId, {
          patientId: opts.patientId,
          visitId: opts.visitId ?? undefined,
        } as CreateBillInput);
        await pullChargesToBill(tenantId, bill.id, lines, { fromDiagnostics: true });
        // A zero-value order (unpriced catalog entry) cannot be finalized —
        // finalizeBill rejects an empty bill and there is nothing to collect.
        const posted = await prisma.billItem.count({ where: { billId: bill.id } });
        if (posted > 0) {
          try {
            await finalizeBill(tenantId, userId, bill.id);
          } catch (err) {
            // #264 / #358: refused — a taxed line with no SAC, a cosmetic scan with
            // no approved rate. The charge stays on this draft bill and the reason
            // goes back to the department; throwing here lost both, because the
            // accept step treats a failed auto-bill as "nothing to charge".
            if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
            issueBlockedReason = `${err.message} The charge is on draft bill ${bill.billNumber}; issue it from Billing once this is fixed.`;
            logger.warn({ tenantId, billId: bill.id, reason: err.message }, 'Diagnostic bill left in draft — it could not be issued');
          }
        }
        billId = bill.id;
      }
    }
  }

  if (!billId) return null;

  const bill = await prisma.bill.findFirst({ where: { id: billId, tenantId } });
  if (!bill) return null;

  const orderLines = await prisma.billItem.findMany({
    where: {
      billId,
      referenceType: charges[0]!.referenceType,
      referenceId: { in: charges.map((c) => c.referenceId) },
    },
    select: { totalAmount: true },
  });

  return {
    mode: payer.mode,
    admissionId: payer.admissionId,
    admissionType: payer.admissionType,
    billId: bill.id,
    billNumber: bill.billNumber,
    billStatus: bill.status,
    chargeAmount: r2(orderLines.reduce((s, l) => s + toNumber(l.totalAmount), 0)),
    totalAmount: toNumber(bill.totalAmount),
    amountPaid: toNumber(bill.amountPaid),
    balanceDue: toNumber(bill.balanceDue),
    alreadyBilled: fresh.length === 0,
    gstWarnings: [...new Set(charges.map((c) => c.gstWarning).filter((w): w is string => !!w))],
    issueBlockedReason,
  };
}

/**
 * Bulk-add unbilled charges to a bill (creates one BillItem per row with
 * referenceType/referenceId set so future pulls won't duplicate). Used by
 * the "Auto-Pull Selected" button on the Billing tab.
 */
/**
 * Re-decide the tax on every line of a DRAFT bill.
 *
 * A draft has been issued to nobody: no number allotted, no document type, no
 * tax declared to anyone. So it should say what the rules say TODAY. A
 * finalised bill is the opposite — its figures are frozen, and a correction to
 * one goes through a credit note (section 6.10).
 *
 * Without this a draft keeps whatever it was stamped with when the line was
 * added, and every correction made afterwards is invisible on it. Both of the
 * things that were reported are that:
 *
 *   - a ₹10,000/day room pulled while the browser was dropping `dailyRate`
 *     still read "Exempt: room rent at or below the ₹5,000/day threshold",
 *     long after the browser started sending it;
 *   - medicines pulled before their HSN codes were filled in still carried no
 *     code, so they stayed out of the HSN summary.
 *
 * WHERE THE FACTS COME FROM. Not from the stored line — it does not keep the
 * daily rate, the bed or the ward, and re-resolving a room from the line alone
 * would see a daily rate of zero all over again. They come from
 * {@link getPatientCharges}, which is the one place that knows how to build
 * them, matched back to the line by its reference. A manual line has no
 * reference and is re-resolved from what it carries.
 *
 * A line somebody TYPED a rate onto is left exactly as it is. That is a
 * deliberate act by a person with the authority to do it, recorded in the rate
 * override log, and quietly overwriting it would be the one change here nobody
 * asked for.
 */
export async function refreshDraftBillTax(
  tenantId: string,
  billId: string,
): Promise<{ refreshed: number; skipped: number; status: string }> {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    select: {
      id: true, status: true, patientId: true, admissionId: true, billDate: true,
      billItems: {
        select: {
          id: true, description: true, category: true, quantity: true,
          unitPrice: true, discountAmount: true, referenceType: true,
          referenceId: true, hsnSacCode: true, gstTreatment: true,
          taxPercent: true, rateSource: true, serviceTariffId: true,
        },
      },
    },
  });
  if (!bill) throw AppError.notFound('Bill not found');
  // Anything past draft is a document. Its figures are what was declared.
  if (bill.status !== 'draft') {
    return { refreshed: 0, skipped: bill.billItems.length, status: bill.status };
  }
  if (bill.billItems.length === 0) return { refreshed: 0, skipped: 0, status: bill.status };

  let charges: ChargeRow[] = [];
  try {
    const live = await getPatientCharges(tenantId, {
      patientId: bill.patientId,
      includeBilled: true,
    });
    charges = live.charges;
  } catch (err) {
    // Carry on with none. A line whose answer cannot be decided without its
    // charge row is skipped below; leaving a KNOWN-WRONG figure in place
    // because a list would not rebuild helps nobody.
    logger.warn({ err, tenantId, billId }, 'Could not rebuild charges to refresh a draft');
  }
  const byRef = new Map(charges.map((c) => [`${c.referenceType}:${c.referenceId}`, c]));

  const resolver = await taxResolverFor(tenantId, bill.billDate ?? new Date());
  const isAdmissionBill = !!bill.admissionId;
  // A line raised from a service tariff is re-read from that tariff. Without it
  // the line's own code was re-resolved alone, which dropped the tariff's rate
  // and its cosmetic flag — a cosmetic scan refreshed to exempt.
  const tariffIds = [...new Set(bill.billItems.map((i) => i.serviceTariffId).filter((v): v is string => !!v))];
  const tariffById = new Map(
    (tariffIds.length
      ? await prisma.serviceTariff.findMany({ where: { tenantId, id: { in: tariffIds } } })
      : []
    ).map((t) => [t.id, t]),
  );
  // The registration fee has no tariff: its SAC is the hospital's own setting.
  const registrationSac = bill.billItems.some((i) => String(i.category) === 'registration' && !i.hsnSacCode)
    ? ((await (await import('../hospital-settings/hospital-settings.service')).getRegistrationFeeSettings(tenantId)).sacCode ?? null)
    : null;
  let refreshed = 0;
  let skipped = 0;

  for (const item of bill.billItems) {
    // A typed rate is somebody's decision, not the engine's. Leave it.
    if (item.rateSource === 'manual') {
      skipped += 1;
      continue;
    }
    const c = item.referenceId ? byRef.get(`${item.referenceType}:${item.referenceId}`) : undefined;
    // A medicine with no charge row to read cannot be re-priced safely: only
    // the row knows whether the price is an MRP with the tax already inside
    // it, and getting that wrong taxes the patient twice on the same rupee.
    if (!c && item.category === 'pharmacy') {
      skipped += 1;
      continue;
    }
    // #358: nor a scan whose study cannot be read — its purpose (diagnostic or
    // cosmetic) is on the study, and guessing would release a held line at 0%.
    if (item.referenceType === 'imaging_request' && (!c || c.gstUnknown)) {
      skipped += 1;
      continue;
    }
    const tariff = !c && item.serviceTariffId ? tariffById.get(item.serviceTariffId) : undefined;
    const kind = c?.supplyKind ?? supplyKindForCategory(String(item.category));
    // Goods resolve through HSN, services through SAC — the engine picks the
    // master by which of the two it was given. The bill item keeps ONE column
    // for the code, so putting it in the wrong slot sends a service's SAC to
    // the HSN master, where it matches nothing and drops to the category
    // default. Same answer for an exempt consultation, and silently the wrong
    // one for a taxable SAC like 999319.
    const isGoods = kind === 'medicine' || kind === 'consumable';
    const storedCode = item.hsnSacCode ?? (String(item.category) === 'registration' ? registrationSac : null);
    const tariffFacts = tariff ? tariffTaxContext(tariff, bill.billDate ?? new Date()) : null;
    // The fee's rate was the hospital's own setting when the line was raised.
    const registrationTreatment =
      item.referenceType === 'registration' && item.gstTreatment ? item.gstTreatment : null;
    const priced = resolver.price(
      {
        kind,
        hsnCode: c?.hsnCode ?? (isGoods ? storedCode : null),
        sacCode: c?.sacCode ?? tariffFacts?.sacCode ?? (isGoods ? null : storedCode),
        itemRatePercent: c?.taxRate ?? tariffFacts?.itemRatePercent ?? toNumber(item.taxPercent) ?? null,
        itemTreatment: ((c?.gstTreatment ?? tariffFacts?.itemTreatment ?? registrationTreatment) as never) ?? null,
        itemApproved: c?.gstApproved ?? tariffFacts?.itemApproved ?? !!registrationTreatment,
        taxInclusive: c?.taxInclusive ?? false,
        // The bill's own nature, exactly as `pullChargesToBill` reads it.
        patientAdmitted: isAdmissionBill || c?.patientAdmitted,
        issuedForTreatment: isAdmissionBill || c?.issuedForTreatment,
        isTakeHome: c?.isTakeHome,
        isCosmetic: c?.isCosmetic ?? tariffFacts?.isCosmetic,
        // On a room line the unit price IS the per-day rate — quantity is
        // days. The charge row is preferred where there is one, because only
        // it knows the bed and the ward, and those decide the ICU exemption.
        dailyRate: c?.dailyRate ?? (item.category === 'room' ? toNumber(item.unitPrice) : undefined),
        bedType: c?.bedType,
        wardType: c?.wardType,
      },
      {
        unitPrice: toNumber(item.unitPrice),
        quantity: item.quantity,
        discountAmount: toNumber(item.discountAmount),
      },
    );
    await prisma.billItem.update({
      where: { id: item.id },
      data: billItemTaxFields(priced),
    });
    refreshed += 1;
  }

  await recalculateBillTotals(bill.id);
  logger.info({ tenantId, billId, refreshed, skipped }, 'Draft bill tax refreshed');
  return { refreshed, skipped, status: bill.status };
}

/** The tax context a pulled charge is priced under. One definition, so the OT
 *  pre-check below and the pull itself cannot decide differently. */
function chargeTaxContext(
  c: {
    taxRate?: number | null; gstTreatment?: string | null; gstApproved?: boolean; supplyKind?: SupplyKind;
    taxInclusive?: boolean; category?: string; hsnCode?: string | null; sacCode?: string | null;
    patientAdmitted?: boolean; issuedForTreatment?: boolean; isTakeHome?: boolean; isCosmetic?: boolean;
    dailyRate?: number; bedType?: string | null; wardType?: string | null;
  },
  isAdmissionBill: boolean,
) {
  return {
    kind: c.supplyKind ?? supplyKindForCategory(c.category),
    hsnCode: c.hsnCode ?? null,
    sacCode: c.sacCode ?? null,
    itemRatePercent: c.taxRate ?? null,
    // The item's own treatment when its catalogue carries one, and only
    // otherwise inferred from a rate. Inferring it from a rate the caller
    // worked out is what let a department average outrank a test's SAC.
    itemTreatment:
      (c.gstTreatment as never) ??
      (c.hsnCode || c.sacCode || c.taxRate == null
        ? null
        : c.taxRate > 0 ? 'taxable' : null),
    itemApproved: c.gstApproved ?? false,
    taxInclusive: c.taxInclusive ?? false,
    // The BILL's own nature decides whether the patient is admitted, not
    // the client. A bill raised against an admission is by definition a
    // supply to an admitted patient in the course of their treatment —
    // the same reasoning `consolidateAdmissionBill` already applies —
    // and letting a browser assert otherwise would put 5% on a ward
    // medicine that the composite supply rule makes exempt.
    //
    // A take-home pack still leaves the composite: the rule excludes it
    // whenever the hospital's `dischargeMedicinesTaxable` setting says so.
    patientAdmitted: isAdmissionBill || c.patientAdmitted,
    issuedForTreatment: isAdmissionBill || c.issuedForTreatment,
    isTakeHome: c.isTakeHome,
    isCosmetic: c.isCosmetic,
    dailyRate: c.dailyRate,
    bedType: c.bedType,
    wardType: c.wardType,
  } as const;
}

/**
 * #264, for a path that raises a bill of its own and issues it at once: refuse
 * BEFORE the bill exists. Refusing after it would leave a draft holding the
 * charge, which then reads as already billed and is never posted again.
 */
async function assertChargesCanBeIssued(
  tenantId: string,
  charges: Array<Parameters<typeof chargeTaxContext>[0] & { description: string; quantity: number; unitPrice: number }>,
): Promise<void> {
  const resolver = await taxResolverFor(tenantId, new Date());
  assertTaxedServicesHaveSac(
    charges.map((c) => ({
      description: c.description,
      category: c.category ?? 'other',
      ...billItemTaxFields(
        resolver.price(chargeTaxContext(c, false), { unitPrice: c.unitPrice, quantity: c.quantity }),
      ),
    })),
    resolver.profile?.registered ?? false,
  );
}

export async function pullChargesToBill(
  tenantId: string,
  billId: string,
  charges: Array<{
    referenceType: string;
    referenceId: string;
    description: string;
    quantity: number;
    unitPrice: number;
    taxRate?: number | null;
    /**
     * The item's OWN classification, where its catalogue carries one.
     *
     * Lab and imaging both populate this and nothing read it: the charge type
     * had no such field, so a test classified as exempt in the catalogue
     * arrived at the engine carrying only a category-average rate.
     */
    gstTreatment?: string | null;
    /** Whether that classification has been signed off by the hospital. */
    gstApproved?: boolean;
    supplyKind?: SupplyKind;
    taxInclusive?: boolean;
    category?: string;
    // ── What the tax rules need to know about this supply ──
    // Passed through rather than guessed at. A charge that supplies none of it
    // still resolves — through its category default and, failing that, to
    // exempt, which is the correct answer for healthcare.
    hsnCode?: string | null;
    sacCode?: string | null;
    /** The patient has an active admission — IP, emergency or day care. */
    patientAdmitted?: boolean;
    /** Used ON the patient during the stay, rather than sold to them. */
    issuedForTreatment?: boolean;
    /** Discharge medicine, which the patient carries out. */
    isTakeHome?: boolean;
    isCosmetic?: boolean;
    /** Room lines: what decides whether the rent crosses the threshold. */
    dailyRate?: number;
    bedType?: string | null;
    wardType?: string | null;
  }>,
  opts: { fromDiagnostics?: boolean; fromOt?: boolean } = {},
) {
  const bill = await prisma.bill.findFirst({ where: { id: billId, tenantId } });
  if (!bill) throw AppError.notFound('Bill not found');
  if (bill.status !== 'draft') {
    throw AppError.badRequest('Can only auto-pull into draft bills');
  }
  /** A stay's bill. Everything pulled onto it was supplied during the stay. */
  const isAdmissionBill = !!bill.admissionId;

  // Lab and radiology charges belong to those departments alone.
  //
  // An OP patient pays at the lab / radiology counter, which raises its own
  // bill and hands over its own receipt — the front desk never collects for a
  // test. An admitted patient's charge is posted to the stay ledger by the
  // department when it ACCEPTS the order, and the front desk collects that
  // ledger at discharge; it still does not pull the individual line.
  //
  // So the only thing allowed to bill one of these references is the diagnostic
  // biller. Without this, `consolidateAdmissionBill` re-billed at discharge
  // whatever the department had already charged, and — worse — billed orders
  // the department had never accepted, which is precisely the decision the
  // accept step exists to make.
  const isDiagnosticRef = (t: string) => t === 'lab_order_item' || t === 'imaging_request';

  // A charge already on ANY live bill in this tenant is not pullable, whichever
  // bill it landed on. The per-bill check below cannot see that, so the same
  // real-world charge could be billed twice on two different bills:
  //
  //   - consolidateAdmissionBill feeds it EVERY charge for the patient with an
  //     `alreadyBilled` flag it does not act on, so a test the lab already
  //     billed at its own counter was re-billed onto the stay at discharge;
  //   - the front desk's pull route takes the charge list from the request body,
  //     so a stale page (or any direct call) bypassed the disabled checkbox that
  //     is the only thing stopping it in the UI.
  //
  // The patient pays once for one test. Whoever billed it first owns it, and
  // moving it belongs to the bill-item routes, not to a bulk pull.
  const refs = charges.filter((c) => c.referenceType && c.referenceId);
  const billedElsewhere = refs.length
    ? await prisma.billItem.findMany({
        where: {
          bill: { tenantId, status: { not: 'cancelled' } },
          OR: refs.map((c) => ({ referenceType: c.referenceType, referenceId: c.referenceId })),
        },
        select: { referenceType: true, referenceId: true, billId: true },
      })
    : [];
  // Same-bill hits are the ordinary idempotent re-pull, not a conflict.
  const blocked = new Set(
    billedElsewhere
      .filter((b) => b.billId !== billId)
      .map((b) => `${b.referenceType}:${b.referenceId}`),
  );

  const created: any[] = [];
  const skipped: string[] = [];
  // One resolver for the whole pull: the masters load once rather than once per
  // line, and every line on this bill is resolved under the bill's own date.
  const resolver = await taxResolverFor(tenantId, bill.billDate ?? new Date());
  await prisma.$transaction(async (tx) => {
    for (const c of charges) {
      if (!opts.fromDiagnostics && isDiagnosticRef(c.referenceType)) {
        skipped.push(c.description);
        continue;
      }
      // A surgery's cost goes on only when the front desk or admin adds it.
      if (!opts.fromOt && c.referenceType.startsWith('ot_request')) {
        skipped.push(c.description);
        continue;
      }
      if (blocked.has(`${c.referenceType}:${c.referenceId}`)) {
        skipped.push(c.description);
        continue;
      }
      // Idempotency: skip if a bill item with the same reference already
      // exists on this bill.
      const exists = await tx.billItem.findFirst({
        where: { billId, referenceType: c.referenceType, referenceId: c.referenceId },
      });
      if (exists) continue;

      // The rules decide, from what the supply IS and the context it is in.
      // A rate the caller already worked out is offered as the item's own
      // classification, which the engine uses unless a context rule outranks
      // it — an inpatient's medicine being the case that does.
      const priced = resolver.price(chargeTaxContext(c, isAdmissionBill), {
        unitPrice: c.unitPrice,
        quantity: c.quantity,
      });
      const item = await tx.billItem.create({
        data: {
          billId,
          description: c.description,
          category: (c.category as any) ?? 'other',
          quantity: c.quantity,
          unitPrice: c.unitPrice,
          discountAmount: 0,
          discountPercent: 0,
          ...billItemTaxFields(priced),
          referenceType: c.referenceType,
          referenceId: c.referenceId,
          isAutoPulled: true,
        },
      });
      created.push(item);
    }
  });

  await recalculateBillTotals(billId);
  // Say what was dropped. A silent skip reads as "everything was pulled" to the
  // counter, and then the total is short and nobody knows why.
  if (skipped.length) {
    logger.warn(
      { tenantId, billId, skipped },
      'Skipped charges already billed on another bill',
    );
  }
  logger.info({ tenantId, billId, count: created.length, skipped: skipped.length }, 'Charges auto-pulled to bill');
  return { added: created.length, skipped, billId, itemIds: created.map((i) => i?.id as string | undefined).filter((v): v is string => !!v) };
}

/**
 * Consolidate an IP admission onto its SINGLE running bill: pull every charge not
 * yet on a bill (room/bed, consultation, lab, imaging, OT, pharmacy) onto the one
 * running "IPW-" bill (which already holds the manual / nurse / doctor / pharmacy
 * charges), so the admission has ONE bill with all costs — no separate "FIN-"
 * bill. Idempotent (pullChargesToBill dedupes by referenceType:referenceId).
 * Optionally finalizes the bill (draft → pending) once it has items.
 */
/**
 * The admission's SINGLE bill for billing operations: a live draft if one exists
 * (keep accumulating), else the latest already-finalized bill (don't mint a new
 * one — that would break "IP = one bill"), else create the running draft.
 */
async function getAdmissionBillForBilling(tenantId: string, admissionId: string, userId: string) {
  const draft = await prisma.bill.findFirst({ where: { tenantId, admissionId, status: 'draft', ...NOT_ADVANCE_BUCKET }, orderBy: { createdAt: 'desc' } });
  if (draft) return draft;
  const finalized = await prisma.bill.findFirst({
    where: { tenantId, admissionId, status: { notIn: ['cancelled', 'refunded'] }, ...NOT_ADVANCE_BUCKET },
    orderBy: { createdAt: 'desc' },
  });
  if (finalized) return finalized;
  return getOrCreateRunningIpBill(tenantId, admissionId, userId);
}

export async function consolidateAdmissionBill(
  tenantId: string,
  userId: string,
  admissionId: string,
  opts: { finalize?: boolean } = {},
) {
  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: { id: true, patientId: true, status: true },
  });
  if (!admission) throw AppError.notFound('Admission not found');

  let bill = await getAdmissionBillForBilling(tenantId, admissionId, userId);

  // Generate Bill on a stay whose last bill is already PAID: charges accrued
  // since (more bed days) go on a fresh running bill rather than nowhere — a
  // paid bill is a settled document and is never reopened (gap items 338, 366).
  if (!opts.finalize && bill.status === 'paid' && isActiveAdmission(admission.status)) {
    const { charges } = await getPatientCharges(tenantId, { patientId: admission.patientId, admissionId });
    if (charges.length > 0) bill = await getOrCreateRunningIpBill(tenantId, admissionId, userId);
  }

  // The running bill is now reused across finalizations rather than replaced,
  // so "Generate / refresh bill" has to be able to pull the next batch of
  // charges onto a bill it already finalized — otherwise the bed days accrued
  // since the last refresh would have nowhere to go. Reopen it, let the pull
  // below run, and finalizeBill closes it again. Payments survive: totals are
  // recomputed from the Payment rows, and a document that already carries an
  // invoice number is never renumbered.
  //
  // A bill under a live insurance claim is left alone — the claim was raised
  // against these lines, so it is not ours to reopen behind the insurer.
  //
  // Only reopen when this call will also close it again (`finalize`). A draft
  // bill is NOT payable — createPayment answers "This bill is still open for
  // charges" — so leaving one reopened would strand the counter.
  let reopenedFrom: string | null = null;
  if (opts.finalize && (bill.status === 'pending' || bill.status === 'partially_paid')) {
    const claims = await prisma.insuranceClaim.count({ where: { billId: bill.id } });
    if (claims === 0) {
      reopenedFrom = bill.status;
      bill = await prisma.bill.update({ where: { id: bill.id }, data: { status: 'draft' } });
    }
  }

  // How many unbilled charges this call moved onto the bill, so Generate Bill
  // can say so (gap item 338).
  let pulled = 0;
  let pulledItemIds: string[] = [];
  try {
  // Only a draft can still accept charges / be finalized. A bill already
  // finalized (e.g. transferred to TPA earlier) is left as-is.
  if (bill.status === 'draft') {
    const { charges } = await getPatientCharges(tenantId, { patientId: admission.patientId, admissionId });
    if (charges.length > 0) {
      const res = await pullChargesToBill(
        tenantId,
        bill.id,
        // Spread the whole charge rather than picking fields off it. Picking is
        // how `taxInclusive` came to be silently dropped here: getPharmacyCharges
        // sets it, this map did not copy it, and the validator strips anything
        // not in its schema — so a medicine at MRP arrived at the writer looking
        // tax-exclusive and had its GST added a second time on top of the price.
        // Anything the rules need travels with the charge from now on.
        charges.map((c) => ({
          ...c,
          // This IS the admission's own bill, so everything on it was supplied
          // to a patient who is admitted, in the course of their treatment.
          patientAdmitted: true,
          issuedForTreatment: true,
        })),
      );
      pulled = res?.added ?? 0;
      pulledItemIds = res?.itemIds ?? [];
    }
    await recalculateBillTotals(bill.id);
    const draftItems = await prisma.billItem.count({ where: { billId: bill.id } });
    if (opts.finalize && draftItems > 0) {
      await finalizeBill(tenantId, userId, bill.id);
    }
  }
  } catch (err) {
    // finalizeBill refuses a bill with an unclassified line or an undecided
    // concession. Put a reopened bill back the way we found it rather than
    // leaving it a draft nobody can pay. That includes the charges this call put
    // on it: left there they would sit on an ISSUED bill that was just refused
    // because of them (#264). Off the bill they are unbilled charges again, and
    // the next Generate Bill picks them up once the reason is fixed.
    if (reopenedFrom) {
      if (pulledItemIds.length) {
        await prisma.billItem.deleteMany({ where: { billId: bill.id, id: { in: pulledItemIds } } });
      }
      await prisma.bill.update({ where: { id: bill.id }, data: { status: reopenedFrom as never } });
      if (pulledItemIds.length) await recalculateBillTotals(bill.id);
    }
    throw err;
  }

  // A reopen that pulled nothing on has nothing to finalize, so close it back
  // by hand — otherwise the bill stays a draft and the counter cannot take
  // money against it.
  const stillDraft = await prisma.bill.findFirst({ where: { id: bill.id, tenantId }, select: { status: true } });
  if (reopenedFrom && stillDraft?.status === 'draft') {
    await prisma.bill.update({ where: { id: bill.id }, data: { status: reopenedFrom as never } });
    await recalculateBillTotals(bill.id);
  }

  // Money the patient has ALREADY handed over comes off the bill before anyone
  // is asked for the rest. A deposit taken at admission used to sit untouched
  // until somebody remembered to press "Apply to bill", so the counter was
  // shown — and could collect — the full amount while the hospital was already
  // holding part of it.
  //
  // This runs only when the bill is being prepared for payment (`finalize`),
  // which is both "Generate / refresh bill" and the automatic step behind
  // "Collect payment". It never applies more than the balance, so it cannot
  // overpay, and it is idempotent. Best-effort: a stay must still be billable
  // if the deposit cannot be set against it, and the manual button remains.
  let depositApplied = 0;
  if (opts.finalize) {
    try {
      const res = await applyHeldMoneyToBill(tenantId, userId, admissionId, admission.patientId, bill.id);
      depositApplied = res.applied;
      if (res.applied > 0) {
        logger.info(
          { tenantId, admissionId, billId: bill.id, fromDeposit: res.fromDeposit, fromAdvance: res.fromAdvance },
          'Deposit/advance applied automatically while preparing the bill',
        );
      }
    } catch (err) {
      logger.warn({ tenantId, admissionId, billId: bill.id, err }, 'Could not auto-apply the deposit to the IP bill');
    }
  }

  const fresh = await prisma.bill.findFirst({ where: { id: bill.id, tenantId } });
  const itemCount = await prisma.billItem.count({ where: { billId: bill.id } });
  return { bill: fresh!, itemCount, depositApplied, pulled, finalized: fresh!.status !== 'draft' };
}

/**
 * Billing-counter action: transfer an IP admission's consolidated bill to the
 * TPA / insurer. Consolidates + finalizes the single IP bill, finds the patient's
 * active policy, raises an insurance claim against the bill (via the insurance
 * module) and reflects the insurer / patient split on the bill. From here the
 * insurance / TPA team processes the claim (approve → settle, paid/remaining) and
 * the billing admin can see the claim status against the bill.
 *
 * Gated at the route by billing permission — so a billing admin / cashier can
 * trigger it even though they only have insurance:read (the claim is created via
 * the service layer, not the permission-gated insurance HTTP route).
 */
export interface TransferToTpaOptions {
  policyId?: string;
  // Create a policy on the fly at transfer time (billing desk has no insurance:create).
  newPolicy?: {
    insurerName: string;
    tpaName?: string;
    policyNumber?: string;
    coverageAmount?: number;
    coPayPercent?: number;
    deductibleAmount?: number;
  };
}

/** Resolve which policy to claim against: explicit id, inline new policy, or the patient's active one. */
async function resolveTransferPolicy(tenantId: string, patientId: string, opts: TransferToTpaOptions) {
  const insurance = await import('../insurance/insurance.service');
  if (opts.policyId) {
    return prisma.insurancePolicy.findFirst({
      // A policy can only be attached to the patient whose admission is being
      // converted. Tenant scoping alone would let a billing user accidentally
      // select another patient's policy from the same hospital.
      where: { id: opts.policyId, tenantId, patientId, status: 'active' },
      include: {
        insurer: { select: { id: true, name: true, gstin: true, stateCode: true } },
        tpa: { select: { id: true, name: true, gstin: true, stateCode: true } },
      },
    });
  }
  if (opts.newPolicy?.insurerName?.trim()) {
    const np = opts.newPolicy;
    const insurer =
      (await prisma.insurer.findFirst({ where: { tenantId, name: np.insurerName.trim() } })) ??
      (await prisma.insurer.create({ data: { tenantId, name: np.insurerName.trim() } }));
    let tpaId: string | null = null;
    if (np.tpaName?.trim()) {
      const tpa =
        (await prisma.tpaProvider.findFirst({ where: { tenantId, name: np.tpaName.trim() } })) ??
        (await prisma.tpaProvider.create({ data: { tenantId, name: np.tpaName.trim() } }));
      tpaId = tpa.id;
    }
    const now = new Date();
    return prisma.insurancePolicy.create({
      data: {
        tenantId, patientId, insurerId: insurer.id, tpaId,
        policyNumber: np.policyNumber?.trim() || `POL-${Date.now()}`,
        coverageAmount: np.coverageAmount ?? null,
        coPayPercent: np.coPayPercent ?? 0,
        deductibleAmount: np.deductibleAmount ?? 0,
        validFrom: now,
        validTo: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
        status: 'active',
      },
      include: {
        insurer: { select: { id: true, name: true, gstin: true, stateCode: true } },
        tpa: { select: { id: true, name: true, gstin: true, stateCode: true } },
      },
    });
  }
  // Default (one-click handoff): use the patient's active policy if the insurance
  // team already registered one; otherwise raise the claim against a PENDING
  // placeholder policy that the TPA / insurance team fills in (insurer, TPA,
  // coverage) and processes. The billing admin doesn't enter any details.
  const active = await insurance.findActivePolicyForPatient(tenantId, patientId);
  if (active) return active;

  // The payer's tax identity comes back with the policy: it decides whether
  // this bill is a B2B invoice and which state the supply is made in.
  const policyInclude = {
    insurer: { select: { id: true, name: true, gstin: true, stateCode: true } },
    tpa: { select: { id: true, name: true, gstin: true, stateCode: true } },
  };
  const existingPending = await prisma.insurancePolicy.findFirst({
    where: { tenantId, patientId, status: 'active', policyNumber: { startsWith: 'PENDING-' } },
    include: policyInclude,
  });
  if (existingPending) return existingPending;

  const pendingName = 'Pending TPA Assignment';
  const insurer =
    (await prisma.insurer.findFirst({ where: { tenantId, name: pendingName } })) ??
    (await prisma.insurer.create({ data: { tenantId, name: pendingName } }));
  const now = new Date();
  return prisma.insurancePolicy.create({
    data: {
      tenantId, patientId, insurerId: insurer.id, tpaId: null,
      policyNumber: `PENDING-${Date.now()}`,
      coPayPercent: 0, deductibleAmount: 0,
      validFrom: now, validTo: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
      status: 'active',
    },
    include: policyInclude,
  });
}

/**
 * Put the payer's tax identity on the stay's bill, before it is finalised.
 *
 * The TPA pays, so the TPA is the recipient of the supply; where there is no
 * TPA the insurer is. Their state does NOT decide the tax: the stay was supplied
 * at the hospital, so a TPA registered in another state is still CGST + SGST
 * (#265, IGST Act s.12(4)).
 *
 * Silent when neither party has a GSTIN on file. Most do not, and a hospital
 * that has not filled it in should keep billing exactly as it does today.
 */
async function stampPayerOnAdmissionBill(
  tenantId: string,
  userId: string,
  admissionId: string,
  policy: {
    insurer?: { name?: string | null; gstin?: string | null; stateCode?: string | null } | null;
    tpa?: { name?: string | null; gstin?: string | null; stateCode?: string | null } | null;
  },
): Promise<void> {
  const payer = policy.tpa?.gstin ? policy.tpa : policy.insurer?.gstin ? policy.insurer : null;
  if (!payer?.gstin) return;
  try {
    const bill = await getOrCreateRunningIpBill(tenantId, admissionId, userId);
    await prisma.bill.update({
      where: { id: bill.id },
      // #265: the payer is who the invoice is TO. It is not where the stay was
      // supplied, so it no longer writes the place of supply. The name goes on
      // with the GSTIN (Rule 46(e)) unless the desk has already entered one.
      data: {
        recipientGstin: payer.gstin,
        ...(payer.name && !bill.recipientLegalName ? { recipientLegalName: payer.name.slice(0, 200) } : {}),
      },
    });
  } catch (err) {
    // A missing recipient makes the invoice B2C, which is what it was before.
    // Failing the transfer over it would be worse.
    logger.warn({ err, tenantId, admissionId }, 'Could not stamp the payer GSTIN on the IP bill');
  }
}

export async function transferAdmissionToTpa(tenantId: string, userId: string, admissionId: string, opts: TransferToTpaOptions = {}) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: { id: true, patientId: true, billingCategory: true },
  });
  if (!admission) throw AppError.notFound('Admission not found');

  // 1. Resolve the payer FIRST.
  //
  // The recipient's GSTIN is what turns this from a B2C hospital bill into a
  // B2B tax invoice, and it decides CGST+SGST against IGST — but it has to be
  // on the bill BEFORE it is finalised, because that is the moment the document
  // is named and numbered. Resolving it afterwards, as this did, meant the
  // GSTIN could never reach `issueDocumentForBill` and every TPA bill went out
  // as an ordinary B2C document. Report A-4 was structurally empty for the same
  // reason.
  const insurance = await import('../insurance/insurance.service');
  const policy = await resolveTransferPolicy(tenantId, admission.patientId, opts);
  if (!policy) {
    throw AppError.badRequest('No insurance policy for this patient. Enter the insurer / TPA + policy details when transferring, or add a policy in the Insurance module.');
  }
  await stampPayerOnAdmissionBill(tenantId, userId, admissionId, policy);

  // 2. Consolidate all charges onto the SINGLE IP bill and finalize it.
  const { bill, itemCount } = await consolidateAdmissionBill(tenantId, userId, admissionId, { finalize: true });
  if (itemCount === 0) throw AppError.badRequest('No charges to bill yet — nothing to transfer to TPA.');
  const claimAmount = Number(bill.totalAmount);
  if (!(claimAmount > 0)) throw AppError.badRequest('Bill total is zero — nothing to claim.');

  // 3. Block a duplicate transfer (a live claim already exists for this bill).
  const existing = await prisma.insuranceClaim.findFirst({
    where: { billId: bill.id, status: { notIn: ['cancelled', 'rejected'] } },
    select: { id: true, claimNumber: true, status: true },
  });
  if (existing) {
    throw AppError.badRequest(`This bill is already with the TPA (claim ${existing.claimNumber ?? existing.id}, ${existing.status}).`);
  }

  // 4. Raise the claim and split the bill. The policy was resolved above.
  // Line-level split: only the INSURANCE-ELIGIBLE lines go to the TPA. A line is
  // claimed unless it's explicitly marked non-reimbursable (patient-only). The
  // patient always owes the non-reimbursable lines + whatever the insurer doesn't
  // cover (copay / deductible / over-limit) on the claimed portion.
  const items = await prisma.billItem.findMany({ where: { billId: bill.id }, select: { totalAmount: true, isReimbursable: true } });
  const reimbursable = r2(items.filter((it) => it.isReimbursable !== false).reduce((s, it) => s + Number(it.totalAmount), 0));
  // Never more than the bill came to: a header concession is not on the lines
  // (ADMIN-287 — a claim cannot be higher than the bill).
  const claimAmountToTpa = reimbursable > 0 ? Math.min(reimbursable, claimAmount) : claimAmount;

  const claim = await insurance.createClaim(tenantId, userId, {
    policyId: policy.id,
    patientId: admission.patientId,
    billId: bill.id,
    claimAmount: claimAmountToTpa,
    tier: 'primary',
  });
  // Reflect the insurer-covered vs patient-payable split on the WHOLE bill:
  // insurer covers the covered portion of the claimed lines; the patient owes
  // everything else (non-reimbursable lines + uncovered part of the claim).
  const covered = Number(claim.coveredAmount ?? 0);
  await insurance.applyBillSplit(tenantId, bill.id, covered, r2(claimAmount - covered));

  const updatedBill = await prisma.bill.findFirst({
    where: { id: bill.id, tenantId },
    select: {
      id: true, billNumber: true, status: true, totalAmount: true,
      insuranceCoveredAmount: true, patientPayableAmount: true, amountPaid: true, balanceDue: true,
    },
  });
  logger.info({ tenantId, admissionId, billId: bill.id, claimId: claim.id, policyId: policy.id }, 'IP bill transferred to TPA');
  return {
    claim,
    bill: updatedBill,
    policy: { id: policy.id, policyNumber: policy.policyNumber, insurer: policy.insurer, tpa: policy.tpa },
  };
}

/**
 * Change an active admission from direct/package billing to the cashless TPA
 * workflow without prematurely finalising its running bill.
 *
 * The billing counter may discover insurance after admission. This action makes
 * that correction in one place: it changes the admission category, resolves the
 * patient's policy (or creates the normal pending-assignment placeholder), and
 * lets the existing auto-link flow raise/synchronise a claim when charges exist.
 */
export async function changeAdmissionBillingToTpa(
  tenantId: string,
  userId: string,
  admissionId: string,
  opts: TransferToTpaOptions = {},
) {
  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: { id: true, patientId: true, billingCategory: true, status: true },
  });
  if (!admission) throw AppError.notFound('Admission not found');
  if (!isActiveAdmission(admission.status)) {
    throw AppError.badRequest('Billing can only be changed to TPA while the admission is active.');
  }

  // Resolve and validate the policy before changing the admission. With no
  // policy selected this uses the active policy, or creates the same pending
  // TPA assignment used by insurance admissions created at the front desk.
  const policy = await resolveTransferPolicy(tenantId, admission.patientId, opts);
  if (!policy) {
    throw AppError.badRequest('The selected insurance policy is not valid for this patient.');
  }

  const oldCategory = (admission.billingCategory ?? 'cash').toLowerCase();
  if (!INSURANCE_CATEGORIES.has(oldCategory)) {
    await prisma.admission.update({
      where: { id: admissionId },
      data: { billingCategory: 'insurance' },
    });
  }

  // If a payer GST identity is available it must be present before the bill is
  // eventually finalised. This helper is deliberately harmless when no GSTIN
  // has been configured yet.
  await stampPayerOnAdmissionBill(tenantId, userId, admissionId, policy);

  const linked = await ensureAdmissionTpaLink(tenantId, userId, admissionId, {
    policyId: policy.id,
  });

  if (!INSURANCE_CATEGORIES.has(oldCategory)) {
    await writeAudit({
      tenantId,
      userId,
      action: 'update',
      entityType: 'admission',
      entityId: admissionId,
      description: 'Billing category changed to TPA / insurance from Hospital Billing',
      oldValues: { billingCategory: oldCategory },
      newValues: { billingCategory: 'insurance', policyId: policy.id },
    });
  }

  logger.info(
    { tenantId, admissionId, patientId: admission.patientId, policyId: policy.id, oldCategory },
    'Admission billing changed to TPA',
  );

  return {
    admission: { id: admissionId, billingCategory: 'insurance', status: admission.status },
    policy: {
      id: policy.id,
      policyNumber: policy.policyNumber,
      insurer: policy.insurer,
      tpa: policy.tpa,
    },
    claim: linked?.claim ?? null,
    connected: linked?.connected ?? true,
  };
}

/**
 * Billing-counter action: record a TPA payment against an IP admission's claim
 * (how much the TPA paid → paid / remaining tracked on the claim). If the claim
 * hasn't been marked approved yet, approve it at the computed covered amount so
 * the billing desk can settle in one place. Gated by billing permission — runs
 * the insurance lifecycle via the service layer.
 */
export async function recordTpaSettlement(
  tenantId: string,
  userId: string,
  admissionId: string,
  data: { paidAmount: number; notes?: string },
) {
  const admission = await prisma.admission.findFirst({ where: { id: admissionId, tenantId }, select: { id: true } });
  if (!admission) throw AppError.notFound('Admission not found');

  const claim = await prisma.insuranceClaim.findFirst({
    where: { tenantId, bill: { admissionId }, status: { notIn: ['cancelled', 'rejected', 'settled'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true, coveredAmount: true, claimAmount: true },
  });
  if (!claim) throw AppError.badRequest('No open TPA claim for this admission. Transfer the bill to the TPA first.');

  const insurance = await import('../insurance/insurance.service');
  // If the TPA response hasn't been recorded as approved yet, approve at the
  // computed covered amount so a payment can be recorded here in one step.
  if (['submitted', 'under_review', 'resubmitted'].includes(String(claim.status))) {
    const approvedAmount = Number(claim.coveredAmount ?? claim.claimAmount);
    await insurance.approveClaim(tenantId, claim.id, userId, { approvedAmount } as any);
  }
  const settled = await insurance.settleClaim(tenantId, claim.id, userId, { paidAmount: data.paidAmount, notes: data.notes } as any);
  logger.info({ tenantId, admissionId, claimId: claim.id, paidAmount: data.paidAmount }, 'TPA settlement recorded from billing');
  return settled;
}

/**
 * G5 (2.1) — Discharge final-bill assembly. On discharge, consolidate every charge
 * onto the admission's SINGLE running IP bill and finalize it, then optionally
 * apply the patient's advance balance. Pharmacy/indent charges already billed on
 * the running IP bill are NOT duplicated (getPatientCharges only surfaces unbilled
 * references). Returns an admission-wide financial summary (deposit is surfaced,
 * not auto-moved — its settlement stays the biller's explicit step).
 */
export async function assembleDischargeBill(
  tenantId: string,
  userId: string,
  admissionId: string,
  opts: { applyAdvance?: boolean } = {},
) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: { id: true, patientId: true, depositAmount: true },
  });
  if (!admission) throw AppError.notFound('Admission not found');
  const patientId = admission.patientId;

  // 1. Consolidate every charge onto the admission's SINGLE running IP bill and
  //    finalize it — IP = one bill with all costs (no separate FIN- bill).
  const consolidated = await consolidateAdmissionBill(tenantId, userId, admissionId, { finalize: true });
  const finalBillId: string | null = consolidated.itemCount > 0 ? consolidated.bill.id : null;

  // 1b. Insurance/corporate: make sure the TPA claim reflects the final bill (auto —
  //     no manual "Transfer to TPA"). Runs after finalize so the split sticks.
  try { await ensureAdmissionTpaLink(tenantId, userId, admissionId); } catch (err) {
    logger.warn({ tenantId, admissionId, err }, 'Auto TPA link at discharge failed (non-fatal)');
  }

  // 2. Optionally apply the patient's advance balance to the finalized bill.
  let advanceApplied = 0;
  if (opts.applyAdvance && finalBillId) {
    const adv = await getPatientAdvanceBalance(tenantId, patientId);
    const fb = await prisma.bill.findFirst({ where: { id: finalBillId, tenantId }, select: { balanceDue: true } });
    const toApply = r2(Math.min(Number(adv.balance ?? 0), Number(fb?.balanceDue ?? 0)));
    if (toApply > 0) {
      await adjustAdvanceToBill(tenantId, userId, { patientId, billId: finalBillId, amount: toApply });
      advanceApplied = toApply;
    }
  }

  // 3. Admission-wide financial summary across all non-cancelled bills.
  const bills = await prisma.bill.findMany({
    where: { tenantId, admissionId, status: { not: 'cancelled' } },
    select: { id: true, billNumber: true, status: true, totalAmount: true, amountPaid: true, balanceDue: true },
  });
  const totalBilled = r2(bills.reduce((s, b) => s + Number(b.totalAmount), 0));
  const totalPaid = r2(bills.reduce((s, b) => s + Number(b.amountPaid), 0));
  const totalBalanceDue = r2(bills.reduce((s, b) => s + Number(b.balanceDue), 0));
  const deposit = Number(admission.depositAmount ?? 0);

  // The deposit has ALREADY been set against the bill by the consolidation
  // above, so `balanceDue` is net of it. Subtracting the whole deposit again
  // showed a ₹700 bill with a ₹1,000 deposit as "balance 0, refund 1,000" —
  // the refund due is only what is still held and unapplied (gap item 340).
  const dep = await getAdmissionDepositState(tenantId, admissionId);
  const stillHeld = dep.availableToApply;

  logger.info({ tenantId, admissionId, finalBillId, totalBilled, totalBalanceDue }, 'Discharge bill assembled');
  return {
    admissionId,
    patientId,
    finalBillId,
    bills,
    totalBilled,
    totalPaid,
    totalBalanceDue,
    depositAmount: deposit,
    /** Stay deposit + desk advance set against the bill. */
    advanceApplied: r2(dep.applied + advanceApplied),
    // Cash still to collect once every rupee held for the stay is used.
    netAfterDeposit: r2(Math.max(0, totalBalanceDue - stillHeld)),
    // Held for the stay but not needed by its bill: owed back to the patient.
    refundDue: r2(Math.max(0, stillHeld - totalBalanceDue)),
  };
}

// ============================================================
// IP running ledger (nurse/doctor-addable charges + live view)
// ============================================================

/**
 * The single running IP bill for an admission — the ledger everything posts to.
 * Prefers an open DRAFT bill scoped to the admission (so new lines can be added),
 * else the patient's open draft (backfilling admissionId), else opens a fresh IPW-
 * draft. Stays draft for the whole stay; finalized at discharge.
 */
export async function getOrCreateRunningIpBill(tenantId: string, admissionId: string, userId: string) {
  const admission = await prisma.admission.findFirst({ where: { id: admissionId, tenantId }, select: { id: true, patientId: true } });
  if (!admission) throw AppError.notFound('Admission not found');

  let bill = await prisma.bill.findFirst({ where: { tenantId, admissionId, status: 'draft', ...NOT_ADVANCE_BUCKET }, orderBy: { createdAt: 'desc' } });

  // A stay's bill does not stop being the stay's bill the moment it is
  // finalized. This used to look for a DRAFT and nothing else, so every
  // "Generate / refresh bill" — which finalizes to `pending` — orphaned the
  // running bill, and the next worklist load (this runs for every active
  // admission) opened a brand-new empty one. Charges then landed on the new
  // bill, and one stay ended up spread over four: 1958.50 here, 121.80 there,
  // 280700.00 of bed days on a third. The worklist row adds them all up while
  // naming only the first, so the counter was shown a total that the payment
  // endpoint could only reject. An IP stay is ONE bill.
  //
  // A `paid` bill is deliberately NOT reused: it is a settled document, and
  // charges arriving after an interim settlement belong on a fresh one.
  if (!bill) {
    bill = await prisma.bill.findFirst({
      where: {
        tenantId,
        admissionId,
        status: { in: ['pending', 'partially_paid'] },
        billNumber: { startsWith: 'IPW-' },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  if (!bill) {
    // Only an UNATTACHED draft may be adopted. A draft that belongs to an
    // earlier stay is that stay's bill: reusing it made a re-admission post its
    // charges onto the previous admission's bill (gap item 339).
    const patientDraft = await prisma.bill.findFirst({
      where: { tenantId, patientId: admission.patientId, status: 'draft', admissionId: null, ...NOT_ADVANCE_BUCKET },
      orderBy: { createdAt: 'desc' },
    });
    if (patientDraft) {
      bill = await prisma.bill.update({ where: { id: patientDraft.id }, data: { admissionId } });
    }
  }
  if (!bill) {
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const prefix = `IPW-${ymd}-`;
    // Derive the next sequence from the MAX existing number (not count — a deleted
    // bill would make count collide with a surviving higher number). bill_number is
    // GLOBALLY unique, so the max must be taken across ALL tenants (not tenant-scoped)
    // — otherwise a tenant whose max lags the global max collides. Retry on the race.
    for (let attempt = 0; attempt < 10 && !bill; attempt++) {
      const last = await prisma.bill.findFirst({
        where: { billNumber: { startsWith: prefix } },
        orderBy: { billNumber: 'desc' },
        select: { billNumber: true },
      });
      const lastSeq = last ? parseInt(last.billNumber.slice(prefix.length), 10) || 0 : 0;
      const billNumber = `${prefix}${String(lastSeq + 1 + attempt).padStart(4, '0')}`;
      try {
        bill = await prisma.bill.create({
          data: { tenantId, billNumber, patientId: admission.patientId, admissionId, billDate: new Date(), status: 'draft', generatedBy: userId },
        });
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err; // only retry on billNumber collision
      }
    }
    if (!bill) throw AppError.badRequest('Could not allocate a bill number. Please retry.');
  }
  return bill;
}

const IP_CHARGE_CATEGORIES = new Set(['consultation', 'surgery', 'room', 'lab', 'radiology', 'pharmacy', 'procedure', 'consumable', 'other']);

// Billing / hospital-admin roles that get full access to any IP ledger.
const IP_LEDGER_FULL_ROLES = new Set(['super_admin', 'admin', 'hospital_manager', 'billing_admin', 'front_desk', 'cashier']);
// Nurse roles get READ-only access to any IP ledger + activity log (they need
// the running clinical/financial picture for the patients they care for).
const IP_LEDGER_NURSE_ROLES = new Set(['nurse', 'nurse_admin']);

/**
 * Access to an admission's IP ledger:
 *  - full: billing / hospital-admin roles (super_admin, admin, billing_admin, …);
 *  - full (read + post charge): ANY doctor — every IP patient is shared across all
 *    doctors, so any doctor has the same ledger power as the admission's main doctor;
 *  - read + post charge: the actively-assigned nurse; read only: any nurse + the patient;
 *  - everyone else: denied.
 * (Deposits / refunds are additionally route-gated by billing:update, which doctors
 *  and nurses lack — so those stay front-desk/billing regardless.)
 */
async function assertIpLedgerAccess(
  tenantId: string,
  admissionId: string,
  actor: { userId: string; roles: string[] },
  opts: { write: boolean; nurseWrite?: boolean },
) {
  if ((actor.roles ?? []).some((r) => IP_LEDGER_FULL_ROLES.has(r))) return;
  // Nurses may VIEW any IP patient's ledger + activity, and — when the caller
  // sets nurseWrite (addIpCharge / removeIpCharge) — post charges too. Removal is
  // further restricted to the nurse's OWN charges by removeIpCharge. Calls WITHOUT
  // nurseWrite (e.g. recordDoctorVisit) stay doctor/assigned-nurse/billing-only.
  if (
    (actor.roles ?? []).some((r) => IP_LEDGER_NURSE_ROLES.has(r)) &&
    (!opts.write || opts.nurseWrite)
  ) {
    return;
  }

  // ANY doctor (identified by holding a DoctorProfile in this tenant) gets the
  // same read + write access as the admission's main doctor — IP patients are
  // shared across all doctors. Checked before loading the admission so a doctor
  // passes regardless of who the main doctor is.
  const actorDoctor = await prisma.doctorProfile.findFirst({
    where: { userId: actor.userId, tenantId },
    select: { id: true },
  });
  if (actorDoctor) return;

  const admission = await prisma.admission.findFirst({ where: { id: admissionId, tenantId }, select: { doctorId: true, patientId: true } });
  if (!admission) throw AppError.notFound('Admission not found');

  // The actively-assigned nurse for this admission.
  const nurse = await prisma.nurseAssignment.findFirst({ where: { tenantId, admissionId, status: 'active', nurseId: actor.userId }, select: { id: true } });
  if (nurse) return;
  // The patient — read only (their own ledger).
  if (!opts.write) {
    const patient = await prisma.patient.findFirst({ where: { id: admission.patientId, tenantId }, select: { userId: true } });
    if (patient?.userId && patient.userId === actor.userId) return;
  }
  throw AppError.forbidden('You do not have access to this IP patient\'s ledger.');
}

/**
 * New charges belong to a stay in progress. A discharged stay's bill is
 * closed: posting to it is how a re-admission ended up adding a second room
 * charge to the old stay (gap item 339). A new Admit opens a new stay.
 */
async function assertStayOpenForCharges(tenantId: string, admissionId: string) {
  const stay = await prisma.admission.findFirst({ where: { id: admissionId, tenantId }, select: { status: true } });
  if (!stay) throw AppError.notFound('Admission not found');
  if (!isActiveAdmission(stay.status)) {
    throw AppError.badRequest(
      `This stay is ${String(stay.status).replace(/_/g, ' ')}, so no new charges can be posted to it. Admit the patient again to open a new stay.`,
    );
  }
}

/** Keep the insurer / patient split right after a charge is added to a stay's bill. */
async function refreshInsuranceSplit(tenantId: string, userId: string, admissionId: string, billId: string) {
  // A running IP bill may already be pending because the counter generated an
  // interim bill or sent it to the TPA. Posting a bedside/manual charge is still
  // valid for the active stay, but recalculation rebuilds balanceDue from the
  // payment ledger. Restore the insurance split immediately so the new line
  // cannot make the screen demand the full bill from the patient.
  try {
    const claim = await prisma.insuranceClaim.findFirst({
      where: { tenantId, billId: billId, status: { notIn: ['cancelled', 'rejected'] } },
      orderBy: { createdAt: 'desc' },
      select: {
        status: true,
        approvedAmount: true,
        coveredAmount: true,
      },
    });
    const insurance = await import('../insurance/insurance.service');
    if (claim && claim.status !== 'submitted' && claim.status !== 'resubmitted') {
      const freshBill = await prisma.bill.findFirst({
        where: { id: billId, tenantId },
        select: { totalAmount: true },
      });
      const committedCover = Math.min(
        Number(freshBill?.totalAmount ?? 0),
        Number(claim.approvedAmount ?? claim.coveredAmount ?? 0),
      );
      await insurance.applyBillSplit(
        tenantId,
        billId,
        committedCover,
        Math.max(0, Number(freshBill?.totalAmount ?? 0) - committedCover),
      );
    } else {
      // Submitted/resubmitted claims are still editable, so the normal TPA link
      // expands the claim itself. With no claim it creates one only when this is
      // actually an insurance/corporate admission; cash stays are a no-op.
      await ensureAdmissionTpaLink(tenantId, userId, admissionId);
    }
  } catch (err) {
    // The charge is already on the clinical ledger. Returning an error here
    // invites a retry and a duplicate charge; surface the sync issue in logs and
    // let the insurance desk use its explicit split/adjustment action.
    logger.warn(
      { err, tenantId, admissionId, billId },
      'IP charge posted but the TPA split could not be refreshed',
    );
  }
}

/**
 * A clinician (doctor / nurse) posts a charge onto the admission's running IP
 * ledger — a doctor visit / professional fee, a nursing procedure, a consumable,
 * bed extras, etc. Resolves/opens the running draft bill and appends a
 * categorised line (tagged manual_clinical so it never collides with auto-pull).
 */
export async function addIpCharge(
  tenantId: string,
  userId: string,
  admissionId: string,
  data: { category: string; description: string; quantity?: number; unitPrice: number; discount?: number; taxRate?: number; serviceTariffId?: string; notes?: string },
  roles: string[] = [],
) {
  await assertIpLedgerAccess(tenantId, admissionId, { userId, roles }, { write: true, nurseWrite: true });
  await assertStayOpenForCharges(tenantId, admissionId);
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const category = IP_CHARGE_CATEGORIES.has(data.category) ? data.category : 'other';
  const bill = await getOrCreateRunningIpBill(tenantId, admissionId, userId);
  const qty = Math.max(1, Math.trunc(data.quantity ?? 1));
  const unitPrice = r2(Math.max(0, data.unitPrice));
  const discountAmount = r2(Math.max(0, data.discount ?? 0));
  const discountPercent = unitPrice > 0 ? (discountAmount / (qty * unitPrice)) * 100 : 0;

  const tariff = data.serviceTariffId
    ? await prisma.serviceTariff.findFirst({ where: { id: data.serviceTariffId, tenantId } })
    : null;
  if (tariff?.category === 'surgery' && !canBillOt(roles)) {
    throw AppError.forbidden('Only the front desk or hospital admin can add a surgery cost');
  }

  // A nurse or doctor posting a charge at the bedside is not the person who
  // should be deciding its GST rate. The tariff decides where there is one;
  // otherwise the category does, and everything on an admission's ledger is
  // supplied to an admitted patient in the course of their treatment.
  const resolver = await taxResolverFor(tenantId, bill.billDate ?? new Date());
  const priced = resolver.price(
    {
      kind: supplyKindForCategory(category),
      // G-3: SAC, treatment and rate come from the service tariff.
      ...tariffTaxContext(tariff, bill.billDate ?? new Date()),
      ...(tariff ? {} : { itemRatePercent: data.taxRate ?? null }),
      patientAdmitted: true,
      issuedForTreatment: true,
    },
    { unitPrice, quantity: qty, discountAmount },
  );
  const totalAmount = priced.money.totalAmount;

  // The running bill may already be issued (an interim bill, a TPA transfer).
  // Issuing would have refused this line, so posting it afterwards is refused too.
  if (bill.status !== 'draft') {
    assertTaxedServicesHaveSac(
      [{ description: data.description.trim(), category, ...billItemTaxFields(priced) }],
      resolver.profile.registered,
    );
    // #358: nor a cosmetic scan whose GST is not set, which would go on at 0%.
    if (priced.determination.requiresResolution && priced.determination.source === 'cosmetic') {
      throw AppError.conflict(
        `${data.description.trim()} cannot be added to an issued bill: ${priced.determination.reason}.`,
        'GST_NOT_SET',
      );
    }
  }

  const item = await prisma.billItem.create({
    data: {
      billId: bill.id,
      serviceTariffId: data.serviceTariffId ?? null,
      description: data.description.trim(),
      category: category as any,
      quantity: qty,
      unitPrice,
      discountPercent,
      discountAmount,
      ...billItemTaxFields(priced),
      referenceType: 'manual_clinical',
      referenceId: `${userId}:${Date.now()}`,
      isAutoPulled: false,
    },
  });
  await recalculateBillTotals(bill.id);

  await refreshInsuranceSplit(tenantId, userId, admissionId, bill.id);
  logger.info({ tenantId, admissionId, billId: bill.id, category, totalAmount }, 'IP clinical charge added to ledger');
  return { billId: bill.id, item };
}

/**
 * Remove a manually-posted charge from the running IP ledger — the care team
 * (assigned nurse / the patient's doctor) or billing staff can delete a manual
 * charge or doctor-visit line they added. Guards: only MANUAL lines
 * (isAutoPulled = false) can be removed here — auto-pulled charges come from real
 * orders (lab / pharmacy / room / imaging / OT) and must be handled at source —
 * and only while the bill is still a draft.
 */
export async function removeIpCharge(
  tenantId: string,
  userId: string,
  admissionId: string,
  itemId: string,
  roles: string[] = [],
) {
  await assertIpLedgerAccess(tenantId, admissionId, { userId, roles }, { write: true, nurseWrite: true });

  const item = await prisma.billItem.findFirst({
    where: { id: itemId, bill: { tenantId, admissionId } },
    select: { id: true, billId: true, isAutoPulled: true, referenceType: true, referenceId: true, bill: { select: { status: true } } },
  });
  if (!item) throw AppError.notFound('Ledger charge not found');
  if (item.isAutoPulled) {
    throw AppError.badRequest('Auto-pulled charges cannot be removed here — they come from orders (lab, pharmacy, room, imaging, OT).');
  }
  if (item.bill.status !== 'draft') {
    throw AppError.badRequest('This charge is on a finalized bill and can no longer be removed.');
  }

  // A nurse (without a billing/admin role) may only remove a manual charge THEY
  // added — addIpCharge stamps referenceId as `<userId>:<ts>`. Doctor visits and
  // other users' charges are off-limits.
  const isPrivileged = (roles ?? []).some((r) => IP_LEDGER_FULL_ROLES.has(r));
  const isNurse = (roles ?? []).some((r) => IP_LEDGER_NURSE_ROLES.has(r));
  if (isNurse && !isPrivileged) {
    const creatorId = (item.referenceId ?? '').split(':')[0];
    if (item.referenceType !== 'manual_clinical' || creatorId !== userId) {
      throw AppError.forbidden('You can only remove charges you added yourself.');
    }
  }

  await prisma.billItem.delete({ where: { id: itemId } });
  await recalculateBillTotals(item.billId);
  logger.info({ tenantId, admissionId, billId: item.billId, itemId }, 'IP ledger charge removed');
  return { billId: item.billId, removed: itemId };
}

/**
 * Mark a bill line as insurance-eligible (reimbursable) or patient-only. This is
 * the line-level split — some charges the insurer covers, some the patient always
 * pays. If the bill already has a live TPA claim, the insurer / patient split on
 * the bill is recomputed so the balances stay correct.
 */
export async function setBillItemReimbursable(tenantId: string, itemId: string, isReimbursable: boolean | null) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const item = await prisma.billItem.findFirst({
    where: { id: itemId, bill: { tenantId } },
    select: { id: true, billId: true, bill: { select: { id: true, admissionId: true, totalAmount: true } } },
  });
  if (!item) throw AppError.notFound('Bill line not found');

  await prisma.billItem.update({ where: { id: itemId }, data: { isReimbursable } });

  // If a live claim exists, re-split the bill against the new reimbursable set.
  const claim = await prisma.insuranceClaim.findFirst({
    where: { tenantId, billId: item.billId, status: { notIn: ['cancelled', 'rejected'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, policyId: true },
  });
  if (claim?.policyId) {
    const insurance = await import('../insurance/insurance.service');
    const items = await prisma.billItem.findMany({ where: { billId: item.billId }, select: { totalAmount: true, isReimbursable: true } });
    const reimbursable = r2(items.filter((it) => it.isReimbursable !== false).reduce((s, it) => s + Number(it.totalAmount), 0));
    const total = Number(item.bill.totalAmount);
    const policy = await prisma.insurancePolicy.findFirst({ where: { id: claim.policyId, tenantId }, select: { coPayPercent: true, deductibleAmount: true, coverageAmount: true } });
    const split = insurance.computeResponsibility(reimbursable, Number(policy?.coPayPercent ?? 0), Number(policy?.deductibleAmount ?? 0), Number(policy?.coverageAmount ?? 0));
    await insurance.applyBillSplit(tenantId, item.billId, split.coveredAmount, r2(total - split.coveredAmount));
  }

  logger.info({ tenantId, billId: item.billId, itemId, isReimbursable }, 'Bill line reimbursable flag set');
  return { billId: item.billId, itemId, isReimbursable };
}

/**
 * Admission-scoped running ledger for the IP workspace: every posted BillItem
 * across the admission's bills PLUS the still-unbilled auto-charges (room days,
 * doctor fee, lab, imaging, OT) so the care team sees the true running total,
 * grouped by category, with deposit and the reimbursable / patient split.
 */
// A deposit that's been moved onto the running IP bill is recorded as an
// `advance` Payment tagged with this prefix (so we can tell the deposit apart
// from cash the patient pays at the counter, and refund it later).
const DEPOSIT_TXN_PREFIX = 'IPDEP:';

/**
 * Marks the RECEIPT of an admission deposit, as distinct from its APPLICATION.
 *
 * `IPDEP:` above means deposit money moving ONTO a bill. This one means deposit
 * money arriving from the patient. Keeping them apart is what lets the receipt
 * record exist without disturbing a single existing figure: the deposit pool is
 * still `Admission.depositAmount`, and `availableToApply` is still that pool
 * less the `IPDEP:` rows.
 */
const DEPOSIT_RECEIPT_TXN_PREFIX = 'IPDEPRCPT:';

/**
 * Record that a patient handed over an admission deposit.
 *
 * Money was being taken and written to `Admission.depositAmount` as a bare
 * number. No Payment, no Receipt, nothing anywhere in the clinical module —
 * so there was no date, no tender, no receipt number, nobody named, and
 * nothing to hand the patient. It was the largest sum a hospital takes before
 * treatment and the only one with no documentary trace at all.
 *
 * Deliberately additive. `Admission.depositAmount` stays the authoritative
 * pool and every existing calculation reads exactly what it read before; this
 * row is the RECEIPT, marked so that nothing counts it as money applied to a
 * bill or as a desk advance. It does not lift the advance bucket's balance,
 * because the deposit is already counted once on the admission.
 *
 * Runs inside the caller's transaction, so the deposit and its receipt commit
 * together — money recorded with no receipt is the very gap this closes.
 */
/**
 * Every advance receipt carries a receipt-voucher number from its own series
 * (gap item 283). The GST helper allots one only for a registered hospital, so
 * an unregistered one recorded advances with a blank voucher number and the
 * advances register could not identify them. Best effort: taking the money
 * never fails because a number could not be allotted.
 */
async function withReceiptVoucher(
  tx: any,
  tenantId: string,
  fields: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (fields.voucherNumber) return fields;
  try {
    const alloted = await allotDocumentNumber(tx, tenantId, 'receipt_voucher', new Date());
    return { ...fields, voucherType: 'receipt_voucher', voucherNumber: alloted.invoiceNumber };
  } catch (err) {
    logger.warn({ err, tenantId }, 'Could not allot a receipt voucher number for an advance');
    return fields;
  }
}

/**
 * What is still undrawn on each advance receipt, oldest first: the receipt
 * less every adjustment and refund already linked to it. An adjustment is
 * split across receipts by this, so the advances register balance per patient
 * equals the deposit ledger (gap item 283) instead of piling every drawdown
 * onto the oldest receipt.
 */
async function advanceReceiptsWithHeadroom(
  db: any,
  tenantId: string,
  where: Record<string, unknown>,
): Promise<Array<{ id: string; remaining: number }>> {
  const receipts: Array<{ id: string; amount: unknown }> =
    (await db.payment.findMany({
      where: { tenantId, status: 'completed', paymentType: 'advance', ...where },
      orderBy: { paymentDate: 'asc' },
      select: { id: true, amount: true },
    })) ?? [];
  if (receipts.length === 0) return [];
  const drawn: Array<{ sourceAdvancePaymentId: string | null; amount: unknown }> =
    (await db.payment.findMany({
      where: { tenantId, status: 'completed', sourceAdvancePaymentId: { in: receipts.map((r) => r.id) } },
      select: { sourceAdvancePaymentId: true, amount: true },
    })) ?? [];
  const used = new Map<string, number>();
  for (const d of drawn) {
    if (!d.sourceAdvancePaymentId) continue;
    used.set(d.sourceAdvancePaymentId, (used.get(d.sourceAdvancePaymentId) ?? 0) + Number(d.amount ?? 0));
  }
  return receipts.map((r) => ({ id: r.id, remaining: r2(Math.max(0, Number(r.amount ?? 0) - (used.get(r.id) ?? 0))) }));
}

/**
 * A stay's deposit receipts with what is still undrawn on each, for a payment
 * made out of the deposit somewhere other than the IP bill — a pharmacy sale
 * paid from the advance (gap item 283).
 */
export function stayDepositReceiptsWithHeadroom(db: any, tenantId: string, patientId: string, admissionId: string) {
  return advanceReceiptsWithHeadroom(db, tenantId, {
    patientId,
    transactionId: `${DEPOSIT_RECEIPT_TXN_PREFIX}${admissionId}`,
  });
}

/** The stay a deposit receipt belongs to, read from its marker; null for any other payment. */
export function depositReceiptAdmissionId(transactionId: string | null | undefined): string | null {
  const t = String(transactionId ?? '');
  return t.startsWith(DEPOSIT_RECEIPT_TXN_PREFIX) ? t.slice(DEPOSIT_RECEIPT_TXN_PREFIX.length) || null : null;
}

/** Split an amount across receipts FIFO. Any remainder (legacy data) is unlinked. */
export function allocateAdvanceDrawdown(
  receipts: Array<{ id: string; remaining: number }>,
  amount: number,
): Array<{ sourceId: string | null; amount: number }> {
  const out: Array<{ sourceId: string | null; amount: number }> = [];
  let left = r2(amount);
  for (const r of receipts) {
    if (left <= 0) break;
    const take = r2(Math.min(left, r.remaining));
    if (take <= 0) continue;
    out.push({ sourceId: r.id, amount: take });
    left = r2(left - take);
  }
  if (left > 0) {
    // Point the remainder at the newest receipt when there is one: a legacy
    // receipt drawn before links existed has no recorded headroom, and an
    // unlinked adjustment is invisible to the advances register.
    const last = receipts[receipts.length - 1];
    out.push({ sourceId: last?.id ?? null, amount: left });
  }
  return out;
}

export async function recordAdmissionDepositReceipt(
  tx: any,
  tenantId: string,
  userId: string,
  data: {
    patientId: string;
    admissionId: string;
    amount: number;
    paymentMethod?: string;
    notes?: string;
    /**
     * Money the patient was owed that is kept as advance instead of paid out —
     * a drug return credited to the stay (gap item 283). It gets a receipt and
     * a voucher like any advance, but it is not new money, so it is recorded
     * with the 'advance' method that keeps it out of the day's collection.
     */
    creditedNotCollected?: boolean;
  },
): Promise<{ paymentId: string; receiptNumber: string; voucherNumber: string | null } | null> {
  const amount = r2(Math.max(0, data.amount));
  if (amount <= 0) return null;

  const bucket = await ensureAdvanceBucketBill(tx, tenantId, data.patientId);
  const receiptNumber = await generateReceiptNumber(tenantId, tx);
  const profile = await getGstProfile(tenantId);

  // A deposit is money against treatment, and treatment is exempt — the same
  // reasoning as a desk advance, and recorded rather than assumed for the same
  // reason: it is what an advances report and GSTR-1 table 11 read.
  const advanceTax = await withReceiptVoucher(
    tx,
    tenantId,
    await advancePaymentTaxFields(tx, tenantId, profile, {
      amount,
      purpose: 'treatment',
    }),
  );

  const payment = await tx.payment.create({
    data: {
      tenantId,
      billId: bucket.id,
      patientId: data.patientId,
      amount,
      paymentMethod: (data.creditedNotCollected ? 'advance' : mapPaymentMethod(data.paymentMethod ?? 'cash')) as any,
      paymentSource: 'frontdesk',
      paymentType: 'advance',
      // The marker that keeps this out of every existing sum.
      transactionId: `${DEPOSIT_RECEIPT_TXN_PREFIX}${data.admissionId}`,
      notes: data.notes ?? 'Admission deposit received',
      status: 'completed',
      paymentDate: new Date(),
      processedBy: userId,
      ...advanceTax,
    },
  });

  await tx.receipt.create({
    data: {
      tenantId,
      receiptNumber,
      paymentId: payment.id,
      receiptDate: new Date(),
      amount,
    },
  });

  logger.info(
    { tenantId, admissionId: data.admissionId, amount, receiptNumber },
    'Admission deposit receipt recorded',
  );
  return {
    paymentId: payment.id,
    receiptNumber,
    voucherNumber: (advanceTax.voucherNumber as string | null) ?? null,
  };
}

/**
 * The deposit "position" for an admission: how much was collected at admission
 * (on file), how much has been applied onto the bill, and how much of that was
 * refunded back to the patient. Derived entirely from Payment/Refund markers so
 * no schema change is needed.
 */
/**
 * Money the hospital is holding from the patient for a stay, net of anything
 * already given back.
 *
 * `paid` — a bill's `amountPaid` — ALREADY nets refunds off, because
 * computeBillPaid subtracts them. The old form here was
 * `cashPaid + deposit - dep.refunded`, which subtracted a returned deposit a
 * SECOND time: a stay owing 120 was shown as owing 240.
 *
 * Deleting that term alone would have broken the case it was there for — a
 * deposit taken back in full must leave the charges owing — because
 * `cashPaid = max(0, paid - applied)` clamps at zero and loses the refund
 * again. So the rule is stated the other way round: everything actually
 * received (net of returns) plus whatever deposit is still held and has not
 * been posted to a bill.
 *
 * Three call sites had their own copy of this. They must not diverge — the
 * discharge counter gates on the number the ledger shows.
 */
function moneyHeldFromPatient(paid: number, depositPool: number, applied: number) {
  const r2n = (n: number) => Math.round(n * 100) / 100;
  return r2n(paid + Math.max(0, r2n(depositPool - applied)));
}

async function getAdmissionDepositState(tenantId: string, admissionId: string) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: { depositAmount: true },
  });
  const onFile = r2(Number(admission?.depositAmount ?? 0));

  const depositPayments = await prisma.payment.findMany({
    where: { tenantId, status: 'completed', transactionId: { startsWith: DEPOSIT_TXN_PREFIX }, bill: { admissionId } },
    select: { id: true, amount: true },
  });
  const applied = r2(depositPayments.reduce((s, p) => s + Number(p.amount), 0));

  const paymentIds = depositPayments.map((p) => p.id);
  const refunds = paymentIds.length
    ? await prisma.refund.findMany({
        where: { tenantId, paymentId: { in: paymentIds }, status: { in: ['requested', 'approved', 'processed'] } },
        select: { amount: true },
      })
    : [];
  const refundedFromApplied = r2(refunds.reduce((s, r) => s + Number(r.amount), 0));

  // Deposit handed back BEFORE it was ever applied (gap items 335/340). Such a
  // refund hangs on the deposit RECEIPT, which sits on the ADV- holding bill,
  // so no real bill's paid figure moves — it only shrinks what is still held.
  const receiptRefunds = await prisma.refund.findMany({
    where: {
      tenantId,
      status: { in: ['requested', 'approved', 'processed'] },
      payment: { transactionId: `${DEPOSIT_RECEIPT_TXN_PREFIX}${admissionId}` },
    },
    select: { amount: true },
  });
  const refundedFromHeld = r2((receiptRefunds ?? []).reduce((s, r) => s + Number(r.amount), 0));

  return {
    onFile,
    applied,
    refunded: r2(refundedFromApplied + refundedFromHeld),
    /** Returned out of the unapplied deposit; never touched a bill. */
    refundedFromHeld,
    // Deposit still sitting on file that could be applied to the bill.
    availableToApply: r2(Math.max(0, onFile - applied - refundedFromHeld)),
    paymentIds,
  };
}

/**
 * Deposit-adjusted money the patient still owes for a stay — the same number the
 * IP ledger shows as `balanceAfterDeposit`, extracted so the discharge counter
 * can gate on it without pulling the whole ledger payload.
 *
 * Money rule (identical to `getAdmissionLedger`, do not diverge):
 *   - `billItem.totalAmount` ALREADY includes that line's tax — never re-add it.
 *   - A counter concession is written on the BILL HEADER (`bill.discountAmount`)
 *     and never onto the items, so it must be subtracted or a fully-settled stay
 *     reads as still owing.
 *   - Charges not yet posted to a bill (room days, doctor fee, lab, imaging, OT)
 *     still count — the patient owes them whether or not billing has pulled them.
 */
export async function getAdmissionOutstanding(tenantId: string, admissionId: string) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: { id: true, patientId: true, visitId: true },
  });
  if (!admission) throw AppError.notFound('Admission not found');

  // Charges for this stay live on the admission's own IP bills AND on orphan
  // bills auto-created against the admission's VISIT (where lab / imaging land).
  const bills = await prisma.bill.findMany({
    where: {
      tenantId,
      status: { not: 'cancelled' },
      OR: [
        { admissionId },
        ...(admission.visitId ? [{ visitId: admission.visitId, admissionId: null }] : []),
      ],
    },
    select: {
      // `id` and the line `description` are what let the dedupe below tell a
      // cross-bill duplicate from two separate lines of one OT kit.
      id: true,
      amountPaid: true,
      discountAmount: true,
      insuranceCoveredAmount: true,
      billItems: { select: { totalAmount: true, referenceType: true, referenceId: true, description: true } },
    },
  });

  // Dedupe by charge reference so a charge sitting on both an IP bill and a
  // visit bill is only counted once.
  // The key has to identify a LINE, not the event a line came from, and it must
  // only collapse rows across DIFFERENT bills. One OT kit issue stamps the same
  // referenceId on every medicine in the kit, so keying on the reference alone
  // hid every line of that kit but the first — a real 120.00 A-Art Injection
  // vanished from the ledger while staying on the bill. The stay then looked
  // 120 overpaid, the desk returned that 120 as surplus deposit, and the bill
  // was left owing 120 again.
  const seenRef = new Map<string, string>();
  let totalPosted = 0;
  for (const b of bills) {
    for (const it of b.billItems) {
      const refKey = it.referenceType && it.referenceId
        ? `${it.referenceType}:${it.referenceId}::${it.description}::${Number(it.totalAmount)}`
        : null;
      if (refKey) {
        const firstBill = seenRef.get(refKey);
        // Already counted from ANOTHER bill — that is the duplicate this guard
        // is for. A repeat within the same bill is a separate line.
        if (firstBill && firstBill !== b.id) continue;
        if (!firstBill) seenRef.set(refKey, b.id);
      }
      totalPosted = r2(totalPosted + Number(it.totalAmount));
    }
  }

  let totalPending = 0;
  try {
    const { charges } = await getPatientCharges(tenantId, { patientId: admission.patientId, admissionId });
    totalPending = r2(charges.reduce((s, c) => s + c.totalAmount, 0));
  } catch {
    /* patient missing → nothing pending */
  }

  const paid = r2(bills.reduce((s, b) => s + Number(b.amountPaid), 0));
  const patientPaid = r2(await computePatientPaidForBills(prisma, bills.map((b) => b.id)));
  const insuranceCovered = r2(bills.reduce((s, b) => s + Number(b.insuranceCoveredAmount ?? 0), 0));
  const billDiscount = r2(bills.reduce((s, b) => s + Number(b.discountAmount ?? 0), 0));
  const grandTotal = r2(Math.max(0, totalPosted + totalPending - billDiscount));

  const dep = await getAdmissionDepositState(tenantId, admissionId);
  // Reported for display; the balance is not derived from it.
  const cashPaid = r2(Math.max(0, patientPaid - dep.applied));
  const netPatientObligation = r2(Math.max(0, grandTotal - insuranceCovered));
  // Insurer remittances are part of `paid`, but they must never satisfy the
  // patient's co-pay/deductible. Only patient/front-desk tender plus money
  // still held on deposit can clear the patient-share discharge gate.
  // The pool is net of deposit returned before it was applied (gap item 340).
  const moneyFromPatient = moneyHeldFromPatient(patientPaid, r2(dep.onFile - dep.refundedFromHeld), dep.applied);
  const balanceAfterDeposit = r2(Math.max(0, netPatientObligation - moneyFromPatient));

  return {
    grandTotal,
    totalPosted,
    totalPending,
    billDiscount,
    insuranceCovered,
    depositOnFile: dep.onFile,
    cashPaid,
    /** Deposit-adjusted amount still payable. Zero means the stay is settled. */
    balanceAfterDeposit,
    /** Sub-rupee residue is rounding noise, not an unpaid bill. */
    isCleared: balanceAfterDeposit < 0.01,
  };
}

/** Completed surgeries of a stay whose cost is not on a bill yet, with the price found for each. */
export async function getSurgeriesToBill(tenantId: string, visitId: string | null) {
  if (!visitId) return [];
  const done =
    (await prisma.otRequest.findMany({
      where: { tenantId, visitId, status: 'completed' },
      select: { id: true, procedureName: true, actualEndTime: true, billingAmount: true, serviceTariffId: true },
      orderBy: { actualEndTime: 'asc' },
    })) ?? [];
  if (!done.length) return [];
  const { getPostedOtCharges, resolveOtCharge } = await import('../compliance/ot-rules');
  const posted = await getPostedOtCharges(tenantId, done.map((r) => r.id));
  return Promise.all(
    done
      .filter((r) => !posted.has(r.id))
      .map(async (r) => ({
        id: r.id,
        procedureName: r.procedureName,
        completedAt: r.actualEndTime,
        price: await resolveOtCharge(tenantId, r),
      })),
  );
}

export async function getAdmissionLedger(tenantId: string, admissionId: string, actor: { userId: string; roles: string[] }) {
  await assertIpLedgerAccess(tenantId, admissionId, actor, { write: false });
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: { id: true, patientId: true, depositAmount: true, billingCategory: true, admissionDate: true, visitId: true },
  });
  if (!admission) throw AppError.notFound('Admission not found');

  // Charges for this stay live on two kinds of bill: the admission's own IP
  // bills (admissionId set), AND orphan bills auto-created for the admission's
  // VISIT with no admissionId — this is where lab (autoLinkLabOrderToBill) and
  // imaging charges land. Without the visit branch those never appear here.
  //
  // The `ADV-` advance bucket is excluded even when it carries this
  // admissionId. Ward charge paths used to be able to pick the bucket as "the
  // patient's open bill" and then stamp the admission onto it; any row left
  // that way would be summed here as a bill, and its `amountPaid` IS the
  // advance balance — so `paid` below would count the advance a second time,
  // on top of `advanceOnFile`. That understates what the patient still owes
  // and overstates what is refundable to them.
  const allBills = await prisma.bill.findMany({
    where: {
      tenantId,
      ...NOT_ADVANCE_BUCKET,
      status: { not: 'cancelled' },
      OR: [
        { admissionId },
        ...(admission.visitId ? [{ visitId: admission.visitId, admissionId: null }] : []),
      ],
    },
    orderBy: { createdAt: 'asc' },
    include: { billItems: { orderBy: { createdAt: 'asc' } } },
  });
  // Belt and braces on a money invariant: the filter above keeps the bucket out
  // in SQL, and this keeps it out of the sums no matter how the rows arrived.
  const bills = allBills.filter((b) => !isAdvanceBucket(b.billNumber));

  // Dedupe by charge reference so a charge that somehow sits on both an IP bill
  // and a visit bill is only counted once.
  // The key has to identify a LINE, not the event a line came from, and it must
  // only collapse rows across DIFFERENT bills. One OT kit issue stamps the same
  // referenceId on every medicine in the kit, so keying on the reference alone
  // hid every line of that kit but the first — a real 120.00 A-Art Injection
  // vanished from the ledger while staying on the bill. The stay then looked
  // 120 overpaid, the desk returned that 120 as surplus deposit, and the bill
  // was left owing 120 again.
  const seenRef = new Map<string, string>();
  const posted: Array<{
    id: string; billId: string; billNumber: string;
    description: string; category: string;
    quantity: number; unitPrice: number; totalAmount: number;
    isReimbursable: boolean | null; isAutoPulled: boolean;
    addedByMe: boolean; status: 'posted'; at: string;
    // The line's frozen tax position, carried so the printed bill can show
    // what the law wants per line — HSN/SAC, taxable value, rate, and the
    // split — without going back to the bill items a second way and risking a
    // document that disagrees with the ledger it was built from.
    hsnSac: string | null; gstTreatment: string | null; taxRatePercent: number;
    taxableValue: number; taxAmount: number;
    cgstRate: number; cgstAmount: number;
    sgstRate: number; sgstAmount: number;
    igstRate: number; igstAmount: number; cessAmount: number;
  }> = [];
  for (const b of bills) {
    for (const it of b.billItems) {
      const refKey = it.referenceType && it.referenceId
        ? `${it.referenceType}:${it.referenceId}::${it.description}::${Number(it.totalAmount)}`
        : null;
      if (refKey) {
        const firstBill = seenRef.get(refKey);
        // Already counted from ANOTHER bill — that is the duplicate this guard
        // is for. A repeat within the same bill is a separate line.
        if (firstBill && firstBill !== b.id) continue;
        if (!firstBill) seenRef.set(refKey, b.id);
      }
      posted.push({
        id: it.id, billId: b.id, billNumber: b.billNumber,
        description: it.description, category: String(it.category),
        quantity: it.quantity, unitPrice: Number(it.unitPrice), totalAmount: Number(it.totalAmount),
        isReimbursable: it.isReimbursable, isAutoPulled: it.isAutoPulled,
        // Was this manual charge added by the current user? Lets the UI show a
        // remove button only for one's own charges (nurses can delete only theirs).
        addedByMe: it.referenceType === 'manual_clinical' && (it.referenceId ?? '').split(':')[0] === actor.userId,
        status: 'posted' as const, at: it.createdAt.toISOString(),
        hsnSac: it.hsnSacCode ?? null,
        gstTreatment: it.gstTreatment ?? null,
        taxRatePercent: Number(it.taxPercent ?? 0),
        taxableValue: Number(it.taxableValue ?? 0),
        taxAmount: Number(it.taxAmount ?? 0),
        cgstRate: Number(it.cgstRate ?? 0), cgstAmount: Number(it.cgstAmount ?? 0),
        sgstRate: Number(it.sgstRate ?? 0), sgstAmount: Number(it.sgstAmount ?? 0),
        igstRate: Number(it.igstRate ?? 0), igstAmount: Number(it.igstAmount ?? 0),
        cessAmount: Number(it.cessAmount ?? 0),
      });
    }
  }

  // Pending auto-charges not yet on any bill (room days, doctor fee, lab, imaging, OT).
  let pending: typeof posted = [];
  try {
    const { charges } = await getPatientCharges(tenantId, { patientId: admission.patientId, admissionId });
    pending = charges.map((c) => ({
      id: `${c.referenceType}:${c.referenceId}`, billId: null as any, billNumber: null as any,
      description: c.description, category: String(c.category),
      quantity: c.quantity, unitPrice: c.unitPrice, totalAmount: c.totalAmount,
      isReimbursable: null as any, isAutoPulled: true,
      addedByMe: false,
      // A pending charge has not been priced onto a bill yet, so it has no tax
      // position at all. Left null rather than defaulted to exempt: an interim
      // bill must not claim a classification nothing has made.
      hsnSac: null, gstTreatment: null, taxRatePercent: 0,
      taxableValue: c.totalAmount, taxAmount: 0,
      cgstRate: 0, cgstAmount: 0, sgstRate: 0, sgstAmount: 0,
      igstRate: 0, igstAmount: 0, cessAmount: 0,
      // Sort on the raw ISO timestamp — c.occurredAt is a display string
      // (dd/MM/yyyy HH:mm) that Date can't parse, which scrambled the order.
      status: 'pending' as any, at: c.occurredAtISO,
    }));
  } catch { /* patient missing → no pending */ }

  const surgeriesToBill = await getSurgeriesToBill(tenantId, admission.visitId);

  const lines = [...posted, ...pending].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

  const byCat = new Map<string, { posted: number; pending: number }>();
  for (const l of lines) {
    const cur = byCat.get(l.category) ?? { posted: 0, pending: 0 };
    if (l.status === 'posted') cur.posted = r2(cur.posted + l.totalAmount); else cur.pending = r2(cur.pending + l.totalAmount);
    byCat.set(l.category, cur);
  }
  const categoryTotals = [...byCat.entries()].map(([category, v]) => ({ category, posted: v.posted, pending: v.pending, total: r2(v.posted + v.pending) }));

  const totalPosted = r2(posted.reduce((s, l) => s + l.totalAmount, 0));
  const totalPending = r2(pending.reduce((s, l) => s + l.totalAmount, 0));
  const paid = r2(bills.reduce((s, b) => s + Number(b.amountPaid), 0));
  const patientPaid = r2(await computePatientPaidForBills(prisma, bills.map((b) => b.id)));
  const insuranceCovered = r2(bills.reduce((s, b) => s + Number(b.insuranceCoveredAmount ?? 0), 0));

  // A concession granted at the counter (PATCH /billing/:id/discount) is recorded
  // on the BILL HEADER — `applyDiscount` writes bill.discountAmount and reduces
  // bill.totalAmount, and never touches the line items. Summing item totals alone
  // therefore ignored it completely: a stay billed 3,500 with a 500 concession and
  // paid 3,000 in full still showed 500 outstanding here, blocked the deposit
  // refund (which is capped by `refundable` below) and printed a wrong bill.
  // Item-level tax is already inside item.totalAmount, so tax is NOT re-added.
  const billDiscount = r2(bills.reduce((s, b) => s + Number(b.discountAmount ?? 0), 0));
  const grandTotal = r2(Math.max(0, totalPosted + totalPending - billDiscount));
  const reimbursable = r2(posted.filter((l) => l.isReimbursable === true).reduce((s, l) => s + l.totalAmount, 0));
  const nonReimbursable = r2(posted.filter((l) => l.isReimbursable === false).reduce((s, l) => s + l.totalAmount, 0));

  // Money the patient has put down sits in TWO places and only one of them was
  // read here:
  //
  //   • Admission.depositAmount — a deposit taken against this stay.
  //   • the patient's ADV- bucket — an advance taken at the front desk, which
  //     is what the desk actually uses.
  //
  // So the ledger showed "Deposit ₹0.00" for a patient who had handed over
  // ₹10,000 minutes earlier, the Deposit panel (rendered only when deposit > 0)
  // never appeared at all, and there was no way to see the balance or return
  // it. Both pools are now counted as what they are: money the hospital is
  // holding for this patient.
  const dep = await getAdmissionDepositState(tenantId, admissionId);
  const advance = await getPatientAdvanceBalance(tenantId, admission.patientId);
  const advanceOnFile = r2(Number(advance.balance ?? 0));
  const depositOnFile = dep.onFile;
  // What the desk should see as "held for this patient", whichever counter took it.
  const deposit = r2(depositOnFile + advanceOnFile);
  // Real cash the patient paid at the counter (excludes deposit moved onto the
  // bill). Reported as `cashPaid`; not what the balance is derived from.
  const cashPaid = r2(Math.max(0, patientPaid - dep.applied));
  // What the patient must ultimately pay = charges minus the insurer-covered part.
  const netPatientObligation = r2(Math.max(0, grandTotal - insuranceCovered));
  // Deposit returned before it was applied is no longer held (gap item 340).
  const moneyFromPatient = moneyHeldFromPatient(patientPaid, r2(deposit - dep.refundedFromHeld), dep.applied);
  // Deposit-adjusted balance still owed by the patient.
  const balanceAfterDeposit = r2(Math.max(0, netPatientObligation - moneyFromPatient));
  // Surplus the patient overpaid (e.g. insurance covered the charges) —
  // refundable from whatever is still held and not already returned.
  const surplus = r2(Math.max(0, moneyFromPatient - netPatientObligation));
  const refundable = r2(Math.min(surplus, r2(Math.max(0, deposit - dep.refunded))));

  return {
    admissionId,
    patientId: admission.patientId,
    billingCategory: (admission.billingCategory ?? 'cash').toLowerCase(),
    lines,
    surgeriesToBill,
    canAddSurgeryCost: canBillOt(actor.roles),
    categoryTotals,
    bills: bills.map((b) => ({ id: b.id, billNumber: b.billNumber, status: b.status, totalAmount: Number(b.totalAmount), amountPaid: Number(b.amountPaid), balanceDue: Number(b.balanceDue) })),
    totals: {
      posted: totalPosted,
      pending: totalPending,
      /** Bill-header concession already deducted from `grandTotal`. */
      discount: billDiscount,
      grandTotal,
      paid,
      cashPaid,
      insuranceCovered,
      /** Everything held for this patient — stay deposit plus front-desk advance. */
      deposit,
      /** The two pools separately, so the desk can see where the money sits. */
      depositOnFile,
      advanceOnFile,
      depositApplied: dep.applied,
      depositRefunded: dep.refunded,
      // Applyable = the stay deposit not yet used, plus the whole advance
      // balance. Both can be cut from the bill; they just live in different
      // places.
      depositAvailable: r2(dep.availableToApply + advanceOnFile),
      balanceAfterDeposit,
      refundable,
      reimbursable,
      nonReimbursable,
    },
  };
}

/**
 * Billing-counter action: "cut the deposit from the bill" — move (part of) the
 * admission's deposit onto the running IP bill as an `advance` payment, reducing
 * the patient's balance due. Applied against the current outstanding balance; the
 * deposit stays on file until there's a charge to set it against.
 */
/**
 * Set the money a patient has already handed over against a bill.
 *
 * Two pools hold it — the stay deposit and the patient's front-desk advance —
 * and the stay deposit is spent first because it belongs to this admission.
 * Never applies more than the bill actually owes, so it cannot overpay a bill,
 * and it is naturally idempotent: once applied, `availableToApply` is 0 and a
 * second call does nothing.
 *
 * Shared by the counter's "Apply to bill" button and the automatic application
 * that runs when a bill is prepared for payment.
 */
async function applyHeldMoneyToBill(
  tenantId: string,
  userId: string,
  admissionId: string,
  patientId: string,
  billId: string,
  cap?: number,
): Promise<{ fromDeposit: number; fromAdvance: number; applied: number; available: number; balance: number }> {
  const r2n = (n: number) => Math.round(n * 100) / 100;
  const dep = await getAdmissionDepositState(tenantId, admissionId);
  const advance = await getPatientAdvanceBalance(tenantId, patientId);
  const available = r2n(dep.availableToApply + r2n(Number(advance.balance ?? 0)));

  const fresh = await prisma.bill.findFirst({ where: { id: billId, tenantId }, select: { balanceDue: true } });
  const balance = r2n(Number(fresh?.balanceDue ?? 0));

  const requested = cap != null ? r2n(Math.max(0, cap)) : available;
  const target = r2n(Math.min(requested, available, balance));
  if (target <= 0) return { fromDeposit: 0, fromAdvance: 0, applied: 0, available, balance };

  const fromDeposit = r2n(Math.min(target, dep.availableToApply));
  const fromAdvance = r2n(target - fromDeposit);

  // The advance half goes through the advance machinery so its bucket balance
  // falls and the money is not counted twice.
  if (fromAdvance > 0) {
    await adjustAdvanceToBill(tenantId, userId, { patientId, billId, amount: fromAdvance });
  }
  if (fromDeposit > 0) {
    // Linked to the deposit receipt(s) it draws down, so the advances register
    // shows the deposit as adjusted against this bill (gap item 283).
    const receipts = await advanceReceiptsWithHeadroom(prisma, tenantId, {
      patientId,
      transactionId: `${DEPOSIT_RECEIPT_TXN_PREFIX}${admissionId}`,
    });
    for (const slice of allocateAdvanceDrawdown(receipts, fromDeposit)) {
      await prisma.payment.create({
        data: {
          tenantId,
          billId,
          patientId,
          paymentDate: new Date(),
          amount: slice.amount,
          paymentMethod: 'advance',
          paymentType: 'advance',
          transactionId: `${DEPOSIT_TXN_PREFIX}${admissionId}`,
          status: 'completed',
          processedBy: userId,
          notes: 'Admission deposit applied to IP bill',
          sourceAdvancePaymentId: slice.sourceId,
        },
      });
    }
  }
  await recalculateBillTotals(billId);
  return { fromDeposit, fromAdvance, applied: target, available, balance };
}

export async function applyDepositToBill(
  tenantId: string,
  userId: string,
  admissionId: string,
  actor: { userId: string; roles: string[] },
  opts: { amount?: number } = {},
) {
  await assertIpLedgerAccess(tenantId, admissionId, actor, { write: true });
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const admission = await prisma.admission.findFirst({ where: { id: admissionId, tenantId }, select: { id: true, patientId: true } });
  if (!admission) throw AppError.notFound('Admission not found');

  // Two pools hold this patient's money: the stay deposit, and the front-desk
  // advance. The desk collects into the advance, so applying "the deposit" had
  // nothing to work with and the button was disabled on a patient who had paid.
  // Spend the stay deposit first (it belongs to this admission), then the
  // general advance.
  const bill = await getOrCreateRunningIpBill(tenantId, admissionId, userId);
  const res = await applyHeldMoneyToBill(
    tenantId, userId, admissionId, admission.patientId, bill.id, opts.amount,
  );

  // The button is manual, so it explains itself when there is nothing to do.
  // The automatic application on the way to the counter stays silent instead.
  if (res.available <= 0) {
    throw AppError.badRequest(
      'Nothing left to apply — the deposit and advance have both been used against the bill.',
    );
  }
  if (res.balance <= 0) {
    throw AppError.badRequest('No outstanding balance to set the deposit against yet — charges are still building up.');
  }
  if (res.applied <= 0) throw AppError.badRequest('Nothing to apply.');

  logger.info(
    { tenantId, admissionId, billId: bill.id, fromDeposit: res.fromDeposit, fromAdvance: res.fromAdvance },
    'Deposit applied to IP bill',
  );
  return getAdmissionLedger(tenantId, admissionId, actor);
}

/**
 * Billing-counter action: "return the deposit" — refund the unused part of the
 * deposit to the patient (typically when insurance covered the charges in full,
 * so the deposit was never needed). Raises processed Refunds against the record
 * the money actually came from — see the three steps below.
 */
export async function refundDeposit(
  tenantId: string,
  userId: string,
  admissionId: string,
  actor: { userId: string; roles: string[] },
  opts: { amount?: number; reason?: string } = {},
) {
  await assertIpLedgerAccess(tenantId, admissionId, actor, { write: true });
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const admission = await prisma.admission.findFirst({ where: { id: admissionId, tenantId }, select: { id: true, patientId: true } });
  if (!admission) throw AppError.notFound('Admission not found');

  const ledger = await getAdmissionLedger(tenantId, admissionId, actor);
  const refundableNow = Number(ledger.totals.refundable ?? 0);
  const requested = opts.amount != null ? r2(Math.max(0, opts.amount)) : refundableNow;
  const toRefund = r2(Math.min(requested, refundableNow));
  if (toRefund <= 0) {
    throw AppError.badRequest('No deposit to return — the charges (after insurance) still use up the deposit.');
  }

  // Where the money comes back FROM decides which record carries the refund,
  // and only one of the three sources may touch a bill (gap items 335 / 340 /
  // 286 / 283). The refund used to be hung on the deposit row already APPLIED
  // to the final bill, so returning an unused ₹100 of a ₹1,000 deposit took
  // ₹100 off a ₹900 bill that the deposit had settled — the bill flipped to
  // partially paid while the ledger said ₹0, and Receivables showed −₹100
  // received. Planned in full before anything is written, in this order:
  //
  //   1. deposit still held, never applied → the deposit RECEIPT (ADV- holding
  //      bill). No real bill moves; only what is held shrinks.
  //   2. the patient's front-desk advance → that advance's own receipt.
  //   3. money already on a bill the bill no longer needs (an insurer later
  //      covered what the deposit paid) → that bill, capped at its overpayment.
  const dep = await getAdmissionDepositState(tenantId, admissionId);
  const fromHeld = r2(Math.min(toRefund, dep.availableToApply));
  const advanceBal = await getPatientAdvanceBalance(tenantId, admission.patientId);
  const fromAdvance = r2(Math.min(r2(toRefund - fromHeld), Math.max(0, Number(advanceBal.balance ?? 0))));
  let fromBills = r2(toRefund - fromHeld - fromAdvance);

  // Step 3's slices, worked out up front so a refund that cannot be placed
  // fails before any money record is written.
  const billSlices: Array<{ paymentId: string; billId: string; amount: number; sourceAdvancePaymentId: string | null }> = [];
  if (fromBills > 0) {
    const stay = await prisma.admission.findFirst({ where: { id: admissionId, tenantId }, select: { visitId: true } });
    const stayBills = (
      await prisma.bill.findMany({
        where: {
          tenantId,
          ...NOT_ADVANCE_BUCKET,
          status: { notIn: ['cancelled', 'draft'] },
          OR: [{ admissionId }, ...(stay?.visitId ? [{ visitId: stay.visitId, admissionId: null }] : [])],
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, billNumber: true, totalAmount: true, insuranceCoveredAmount: true, patientPayableAmount: true },
      })
    ).filter((b) => !isAdvanceBucket(b.billNumber));
    const bds = await getBillBalanceBreakdowns(prisma, stayBills);
    for (const b of stayBills) {
      if (fromBills <= 0) break;
      const bd = bds.get(b.id);
      if (!bd) continue;
      const overpaid = patientOverpayment(bd, b.patientPayableAmount);
      if (overpaid <= 0) continue;
      const pays = await prisma.payment.findMany({
        where: { billId: b.id, status: 'completed', paymentType: { not: 'refund' as never }, paymentMethod: { not: 'insurance' } },
        orderBy: { paymentDate: 'desc' },
        select: {
          id: true, amount: true, transactionId: true, sourceAdvancePaymentId: true,
          refunds: { where: { status: { in: ['requested', 'approved', 'processed'] } }, select: { amount: true } },
        },
      });
      // The applied deposit first: that is the money being handed back.
      pays.sort((x, y) => Number(String(y.transactionId ?? '').startsWith(DEPOSIT_TXN_PREFIX)) - Number(String(x.transactionId ?? '').startsWith(DEPOSIT_TXN_PREFIX)));
      let billLeft = r2(Math.min(overpaid, fromBills));
      for (const p of pays) {
        if (billLeft <= 0) break;
        const headroom = r2(Number(p.amount) - p.refunds.reduce((s, x) => s + Number(x.amount), 0));
        const take = r2(Math.min(billLeft, headroom));
        if (take <= 0) continue;
        billSlices.push({ paymentId: p.id, billId: b.id, amount: take, sourceAdvancePaymentId: p.sourceAdvancePaymentId ?? null });
        billLeft = r2(billLeft - take);
        fromBills = r2(fromBills - take);
      }
    }
    if (fromBills > 0.009) {
      throw AppError.badRequest(
        `₹${fromBills} of this return is not held on deposit, on the advance or as an overpayment on any bill of the stay — nothing to refund it from.`,
      );
    }
  }

  const reason = opts.reason?.trim() || 'Deposit returned — charges covered (insurance / no balance)';
  const refunds: Array<{ id: string }> = [];

  // ── 1. Unapplied stay deposit → its receipt(s) ──
  if (fromHeld > 0) {
    const receiptWhere = { patientId: admission.patientId, transactionId: `${DEPOSIT_RECEIPT_TXN_PREFIX}${admissionId}` };
    const receipts = await advanceReceiptsWithHeadroom(prisma, tenantId, receiptWhere);
    const receiptBills = new Map(
      (
        await prisma.payment.findMany({
          where: { tenantId, id: { in: receipts.map((r) => r.id) } },
          select: { id: true, billId: true },
        })
      ).map((r) => [r.id, r.billId] as const),
    );
    for (const slice of allocateAdvanceDrawdown(receipts, fromHeld)) {
      const receiptBillId = slice.sourceId ? receiptBills.get(slice.sourceId) : undefined;
      if (slice.sourceId && receiptBillId) {
        await prisma.$transaction(async (tx) => {
          refunds.push(
            await tx.refund.create({
              data: {
                tenantId,
                billId: receiptBillId,
                paymentId: slice.sourceId!,
                patientId: admission.patientId,
                amount: slice.amount,
                reason,
                status: 'processed',
                requestedBy: userId,
                approvedBy: userId,
                processedAt: new Date(),
              },
            }),
          );
          await issueRefundVoucherBestEffort(tx, tenantId, {
            sourceAdvancePaymentId: slice.sourceId!,
            patientId: admission.patientId,
            billId: receiptBillId,
            amount: slice.amount,
            reason: opts.reason?.trim() || 'Deposit returned to patient',
            issuedBy: userId,
          });
        });
        continue;
      }
      // Legacy: a deposit recorded before deposits carried a receipt row has
      // nothing to hang the refund on. Record it onto the running bill and
      // refund it there in the same breath — the pair nets to zero on that
      // bill, so no settled bill is disturbed.
      const bill = await getOrCreateRunningIpBill(tenantId, admissionId, userId);
      const created = await prisma.payment.create({
        data: {
          tenantId,
          billId: bill.id,
          patientId: admission.patientId,
          paymentDate: new Date(),
          amount: slice.amount,
          paymentMethod: 'advance',
          paymentType: 'advance',
          transactionId: `${DEPOSIT_TXN_PREFIX}${admissionId}`,
          status: 'completed',
          processedBy: userId,
          notes: 'Admission deposit recorded for refund',
        },
      });
      refunds.push(
        await prisma.refund.create({
          data: {
            tenantId,
            billId: bill.id,
            paymentId: created.id,
            patientId: admission.patientId,
            amount: slice.amount,
            reason,
            status: 'processed',
            requestedBy: userId,
            approvedBy: userId,
            processedAt: new Date(),
          },
        }),
      );
      await recalculateBillTotals(bill.id);
    }
  }

  // ── 2. Front-desk advance → its own receipt(s) ──
  if (fromAdvance > 0) {
    const bucket = await prisma.bill.findFirst({
      where: { tenantId, patientId: admission.patientId, billNumber: { startsWith: 'ADV-' } },
    });
    const available = bucket ? toNumber(bucket.amountPaid) : 0;
    if (!bucket || available + 0.001 < fromAdvance) {
      throw AppError.badRequest(
        `Only ₹${available} is left on the patient's advance — cannot return ₹${fromAdvance} from it.`,
      );
    }
    await prisma.$transaction(async (tx) => {
      // Draw the bucket down, and record the payout against the advance payment
      // it came from so the money has a receipt trail on the way out as well as in.
      await tx.bill.update({
        where: { id: bucket.id },
        data: {
          amountPaid: Math.max(0, toNumber(bucket.amountPaid) - fromAdvance),
          totalAmount: Math.max(0, toNumber(bucket.totalAmount) - fromAdvance),
        },
      });
      // A DESK advance receipt only. Stay-deposit receipts share this bucket,
      // and "the newest advance on the bucket" could be one — a refund hung
      // there would also be read as deposit returned, taking the same money
      // off twice (gap item 340).
      const deskReceipts = await advanceReceiptsWithHeadroom(tx, tenantId, {
        billId: bucket.id,
        patientId: admission.patientId,
        ...notStartingWith('transactionId', DEPOSIT_RECEIPT_TXN_PREFIX),
      });
      for (const slice of allocateAdvanceDrawdown(deskReceipts, fromAdvance)) {
        if (!slice.sourceId) continue;
        refunds.push(
          await tx.refund.create({
            data: {
              tenantId,
              billId: bucket.id,
              paymentId: slice.sourceId,
              patientId: admission.patientId,
              amount: slice.amount,
              reason: opts.reason?.trim() || 'Advance returned to patient',
              status: 'processed',
              requestedBy: userId,
              approvedBy: userId,
              processedAt: new Date(),
            },
          }),
        );
        // An advance taken and handed back without a supply ever happening is
        // a REFUND VOUCHER, not a credit note — there is no invoice to credit.
        // It mirrors the receipt voucher's own tax so the pair nets to zero.
        await issueRefundVoucherBestEffort(tx, tenantId, {
          sourceAdvancePaymentId: slice.sourceId,
          patientId: admission.patientId,
          billId: bucket.id,
          amount: slice.amount,
          reason: opts.reason?.trim() || 'Advance returned to patient',
          issuedBy: userId,
        });
      }
    });
    logger.info({ tenantId, admissionId, fromAdvance }, 'Patient advance returned');
  }

  // ── 3. Overpayment already on a bill → that bill ──
  if (billSlices.length > 0) {
    const firstDepositReceipt = await prisma.payment.findFirst({
      where: {
        tenantId,
        patientId: admission.patientId,
        transactionId: `${DEPOSIT_RECEIPT_TXN_PREFIX}${admissionId}`,
        status: 'completed',
      },
      orderBy: { paymentDate: 'asc' },
      select: { id: true, billId: true },
    });
    for (const slice of billSlices) {
      refunds.push(
        await prisma.refund.create({
          data: {
            tenantId,
            billId: slice.billId,
            paymentId: slice.paymentId,
            patientId: admission.patientId,
            amount: slice.amount,
            reason,
            status: 'processed',
            requestedBy: userId,
            approvedBy: userId,
            processedAt: new Date(),
          },
        }),
      );
      // This bill was overpaid, so taking the slice off it leaves it settled.
      await recalculateBillTotals(slice.billId);
      // The voucher is issued against the RECEIPT of the deposit, not against
      // the row the refund is hung on. Rule 51 asks for the receipt voucher's
      // number, and an applied deposit (IPDEP:) is a different event from the
      // patient handing it over.
      const sourceId = slice.sourceAdvancePaymentId ?? firstDepositReceipt?.id ?? null;
      if (sourceId) {
        const sourceBillId =
          sourceId === firstDepositReceipt?.id
            ? firstDepositReceipt.billId
            : (await prisma.payment.findFirst({ where: { id: sourceId, tenantId }, select: { billId: true } }))?.billId ?? slice.billId;
        await prisma.$transaction(async (tx) =>
          issueRefundVoucherBestEffort(tx, tenantId, {
            sourceAdvancePaymentId: sourceId,
            patientId: admission.patientId,
            billId: sourceBillId,
            amount: slice.amount,
            reason: opts.reason?.trim() || 'Deposit returned to patient',
            issuedBy: userId,
          }),
        );
      }
    }
  }

  logger.info(
    { tenantId, admissionId, refundIds: refunds.map((r) => r.id), fromHeld, fromAdvance, fromBills: r2(toRefund - fromHeld - fromAdvance) },
    'IP deposit returned to patient',
  );
  const summary = await getAdmissionLedger(tenantId, admissionId, actor);
  return { refund: refunds[0] ?? null, ledger: summary };
}

/**
 * How much of what the PATIENT has put on a bill the bill no longer needs —
 * e.g. a deposit applied before an insurer took over the charges. The only
 * part of a deposit return that may come off a real bill (gap item 340).
 */
export function patientOverpayment(
  bd: { total: number; payments: number; advanceApplied: number; refunds: number; paid: number; insurerShare: number },
  patientPayableAmount?: unknown,
): number {
  const patientNet = r2(bd.payments + bd.advanceApplied - bd.refunds);
  if (patientNet <= 0) return 0;
  const insurerNet = r2(bd.paid - patientNet);
  const patientDue =
    bd.insurerShare > 0
      ? r2(patientPayableAmount != null ? Number(patientPayableAmount) : Math.max(0, bd.total - bd.insurerShare))
      : r2(Math.max(0, bd.total - insurerNet));
  return r2(Math.min(patientNet, Math.max(0, patientNet - patientDue)));
}

// Billing categories that settle through insurance / a TPA.
const INSURANCE_CATEGORIES = new Set(['insurance', 'corporate']);

/**
 * Auto-connect an IP admission to its TPA — there is NO billing-admin "Transfer to
 * TPA" step. Because the patient chose insurance at booking, this (1) links the
 * patient to a TPA policy (the connection, from admission) and (2) once there are
 * reimbursable charges, raises the insurance claim against the admission's running
 * (draft) bill and keeps its amount + insurer/patient split in sync as charges
 * grow. The bill is never finalized here (charges keep accruing) — it finalizes at
 * discharge, by which point the claim already reflects the full amount. The claim
 * is only auto-adjusted while it is still pre-processing (submitted / resubmitted);
 * once the TPA team picks it up it is left alone. Idempotent + meant to be non-fatal.
 */
export async function ensureAdmissionTpaLink(
  tenantId: string,
  userId: string,
  admissionId: string,
  opts: TransferToTpaOptions = {},
) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: { id: true, patientId: true, billingCategory: true },
  });
  if (!admission) return null;
  const cat = (admission.billingCategory ?? '').toLowerCase();
  if (!INSURANCE_CATEGORIES.has(cat)) return null;

  const insurance = await import('../insurance/insurance.service');

  // 1) The connection: ensure the patient is linked to a TPA policy (from booking).
  const policy = await resolveTransferPolicy(tenantId, admission.patientId, opts);
  if (!policy) return { policy: null, claim: null, connected: false };

  // 2) The admission's bills — do NOT create one here; the connection stands even
  //    before any bill/charges exist.
  const bills = await prisma.bill.findMany({
    where: { tenantId, admissionId, status: { not: 'cancelled' } },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, status: true, totalAmount: true, discountAmount: true,
      billItems: { select: { totalAmount: true, isReimbursable: true } },
    },
  });

  // Look at the LATEST claim of ANY status — including cancelled/rejected. A
  // cancelled claim is terminal (the bill was withdrawn from the TPA; the
  // patient owes it in full) and a rejected one is re-filed only through the
  // deliberate resubmit flow. Neither must trigger a silent auto re-raise here,
  // so they count as an existing claim and block creation below.
  const existingClaim = await prisma.insuranceClaim.findFirst({
    where: { tenantId, bill: { admissionId } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, billId: true, status: true, claimAmount: true, coveredAmount: true },
  });

  // The bill the claim is / should sit on: the claim's own bill, else the bill that
  // actually has charges, else the latest bill.
  const claimBill = existingClaim
    ? bills.find((b) => b.id === existingClaim.billId) ?? null
    : bills.find((b) => b.billItems.some((it) => Number(it.totalAmount) !== 0)) ?? bills[bills.length - 1] ?? null;
  if (!claimBill) return { policy, claim: existingClaim, connected: true };

  // Reimbursable line items — but never more than the bill actually came to.
  // A concession is recorded on the bill HEADER (applyDiscount), not on the
  // lines, so summing lines alone would raise a claim for the pre-discount
  // amount and ask the insurer for more than the hospital billed. Capping at
  // bill.totalAmount is the one allocation that is unarguable; how a concession
  // should otherwise be split between insurer and patient is a policy call, not
  // something to invent here.
  const reimbursableTotal = r2(
    claimBill.billItems.filter((it) => it.isReimbursable !== false).reduce((s, it) => s + Number(it.totalAmount), 0),
  );
  const billCeiling = r2(Number(claimBill.totalAmount ?? 0));
  const claimAmount =
    billCeiling > 0 ? r2(Math.min(reimbursableTotal, billCeiling)) : reimbursableTotal;
  if (reimbursableTotal > claimAmount) {
    logger.info(
      { tenantId, admissionId, billId: claimBill.id, reimbursableTotal, claimAmount },
      'Claim capped at the bill total — a bill-level concession is in play',
    );
  }

  if (!existingClaim) {
    if (claimAmount <= 0) return { policy, claim: null, connected: true }; // linked, awaiting charges
    const claim = await insurance.createClaim(tenantId, userId, {
      policyId: policy.id, patientId: admission.patientId, billId: claimBill.id, claimAmount,
    } as any);
    const covered = Number(claim.coveredAmount ?? 0);
    await insurance.applyBillSplit(tenantId, claimBill.id, covered, r2(claimAmount - covered));
    logger.info({ tenantId, admissionId, claimId: claim.id, claimAmount }, 'IP admission auto-connected to TPA (claim raised)');
    return { policy, claim, connected: true };
  }

  // Keep a still-pre-processing claim in step with the charges.
  if (
    (existingClaim.status === 'submitted' || existingClaim.status === 'resubmitted') &&
    claimAmount > 0 &&
    r2(Number(existingClaim.claimAmount)) !== claimAmount
  ) {
    const synced = await insurance.resyncClaimAmount(tenantId, existingClaim.id, claimAmount);
    const covered = Number(synced?.coveredAmount ?? 0);
    await insurance.applyBillSplit(tenantId, existingClaim.billId, covered, r2(claimAmount - covered));
    return { policy, claim: synced, connected: true };
  }
  return { policy, claim: existingClaim, connected: true };
}

/**
 * The IP billing worklist — ONE row per admission, shown from the moment the
 * patient is admitted (not only once a bill exists). Every active admission gets
 * its running IP bill ensured, its charges rolled up (deposit-adjusted), and its
 * TPA/insurance claim surfaced. This is what the Hospital Billing → IP section lists.
 */
export async function getIpAdmissionsForBilling(
  tenantId: string,
  userId: string,
  query: { search?: string; includeDischarged?: boolean; limit?: number } = {},
) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const limit = Math.min(Math.max(Number(query.limit ?? 60), 1), 200);
  const search = query.search?.trim();

  const patientFilter = search
    ? {
        OR: [
          { firstName: { contains: search, mode: 'insensitive' as const } },
          { lastName: { contains: search, mode: 'insensitive' as const } },
          { mrn: { contains: search, mode: 'insensitive' as const } },
        ],
      }
    : undefined;

  // A stay waiting on the counter (`ready_to_discharge`) is exactly what this
  // worklist exists for, so it always belongs in the active set.
  const statusIn = query.includeDischarged
    ? [...ACTIVE_ADMISSION_STATUSES, 'discharged']
    : [...ACTIVE_ADMISSION_STATUSES];
  const admissions = await prisma.admission.findMany({
    where: {
      tenantId,
      status: { in: statusIn as any },
      ...(patientFilter ? { patient: patientFilter } : {}),
    },
    orderBy: [{ status: 'asc' }, { admissionDate: 'desc' }],
    take: limit,
    select: {
      id: true, status: true, admissionDate: true, dischargeDate: true,
      depositAmount: true, billingCategory: true, patientId: true,
      patient: { select: { id: true, mrn: true, firstName: true, lastName: true } },
      ward: { select: { name: true } },
      bed: { select: { bedNumber: true } },
    },
  });

  const admissionIds = admissions.map((a) => a.id);

  // Care type (ip | emergency | daycare). All three run the same IP flow and
  // land in this one worklist, so without the tag the counter can't tell a
  // Day Care row from an Emergency one. `admission_type` is a raw column, hence
  // the raw SELECT (same pattern as billing.bill-document.ts).
  const typeRows = admissionIds.length
    ? await prisma.$queryRaw<{ id: string; admission_type: string | null }[]>`
        SELECT id, admission_type FROM admissions WHERE id IN (${Prisma.join(admissionIds)})
      `
    : [];
  const typeById = new Map(typeRows.map((r) => [r.id, normalizeAdmissionType(r.admission_type)]));

  // Advance balances for every patient on this page, in ONE query.
  //
  // The per-row version called getPatientAdvanceBalance inside the loop, which
  // is two more round-trips per admission on a list that already does several.
  // At 16 rows that is measurable; at a few hundred it is the reason the page
  // stops loading. The balance is just the ADV- bucket's amountPaid, so the
  // whole page's worth can be fetched at once and read from a map.
  const advanceByPatient = new Map<string, number>();
  const patientIds = Array.from(new Set(admissions.map((a) => a.patientId)));
  if (patientIds.length > 0) {
    const buckets = await prisma.bill.findMany({
      where: { tenantId, patientId: { in: patientIds }, billNumber: { startsWith: 'ADV-' } },
      select: { patientId: true, amountPaid: true },
    });
    for (const b of buckets) {
      advanceByPatient.set(b.patientId, r2(toNumber(b.amountPaid)));
    }
  }

  const rows = [];
  for (const a of admissions) {
    // Every ACTIVE admission gets a running bill so it appears here from day one
    // and charges have somewhere to post. Discharged keeps whatever bills it has.
    //
    // Exception: once the doctor has signed off (ready_to_discharge) do NOT mint a
    // fresh running bill. After the stay is settled its IP bill is `paid`, and
    // getOrCreateRunningIpBill deliberately won't reuse a paid bill — so it would
    // create an empty draft, that draft would become the row's primary, and the
    // row would flip back to `status: draft`, hiding Clear & Discharge / Collect
    // Payment. By this point the stay already has its bill; only create one if it
    // somehow has none (a genuine late charge still spins up its own bill on the
    // charge-posting path).
    if (isActiveAdmission(a.status)) {
      const needsBill =
        a.status !== 'ready_to_discharge' ||
        (await prisma.bill.count({
          where: { tenantId, admissionId: a.id, billNumber: { startsWith: 'IPW-' }, status: { not: 'cancelled' } },
        })) === 0;
      if (needsBill) {
        try { await getOrCreateRunningIpBill(tenantId, a.id, userId); } catch { /* non-fatal */ }
      }
    }
    // Insurance/corporate patients auto-connect to the TPA (no manual transfer) —
    // link the policy and raise/keep the claim in sync as charges accrue.
    if (INSURANCE_CATEGORIES.has((a.billingCategory ?? '').toLowerCase())) {
      try { await ensureAdmissionTpaLink(tenantId, userId, a.id); } catch { /* non-fatal */ }
    }
    const bills = await prisma.bill.findMany({
      where: { tenantId, admissionId: a.id, status: { not: 'cancelled' } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, billNumber: true, status: true,
        totalAmount: true, amountPaid: true, balanceDue: true, discountAmount: true,
        insuranceCoveredAmount: true, patientPayableAmount: true,
        insuranceClaims: {
          select: {
            id: true, claimNumber: true, status: true, claimAmount: true, approvedAmount: true,
            coveredAmount: true, patientShare: true, paidAmount: true, outstandingAmount: true,
            policy: { select: { policyNumber: true, insurer: { select: { name: true } }, tpa: { select: { name: true } } } },
          },
          orderBy: { createdAt: 'desc' }, take: 1,
        },
      },
    });
    // The row stands for the STAY, so it must name the stay's own bill. Picking
    // the first open bill of any kind handed one admission a `RUN-CM-` counter
    // bill instead — the desk was then shown the stay's balance against a
    // pharmacy-counter document. Prefer the IP bill; fall back only if there
    // genuinely is not one.
    const isOpen = (b: (typeof bills)[number]) => ['draft', 'pending', 'partially_paid'].includes(b.status);
    const primary =
      bills.find((b) => isOpen(b) && b.billNumber.startsWith('IPW-')) ??
      bills.find(isOpen) ??
      bills[bills.length - 1] ??
      null;
    const claim = bills.map((b) => b.insuranceClaims?.[0]).find(Boolean) ?? null;
    const totalAmount = r2(bills.reduce((s, b) => s + Number(b.totalAmount), 0));
    const amountPaid = r2(bills.reduce((s, b) => s + Number(b.amountPaid), 0));
    const patientPaid = r2(await computePatientPaidForBills(prisma, bills.map((b) => b.id)));
    const balanceDue = r2(bills.reduce((s, b) => s + Number(b.balanceDue), 0));
    const insuranceCovered = r2(bills.reduce((s, b) => s + Number(b.insuranceCoveredAmount ?? 0), 0));
    const patientPayable = r2(bills.reduce((s, b) => s + Number(b.patientPayableAmount ?? 0), 0));
    const discountAmount = r2(bills.reduce((s, b) => s + Number(b.discountAmount ?? 0), 0));
    // The same breakdown every bill list shows, summed over the stay's bills
    // (gap item 286), so IP Payment Due explains its balance the same way.
    const bds = [...(await getBillBalanceBreakdowns(prisma, bills)).values()];
    const sumBd = (k: 'lines' | 'concessions' | 'total' | 'payments' | 'advanceApplied' | 'insurerShare' | 'insurerPaid' | 'refunds' | 'balance' | 'insurerOutstanding' | 'totalOutstanding' | 'paid') =>
      r2(bds.reduce((acc, b) => acc + b[k], 0));
    const balanceBreakdown = {
      lines: sumBd('lines'), concessions: sumBd('concessions'), total: sumBd('total'),
      payments: sumBd('payments'), advanceApplied: sumBd('advanceApplied'),
      insurerShare: sumBd('insurerShare'), insurerPaid: sumBd('insurerPaid'), refunds: sumBd('refunds'),
      balance: sumBd('balance'), insurerOutstanding: sumBd('insurerOutstanding'),
      totalOutstanding: sumBd('totalOutstanding'), paid: sumBd('paid'),
    };

    // Same two pools as the ledger. The IP billing list showed ₹0 deposit for a
    // patient the desk had just taken ₹10,000 from, because the advance the
    // desk collects into was not counted here either.
    const dep = await getAdmissionDepositState(tenantId, a.id);
    const deposit = r2(dep.onFile + (advanceByPatient.get(a.patientId) ?? 0));
    const netPatientObligation = r2(Math.max(0, totalAmount - insuranceCovered));
    // TPA settlement can reduce the claim outstanding, but only patient tender
    // can reduce this patient-facing balance.
    const moneyFromPatient = moneyHeldFromPatient(patientPaid, r2(deposit - dep.refundedFromHeld), dep.applied);
    const balanceAfterDeposit = r2(Math.max(0, netPatientObligation - moneyFromPatient));
    const refundable = r2(Math.min(Math.max(0, moneyFromPatient - netPatientObligation), Math.max(0, deposit - dep.refunded)));

    rows.push({
      id: primary?.id ?? a.id,
      billNumber: primary?.billNumber ?? '—',
      status: primary?.status ?? 'draft',
      admissionId: a.id,
      totalAmount,
      amountPaid,
      // Separate from total ledger paid: TPA remittances must not be displayed
      // as money collected from the patient.
      patientPaidAmount: patientPaid,
      balanceDue,
      // What the counter can actually collect against the bill this row NAMES.
      //
      // The figures above are the whole stay, summed over every bill on the
      // admission, while `id` is only the primary one — so handing `balanceDue`
      // to the collect dialog asked the payment endpoint to take 282780.30
      // against a bill holding 1958.50, and it refused. The stay is one IP bill
      // again, but a pharmacy or counter bill can still sit on the same
      // admission, so the payable figure is stated explicitly rather than left
      // to coincide.
      payableNow: r2(Number(primary?.balanceDue ?? 0)),
      balanceBreakdown,
      insuranceCoveredAmount: insuranceCovered,
      patientPayableAmount: patientPayable,
      discountAmount,
      patient: a.patient,
      admission: {
        id: a.id,
        billingCategory: a.billingCategory,
        status: a.status,
        ward: a.ward,
        bed: a.bed,
        depositAmount: deposit,
        admissionDate: a.admissionDate ? a.admissionDate.toISOString() : null,
        dischargeDate: a.dischargeDate ? a.dischargeDate.toISOString() : null,
        admissionType: typeById.get(a.id) ?? 'ip',
        // Doctor has signed off; the patient is still in the bed and the counter
        // owes them a bill clearance + discharge.
        dischargeReady: a.status === 'ready_to_discharge',
      },
      insuranceClaims: claim ? [claim] : [],
      deposit: {
        onFile: deposit,
        applied: dep.applied,
        refunded: dep.refunded,
        available: dep.availableToApply,
        refundable,
        balanceAfterDeposit,
      },
    });
  }
  return rows;
}

/**
 * A doctor records a visit / review round on the admission. This is BOTH a
 * ledger event (a consultation charge — the visit fee, which may be 0 for a
 * no-charge review) AND a timeline entry: the review/situation note is kept in
 * the line description and the item is tagged `doctor_visit` so the activity log
 * renders it as a visit rather than a generic charge.
 */
export async function recordDoctorVisit(
  tenantId: string,
  userId: string,
  admissionId: string,
  data: { review?: string },
  roles: string[] = [],
) {
  await assertIpLedgerAccess(tenantId, admissionId, { userId, roles }, { write: true });
  await assertStayOpenForCharges(tenantId, admissionId);
  const r2 = (n: number) => Math.round(n * 100) / 100;

  // The visit fee is decided by the hospital admin (the doctor's configured
  // consultationFee) — NOT entered at visit time. Prefer the visiting doctor's
  // fee; fall back to the admission's treating doctor's; else 0 (visit still
  // logged, no charge).
  const admission = await prisma.admission.findFirst({ where: { id: admissionId, tenantId }, select: { doctorId: true } });
  const actorDoc = await prisma.doctorProfile.findFirst({ where: { userId, tenantId }, select: { consultationFee: true } });
  let fee = Number(actorDoc?.consultationFee ?? 0);
  if (!(fee > 0) && admission?.doctorId) {
    const admDoc = await prisma.doctorProfile.findFirst({ where: { id: admission.doctorId, tenantId }, select: { consultationFee: true } });
    fee = Number(admDoc?.consultationFee ?? 0);
  }
  fee = r2(Math.max(0, fee));

  const bill = await getOrCreateRunningIpBill(tenantId, admissionId, userId);
  const review = (data.review ?? '').trim();
  const visitResolver = await taxResolverFor(tenantId, bill.billDate ?? new Date());
  const visitTax = visitResolver.price(
    { kind: 'consultation', sacCode: '999312', patientAdmitted: true, issuedForTreatment: true },
    { unitPrice: fee, quantity: 1 },
  );

  const item = await prisma.billItem.create({
    data: {
      billId: bill.id,
      description: review ? `Doctor visit — ${review}` : 'Doctor visit',
      category: 'consultation' as any,
      quantity: 1,
      unitPrice: fee,
      // Exempt because a doctor's visit is a healthcare service, not because a
      // zero was typed here. Same answer, but now it carries its code and lands
      // in the exempt-turnover figure.
      ...billItemTaxFields(visitTax),
      referenceType: 'doctor_visit',
      referenceId: `${userId}:${Date.now()}`,
      isAutoPulled: false,
    },
  });
  await recalculateBillTotals(bill.id);
  logger.info({ tenantId, admissionId, billId: bill.id, fee }, 'IP doctor visit recorded');
  return { billId: bill.id, item, fee };
}

/**
 * A detailed chronological log of everything that happens on an admission —
 * from admit to discharge — for the same care team that can see the ledger.
 * Aggregates admission/discharge, nurse assignments, doctor visits, ledger
 * charges, lab orders, imaging requests and prescriptions into one timeline.
 */
export async function getAdmissionActivity(tenantId: string, admissionId: string, actor: { userId: string; roles: string[] }) {
  await assertIpLedgerAccess(tenantId, admissionId, actor, { write: false });

  const admission = await prisma.admission.findFirst({
    where: { id: admissionId, tenantId },
    select: {
      id: true, patientId: true, admissionDate: true, dischargeDate: true, status: true,
      admissionReason: true, depositAmount: true, billingCategory: true,
      doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
      ward: { select: { name: true } },
      bed: { select: { bedNumber: true } },
    },
  });
  if (!admission) throw AppError.notFound('Admission not found');

  const start = admission.admissionDate;
  const end = admission.dischargeDate ?? new Date();
  const patientWindow = { patientId: admission.patientId, tenantId, createdAt: { gte: start, lte: end } };
  const money = (n: number) => `₹${(Math.round(n * 100) / 100).toFixed(2)}`;
  const drName = (u?: { firstName: string; lastName: string | null } | null) => (u ? `Dr. ${u.firstName} ${u.lastName ?? ''}`.trim() : undefined);
  const name = (u?: { firstName: string; lastName: string | null } | null) => (u ? `${u.firstName} ${u.lastName ?? ''}`.trim() : undefined);

  type Event = { at: string; type: string; title: string; detail?: string; actor?: string; amount?: number; status?: string; meta?: Record<string, string> };
  const events: Event[] = [];

  // --- Admission ---
  events.push({
    at: admission.admissionDate.toISOString(), type: 'admission', title: 'Patient admitted',
    detail: admission.admissionReason || undefined,
    actor: drName(admission.doctor?.user),
    meta: {
      ...(admission.ward?.name ? { Ward: admission.ward.name } : {}),
      ...(admission.bed?.bedNumber ? { Bed: admission.bed.bedNumber } : {}),
      Billing: (admission.billingCategory ?? 'cash').toLowerCase(),
      ...(Number(admission.depositAmount) > 0 ? { Deposit: money(Number(admission.depositAmount)) } : {}),
    },
  });

  // --- Nurse assignments ---
  const assignments = await prisma.nurseAssignment.findMany({
    where: { tenantId, admissionId },
    select: { assignedAt: true, shiftType: true, status: true, nurse: { select: { firstName: true, lastName: true } } },
    orderBy: { assignedAt: 'asc' },
  });
  for (const a of assignments) {
    events.push({
      at: a.assignedAt.toISOString(), type: 'nurse_assignment',
      title: a.status === 'active' ? 'Nurse assigned' : 'Nurse assignment ended',
      actor: name(a.nurse),
      meta: { Shift: String(a.shiftType), Status: String(a.status) },
    });
  }

  // --- Vitals recorded (nurse) ---
  const vitals = await prisma.vital.findMany({
    where: { patientId: admission.patientId, recordedAt: { gte: start, lte: end } },
    select: {
      recordedAt: true, bloodPressureSystolic: true, bloodPressureDiastolic: true, pulseRate: true,
      temperature: true, respiratoryRate: true, oxygenSaturation: true, recorder: { select: { firstName: true, lastName: true } },
    },
    orderBy: { recordedAt: 'asc' },
  }).catch(() => []);
  for (const v of vitals as any[]) {
    const parts = [
      v.bloodPressureSystolic && v.bloodPressureDiastolic ? `BP ${v.bloodPressureSystolic}/${v.bloodPressureDiastolic}` : null,
      v.pulseRate ? `Pulse ${v.pulseRate}` : null,
      v.temperature != null ? `Temp ${Number(v.temperature)}°` : null,
      v.respiratoryRate ? `RR ${v.respiratoryRate}` : null,
      v.oxygenSaturation ? `SpO₂ ${v.oxygenSaturation}%` : null,
    ].filter(Boolean);
    events.push({
      at: v.recordedAt.toISOString(), type: 'vitals', title: 'Vitals recorded',
      detail: parts.length ? parts.join(' · ') : undefined,
      actor: name(v.recorder),
    });
  }

  // --- Progress notes (doctor) ---
  const notes = await prisma.progressNote.findMany({
    where: { admissionId },
    select: { createdAt: true, noteType: true, content: true, doctor: { select: { user: { select: { firstName: true, lastName: true } } } } },
    orderBy: { createdAt: 'asc' },
  }).catch(() => []);
  for (const n of notes as any[]) {
    const snip = (n.content ?? '').replace(/\s+/g, ' ').trim();
    events.push({
      at: n.createdAt.toISOString(), type: 'progress_note', title: 'Progress note',
      detail: snip ? (snip.length > 180 ? `${snip.slice(0, 180)}…` : snip) : undefined,
      actor: drName(n.doctor?.user),
      ...(n.noteType ? { meta: { Type: String(n.noteType) } } : {}),
    });
  }

  // --- Ledger charges + doctor visits (from the admission's bills) ---
  const bills = await prisma.bill.findMany({
    where: { tenantId, admissionId, status: { not: 'cancelled' } },
    select: { billItems: { select: { description: true, category: true, quantity: true, unitPrice: true, totalAmount: true, referenceType: true, referenceId: true, createdAt: true } } },
  });
  const items = bills.flatMap((b) => b.billItems);
  const clinicianIds = [...new Set(
    items.filter((it) => it.referenceType === 'doctor_visit' || it.referenceType === 'manual_clinical')
      .map((it) => it.referenceId?.split(':')[0]).filter(Boolean) as string[],
  )];
  const clinicians = clinicianIds.length
    ? await prisma.user.findMany({ where: { id: { in: clinicianIds } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  const clinicianName = new Map(clinicians.map((u) => [u.id, fullName(u)]));
  for (const it of items) {
    if (it.referenceType === 'doctor_visit') {
      const who = clinicianName.get(it.referenceId?.split(':')[0] ?? '');
      events.push({
        at: it.createdAt.toISOString(), type: 'doctor_visit', title: 'Doctor visit',
        detail: it.description.replace(/^Doctor visit\s*—\s*/, '') || 'Reviewed patient',
        actor: who ? `Dr. ${who}` : undefined,
        amount: Number(it.totalAmount) || undefined,
      });
    } else if (it.referenceType === 'manual_clinical') {
      events.push({
        at: it.createdAt.toISOString(), type: 'charge', title: 'Charge added',
        detail: it.description,
        actor: clinicianName.get(it.referenceId?.split(':')[0] ?? '') || undefined,
        amount: Number(it.totalAmount),
        meta: { Category: String(it.category), Qty: String(it.quantity), 'Unit price': money(Number(it.unitPrice)) },
      });
    }
  }

  // --- Lab orders ---
  const labs = await prisma.labOrder.findMany({
    where: patientWindow,
    select: {
      status: true, urgency: true, createdAt: true,
      labOrderItems: { select: { test: { select: { testName: true } } } },
      orderer: { select: { firstName: true, lastName: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  for (const l of labs) {
    const names = l.labOrderItems.map((i) => i.test?.testName).filter(Boolean) as string[];
    events.push({
      at: l.createdAt.toISOString(), type: 'lab_order', title: `Lab ordered (${names.length} test${names.length === 1 ? '' : 's'})`,
      detail: names.length ? names.slice(0, 6).join(', ') + (names.length > 6 ? ` +${names.length - 6} more` : '') : undefined,
      actor: drName(l.orderer),
      status: String(l.status),
      meta: { Urgency: String(l.urgency) },
    });
  }

  // --- Imaging requests ---
  const imaging = await prisma.imagingRequest.findMany({
    where: patientWindow,
    select: { imagingType: true, bodyPart: true, urgency: true, status: true, createdAt: true, orderer: { select: { firstName: true, lastName: true } } },
    orderBy: { createdAt: 'asc' },
  });
  for (const im of imaging) {
    events.push({
      at: im.createdAt.toISOString(), type: 'imaging_request', title: 'Imaging requested',
      detail: [String(im.imagingType), im.bodyPart].filter(Boolean).join(' — '),
      actor: drName(im.orderer),
      status: String(im.status),
      meta: { Urgency: String(im.urgency) },
    });
  }

  // --- Prescriptions ---
  const scripts = await prisma.prescription.findMany({
    where: patientWindow,
    select: {
      prescriptionType: true, status: true, createdAt: true,
      prescriptionItems: { select: { drugName: true } },
      doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
    },
    orderBy: { createdAt: 'asc' },
  });
  for (const s of scripts) {
    const drugs = s.prescriptionItems.map((i) => i.drugName).filter(Boolean);
    events.push({
      at: s.createdAt.toISOString(), type: 'prescription',
      title: `Prescription written (${drugs.length} medicine${drugs.length === 1 ? '' : 's'})`,
      detail: drugs.length ? drugs.slice(0, 6).join(', ') + (drugs.length > 6 ? ` +${drugs.length - 6} more` : '') : undefined,
      actor: drName(s.doctor?.user),
      status: String(s.status),
      meta: { Type: String(s.prescriptionType) },
    });
  }

  // --- Payments / deposits ---
  const payments = await prisma.payment.findMany({
    where: { patientId: admission.patientId, tenantId, paymentDate: { gte: start, lte: end }, status: { not: 'failed' } },
    select: { paymentDate: true, amount: true, paymentMethod: true, paymentType: true, status: true, processor: { select: { firstName: true, lastName: true } } },
    orderBy: { paymentDate: 'asc' },
  }).catch(() => []);
  for (const p of payments as any[]) {
    events.push({
      at: p.paymentDate.toISOString(), type: 'payment',
      title: p.paymentType === 'advance' ? 'Advance / deposit paid' : 'Payment received',
      actor: name(p.processor),
      amount: Number(p.amount),
      status: String(p.status),
      meta: { Method: String(p.paymentMethod), Type: String(p.paymentType) },
    });
  }

  // --- Discharge ---
  if (admission.dischargeDate) {
    events.push({
      at: admission.dischargeDate.toISOString(), type: 'discharge', title: 'Patient discharged',
      meta: { Status: String(admission.status) },
    });
  }

  events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  return {
    admissionId, status: admission.status, discharged: !!admission.dischargeDate,
    admittedAt: admission.admissionDate.toISOString(),
    dischargedAt: admission.dischargeDate?.toISOString() ?? null,
    count: events.length,
    events,
  };
}

// --- Bill-level discount (single value, editable) ---

export async function setBillDiscount(
  tenantId: string,
  billId: string,
  data: {
    discountType: 'percentage' | 'fixed';
    discountValue: number;
    reason?: string;
    approvedBy?: string;
  },
) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    include: { billItems: true },
  });
  if (!bill) throw AppError.notFound('Bill not found');
  if (bill.status !== 'draft' && bill.status !== 'pending' && bill.status !== 'partially_paid') {
    throw AppError.badRequest('Discount can only be applied to draft, pending or partially-paid bills');
  }

  const subtotal = bill.billItems.reduce(
    (sum, it) => sum + it.quantity * toNumber(it.unitPrice),
    0,
  );
  const itemDiscounts = bill.billItems.reduce(
    (sum, it) => sum + toNumber(it.discountAmount),
    0,
  );
  let billDiscountAmt = 0;
  if (data.discountType === 'percentage') {
    if (data.discountValue < 0 || data.discountValue > 100) {
      throw AppError.badRequest('Percentage discount must be between 0 and 100');
    }
    billDiscountAmt = (subtotal - itemDiscounts) * (data.discountValue / 100);
  } else {
    if (data.discountValue < 0) throw AppError.badRequest('Discount cannot be negative');
    billDiscountAmt = Math.min(data.discountValue, subtotal - itemDiscounts);
  }

  const totalDiscount = itemDiscounts + billDiscountAmt;

  // Does this concession need a second pair of eyes? Measured against the bill's
  // net before it, so a percentage limit means what a person would expect.
  const approvalPolicy = await getDiscountApprovalSettings(tenantId);
  const needsApproval = discountNeedsApproval(
    approvalPolicy,
    billDiscountAmt,
    subtotal - itemDiscounts,
  );

  // Remove any prior bill-level discount rows (keep an audit row).
  // An offer code's discount is its own row (item 096) and stays.
  await prisma.discount.deleteMany({ where: { billId, campaignId: null } });
  if (data.discountValue > 0) {
    await prisma.discount.create({
      data: {
        tenantId,
        billId,
        discountType: data.discountType as any,
        value: billDiscountAmt,
        reason: data.reason,
        // A concession over the limit is a REQUEST: it is recorded, it is
        // visible, and it changes nothing the patient owes until someone with
        // billing:approve decides on it. Under the limit — or with the gate
        // switched off — it applies immediately, as it always has.
        status: needsApproval ? 'pending' : 'approved',
        requestedBy: data.approvedBy,
        approvedBy: needsApproval ? null : data.approvedBy,
        decidedAt: needsApproval ? null : new Date(),
      },
    });
  }

  // Totals come from the one definition rather than being recomputed here. The
  // old arithmetic — `subtotal − discount + tax` — is only right when every
  // line adds its tax on top, so discounting a bill that carried a
  // tax-INCLUSIVE medicine price re-added the GST already inside the MRP.
  await recalculateBillTotals(billId);
  await creditPostSupplyConcession(tenantId, billId, {
    issuedBy: data.approvedBy,
    note: data.reason,
  });
  const updated = await prisma.bill.findUniqueOrThrow({ where: { id: billId } });
  const totalAmount = toNumber(updated.totalAmount);

  logger.info(
    { tenantId, billId, billDiscountAmt, needsApproval },
    needsApproval ? 'Bill-level discount awaiting approval' : 'Bill-level discount applied',
  );
  void writeAudit({
    tenantId,
    userId: data.approvedBy,
    action: 'update',
    entityType: 'bill',
    entityId: billId,
    description:
      `Concession on bill ${bill.billNumber}: ` +
      `${data.discountType === 'percentage' ? `${data.discountValue}%` : `₹${data.discountValue}`} ` +
      `(₹${r2(billDiscountAmt)} off)` +
      (needsApproval ? ' — over the limit, awaiting approval' : ''),
    reason: data.reason,
    oldValues: {
      discountAmount: toNumber(bill.discountAmount),
      totalAmount: toNumber(bill.totalAmount),
    },
    newValues: {
      discountAmount: r2(totalDiscount),
      totalAmount: r2(totalAmount),
      discountType: data.discountType,
      discountValue: data.discountValue,
      status: needsApproval ? 'pending' : 'approved',
    },
  });
  // The caller needs to know whether the money actually came off, so the
  // counter can say "sent for approval" rather than implying it is done.
  return Object.assign(updated, { discountPendingApproval: needsApproval });
}

// --- Split Payment (multiple modes against one bill) ---

export async function createSplitPayment(
  tenantId: string,
  userId: string,
  data: {
    billId: string;
    splits: Array<{
      amount: number;
      paymentMethod: string;
      referenceNumber?: string;
      notes?: string;
    }>;
  },
) {
  const bill = await prisma.bill.findFirst({
    where: { id: data.billId, tenantId },
  });
  if (!bill) throw AppError.notFound('Bill not found');
  if (bill.status === 'draft') {
    throw AppError.badRequest('Cannot pay a draft bill — finalize first');
  }
  if (bill.status === 'paid') {
    throw AppError.badRequest('Bill is already fully paid');
  }
  if (bill.status === 'cancelled') {
    throw AppError.badRequest('Cannot pay a cancelled bill');
  }

  // Item 086: money is summed in paise, so ₹0.10 + ₹0.20 is ₹0.30 and not
  // 0.30000000000000004 — that float was enough to refuse an exact payment.
  const splits = data.splits.map((x) => ({ ...x, amount: r2(x.amount) }));
  if (splits.some((x) => !(x.amount > 0))) throw AppError.badRequest('Every payment line needs an amount above ₹0');
  const totalSplit = r2(splits.reduce((s, x) => s + x.amount, 0));
  const balanceDue = toNumber(bill.balanceDue);
  if (totalSplit <= 0) throw AppError.badRequest('Split total must be > 0');
  if (totalSplit > balanceDue + 0.001) {
    throw AppError.badRequest(
      `The payment lines add up to ₹${totalSplit.toLocaleString('en-IN')}, more than the balance due of ₹${balanceDue.toLocaleString('en-IN')}. Reduce a line — a payment cannot be more than the bill.`,
    );
  }
  // One id ties the lines together, so they print as one receipt (item 086).
  const splitGroupId = splits.length > 1 ? randomUUID() : null;

  const result = await prisma.$transaction(async (tx) => {
    // Read the balance again inside the transaction: another counter may have
    // taken money on this bill since the check above.
    const fresh = await tx.bill.findUnique({ where: { id: data.billId }, select: { balanceDue: true, status: true } });
    if (!fresh || fresh.status === 'paid' || totalSplit > toNumber(fresh.balanceDue) + 0.001) {
      throw AppError.badRequest(
        `This bill was paid at another counter meanwhile — the balance due is now ₹${toNumber(fresh?.balanceDue ?? 0).toLocaleString('en-IN')}. Reopen Collect Payment.`,
      );
    }
    const payments = [] as { id: string; receiptId: string; receiptNumber: string; amount: number; method: string }[];
    for (const split of splits) {
      // Pass `tx` so each split's number reflects the ones created earlier in
      // THIS transaction (otherwise every split collides on the same number).
      const receiptNumber = await generateReceiptNumber(tenantId, tx);
      const payment = await tx.payment.create({
        data: {
          tenantId,
          billId: data.billId,
          patientId: bill.patientId,
          amount: split.amount,
          paymentMethod: mapPaymentMethod(split.paymentMethod) as any,
          paymentSource: 'frontdesk',
          paymentType: 'regular',
          transactionId: split.referenceNumber?.trim() || undefined,
          notes: split.notes,
          status: 'completed',
          paymentDate: new Date(),
          processedBy: userId,
          splitGroupId,
        },
      });
      const receipt = await tx.receipt.create({
        data: {
          tenantId,
          receiptNumber,
          paymentId: payment.id,
          receiptDate: new Date(),
          amount: split.amount,
        },
      });
      payments.push({ id: payment.id, receiptId: receipt.id, receiptNumber, amount: split.amount, method: split.paymentMethod });
    }

    const settled = await applyPaymentToBill(tx, data.billId);

    return {
      payments,
      splitGroupId,
      // The receipt to print: it lists every line of this payment.
      receiptId: payments[0]?.receiptId ?? null,
      receiptNumber: payments[0]?.receiptNumber ?? null,
      totalCollected: totalSplit,
      newBalance: toNumber(settled.balanceDue),
      billStatus: settled.status,
    };
  });

  logger.info({ tenantId, billId: data.billId, totalCollected: totalSplit, lines: splits.length }, 'Split payment recorded');
  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'payment',
    entityId: result.payments[0]?.id ?? data.billId,
    description:
      `₹${totalSplit} collected on bill ${bill.billNumber} across ${splits.length} modes ` +
      `(${splits.map((s) => `${s.paymentMethod.replace(/_/g, ' ')} ₹${s.amount}`).join(', ')})`,
    newValues: {
      billId: data.billId,
      totalCollected: totalSplit,
      splits: splits.map((s) => ({ amount: s.amount, paymentMethod: s.paymentMethod, referenceNumber: s.referenceNumber ?? null })),
      splitGroupId: result.splitGroupId,
      receiptNumbers: result.payments.map((p) => p.receiptNumber),
      paymentIds: result.payments.map((p) => p.id),
    },
  });
  return result;
}

// --- Advance Payment + Running Balance ---

/**
 * Advance: collect money from a patient *before* a bill exists. Stored as a
 * Payment row with paymentType='advance' against a sentinel "advance" bill
 * per-tenant so we can use the existing Bill/Receipt machinery for audit.
 *
 * The running balance is "advances minus advances-already-adjusted" — we
 * don't materialize that as a column on the patient; we compute it on the
 * fly from the Payment ledger.
 */
async function ensureAdvanceBucketBill(
  tx: typeof prisma,
  tenantId: string,
  patientId: string,
) {
  let bucket = await tx.bill.findFirst({
    where: {
      tenantId,
      patientId,
      billNumber: { startsWith: 'ADV-' },
    },
  });
  if (!bucket) {
    const billNumber = `ADV-${patientId.slice(0, 8)}-${Date.now()}`;
    bucket = await tx.bill.create({
      data: {
        tenantId,
        billNumber,
        patientId,
        billDate: new Date(),
        status: 'pending',
        subtotal: 0,
        totalAmount: 0,
        balanceDue: 0,
        amountPaid: 0,
      },
    });
  }
  return bucket;
}

/**
 * Collect Advance against an admitted patient's stay.
 *
 * It used to land in the patient's general advance bucket while the deposit
 * taken at admission sat on the admission, so one stay had two balances:
 * Collect Advance showed ₹0, Patient Home ₹1,000 and the ledger ₹1,500, and
 * the final bill applied neither (gap item 335). Now it is a deposit receipt
 * on the stay and lifts the stay's deposit, so there is ONE advance balance
 * per admission — the figure Patient Home, the ledger and the bill all read —
 * and a re-admission starts from zero (gap item 339).
 */
export async function collectAdmissionAdvance(
  tenantId: string,
  userId: string,
  data: {
    admissionId: string;
    amount: number;
    paymentMethod: string;
    referenceNumber?: string;
    notes?: string;
  },
) {
  const amount = r2(data.amount);
  if (!(amount > 0)) throw AppError.badRequest('Amount must be > 0');
  const admission = await prisma.admission.findFirst({
    where: { id: data.admissionId, tenantId },
    select: { id: true, patientId: true, status: true, patient: { select: { firstName: true, lastName: true } } },
  });
  if (!admission) throw AppError.notFound('Admission not found');
  if (!isActiveAdmission(admission.status)) {
    throw AppError.badRequest(
      `This stay is ${String(admission.status).replace(/_/g, ' ')} — an advance cannot be collected against it. Admit the patient again to open a new stay.`,
    );
  }

  const note = [data.notes?.trim(), data.referenceNumber ? `Ref ${data.referenceNumber}` : null]
    .filter(Boolean)
    .join(' · ');
  const result = await prisma.$transaction(async (tx) => {
    const rec = await recordAdmissionDepositReceipt(tx, tenantId, userId, {
      patientId: admission.patientId,
      admissionId: admission.id,
      amount,
      paymentMethod: data.paymentMethod,
      notes: note || 'Advance collected against the stay',
    });
    await tx.admission.update({
      where: { id: admission.id },
      data: { depositAmount: { increment: amount } },
    });
    return rec;
  });
  if (!result) throw AppError.badRequest('Amount must be > 0');

  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'payment',
    entityId: result.paymentId,
    description:
      `Advance of ₹${amount} collected against the stay of ${fullName(admission.patient)} ` +
      `by ${data.paymentMethod.replace(/_/g, ' ')} — receipt ${result.receiptNumber}`,
    newValues: { admissionId: admission.id, amount, paymentMethod: data.paymentMethod, receiptNumber: result.receiptNumber },
  });
  return { ...result, admissionId: admission.id, balance: await getAdmissionAdvanceBalance(tenantId, admission.id) };
}

/**
 * The one advance balance of a stay (gap item 335): everything collected for
 * it (admission deposit + Collect Advance), what has been applied to its bill,
 * what went back, and what is still held.
 */
export async function getAdmissionAdvanceBalance(tenantId: string, admissionId: string) {
  const dep = await getAdmissionDepositState(tenantId, admissionId);
  return {
    admissionId,
    collected: dep.onFile,
    applied: dep.applied,
    refunded: dep.refunded,
    /** Still held for this stay and not yet set against its bill. */
    available: dep.availableToApply,
  };
}

export async function createAdvancePayment(
  tenantId: string,
  userId: string,
  data: {
    patientId: string;
    /** An admitted stay to collect against — see collectAdmissionAdvance. */
    admissionId?: string;
    amount: number;
    paymentMethod: string;
    referenceNumber?: string;
    notes?: string;
    /**
     * What the money is against. Decides whether any tax is due AT RECEIPT —
     * for a service the time of supply is the earlier of invoice or payment.
     * Defaults to treatment, which is the ordinary hospital deposit and exempt.
     */
    purpose?: AdvancePurpose;
    /** Only consulted when the purpose is a taxable one. */
    taxRatePercent?: number;
  },
) {
  if (data.amount <= 0) throw AppError.badRequest('Amount must be > 0');
  if (data.admissionId) {
    const res = await collectAdmissionAdvance(tenantId, userId, { ...data, admissionId: data.admissionId });
    return { paymentId: res.paymentId, receiptId: null, receiptNumber: res.receiptNumber, admissionId: res.admissionId, balance: res.balance };
  }
  const patient = await prisma.patient.findFirst({
    where: { id: data.patientId, tenantId },
  });
  if (!patient) throw AppError.notFound('Patient not found');

  const receiptNumber = await generateReceiptNumber(tenantId);
  const gstProfile = await getGstProfile(tenantId);

  const result = await prisma.$transaction(async (tx) => {
    const bucket = await ensureAdvanceBucketBill(tx as any, tenantId, data.patientId);
    // An advance is the one place tax can be due before an invoice exists.
    // Usually exempt for a hospital — a deposit is against treatment — but the
    // position is RECORDED rather than assumed, because it is what the advances
    // report and GSTR-1 table 11 read.
    const advanceTax = await withReceiptVoucher(
      tx,
      tenantId,
      await advancePaymentTaxFields(tx, tenantId, gstProfile, {
        amount: data.amount,
        purpose: data.purpose,
        ratePercent: data.taxRatePercent ?? null,
      }),
    );
    const payment = await tx.payment.create({
      data: {
        tenantId,
        billId: bucket.id,
        patientId: data.patientId,
        amount: data.amount,
        paymentMethod: mapPaymentMethod(data.paymentMethod) as any,
        paymentSource: 'frontdesk',
        paymentType: 'advance',
        transactionId: data.referenceNumber,
        notes: data.notes ?? 'Advance payment',
        status: 'completed',
        paymentDate: new Date(),
        processedBy: userId,
        ...advanceTax,
      },
    });
    const receipt = await tx.receipt.create({
      data: {
        tenantId,
        receiptNumber,
        paymentId: payment.id,
        receiptDate: new Date(),
        amount: data.amount,
      },
    });

    // Lift the bucket totals so subsequent advance reads can compute the
    // running balance from the same row.
    await tx.bill.update({
      where: { id: bucket.id },
      data: {
        totalAmount: toNumber(bucket.totalAmount) + data.amount,
        amountPaid: toNumber(bucket.amountPaid) + data.amount,
      },
    });

    return { paymentId: payment.id, receiptId: receipt.id, receiptNumber };
  });

  logger.info({ tenantId, patientId: data.patientId, amount: data.amount }, 'Advance payment recorded');
  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'payment',
    entityId: result.paymentId,
    description:
      `Advance of ₹${data.amount} collected from ${fullName(patient)} ` +
      `by ${data.paymentMethod.replace(/_/g, ' ')} — receipt ${result.receiptNumber}`,
    newValues: {
      patientId: data.patientId,
      amount: data.amount,
      paymentMethod: data.paymentMethod,
      paymentType: 'advance',
      receiptNumber: result.receiptNumber,
    },
  });
  return result;
}

/**
 * Adjust an advance against a specific bill — moves money from the advance
 * bucket to the target bill. Used by the cashier when collecting a new bill
 * and the patient already has advance on file.
 */
export async function adjustAdvanceToBill(
  tenantId: string,
  userId: string,
  data: { patientId: string; billId: string; amount: number },
) {
  if (data.amount <= 0) throw AppError.badRequest('Amount must be > 0');
  let bill = await prisma.bill.findFirst({
    where: { id: data.billId, tenantId, patientId: data.patientId },
  });
  if (!bill) throw AppError.notFound('Bill not found');
  if (bill.status === 'draft') {
    // The running IP bill is a draft for the whole stay while charges accrue,
    // and a draft cannot accept money — this was the 400 QA hit on every
    // "From advance". Rather than send the desk away to press "Generate /
    // refresh bill" first, finalize it here (draft → pending) and carry on.
    // finalizeBill only closes the bill — it does NOT auto-apply any held money,
    // so it neither changes the balance the desk is settling nor recurses back
    // into this function via applyHeldMoneyToBill.
    try {
      await finalizeBill(tenantId, userId, data.billId);
    } catch (err) {
      logger.warn({ tenantId, billId: data.billId, err }, 'Could not finalize draft bill before advance adjustment');
      // Why it was refused (#264: a taxed service with no SAC; an unclassified
      // line; a pending concession) is what the desk has to act on.
      if (err instanceof AppError && err.statusCode < 500) throw err;
      throw AppError.badRequest(
        'This bill is still open for charges. Generate / refresh the bill first — that pulls the pending charges on and finalizes it for payment.',
      );
    }
    bill = await prisma.bill.findFirst({
      where: { id: data.billId, tenantId, patientId: data.patientId },
    });
    if (!bill) throw AppError.notFound('Bill not found');
  }
  if (bill.status === 'cancelled' || bill.status === 'paid') {
    throw AppError.badRequest(`Bill cannot accept payment (status: ${bill.status})`);
  }

  // Never let more be taken off the advance than the bill actually owes. The
  // bill's balance is floored at zero below, so an over-sized adjustment used
  // to mark the bill paid, drain the full amount from the advance bucket, and
  // silently lose the difference — ₹2000 against a ₹500 bill cost the patient
  // ₹1500 of their own money.
  const billBalance = toNumber(bill.balanceDue);
  if (data.amount > billBalance) {
    throw AppError.badRequest(`Bill balance is ${billBalance}, cannot adjust ${data.amount}`);
  }

  const advance = await getPatientAdvanceBalance(tenantId, data.patientId);
  if (data.amount > advance.balance) {
    throw AppError.badRequest(`Advance balance is ${advance.balance}, cannot adjust ${data.amount}`);
  }

  const result = await prisma.$transaction(async (tx) => {
    // Re-read the bucket inside the transaction and check it again. The
    // balance above is read outside, so two counters adjusting the same
    // advance at once could both pass it and between them draw out more than
    // the patient ever deposited.
    const bucket = await tx.bill.findFirst({
      where: { tenantId, patientId: data.patientId, billNumber: { startsWith: 'ADV-' } },
    });
    const available = bucket ? toNumber(bucket.amountPaid) : 0;
    if (data.amount > available) {
      throw AppError.badRequest(`Advance balance is ${available}, cannot adjust ${data.amount}`);
    }

    // Mark a "regular" payment on the bill, source=advance via notes, and
    // contra-entry on the advance bucket as a refund row so the running
    // balance falls correctly.
    const receiptNumber = await generateReceiptNumber(tenantId);

    // Which advance receipt(s) this draws down. GSTR-1 table 11B reports the
    // adjustment of advances against invoices, and until now the only thing
    // connecting the two was the note "Adjusted from advance" — a string, which
    // no report can follow back to the money it came out of.
    //
    // Split FIFO by what is still undrawn on each receipt, so a ₹1,500
    // adjustment against receipts of ₹500 and ₹1,000 shows both as used rather
    // than the first one ₹1,000 overdrawn (gap item 283). Stay-deposit receipts
    // are drawn by their own path and never here.
    const receipts = await advanceReceiptsWithHeadroom(tx, tenantId, {
      billId: bucket!.id,
      patientId: data.patientId,
      ...notStartingWith('transactionId', DEPOSIT_RECEIPT_TXN_PREFIX),
    });
    const slices = allocateAdvanceDrawdown(receipts, data.amount);

    let firstPaymentId: string | null = null;
    for (const slice of slices) {
      const sliceReceipt = firstPaymentId ? await generateReceiptNumber(tenantId, tx) : receiptNumber;
      const payment = await tx.payment.create({
        data: {
          tenantId,
          billId: data.billId,
          patientId: data.patientId,
          amount: slice.amount,
          paymentMethod: 'other',
          paymentSource: 'frontdesk',
          paymentType: 'regular',
          notes: 'Adjusted from advance',
          status: 'completed',
          paymentDate: new Date(),
          processedBy: userId,
          sourceAdvancePaymentId: slice.sourceId,
        },
      });
      await tx.receipt.create({
        data: {
          tenantId,
          receiptNumber: sliceReceipt,
          paymentId: payment.id,
          receiptDate: new Date(),
          amount: slice.amount,
        },
      });
      firstPaymentId ??= payment.id;
    }
    const payment = { id: firstPaymentId! };

    // Lift bill totals from the ledger the payment above just joined.
    const settled = await applyPaymentToBill(tx, data.billId);
    const newBalance = toNumber(settled.balanceDue);

    // Reduce advance bucket
    if (bucket) {
      await tx.bill.update({
        where: { id: bucket.id },
        data: {
          amountPaid: Math.max(0, toNumber(bucket.amountPaid) - data.amount),
          totalAmount: Math.max(0, toNumber(bucket.totalAmount) - data.amount),
        },
      });
    }

    return { paymentId: payment.id, receiptNumber, newBalance: Math.max(0, newBalance) };
  });

  logger.info({ tenantId, patientId: data.patientId, billId: data.billId, amount: data.amount }, 'Advance adjusted to bill');
  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'payment',
    entityId: result.paymentId,
    description:
      `₹${data.amount} moved from the patient's advance onto bill ${bill.billNumber} ` +
      `— receipt ${result.receiptNumber}`,
    newValues: {
      billId: data.billId,
      patientId: data.patientId,
      amount: data.amount,
      source: 'advance',
      receiptNumber: result.receiptNumber,
      billBalanceAfter: result.newBalance,
    },
  });
  return result;
}

export async function getPatientAdvanceBalance(tenantId: string, patientId: string) {
  // The bucket first, because it is what scopes everything below.
  const bucket = await prisma.bill.findFirst({
    where: { tenantId, patientId, billNumber: { startsWith: 'ADV-' } },
  });

  // Advance RECEIPTS only — the rows that sit on the ADV- bucket.
  //
  // `paymentType: 'advance'` is not enough on its own to identify one. Applying
  // a stay deposit to an IP bill writes an advance-typed row onto THAT BILL,
  // and so does reversing one, so a patient whose Rs 20,000 admission deposit
  // had been applied read back as having advanced Rs 20,000 at the desk on top
  // of whatever they actually handed over. The balance itself was always right
  // — it is read from the bucket — but "collected" and "adjusted" were not, and
  // those are the two figures an advances report prints.
  const advances = bucket
    ? await prisma.payment.findMany({
        where: {
          tenantId,
          patientId,
          billId: bucket.id,
          paymentType: 'advance' as any,
          status: 'completed',
          // An admission deposit's RECEIPT also lives on this bucket, but it is
          // counted on the admission, not here. Left in, a stay deposit would
          // be reported as desk advance money as well — the same double count
          // this query was just fixed for, arriving from the other direction.
          //
          // Null-safe: a cash advance taken without a reference number has no
          // transactionId at all, and `NOT (col LIKE ...)` is NULL rather than
          // true for those rows — so the plain spelling dropped every ordinary
          // desk advance, leaving `collected` at 0 and `adjusted` negative.
          ...notStartingWith('transactionId', DEPOSIT_RECEIPT_TXN_PREFIX),
        },
      })
    : [];
  const collected = advances.reduce((s, p) => s + toNumber(p.amount), 0);

  const remaining = bucket ? toNumber(bucket.amountPaid) : 0;

  return {
    totalAdvanceCollected: collected,
    totalAdvanceAdjusted: collected - remaining,
    balance: remaining,
    history: advances.map((p) => ({
      id: p.id,
      amount: toNumber(p.amount),
      method: p.paymentMethod,
      paymentDate: p.paymentDate,
      notes: p.notes,
    })),
  };
}

// --- Payment Reversal ---

export async function reversePayment(
  tenantId: string,
  userId: string,
  data: { paymentId: string; reason: string },
) {
  const payment = await prisma.payment.findFirst({
    where: { id: data.paymentId, tenantId },
    include: { bill: true, receipt: true },
  });
  if (!payment) throw AppError.notFound('Payment not found');
  if (payment.status === 'reversed') {
    throw AppError.badRequest('Payment already reversed');
  }
  if (payment.status !== 'completed') {
    throw AppError.badRequest('Only completed payments can be reversed');
  }

  // A payment that has already been refunded in part cannot also be reversed.
  //
  // Reversal says the payment never happened, but a refund means money
  // physically went back across the counter — both at once is incoherent, and
  // the arithmetic showed it: reversal drops the payment out of the collected
  // sum while the approved Refund is still subtracted, so the same money comes
  // off twice. A ₹2,000 bill refunded ₹500 and then reversed read as ₹500
  // COLLECTED and ₹2,500 due on a ₹2,000 bill.
  const refunded = await prisma.refund.aggregate({
    where: { paymentId: data.paymentId, status: { in: ['approved', 'processed'] as any } },
    _sum: { amount: true },
  });
  const refundedAmount = toNumber(refunded._sum.amount);
  if (refundedAmount > 0) {
    throw AppError.badRequest(
      `₹${refundedAmount} has already been refunded against this payment, so it cannot also be ` +
        `reversed. Refund the remainder instead.`,
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id: data.paymentId },
      data: {
        status: 'reversed',
        notes: payment.notes
          ? `${payment.notes}\n[REVERSED ${new Date().toISOString()} by ${userId}: ${data.reason}]`
          : `[REVERSED by ${userId}: ${data.reason}]`,
      },
    });

    // Adjust the bill back from its own ledger. This was the last place still
    // subtracting from a figure read before the transaction opened — the same
    // stale-read that let two concurrent counter payments lose one of them.
    // The payment is now `reversed`, so it drops out of the completed sum on
    // its own and the recompute lands exactly where the hand arithmetic did:
    // nothing left paid reads as pending, an open balance as partially paid.
    if (payment.bill) {
      await applyPaymentToBill(tx, payment.bill.id);
    }

    return { reversed: true, paymentId: payment.id };
  });

  logger.info({ tenantId, paymentId: data.paymentId, by: userId }, 'Payment reversed');
  void writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'payment',
    entityId: payment.id,
    description:
      `Payment of ₹${toNumber(payment.amount)} reversed` +
      (payment.bill ? ` on bill ${payment.bill.billNumber}` : ''),
    reason: data.reason,
    oldValues: { status: 'completed', amount: toNumber(payment.amount) },
    newValues: { status: 'reversed' },
  });
  return result;
}

// --- Bill Cancellation ---

/**
 * Settle the consultation charge behind an appointment that is being cancelled.
 *
 * Cancelling an appointment used to be a pure status change: the fee bill it
 * had raised was left standing. Rebooking then minted a SECOND bill, because
 * `ensureAppointmentBill` keys off the appointment id and the new appointment
 * is a new row — so a patient who paid ₹600, cancelled and rebooked showed
 * ₹1,200 at the Cash Counter for one consultation.
 *
 * An appointment can only be cancelled before `in_consultation`, so the
 * consultation demonstrably never happened and the money cannot be earned:
 *
 *   - nothing collected → cancel the bill. There is no charge to answer for.
 *   - money collected  → refund it. Each collected payment gets a refund
 *     request that is immediately approved, which mints a `paymentType:'refund'`
 *     payout (money out of the drawer), issues a receipt, reverses the GST and
 *     drives the bill to `refunded`. This is what the Cash Counter's "Refunded"
 *     total and "Net in drawer" read from, so the money is recorded as handed
 *     back rather than silently kept in the drawer.
 *
 * Best-effort by design — the caller treats a failure as non-fatal. A booking
 * that cannot be cancelled because its money could not be tidied up would be a
 * worse outcome than a bill needing a manual look.
 */
export async function settleCancelledAppointmentCharge(
  tenantId: string,
  userId: string,
  appointmentId: string,
  reason: string,
): Promise<{ cancelledBillId: string | null; refundedAmount: number }> {
  const bill = await prisma.bill.findFirst({
    where: {
      tenantId,
      billItems: { some: { referenceType: 'appointment', referenceId: appointmentId } },
      status: { notIn: ['cancelled', 'refunded'] },
    },
    include: { payments: { where: { status: 'completed' } } },
  });
  if (!bill) return { cancelledBillId: null, refundedAmount: 0 };

  // Only rows that actually brought money in. A refund payout is not something
  // to hand back again.
  const collected = bill.payments.filter((p) => p.paymentType !== 'refund');
  const collectedTotal = r2(collected.reduce((sum, p) => sum + toNumber(p.amount), 0));

  // Refund every collected payment. createRefund logs the request (who/why) and
  // approveRefund mints the `paymentType:'refund'` payout, issues a receipt,
  // reverses the GST and moves the bill to `refunded`. The full payment amount
  // is refunded — the consultation never happened, so nothing was earned.
  for (const payment of collected) {
    const refund = await createRefund(tenantId, userId, {
      paymentId: payment.id,
      amount: toNumber(payment.amount),
      reason: `Appointment cancelled — ${reason}`,
    });
    await approveRefund(tenantId, refund.id, userId);
  }
  if (collectedTotal <= 0) {
    await cancelBill(tenantId, userId, bill.id, {
      reason: `Appointment cancelled — ${reason}`,
    });
  }

  logger.info(
    { tenantId, appointmentId, billId: bill.id, refundedAmount: collectedTotal },
    'Cancelled appointment charge settled',
  );
  return { cancelledBillId: bill.id, refundedAmount: collectedTotal };
}


export async function settleCancelledLabOrderCharge(
  tenantId: string,
  userId: string,
  labOrderItemIds: string[],
  reason: string,
): Promise<{ cancelledBillId: string | null; refundedAmount: number }> {
  if (labOrderItemIds.length === 0) return { cancelledBillId: null, refundedAmount: 0 };

  const billItem = await prisma.billItem.findFirst({
    where: {
      referenceType: 'lab_order_item',
      referenceId: { in: labOrderItemIds },
      bill: { tenantId, status: { notIn: ['cancelled', 'refunded'] } },
    },
    select: { billId: true },
  });
  if (!billItem) return { cancelledBillId: null, refundedAmount: 0 };

  const bill = await prisma.bill.findFirst({
    where: { id: billItem.billId, tenantId, status: { notIn: ['cancelled', 'refunded'] } },
    include: { payments: { where: { status: 'completed' } } },
  });
  if (!bill) return { cancelledBillId: null, refundedAmount: 0 };

  // Only rows that actually brought money in — a refund payout is not handed back again.
  const collected = bill.payments.filter((p) => p.paymentType !== 'refund');
  const collectedTotal = r2(collected.reduce((sum, p) => sum + toNumber(p.amount), 0));

  for (const payment of collected) {
    const refund = await createRefund(tenantId, userId, {
      paymentId: payment.id,
      amount: toNumber(payment.amount),
      reason: `Lab order cancelled — ${reason}`,
    });
    await approveRefund(tenantId, refund.id, userId);
  }
  if (collectedTotal <= 0) {
    await cancelBill(tenantId, userId, bill.id, {
      reason: `Lab order cancelled — ${reason}`,
    });
  }

  logger.info(
    { tenantId, billId: bill.id, refundedAmount: collectedTotal },
    'Cancelled lab order charge settled',
  );
  return { cancelledBillId: bill.id, refundedAmount: collectedTotal };
}

export async function cancelBill(
  tenantId: string,
  userId: string,
  billId: string,
  data: { reason: string },
) {
  // Section 6.10 — a bill inside a filed-and-locked return period cannot be
  // changed. The correction is a credit note in the current period.
  await assertPeriodOpen(tenantId, (await billDateOf(tenantId, billId)), 'this bill');
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    include: { payments: { where: { status: 'completed' } } },
  });
  if (!bill) throw AppError.notFound('Bill not found');
  if (bill.status === 'cancelled') {
    throw AppError.badRequest('Bill already cancelled');
  }
  if (bill.status === 'refunded') {
    throw AppError.badRequest('Bill already refunded');
  }

  // If there are completed payments, the caller must refund them first.
  const completedPayments = bill.payments.length;
  if (completedPayments > 0) {
    throw AppError.badRequest(
      `Bill has ${completedPayments} completed payment(s) — refund or reverse them first`,
    );
  }

  const receiptNumber = await generateReceiptNumber(tenantId);

  const result = await prisma.$transaction(async (tx) => {
    const cancelled = await tx.bill.update({
      where: { id: billId },
      data: {
        status: 'cancelled',
        cancelledBy: userId,
        cancellationReason: data.reason,
        // Its own fact. C-9 reports on when a bill was CANCELLED, and
        // `updated_at` moves on any later touch of the row.
        cancelledAt: new Date(),
      },
    });

    // A cancelled bill's tax used to survive the cancellation: the header kept
    // its taxAmount and the lines kept theirs, so the hospital went on
    // declaring output tax on a supply that had been called off. Only a bill
    // that was actually ISSUED needs a credit note — a draft was never a
    // document and has nothing to reverse.
    if ((bill as any).invoiceNumber) {
      await issueCreditNoteBestEffort(tx, tenantId, {
        billId,
        reason: 'cancellation',
        reasonNote: data.reason,
        issuedBy: userId,
      });
    }

    // Cancellation receipt — zero amount, just an audit row tied to the bill
    // via a sentinel payment so downstream receipt listings can show it.
    const auditPayment = await tx.payment.create({
      data: {
        tenantId,
        billId,
        patientId: bill.patientId,
        amount: 0,
        paymentMethod: 'other',
        paymentSource: 'frontdesk',
        paymentType: 'regular',
        status: 'reversed',
        paymentDate: new Date(),
        processedBy: userId,
        notes: `Bill cancellation receipt — ${data.reason}`,
      },
    });
    await tx.receipt.create({
      data: {
        tenantId,
        receiptNumber,
        paymentId: auditPayment.id,
        receiptDate: new Date(),
        amount: 0,
      },
    });

    return { cancelled: true, billId: cancelled.id, cancellationReceiptNumber: receiptNumber };
  });

  logger.info({ tenantId, billId, by: userId }, 'Bill cancelled');
  void writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'bill',
    entityId: billId,
    description: `Bill ${bill.billNumber} cancelled (₹${toNumber(bill.totalAmount)}) — cancellation receipt ${receiptNumber}`,
    reason: data.reason,
    oldValues: { status: bill.status, totalAmount: toNumber(bill.totalAmount) },
    newValues: { status: 'cancelled', cancellationReceiptNumber: receiptNumber },
  });
  return result;
}

// --- Refund Reject + List + One ---

export async function rejectRefund(
  tenantId: string,
  refundId: string,
  rejectedBy: string,
  reason: string,
) {
  const refund = await prisma.refund.findFirst({
    where: { id: refundId, tenantId, status: 'requested' },
  });
  if (!refund) throw AppError.notFound('Refund not found or not in pending status');

  const updated = await prisma.refund.update({
    where: { id: refundId },
    data: {
      status: 'rejected',
      approvedBy: rejectedBy,
      processedAt: new Date(),
      reason: `${refund.reason}\n[REJECTED by ${rejectedBy}: ${reason}]`,
    },
  });
  logger.info({ tenantId, refundId, by: rejectedBy }, 'Refund rejected');
  void writeAudit({
    tenantId,
    userId: rejectedBy,
    action: 'update',
    entityType: 'refund',
    entityId: refundId,
    description: `Refund of ₹${toNumber(refund.amount)} rejected — no money paid out`,
    reason,
    oldValues: { status: 'requested' },
    newValues: { status: 'rejected' },
  });
  return updated;
}

export async function getRefunds(
  tenantId: string,
  query: { status?: string; patientId?: string; billId?: string; page?: number; limit?: number },
) {
  const { skip, take, page, limit } = getPaginationParams(query as any);
  const where: any = { tenantId };
  if (query.status) where.status = query.status;
  if (query.patientId) where.patientId = query.patientId;
  if (query.billId) where.billId = query.billId;

  const [refunds, total] = await Promise.all([
    prisma.refund.findMany({
      where,
      skip,
      take,
      include: {
        bill: { select: { id: true, billNumber: true, totalAmount: true } },
        patient: { select: { id: true, firstName: true, lastName: true, mrn: true } },
        payment: { select: { id: true, paymentMethod: true, paymentDate: true } },
        requester: { select: { id: true, firstName: true, lastName: true } },
        approver: { select: { id: true, firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.refund.count({ where }),
  ]);

  return { refunds, total, page, limit };
}

// --- Receipts (list + by-id for PDF) ---

export async function listReceipts(
  tenantId: string,
  query: { patientId?: string; billId?: string; fromDate?: string; toDate?: string; page?: number; limit?: number; search?: string },
) {
  const { skip, take, page, limit } = getPaginationParams(query as any);
  const where: any = { tenantId };
  if (query.fromDate) where.receiptDate = { ...where.receiptDate, gte: istDayStart(query.fromDate) };
  if (query.toDate) where.receiptDate = { ...where.receiptDate, lte: istDayEnd(query.toDate) };

  // Patient/bill filters require joining via payment
  const paymentFilter: any = {};
  if (query.patientId) paymentFilter.patientId = query.patientId;
  if (query.billId) paymentFilter.billId = query.billId;
  if (Object.keys(paymentFilter).length) where.payment = paymentFilter;

  if (query.search) {
    where.OR = [
      { receiptNumber: { contains: query.search, mode: 'insensitive' } },
      { payment: { bill: { billNumber: { contains: query.search, mode: 'insensitive' } } } },
    ];
  }

  const [receipts, total] = await Promise.all([
    prisma.receipt.findMany({
      where,
      skip,
      take,
      include: {
        payment: {
          include: {
            bill: { select: { id: true, billNumber: true, totalAmount: true } },
            patient: { select: { id: true, firstName: true, lastName: true, mrn: true } },
          },
        },
      },
      orderBy: { receiptDate: 'desc' },
    }),
    prisma.receipt.count({ where }),
  ]);

  return { receipts, total, page, limit };
}

export async function getReceiptById(tenantId: string, receiptId: string) {
  const receipt = await prisma.receipt.findFirst({
    where: { id: receiptId, tenantId },
    include: {
      payment: {
        include: {
          bill: {
            include: {
              patient: { select: { id: true, firstName: true, lastName: true, mrn: true, phone: true } },
              billItems: true,
            },
          },
        },
      },
      tenant: { select: { name: true, address: true, city: true, phone: true, email: true, licenseNumber: true } },
    },
  });
  if (!receipt) throw AppError.notFound('Receipt not found');
  // Item 086: a split payment prints as ONE receipt listing every line, which
  // ever line's receipt was opened.
  const groupId = (receipt.payment as { splitGroupId?: string | null }).splitGroupId;
  if (!groupId) return { ...receipt, splitLines: null };
  const lines = await prisma.payment.findMany({
    where: { tenantId, splitGroupId: groupId },
    select: {
      id: true,
      amount: true,
      paymentMethod: true,
      transactionId: true,
      status: true,
      createdAt: true,
      receipt: { select: { receiptNumber: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return {
    ...receipt,
    splitLines: lines
      .map((l) => ({
        paymentId: l.id,
        amount: toNumber(l.amount),
        paymentMethod: String(l.paymentMethod),
        referenceNumber: l.transactionId,
        status: String(l.status),
        receiptNumber: l.receipt?.receiptNumber ?? null,
      }))
      // Receipt numbers are issued in order within the one transaction.
      .sort((a, b) => String(a.receiptNumber ?? '').localeCompare(String(b.receiptNumber ?? ''), 'en', { numeric: true })),
  };
}

// --- Day-end snapshot ---

export async function getDayEndReport(tenantId: string, query: { date?: string }) {
  // `getISTDateStr()` returns the compact YYYYMMDD used for bill numbers, which
  // is not a parseable date literal — building the bounds by hand made the
  // no-argument call (a cron day-end job, a report, the mobile client) produce
  // an Invalid Date. istDayRange normalises both shapes.
  const dateStr = query.date ?? getISTDateStr();
  const { start, end } = istDayRange(dateStr);

  const payments = await prisma.payment.findMany({
    where: {
      tenantId,
      paymentDate: { gte: start, lte: end },
    },
    include: {
      bill: { select: { billNumber: true, patient: { select: { firstName: true, lastName: true } } } },
      // Who took (or handed back) the money — the counter runs on manual entry,
      // so the cashier is part of the record, not metadata.
      processor: { select: { id: true, firstName: true, lastName: true } },
      // The receipt document each row IS (gap item 361).
      receipt: { select: { receiptNumber: true } },
    },
    orderBy: { paymentDate: 'asc' },
  });

  const billsToday = await prisma.bill.findMany({
    where: { tenantId, ...NOT_ADVANCE_BUCKET, createdAt: { gte: start, lte: end } },
    select: { id: true, status: true, totalAmount: true, amountPaid: true, balanceDue: true },
  });

  const byStatusBills = { generated: 0, paid: 0, pending: 0, cancelled: 0 };
  let billed = 0;
  for (const b of billsToday) {
    billed += toNumber(b.totalAmount);
    byStatusBills.generated += 1;
    if (b.status === 'paid') byStatusBills.paid += 1;
    else if (b.status === 'cancelled') byStatusBills.cancelled += 1;
    else byStatusBills.pending += 1;
  }

  const byMethod: Record<string, number> = {};
  const refundsByMethod: Record<string, number> = {};
  const byType: Record<string, number> = { regular: 0, advance: 0, refund: 0, adjustment: 0 };
  const byCashier: Record<string, { name: string; collected: number; refunded: number }> = {};
  let collected = 0;
  let refunded = 0;
  let reversed = 0;
  for (const p of payments) {
    const amt = toNumber(p.amount);
    if (p.status === 'completed') {
      // Moving held money onto a bill is not a collection: the advance was
      // counted when it was received (gap item 361).
      if (isAdvanceApplication(p)) {
        byType.adjustment += amt;
        continue;
      }
      byType[p.paymentType] = (byType[p.paymentType] ?? 0) + amt;

      // A refund is cash going the other way. Counting it in `collected` — or in
      // `byMethod`, which is what a cashier tallies the drawer against — would
      // credit the counter with money it just handed back.
      const isRefund = p.paymentType === 'refund';
      if (isRefund) {
        refunded += amt;
        refundsByMethod[p.paymentMethod] = (refundsByMethod[p.paymentMethod] ?? 0) + amt;
      } else {
        collected += amt;
        byMethod[p.paymentMethod] = (byMethod[p.paymentMethod] ?? 0) + amt;
      }

      // Per-cashier tally. With payments marked by hand this is the unit a
      // shift actually reconciles on — whose drawer holds what.
      if (p.processedBy) {
        const who = byCashier[p.processedBy] ?? {
          name: p.processor
            ? fullName(p.processor)
            : 'Unknown',
          collected: 0,
          refunded: 0,
        };
        if (isRefund) who.refunded += amt;
        else who.collected += amt;
        byCashier[p.processedBy] = who;
      }
    } else if (p.status === 'reversed') {
      reversed += amt;
    }
  }

  return {
    date: dateStr,
    collected,
    refunded,
    // What the counter should actually be holding at close of day.
    netCollection: r2(collected - refunded),
    reversed,
    billed,
    byMethod,
    refundsByMethod,
    byType,
    byCashier: Object.entries(byCashier).map(([userId, v]) => ({ userId, ...v })),
    byStatusBills,
    payments: payments.map((p) => ({
      id: p.id,
      // The voucher number for an advance / refund, else the receipt — the
      // same document number the Collection report and A-10 register print.
      receiptNumber: collectionDocumentNumber({ paymentType: p.paymentType, voucherNumber: p.voucherNumber, receipt: p.receipt }),
      /** Held money set against a bill — listed, never counted as takings. */
      isAdjustment: isAdvanceApplication(p),
      billNumber: p.bill?.billNumber,
      patientName: p.bill?.patient
        ? fullName(p.bill.patient)
        : null,
      amount: toNumber(p.amount),
      method: p.paymentMethod,
      type: p.paymentType,
      status: p.status,
      paymentDate: p.paymentDate,
      transactionId: p.transactionId,
      cashier: p.processor
        ? fullName(p.processor)
        : null,
    })),
  };
}

/**
 * The printable OP / counter bill.
 *
 * Everything on it was already being rendered — but only inside the payment
 * receipt, which exists per PAYMENT. A bill nobody has paid yet had no
 * printable form, so a patient leaving with a pending or partly-paid bill could
 * not be handed a copy of what they owe. Read-only, so it can be produced at
 * any point in the bill's life and reprinted whenever a copy is asked for.
 *
 * Draft bills are refused: a draft is still being assembled at the counter and
 * handing one over would put a figure in the patient's hands that is about to
 * change.
 */
export async function getBillDocument(tenantId: string, billId: string) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    include: {
      patient: {
        select: { id: true, firstName: true, lastName: true, mrn: true, phone: true },
      },
      billItems: { orderBy: { createdAt: 'asc' } },
      payments: { orderBy: { paymentDate: 'asc' } },
    },
  });
  if (!bill) throw AppError.notFound('Bill not found');
  if (bill.status === 'draft') {
    throw AppError.badRequest('This bill is still a draft — finalize it before printing.');
  }
  return bill;
}

// --- Discount approval ---

/**
 * The tenant's discount policy, from the same migration-free `themeConfig` JSON
 * the registration fee and PDF templates use. A read failure must never block a
 * concession, so it degrades to the default — which is the gate switched OFF.
 */
export async function getDiscountApprovalSettings(
  tenantId: string,
): Promise<DiscountApprovalSettings> {
  try {
    const t = await prisma.tenant.findFirst({
      where: { id: tenantId },
      select: { themeConfig: true },
    });
    const cfg =
      t?.themeConfig && typeof t.themeConfig === 'object'
        ? (t.themeConfig as Record<string, unknown>)
        : {};
    return mergeDiscountApproval(DEFAULT_DISCOUNT_APPROVAL, cfg.discountApproval);
  } catch {
    return DEFAULT_DISCOUNT_APPROVAL;
  }
}

export async function updateDiscountApprovalSettings(
  tenantId: string,
  userId: string,
  patch: unknown,
): Promise<DiscountApprovalSettings> {
  const t = await prisma.tenant.findFirst({
    where: { id: tenantId },
    select: { themeConfig: true },
  });
  if (!t) throw AppError.notFound('Hospital not found');
  const cfg =
    t.themeConfig && typeof t.themeConfig === 'object'
      ? (t.themeConfig as Record<string, unknown>)
      : {};

  const before = mergeDiscountApproval(DEFAULT_DISCOUNT_APPROVAL, cfg.discountApproval);
  const merged = mergeDiscountApproval(before, patch);

  await prisma.tenant.update({
    where: { id: tenantId },
    // Write only our own key back and preserve the rest — the letterhead, the
    // PDF templates and the registration fee all live in this same column.
    data: { themeConfig: { ...cfg, discountApproval: merged } as object },
  });

  void writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'discount_policy',
    entityId: tenantId,
    description: merged.enabled
      ? `Discount approval ON — above ₹${merged.maxAmountWithoutApproval || '∞'} or ${merged.maxPercentWithoutApproval || '∞'}% needs approval`
      : 'Discount approval OFF — concessions apply immediately',
    oldValues: before,
    newValues: merged,
  });

  return merged;
}

/** Concessions typed at the counter that nobody has decided on yet. */
export async function getPendingDiscounts(tenantId: string) {
  const rows = await prisma.discount.findMany({
    where: { tenantId, status: 'pending' },
    include: {
      bill: {
        select: {
          id: true,
          billNumber: true,
          totalAmount: true,
          subtotal: true,
          status: true,
          patient: { select: { id: true, firstName: true, lastName: true, mrn: true } },
        },
      },
      requester: { select: { id: true, firstName: true, lastName: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  return rows.map((d) => ({
    id: d.id,
    billId: d.billId,
    billNumber: d.bill?.billNumber ?? null,
    patientName: d.bill?.patient
      ? `${d.bill.patient.firstName} ${d.bill.patient.lastName ?? ''}`.trim()
      : null,
    patientMrn: d.bill?.patient?.mrn ?? null,
    // What the bill comes to WITHOUT this concession — the figure the approver
    // is being asked to reduce.
    billTotal: toNumber(d.bill?.totalAmount),
    discountType: String(d.discountType),
    amount: toNumber(d.value),
    percentOfBill: toNumber(d.bill?.subtotal)
      ? r2((toNumber(d.value) / toNumber(d.bill!.subtotal)) * 100)
      : 0,
    reason: d.reason,
    requestedBy: d.requester
      ? fullName(d.requester)
      : null,
    requestedAt: d.createdAt,
  }));
}

export async function decideDiscount(
  tenantId: string,
  userId: string,
  discountId: string,
  decision: { approve: boolean; reason?: string },
) {
  const discount = await prisma.discount.findFirst({
    where: { id: discountId, tenantId },
    include: { bill: { select: { id: true, billNumber: true } } },
  });
  if (!discount) throw AppError.notFound('Discount not found');
  if (discount.status !== 'pending') {
    throw AppError.badRequest(`This concession has already been ${discount.status}.`);
  }

  // Nobody signs off their own concession — that is the entire point of a gate.
  if (discount.requestedBy && discount.requestedBy === userId) {
    throw AppError.badRequest(
      'A concession cannot be approved by the person who requested it.',
    );
  }

  const updated = await prisma.discount.update({
    where: { id: discountId },
    data: decision.approve
      ? { status: 'approved', approvedBy: userId, decidedAt: new Date() }
      : {
          status: 'rejected',
          approvedBy: userId,
          decidedAt: new Date(),
          rejectionReason: decision.reason ?? null,
        },
  });

  // Only now does the money move — an approved concession starts counting, a
  // rejected one never does. And only now can it owe a credit note.
  await recalculateBillTotals(discount.billId);
  await creditPostSupplyConcession(tenantId, discount.billId, {
    issuedBy: userId,
    note: discount.reason,
  });

  logger.info(
    { tenantId, discountId, by: userId, approved: decision.approve },
    'Discount decided',
  );
  void writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'bill',
    entityId: discount.billId,
    description:
      `Concession of ₹${toNumber(discount.value)} on bill ${discount.bill?.billNumber ?? discount.billId} ` +
      (decision.approve ? 'approved' : 'rejected'),
    reason: decision.reason,
    oldValues: { status: 'pending' },
    newValues: { status: decision.approve ? 'approved' : 'rejected', decidedBy: userId },
  });

  return updated;
}

// --- Cash drawer close ---

/**
 * What one cashier's drawer should hold at the end of a business day.
 *
 * ONLY cash. Card, UPI and bank transfers settle to the bank and never sit in a
 * till, so counting them here would guarantee a variance on every close.
 *
 * Expected = opening float + cash taken in − cash handed back. Both halves come
 * from the payment ledger, which now records who processed each one, so this is
 * derived per person rather than guessed for the counter as a whole.
 */
export async function getDrawerStatus(
  tenantId: string,
  cashierId: string,
  query: { date?: string; openingFloat?: number } = {},
) {
  const dateStr = query.date ?? getISTDateStr();
  const { start, end } = istDayRange(dateStr);

  const existing = await prisma.cashDrawerClosure.findFirst({
    where: { tenantId, cashierId, businessDate: istDayStart(dateStr) },
    include: {
      cashier: { select: { id: true, firstName: true, lastName: true } },
      closer: { select: { id: true, firstName: true, lastName: true } },
    },
  });

  const payments = await prisma.payment.findMany({
    where: {
      tenantId,
      processedBy: cashierId,
      status: 'completed',
      paymentMethod: 'cash',
      paymentDate: { gte: start, lte: end },
    },
    select: { amount: true, paymentType: true },
  });

  let cashIn = 0;
  let cashOut = 0;
  for (const p of payments) {
    const amt = toNumber(p.amount);
    if (p.paymentType === 'refund') cashOut += amt;
    else cashIn += amt;
  }

  // A drawer already closed keeps the float it was closed with, so reopening
  // the screen shows the same figures it was reconciled against.
  const openingFloat = existing
    ? toNumber(existing.openingFloat)
    : (query.openingFloat ?? 0);
  const expectedCash = r2(openingFloat + cashIn - cashOut);

  return {
    date: dateStr,
    cashierId,
    openingFloat,
    cashIn: r2(cashIn),
    cashOut: r2(cashOut),
    expectedCash,
    transactionCount: payments.length,
    closure: existing
      ? {
          id: existing.id,
          openingFloat: toNumber(existing.openingFloat),
          expectedCash: toNumber(existing.expectedCash),
          countedCash: toNumber(existing.countedCash),
          variance: toNumber(existing.variance),
          denominations: existing.denominations as Record<string, number> | null,
          notes: existing.notes,
          closedAt: existing.closedAt,
          closedBy: existing.closer
            ? fullName(existing.closer)
            : null,
        }
      : null,
  };
}

export async function closeDrawer(
  tenantId: string,
  userId: string,
  data: {
    date?: string;
    cashierId?: string;
    openingFloat?: number;
    countedCash: number;
    denominations?: Record<string, number>;
    notes?: string;
  },
) {
  // A cashier closes their own drawer by default; a supervisor may close
  // someone else's (e.g. a nurse who has gone home mid-reconciliation).
  const cashierId = data.cashierId ?? userId;
  const dateStr = data.date ?? getISTDateStr();
  const businessDate = istDayStart(dateStr);

  const already = await prisma.cashDrawerClosure.findFirst({
    where: { tenantId, cashierId, businessDate },
  });
  if (already) {
    throw AppError.badRequest(
      'This drawer has already been closed for the day. Reopen it to recount.',
    );
  }

  const status = await getDrawerStatus(tenantId, cashierId, {
    date: dateStr,
    openingFloat: data.openingFloat,
  });

  // Recomputed here rather than trusted from the client — the whole point of
  // the exercise is that the system says what it expected, independently.
  const expectedCash = status.expectedCash;
  const countedCash = r2(data.countedCash);
  const variance = r2(countedCash - expectedCash);

  const closure = await prisma.cashDrawerClosure.create({
    data: {
      tenantId,
      businessDate,
      cashierId,
      openingFloat: status.openingFloat,
      expectedCash,
      countedCash,
      variance,
      denominations: (data.denominations ?? undefined) as any,
      notes: data.notes?.trim() || null,
      closedBy: userId,
    },
  });

  logger.info(
    { tenantId, cashierId, date: dateStr, expectedCash, countedCash, variance },
    'Cash drawer closed',
  );
  void writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'cash_drawer_closure',
    entityId: closure.id,
    description:
      `Drawer closed for ${dateStr} — expected ₹${expectedCash}, counted ₹${countedCash}` +
      (variance === 0
        ? ' (balanced)'
        : ` (${variance > 0 ? 'over' : 'short'} by ₹${Math.abs(variance)})`),
    reason: data.notes,
    newValues: {
      businessDate: dateStr,
      cashierId,
      openingFloat: status.openingFloat,
      expectedCash,
      countedCash,
      variance,
    },
  });

  return closure;
}

/** Every drawer closed on a day — the supervisor's view of the counter. */
export async function listDrawerClosures(tenantId: string, query: { date?: string } = {}) {
  const dateStr = query.date ?? getISTDateStr();
  const closures = await prisma.cashDrawerClosure.findMany({
    where: { tenantId, businessDate: istDayStart(dateStr) },
    include: {
      cashier: { select: { id: true, firstName: true, lastName: true } },
      closer: { select: { id: true, firstName: true, lastName: true } },
    },
    orderBy: { closedAt: 'asc' },
  });

  return {
    date: dateStr,
    closures: closures.map((c) => ({
      id: c.id,
      cashierId: c.cashierId,
      cashierName: c.cashier ? fullName(c.cashier) : '—',
      openingFloat: toNumber(c.openingFloat),
      expectedCash: toNumber(c.expectedCash),
      countedCash: toNumber(c.countedCash),
      variance: toNumber(c.variance),
      notes: c.notes,
      closedAt: c.closedAt,
      closedBy: c.closer ? fullName(c.closer) : '—',
    })),
    totals: {
      expectedCash: r2(closures.reduce((s, c) => s + toNumber(c.expectedCash), 0)),
      countedCash: r2(closures.reduce((s, c) => s + toNumber(c.countedCash), 0)),
      variance: r2(closures.reduce((s, c) => s + toNumber(c.variance), 0)),
    },
  };
}

/**
 * Undo a close so the cashier can recount. Deliberately gated at
 * `billing:approve` rather than letting anyone quietly redo their own variance.
 */
export async function reopenDrawer(tenantId: string, userId: string, closureId: string) {
  const closure = await prisma.cashDrawerClosure.findFirst({
    where: { id: closureId, tenantId },
  });
  if (!closure) throw AppError.notFound('Drawer closure not found');

  await prisma.cashDrawerClosure.delete({ where: { id: closureId } });

  logger.info({ tenantId, closureId, by: userId }, 'Cash drawer reopened');
  void writeAudit({
    tenantId,
    userId,
    action: 'delete',
    entityType: 'cash_drawer_closure',
    entityId: closureId,
    description: `Drawer closure reopened for recount — was counted ₹${toNumber(closure.countedCash)} against ₹${toNumber(closure.expectedCash)} expected`,
    oldValues: {
      expectedCash: toNumber(closure.expectedCash),
      countedCash: toNumber(closure.countedCash),
      variance: toNumber(closure.variance),
    },
  });

  return { reopened: true, closureId };
}

// --- Patient Bills ---

export async function getPatientBills(tenantId: string, patientId: string) {
  const patient = await prisma.patient.findFirst({
    where: { id: patientId, tenantId },
  });

  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  const bills = await prisma.bill.findMany({
    where: { tenantId, patientId },
    include: {
      billItems: {
        select: { id: true, description: true, totalAmount: true },
      },
      payments: {
        select: { id: true, amount: true, paymentMethod: true, status: true, paymentDate: true },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  return bills;
}
