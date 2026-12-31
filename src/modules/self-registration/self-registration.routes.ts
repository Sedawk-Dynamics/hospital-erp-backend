import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate';
import { requireRoles } from '../../middleware/authorize';
import { validate } from '../../middleware/validate';
import { authLimiter, userTierLimiter } from '../../middleware/rateLimiter';
import { sendResponse } from '../../shared/apiResponse';
import type { AuthenticatedRequest } from '../../shared/types';
import { FIELD_MODES, SELF_REG_FIELDS } from './self-registration.fields';
import * as selfReg from './self-registration.service';

// Item 025: patient self-registration. Mounted at /self-registration.
//   /form                 the Hospital Admin or MRD reads and saves the form
//   /public/:slug/...     the QR form: no sign-in, rate limited per IP
export const selfRegistrationRoutes = Router();

const respond =
  (message: string, run: (req: Request) => Promise<unknown>, status = 200) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      sendResponse({ res, statusCode: status, message, data: await run(req) });
    } catch (err) {
      next(err);
    }
  };

// ── Staff ───────────────────────────────────────────────────────────────────

const editors = [authenticate, userTierLimiter, requireRoles(...selfReg.FORM_EDITOR_ROLES)];
const tenant = (req: Request) => (req as AuthenticatedRequest).user!.tenantId;
const user = (req: Request) => (req as AuthenticatedRequest).user!.userId;

const fieldShape = Object.fromEntries(SELF_REG_FIELDS.map((f) => [f.key, z.enum(FIELD_MODES).optional()]));
const formBody = z.object({
  body: z.object({
    enabled: z.boolean(),
    fields: z.object(fieldShape).strict(),
    consentText: z.string().max(3000),
  }),
});

selfRegistrationRoutes.get('/form', ...editors, respond('Self-registration form', (req) => selfReg.getForm(tenant(req))));
selfRegistrationRoutes.put(
  '/form',
  ...editors,
  validate(formBody),
  respond('Self-registration form saved', (req) => selfReg.saveForm(tenant(req), user(req), req.body)),
);

// ── Public (the QR form) ────────────────────────────────────────────────────

const slug = z.string().trim().min(1).max(100);
const phone = z.string().trim().min(7, 'Enter your mobile number').max(20);
const opt = (max: number) => z.string().max(max).optional();

selfRegistrationRoutes.get(
  '/public/:slug',
  authLimiter,
  validate(z.object({ params: z.object({ slug }) })),
  respond('Registration form', (req) => selfReg.publicForm(req.params.slug as string)),
);
selfRegistrationRoutes.post(
  '/public/:slug/code',
  authLimiter,
  validate(z.object({ params: z.object({ slug }), body: z.object({ phone }) })),
  respond('Code sent', (req) => selfReg.requestCode(req.params.slug as string, req.body.phone)),
);
selfRegistrationRoutes.post(
  '/public/:slug/register',
  authLimiter,
  validate(
    z.object({
      params: z.object({ slug }),
      body: z.object({
        phone,
        otp: z.string().trim().regex(/^\d{4,8}$/, 'Enter the code'),
        firstName: z.string().max(100),
        lastName: z.string().max(100),
        gender: z.enum(['male', 'female', 'other', 'prefer_not_to_say'], { message: 'Choose your gender' }),
        dateOfBirth: opt(20),
        email: opt(255),
        address: opt(500),
        city: opt(100),
        state: opt(100),
        zipCode: opt(20),
        bloodGroup: z.enum(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']).optional().or(z.literal('')),
        idProofType: opt(30),
        idProofNumber: opt(100),
        abhaNumber: opt(20),
        consent: z.boolean().optional(),
        insuranceCompany: opt(200),
        insurancePolicyNumber: opt(100),
      }),
    }),
  ),
  respond('Registered', (req) => selfReg.register(req.params.slug as string, req.body), 201),
);
