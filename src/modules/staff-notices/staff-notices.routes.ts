import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { denyRoles, requireRoles } from '../../middleware/authorize';
import { validate } from '../../middleware/validate';
import { sendResponse } from '../../shared/apiResponse';
import type { AuthenticatedRequest } from '../../shared/types';
import * as notices from './staff-notices.service';

// Item 106: staff notices. Mounted at /staff-notices (authenticated there).
// Any member of staff reads their own notices and acknowledges them; the
// Hospital Admin posts, changes and withdraws notices and reads the report.
export const staffNoticeRoutes = Router();

staffNoticeRoutes.use(denyRoles('patient'));

const adminOnly = requireRoles(...notices.NOTICE_ADMIN_ROLES);

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD');
const noticeBody = z.object({
  body: z.object({
    title: z.string().trim().min(1, 'Give the notice a title').max(200),
    message: z.string().trim().min(1, 'Write the message').max(5000),
    targetRoles: z.array(z.string().max(50)).max(50).default([]),
    targetDepartmentIds: z.array(z.string().uuid()).max(200).default([]),
    startDate: date,
    endDate: date,
    mustAcknowledge: z.boolean().default(false),
  }),
});
const idParams = z.object({ params: z.object({ id: z.string().uuid('Invalid notice') }) });
const withdrawBody = z.object({
  params: z.object({ id: z.string().uuid('Invalid notice') }),
  body: z.object({ reason: z.string().trim().min(1, 'Say why the notice is being withdrawn').max(500) }),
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
const viewer = (req: AuthenticatedRequest): notices.Viewer => ({ userId: req.user!.userId, roles: req.user!.roles });
const id = (req: AuthenticatedRequest) => req.params.id as string;

// Staff — declared before /:id so "mine" is never read as a notice id.
staffNoticeRoutes.get('/mine', respond('Your notices', (req) => notices.myNotices(tenant(req), viewer(req))));
staffNoticeRoutes.post('/:id/read', validate(idParams), respond('Marked as read', (req) => notices.markRead(tenant(req), viewer(req), id(req))));
staffNoticeRoutes.post('/:id/acknowledge', validate(idParams), respond('Acknowledged', (req) => notices.acknowledge(tenant(req), viewer(req), id(req))));

// The Hospital Admin.
staffNoticeRoutes.get('/targets', adminOnly, respond('Roles and departments', (req) => notices.noticeTargets(tenant(req))));
staffNoticeRoutes.get('/', adminOnly, respond('Staff notices', (req) => notices.listNotices(tenant(req))));
staffNoticeRoutes.post('/', adminOnly, validate(noticeBody), respond('Notice posted', (req) => notices.createNotice(tenant(req), user(req), req.body), 201));
staffNoticeRoutes.put('/:id', adminOnly, validate(idParams.merge(noticeBody)), respond('Notice saved', (req) => notices.updateNotice(tenant(req), user(req), id(req), req.body)));
staffNoticeRoutes.post('/:id/withdraw', adminOnly, validate(withdrawBody), respond('Notice withdrawn', (req) => notices.withdrawNotice(tenant(req), user(req), id(req), req.body.reason)));
staffNoticeRoutes.post('/:id/restore', adminOnly, validate(idParams), respond('Notice brought back', (req) => notices.restoreNotice(tenant(req), user(req), id(req))));
staffNoticeRoutes.get('/:id/report', adminOnly, validate(idParams), respond('Notice report', (req) => notices.noticeReport(tenant(req), id(req))));
