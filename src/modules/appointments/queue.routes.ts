import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { denyRoles, requirePermission, requireRoles } from '../../middleware/authorize';
import { validate } from '../../middleware/validate';
import { sendResponse } from '../../shared/apiResponse';
import type { AuthenticatedRequest } from '../../shared/types';
import * as queue from './queue.service';

// Item 024: the OPD token queue. Mounted under /appointments/opd-queue
// (authenticated there). Doctors and the front desk run the line; only the
// Hospital Admin changes the token settings.
export const queueRoutes = Router();

// The patient role holds appointments:read for its own bookings, but a queue
// board lists every patient waiting for the doctor (name, MRN, phone). The
// patient app's own turn status is a later step; until then, staff only.
queueRoutes.use(denyRoles('patient'));

const canRead = requirePermission('appointments', 'read');
const canRun = requirePermission('appointments', 'update');
const adminOnly = requireRoles(...queue.QUEUE_SETTINGS_ROLES);

const doctorParams = z.object({
  params: z.object({ doctorId: z.string().uuid('Invalid doctor') }),
  query: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional() }),
});
const tokenParams = z.object({ params: z.object({ tokenId: z.string().uuid('Invalid token') }) });
const settingsBody = z.object({
  body: z.object({
    tokenPrefix: z.string().max(5).optional(),
    issueAtCheckIn: z.boolean().optional(),
    rooms: z
      .array(z.object({ doctorId: z.string().uuid(), opdRoom: z.string().max(50).optional(), tokenPrefix: z.string().max(5).optional() }))
      .max(500)
      .optional(),
  }),
});

type Handler = (req: AuthenticatedRequest) => Promise<unknown>;
const respond =
  (message: string, run: Handler) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      sendResponse({ res, message, data: await run(req) });
    } catch (err) {
      next(err);
    }
  };

const tenant = (req: AuthenticatedRequest) => req.user!.tenantId;
const actor = (req: AuthenticatedRequest): queue.QueueActor => ({ userId: req.user!.userId, roles: req.user!.roles });
const date = (req: AuthenticatedRequest) => req.query.date as string | undefined;

queueRoutes.get('/settings', canRead, respond('Token settings', (req) => queue.getSettings(tenant(req))));
queueRoutes.put(
  '/settings',
  adminOnly,
  validate(settingsBody),
  respond('Token settings saved', (req) => queue.saveSettings(tenant(req), actor(req), req.body ?? {})),
);

queueRoutes.get(
  '/doctors/:doctorId',
  canRead,
  validate(doctorParams),
  respond('Queue', (req) => queue.getBoard(tenant(req), req.params.doctorId as string, date(req))),
);
queueRoutes.post(
  '/doctors/:doctorId/call-next',
  canRun,
  validate(doctorParams),
  respond('Next token called', (req) => queue.callNext(tenant(req), actor(req), req.params.doctorId as string, date(req))),
);

queueRoutes.post(
  '/tokens/:tokenId/skip',
  canRun,
  validate(tokenParams),
  respond('Token skipped', (req) => queue.skip(tenant(req), actor(req), req.params.tokenId as string)),
);
queueRoutes.post(
  '/tokens/:tokenId/recall',
  canRun,
  validate(tokenParams),
  respond('Token recalled', (req) => queue.recall(tenant(req), actor(req), req.params.tokenId as string)),
);
queueRoutes.post(
  '/tokens/:tokenId/no-show',
  canRun,
  validate(tokenParams),
  respond('Token marked no-show', (req) => queue.noShow(tenant(req), actor(req), req.params.tokenId as string)),
);
queueRoutes.get(
  '/tokens/:tokenId/history',
  canRead,
  validate(tokenParams),
  respond('Token history', (req) => queue.getTokenHistory(tenant(req), req.params.tokenId as string)),
);
