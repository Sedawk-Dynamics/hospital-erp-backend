import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { denyRoles, requirePermission, requireRoles } from '../../middleware/authorize';
import { validate } from '../../middleware/validate';
import { sendResponse } from '../../shared/apiResponse';
import type { AuthenticatedRequest } from '../../shared/types';
import * as campaigns from './campaigns.service';

// Item 096: campaigns and offer codes. Mounted at /campaigns (authenticated
// there). The Hospital Admin creates and changes campaigns and reads the
// report; the billing counter (billing:update) applies a code to a bill.
export const campaignRoutes = Router();

campaignRoutes.use(denyRoles('patient'));

const adminOnly = requireRoles(...campaigns.CAMPAIGN_ADMIN_ROLES);
const atCounter = requirePermission('billing', 'update');

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD');
const campaignBody = z.object({
  body: z.object({
    name: z.string().trim().min(1, 'Give the campaign a name').max(120),
    code: z.string().trim().min(1, 'Enter an offer code').max(30),
    startDate: date,
    endDate: date,
    discountType: z.enum(['percentage', 'fixed']),
    discountValue: z.coerce.number().positive('The discount must be more than zero').max(10_000_000),
    maxUses: z.coerce.number().int().positive().max(1_000_000).nullable().optional(),
    serviceIds: z.array(z.string().uuid()).min(1, 'Choose at least one service or package').max(200),
  }),
});
const idParams = z.object({ params: z.object({ id: z.string().uuid('Invalid campaign') }) });
const billParams = z.object({ params: z.object({ billId: z.string().uuid('Invalid bill') }) });
const reasonBody = z.object({
  params: z.object({ id: z.string().uuid('Invalid campaign') }),
  body: z.object({ reason: z.string().trim().min(1, 'Say why the campaign is being switched off').max(500) }),
});
const applyBody = z.object({
  params: z.object({ billId: z.string().uuid('Invalid bill') }),
  body: z.object({ code: z.string().trim().min(1, 'Enter an offer code').max(30) }),
});

type Handler = (req: AuthenticatedRequest) => Promise<unknown>;
const respond =
  (message: string, run: Handler, status = 200) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      sendResponse({ res, statusCode: status, message, data: await run(req) });
    } catch (err) {
      next(err);
    }
  };

const tenant = (req: AuthenticatedRequest) => req.user!.tenantId;
const user = (req: AuthenticatedRequest) => req.user!.userId;

// The counter — declared before /:id so "bills" is never read as a campaign id.
campaignRoutes.get('/bills/:billId/promo', atCounter, validate(billParams), respond('Offer code on the bill', (req) => campaigns.getBillPromo(tenant(req), (req.params.billId as string))));
campaignRoutes.post(
  '/bills/:billId/promo',
  atCounter,
  validate(applyBody),
  respond('Offer code applied', (req) => campaigns.applyPromoCode(tenant(req), user(req), (req.params.billId as string), req.body.code)),
);
campaignRoutes.delete(
  '/bills/:billId/promo',
  atCounter,
  validate(billParams),
  respond('Offer code removed', (req) => campaigns.removePromoCode(tenant(req), user(req), (req.params.billId as string))),
);

// The Hospital Admin.
campaignRoutes.get('/', adminOnly, respond('Campaigns', (req) => campaigns.listCampaigns(tenant(req))));
campaignRoutes.post('/', adminOnly, validate(campaignBody), respond('Campaign created', (req) => campaigns.createCampaign(tenant(req), user(req), req.body), 201));
campaignRoutes.put(
  '/:id',
  adminOnly,
  validate(idParams.merge(campaignBody)),
  respond('Campaign saved', (req) => campaigns.updateCampaign(tenant(req), user(req), (req.params.id as string), req.body)),
);
campaignRoutes.post(
  '/:id/deactivate',
  adminOnly,
  validate(reasonBody),
  respond('Campaign switched off', (req) => campaigns.setCampaignActive(tenant(req), user(req), (req.params.id as string), false, req.body.reason)),
);
campaignRoutes.post(
  '/:id/reactivate',
  adminOnly,
  validate(idParams),
  respond('Campaign switched on', (req) => campaigns.setCampaignActive(tenant(req), user(req), (req.params.id as string), true)),
);
campaignRoutes.get('/:id/report', adminOnly, validate(idParams), respond('Campaign report', (req) => campaigns.campaignReport(tenant(req), (req.params.id as string))));
