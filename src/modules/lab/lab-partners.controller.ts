import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../../shared/types';
import { sendResponse } from '../../shared/apiResponse';
import * as partners from './lab-partners.service';
import * as cards from './lab-report-cards.service';

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<void>;
const wrap = (fn: Handler) => async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (err) {
    next(err);
  }
};
const ok = (res: Response, data: unknown, message = 'OK', statusCode = 200) =>
  sendResponse({ res, statusCode, message, data });
const sendCsv = (res: Response, file: { filename: string; csv: string }) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(file.csv);
};
const param = (req: AuthenticatedRequest, name: string) => String((req.params as Record<string, unknown>)[name] ?? '');
const ctx = (req: AuthenticatedRequest) => ({ tenantId: req.user!.tenantId, userId: req.user!.userId });

// ---------------- Report cards ----------------

export const getTestVolumeReport = wrap(async (req, res) => {
  ok(res, await cards.getTestVolumeReport(ctx(req).tenantId, req.query as cards.ReportRange));
});
export const getTatReport = wrap(async (req, res) => {
  ok(res, await cards.getTatReport(ctx(req).tenantId, req.query as cards.ReportRange));
});
export const getRevenueReport = wrap(async (req, res) => {
  ok(res, await cards.getRevenueReport(ctx(req).tenantId, req.query as cards.ReportRange));
});
export const exportRevenueReport = wrap(async (req, res) => {
  sendCsv(res, await cards.exportReportCsv(ctx(req).tenantId, 'revenue', req.query as cards.ReportRange));
});
export const exportReport = wrap(async (req, res) => {
  sendCsv(res, await cards.exportReportCsv(ctx(req).tenantId, req.params.kind as cards.ReportKind, req.query as cards.ReportRange));
});

// ---------------- Partner labs ----------------

export const listPartnerLabs = wrap(async (req, res) => {
  const q = req.query as { includeInactive?: boolean; search?: string };
  ok(res, await partners.listPartnerLabs(ctx(req).tenantId, q));
});
export const createPartnerLab = wrap(async (req, res) => {
  const { tenantId, userId } = ctx(req);
  ok(res, await partners.createPartnerLab(tenantId, userId, req.body), 'Partner lab added', 201);
});
export const updatePartnerLab = wrap(async (req, res) => {
  const { tenantId, userId } = ctx(req);
  ok(res, await partners.updatePartnerLab(tenantId, param(req, 'id'), userId, req.body), 'Partner lab updated');
});
export const setPartnerLabActive = wrap(async (req, res) => {
  const { tenantId, userId } = ctx(req);
  const { isActive, reason } = req.body as { isActive: boolean; reason?: string };
  ok(res, await partners.setPartnerLabActive(tenantId, param(req, 'id'), userId, isActive, reason),
    isActive ? 'Partner lab reactivated' : 'Partner lab deactivated');
});

export const listPartnerRates = wrap(async (req, res) => {
  const q = req.query as { includeInactive?: boolean };
  ok(res, await partners.listPartnerRates(ctx(req).tenantId, param(req, 'id'), q));
});
export const upsertPartnerRate = wrap(async (req, res) => {
  const { tenantId, userId } = ctx(req);
  ok(res, await partners.upsertPartnerRate(tenantId, param(req, 'id'), param(req, 'testId'), userId, req.body.price), 'Agreed price saved');
});
export const setPartnerRateActive = wrap(async (req, res) => {
  const { tenantId, userId } = ctx(req);
  ok(res, await partners.setPartnerRateActive(tenantId, param(req, 'id'), param(req, 'testId'), userId, req.body.isActive),
    req.body.isActive ? 'Agreed price reactivated' : 'Agreed price deactivated');
});

export const outsourceLabOrder = wrap(async (req, res) => {
  const { tenantId, userId } = ctx(req);
  const result = await partners.outsourceLabOrder(tenantId, param(req, 'id'), userId, req.body.partnerLabId);
  ok(res, result, result.partnerLabId ? 'Order sent to partner lab' : 'Order brought back in-house');
});

// ---------------- Statement + payments ----------------

export const getPartnerStatement = wrap(async (req, res) => {
  ok(res, await partners.getPartnerStatement(ctx(req).tenantId, req.query as { month?: string; partnerLabId?: string }));
});
export const exportPartnerStatement = wrap(async (req, res) => {
  sendCsv(res, await partners.exportPartnerStatementCsv(ctx(req).tenantId, req.query as { month?: string; partnerLabId?: string }));
});
export const recordPartnerPayment = wrap(async (req, res) => {
  const { tenantId, userId } = ctx(req);
  ok(res, await partners.recordPartnerPayment(tenantId, param(req, 'id'), userId, req.body), 'Payment recorded', 201);
});
export const voidPartnerPayment = wrap(async (req, res) => {
  const { tenantId, userId } = ctx(req);
  ok(res, await partners.voidPartnerPayment(tenantId, param(req, 'paymentId'), userId, req.body.reason), 'Payment voided');
});
