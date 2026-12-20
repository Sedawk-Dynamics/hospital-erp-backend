import { z } from 'zod';
import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { requirePermission, requireRoles } from '../../middleware/authorize';
import { validate } from '../../middleware/validate';
import { sendResponse } from '../../shared/apiResponse';
import { OT_BILLING_ROLES } from '../compliance/ot-rules';
import { GST_REGISTRATION_ROLES } from '../hospital-settings/hospital-settings.routes';
import { setBillBuyer, setBillSupplyType } from './billing.buyer.service';
import { approveRadiologyDiagnostic } from './billing.service';
import { applyServiceGstImport, previewServiceGstImport, serviceGstTemplate } from './service-gst-import.service';
import {
  createServiceTariffSchema,
  updateServiceTariffSchema,
  getTariffsQuerySchema,
  createBillSchema,
  addBillItemSchema,
  addIpChargeSchema,
  admissionLedgerParamSchema,
  admissionActionParamSchema,
  consolidateAdmissionSchema,
  transferToTpaSchema,
  recordTpaSettlementSchema,
  setBillItemReimbursableSchema,
  removeIpChargeSchema,
  recordDoctorVisitSchema,
  removeBillItemSchema,
  updateBillItemSchema,
  createPaymentSchema,
  createRefundSchema,
  applyDiscountSchema,
  getBillsQuerySchema,
  getPaymentsQuerySchema,
  billIdParamSchema,
  refundIdParamSchema,
  patientIdParamSchema,
  getChargesQuerySchema,
  getPendingOrdersQuerySchema,
  updateDiscountPolicySchema,
  decideDiscountSchema,
  drawerStatusQuerySchema,
  closeDrawerSchema,
  drawerClosuresQuerySchema,
  drawerClosureIdParamSchema,
  pullChargesSchema,
  billOtRequestSchema,
  setBillDiscountSchema,
  splitPaymentSchema,
  advancePaymentSchema,
  adjustAdvanceSchema,
  reversePaymentSchema,
  cancelBillSchema,
  rejectRefundSchema,
  getRefundsSchema,
  getReceiptsSchema,
  receiptIdParamSchema,
  dayEndQuerySchema,
  advancePatientParamSchema,
  creditSettlementBillsParamSchema,
  receivableLinesQuerySchema,
} from './billing.validation';
import * as controller from './billing.controller';
import { guardTariffGstFields } from './tariff-gst-guard';

export const billingRoutes = Router();

// --- Charges (auto-pull from clinical sources) ---

billingRoutes.get(
  '/charges',
  authenticate,
  requirePermission('billing', 'read'),
  validate(getChargesQuerySchema),
  controller.getCharges,
);

// --- Discount approval ---
// Reading the policy is open to anyone who can see a bill (the counter needs to
// know the limit before typing a concession). Changing it, and deciding on a
// parked concession, take 'billing:approve' — the same permission that already
// gates finalize, cancel, reversal and refund approval.
billingRoutes.get(
  '/discount-policy',
  authenticate,
  requirePermission('billing', 'read'),
  controller.getDiscountPolicy,
);
billingRoutes.put(
  '/discount-policy',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(updateDiscountPolicySchema),
  controller.updateDiscountPolicy,
);
billingRoutes.get(
  '/discounts/pending',
  authenticate,
  requirePermission('billing', 'read'),
  controller.getPendingDiscounts,
);
billingRoutes.patch(
  '/discounts/:id/approve',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(decideDiscountSchema),
  controller.approveDiscount,
);
billingRoutes.patch(
  '/discounts/:id/reject',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(decideDiscountSchema),
  controller.rejectDiscount,
);

// --- Cash drawer close ---
// The counter marks payments by hand, so the drawer is where the system meets
// physical reality. A cashier reads their own expected figure and closes their
// own drawer at 'payments:create'; only 'billing:approve' can reopen a closure
// for a recount, so nobody quietly redoes their own variance.
billingRoutes.get(
  '/drawer/status',
  authenticate,
  requirePermission('payments', 'read'),
  validate(drawerStatusQuerySchema),
  controller.getDrawerStatus,
);
billingRoutes.post(
  '/drawer/close',
  authenticate,
  requirePermission('payments', 'create'),
  validate(closeDrawerSchema),
  controller.closeDrawer,
);
billingRoutes.get(
  '/drawer/closures',
  authenticate,
  requirePermission('billing', 'read'),
  validate(drawerClosuresQuerySchema),
  controller.listDrawerClosures,
);
billingRoutes.delete(
  '/drawer/closures/:id',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(drawerClosureIdParamSchema),
  controller.reopenDrawer,
);

// The counter's "what still needs a bill" worklist — unbilled lab, imaging and
// OT across every patient, deduped against existing bill items.
billingRoutes.get(
  '/pending-orders',
  authenticate,
  requirePermission('billing', 'read'),
  validate(getPendingOrdersQuerySchema),
  controller.getPendingOrders,
);

// Push an OT surgery's charge onto a hospital bill (+ optional payment).
billingRoutes.post(
  '/ot/:otRequestId/bill',
  authenticate,
  requireRoles(...OT_BILLING_ROLES),
  requirePermission('billing', 'create'),
  validate(billOtRequestSchema),
  controller.billOtRequest,
);

// --- Service Tariffs ---

// G-3: the GST settings right (admin — the same gate as /hospital-settings/
// gst-profile) also lets a user classify and approve services; anyone else
// needs the billing permission. The classification page was read-only for the
// people whose job it is.
const gstSettingsOr = (module: string, action: string) => {
  const fallback = requirePermission(module, action);
  return (req: any, res: any, next: any) =>
    (req.user?.roles ?? []).some((r: string) => r === 'admin' || r === 'hospital_manager' || r === 'super_admin')
      ? next()
      : fallback(req, res, next);
};

billingRoutes.post(
  '/tariffs',
  authenticate,
  gstSettingsOr('billing', 'create'),
  guardTariffGstFields,
  validate(createServiceTariffSchema),
  controller.createServiceTariff,
);

billingRoutes.get(
  '/tariffs',
  authenticate,
  validate(getTariffsQuerySchema),
  controller.getServiceTariffs,
);

billingRoutes.put(
  '/tariffs/:id',
  authenticate,
  gstSettingsOr('billing', 'update'),
  guardTariffGstFields,
  validate(updateServiceTariffSchema),
  controller.updateServiceTariff,
);

/**
 * The auditor's sign-off on a tariff's GST classification.
 *
 * The report is explicit that the item-to-code mapping is the hospital's CA or
 * auditor's call, not the development team's and not a billing clerk's. #358:
 * approved by the finance / GST admin, so the same roles as the hospital's GST
 * registration — `billing:approve` also covers the front desk and insurance.
 */
billingRoutes.patch(
  '/tariffs/:id/gst-approval',
  authenticate,
  requireRoles(...GST_REGISTRATION_ROLES),
  validate(
    z.object({
      params: z.object({ id: z.string().uuid('Invalid tariff ID') }),
      body: z.object({ approved: z.boolean() }),
    }),
  ),
  controller.setServiceTariffGstApproval,
);

/** #358: approve the selected radiology studies as diagnostic, exempt at 0%. */
billingRoutes.post(
  '/tariffs/radiology/approve-diagnostic',
  authenticate,
  requireRoles(...GST_REGISTRATION_ROLES),
  validate(z.object({ body: z.object({ ids: z.array(z.string().uuid()).min(1).max(500) }) })),
  async (req: any, res: any, next: any) => {
    try {
      const data = await approveRadiologyDiagnostic(req.user.tenantId, req.user.userId, req.body.ids);
      sendResponse({
        res,
        message: `${data.approved.length} approved as diagnostic 0%${data.skipped.length ? `, ${data.skipped.length} not approved` : ''}`,
        data,
      });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * #264: the hospital's services list — SAC, treatment and GST % in bulk.
 * Preview never writes; apply re-checks every row it is sent.
 */
const gstImportBody = z.object({
  body: z.object({
    rows: z
      .array(
        z.object({
          rowNumber: z.number().int().positive(),
          serviceCode: z.string().max(60).optional().nullable(),
          serviceName: z.string().max(320).optional().nullable(),
          sacCode: z.string().max(30).optional().nullable(),
          treatment: z.string().max(40).optional().nullable(),
          gstPercent: z.union([z.string().max(20), z.number()]).optional().nullable(),
        }),
      )
      .min(1, 'The file has no rows')
      .max(2000, 'A file can have at most 2,000 rows'),
  }),
});
billingRoutes.get('/tariffs/gst-import/template', authenticate, requireRoles(...GST_REGISTRATION_ROLES), async (req: any, res: any, next: any) => {
  try {
    sendResponse({ res, message: 'Services list template', data: await serviceGstTemplate(req.user.tenantId) });
  } catch (err) {
    next(err);
  }
});
billingRoutes.post(
  '/tariffs/gst-import/preview',
  authenticate,
  requireRoles(...GST_REGISTRATION_ROLES),
  validate(gstImportBody),
  async (req: any, res: any, next: any) => {
    try {
      sendResponse({ res, message: 'Services list checked', data: await previewServiceGstImport(req.user.tenantId, req.body.rows) });
    } catch (err) {
      next(err);
    }
  },
);
billingRoutes.post(
  '/tariffs/gst-import/apply',
  authenticate,
  requireRoles(...GST_REGISTRATION_ROLES),
  validate(gstImportBody),
  async (req: any, res: any, next: any) => {
    try {
      const data = await applyServiceGstImport(req.user.tenantId, req.user.userId, req.body.rows);
      sendResponse({
        res,
        message: `${data.applied} service(s) updated${data.failed ? `, ${data.failed} not applied` : ''}. They still need approving.`,
        data,
      });
    } catch (err) {
      next(err);
    }
  },
);

billingRoutes.delete(
  '/tariffs/:id',
  authenticate,
  requirePermission('billing', 'delete'),
  controller.deleteServiceTariff,
);

// --- Collection Summary ---

billingRoutes.get(
  '/collection-summary',
  authenticate,
  requirePermission('billing', 'read'),
  controller.getCollectionSummary,
);

// --- Day-End Report (Week 12) ---

billingRoutes.get(
  '/day-end',
  authenticate,
  requirePermission('billing', 'read'),
  validate(dayEndQuerySchema),
  controller.getDayEndReport,
);

// --- Receipts (Week 12) ---

billingRoutes.get(
  '/receipts',
  authenticate,
  requirePermission('billing', 'read'),
  validate(getReceiptsSchema),
  controller.listReceipts,
);

billingRoutes.get(
  '/receipts/:id/pdf',
  authenticate,
  requirePermission('billing', 'read'),
  validate(receiptIdParamSchema),
  controller.getReceiptPdf,
);

// --- Advance payment (Week 12) ---

billingRoutes.post(
  '/payments/advance',
  authenticate,
  requirePermission('payments', 'create'),
  validate(advancePaymentSchema),
  controller.createAdvancePayment,
);

billingRoutes.post(
  '/payments/advance/adjust',
  authenticate,
  requirePermission('payments', 'create'),
  validate(adjustAdvanceSchema),
  controller.adjustAdvance,
);

billingRoutes.get(
  '/payments/advance/:patientId',
  authenticate,
  requirePermission('payments', 'read'),
  validate(advancePatientParamSchema),
  controller.getPatientAdvanceBalance,
);

// --- Split payment (Week 12) ---

billingRoutes.post(
  '/payments/split',
  authenticate,
  requirePermission('payments', 'create'),
  validate(splitPaymentSchema),
  controller.createSplitPayment,
);

// --- Payment reversal (Week 12) ---

billingRoutes.post(
  '/reversals',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(reversePaymentSchema),
  controller.reversePayment,
);

// --- Refunds list + reject (Week 12) ---

billingRoutes.get(
  '/refunds',
  authenticate,
  requirePermission('billing', 'read'),
  validate(getRefundsSchema),
  controller.getRefunds,
);

billingRoutes.patch(
  '/refunds/:id/reject',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(rejectRefundSchema),
  controller.rejectRefund,
);

// --- Credit Settlements ---

billingRoutes.get(
  '/credit-settlements',
  authenticate,
  requirePermission('billing', 'read'),
  controller.getCreditSettlements,
);

// Gap 287: Receivables headline drill-down — the bills behind one figure.
billingRoutes.get(
  '/credit-settlements/lines',
  authenticate,
  requirePermission('billing', 'read'),
  validate(receivableLinesQuerySchema),
  controller.getReceivableLines,
);

billingRoutes.get(
  '/credit-settlements/:id/bills',
  authenticate,
  requirePermission('billing', 'read'),
  validate(creditSettlementBillsParamSchema),
  controller.getCreditSettlementBills,
);

billingRoutes.post(
  '/credit-settlements/:id/settle',
  authenticate,
  requirePermission('billing', 'create'),
  controller.settleCredit,
);

// --- Patient Bills (must be before /:id) ---

billingRoutes.get(
  '/patient/:patientId',
  authenticate,
  validate(patientIdParamSchema),
  controller.getPatientBills,
);

// --- Payments ---

billingRoutes.post(
  '/payments',
  authenticate,
  requirePermission('payments', 'create'),
  validate(createPaymentSchema),
  controller.createPayment,
);

billingRoutes.get(
  '/payments',
  authenticate,
  requirePermission('payments', 'read'),
  validate(getPaymentsQuerySchema),
  controller.getPayments,
);

// --- Refunds ---

billingRoutes.post(
  '/refunds',
  authenticate,
  requirePermission('billing', 'update'),
  validate(createRefundSchema),
  controller.createRefund,
);

billingRoutes.patch(
  '/refunds/:id/approve',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(refundIdParamSchema),
  controller.approveRefund,
);

// --- Bills ---

billingRoutes.post(
  '/',
  authenticate,
  requirePermission('billing', 'create'),
  validate(createBillSchema),
  controller.createBill,
);

billingRoutes.get(
  '/',
  authenticate,
  requirePermission('billing', 'read'),
  validate(getBillsQuerySchema),
  controller.getBills,
);

// IP billing worklist — one row per admission, listed from admission (literal
// path: must sit before GET /:id so it isn't captured as an id).
billingRoutes.get(
  '/ip-admissions',
  authenticate,
  requirePermission('billing', 'read'),
  controller.getIpAdmissionsForBilling,
);

billingRoutes.get(
  '/:id',
  authenticate,
  validate(billIdParamSchema),
  controller.getBillById,
);

// The patient's own copy of an OP / counter bill. Read-only, and available
// whether or not it has been paid — the receipt only exists once money has
// changed hands, which left an unpaid bill with nothing to hand over.
billingRoutes.get(
  '/:id/document',
  authenticate,
  requirePermission('billing', 'read'),
  validate(billIdParamSchema),
  controller.getBillDocument,
);
billingRoutes.get(
  '/:id/document/pdf',
  authenticate,
  requirePermission('billing', 'read'),
  validate(billIdParamSchema),
  controller.getBillDocumentPdf,
);

billingRoutes.post(
  '/:id/items',
  authenticate,
  requirePermission('billing', 'create'),
  validate(addBillItemSchema),
  controller.addBillItem,
);

billingRoutes.post(
  '/:id/pull-charges',
  authenticate,
  requirePermission('billing', 'create'),
  validate(pullChargesSchema),
  controller.pullCharges,
);

billingRoutes.patch(
  '/:id/discount',
  authenticate,
  requirePermission('billing', 'update'),
  validate(setBillDiscountSchema),
  controller.setBillDiscount,
);

billingRoutes.patch(
  '/:id/items/:itemId',
  authenticate,
  requirePermission('billing', 'update'),
  validate(updateBillItemSchema),
  controller.updateBillItem,
);

billingRoutes.delete(
  '/:id/items/:itemId',
  authenticate,
  requirePermission('billing', 'update'),
  validate(removeBillItemSchema),
  controller.removeBillItem,
);

// Re-decide a draft's tax. A write, so it is gated like one — and it can only
// ever touch a draft, which has been issued to nobody.
billingRoutes.post(
  '/:id/refresh-tax',
  authenticate,
  requirePermission('billing', 'update'),
  validate(billIdParamSchema),
  controller.refreshDraftTax,
);

// G-4: the B2B buyer (GSTIN, legal name, address) — only before the bill is issued.
billingRoutes.patch(
  '/:id/buyer',
  authenticate,
  requirePermission('billing', 'update'),
  validate(
    z.object({
      params: z.object({ id: z.string().uuid('Invalid bill ID') }),
      body: z.object({
        gstin: z.string().trim().max(15, 'A GSTIN is 15 characters').optional().nullable(),
        legalName: z.string().trim().max(200).optional().nullable(),
        address: z.string().trim().max(500).optional().nullable(),
      }),
    }),
  ),
  async (req: any, res: any, next: any) => {
    try {
      const data = await setBillBuyer(req.user.tenantId, req.user.userId, req.params.id, req.body ?? {});
      sendResponse({ res, message: data.recipientGstin ? 'Buyer GSTIN saved — B2B invoice' : 'Buyer cleared', data });
    } catch (err) {
      next(err);
    }
  },
);

// #265: where a DRAFT bill is supplied. Billing / admin only, and audited: the
// default (performed at the hospital) is right for everything a hospital does.
billingRoutes.patch(
  '/:id/supply-type',
  authenticate,
  requireRoles(...GST_REGISTRATION_ROLES),
  validate(
    z.object({
      params: z.object({ id: z.string().uuid('Invalid bill ID') }),
      body: z.object({
        supplyType: z.enum(['performed_at_hospital', 'goods_shipped', 'off_site_service']),
        destinationStateCode: z.string().trim().max(2).optional().nullable(),
        reason: z.string().trim().max(255).optional().nullable(),
      }),
    }),
  ),
  async (req: any, res: any, next: any) => {
    try {
      const data = await setBillSupplyType(req.user.tenantId, req.user.userId, req.params.id, req.body);
      sendResponse({ res, message: 'Place of supply saved', data });
    } catch (err) {
      next(err);
    }
  },
);

billingRoutes.patch(
  '/:id/finalize',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(billIdParamSchema),
  controller.finalizeBill,
);

// Undo an accidental finalize while nothing has been collected yet, so the
// counter can add the missing items to the same bill. Allowed at billing:update
// (not approve) so a cashier can recover their own mistake — the service still
// guards it (only an unpaid, claim-free 'pending' bill can be reopened).
billingRoutes.patch(
  '/:id/reopen',
  authenticate,
  requirePermission('billing', 'update'),
  validate(billIdParamSchema),
  controller.reopenBill,
);

// G5 (2.1): assemble an admission's discharge bill (pull outstanding charges +
// finalize; optional advance application).
billingRoutes.post(
  '/admissions/:admissionId/assemble-final',
  authenticate,
  requirePermission('billing', 'create'),
  controller.assembleDischargeBill,
);

// IP running ledger — read the live itemized ledger; a clinician (doctor/nurse)
// or billing staff posts a charge onto it. Authenticated care-team access (the
// ledger is clinical + financial data the whole IP team needs to see/record).
billingRoutes.get(
  '/admissions/:admissionId/ledger',
  authenticate,
  validate(admissionLedgerParamSchema),
  controller.getAdmissionLedger,
);
billingRoutes.post(
  '/admissions/:admissionId/charges',
  authenticate,
  validate(addIpChargeSchema),
  controller.addIpCharge,
);
// Remove a manually-posted ledger charge (care team / billing only — service-gated).
billingRoutes.delete(
  '/admissions/:admissionId/charges/:itemId',
  authenticate,
  validate(removeIpChargeSchema),
  controller.removeIpCharge,
);
// A doctor records a visit / review round (logs it + posts the visit fee).
billingRoutes.post(
  '/admissions/:admissionId/doctor-visit',
  authenticate,
  validate(recordDoctorVisitSchema),
  controller.recordDoctorVisit,
);
// Printable bill for the stay (IP / Emergency / Day Care). Read-only, so it can
// be produced at any time — interim while the patient is admitted, final once
// discharged — and reprinted whenever a copy is asked for. Same care-team access
// as the ledger it is built from; printing never posts or finalises anything.
billingRoutes.get(
  '/admissions/:admissionId/bill-document',
  authenticate,
  validate(admissionLedgerParamSchema),
  controller.getAdmissionBillDocument,
);
billingRoutes.get(
  '/admissions/:admissionId/bill-document/pdf',
  authenticate,
  validate(admissionLedgerParamSchema),
  controller.getAdmissionBillPdf,
);

// The full admission timeline (admit → discharge) — same care-team access as the ledger.
billingRoutes.get(
  '/admissions/:admissionId/activity',
  authenticate,
  validate(admissionLedgerParamSchema),
  controller.getAdmissionActivity,
);
// Billing-counter: consolidate the admission's charges onto its single IP bill
// (+ finalize) and, for insurance patients, transfer that bill to the TPA.
billingRoutes.post(
  '/admissions/:admissionId/consolidate',
  authenticate,
  requirePermission('billing', 'update'),
  validate(consolidateAdmissionSchema),
  controller.consolidateAdmissionBill,
);
// The stay's one advance balance — deposit + Collect Advance (gap item 335).
billingRoutes.get(
  '/admissions/:admissionId/advance-balance',
  authenticate,
  requirePermission('billing', 'read'),
  validate(admissionActionParamSchema),
  controller.getAdmissionAdvanceBalance,
);
// Billing-counter correction: a cash/package admission can be moved into the
// cashless TPA workflow without finalising its still-running bill.
billingRoutes.post(
  '/admissions/:admissionId/change-to-tpa',
  authenticate,
  requirePermission('billing', 'update'),
  validate(transferToTpaSchema),
  controller.changeAdmissionBillingToTpa,
);
billingRoutes.post(
  '/admissions/:admissionId/transfer-to-tpa',
  authenticate,
  requirePermission('billing', 'update'),
  validate(transferToTpaSchema),
  controller.transferAdmissionToTpa,
);
// Record a TPA payment (approve-if-needed + settle) against the admission's claim.
billingRoutes.post(
  '/admissions/:admissionId/tpa-settlement',
  authenticate,
  requirePermission('billing', 'update'),
  validate(recordTpaSettlementSchema),
  controller.recordTpaSettlement,
);
// Deposit at the billing counter: cut it from the running IP bill, or return the
// unused part to the patient (e.g. insurance covered the charges in full).
billingRoutes.post(
  '/admissions/:admissionId/apply-deposit',
  authenticate,
  requirePermission('billing', 'update'),
  validate(admissionActionParamSchema),
  controller.applyDepositToBill,
);
billingRoutes.post(
  '/admissions/:admissionId/refund-deposit',
  authenticate,
  requirePermission('billing', 'update'),
  validate(admissionActionParamSchema),
  controller.refundDeposit,
);
// Line-level insurance split — mark a bill line insurance-eligible / patient-only.
billingRoutes.patch(
  '/bill-items/:itemId/reimbursable',
  authenticate,
  requirePermission('billing', 'update'),
  validate(setBillItemReimbursableSchema),
  controller.setBillItemReimbursable,
);

billingRoutes.patch(
  '/:id/cancel',
  authenticate,
  requirePermission('billing', 'approve'),
  validate(cancelBillSchema),
  controller.cancelBill,
);

billingRoutes.post(
  '/:id/discounts',
  authenticate,
  requirePermission('billing', 'update'),
  validate(applyDiscountSchema),
  controller.applyDiscount,
);
