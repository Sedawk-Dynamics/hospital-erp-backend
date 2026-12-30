import { z } from 'zod';
import { PAYMENT_MODES } from './lab-partners.service';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be in YYYY-MM-DD format.');
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be in YYYY-MM format.');
const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();
const boolFlag = z
  .string()
  .optional()
  .transform((v) => v === 'true');

// ---------------- Report cards ----------------

export const reportRangeSchema = z.object({
  query: z.object({ fromDate: ymd.optional(), toDate: ymd.optional() }),
});

export const reportExportSchema = z.object({
  params: z.object({ kind: z.enum(['test-volume', 'tat', 'revenue']) }),
  query: z.object({ fromDate: ymd.optional(), toDate: ymd.optional() }),
});

// ---------------- Partner labs ----------------

const partnerBody = z.object({
  name: z.string().trim().min(2, 'Enter the partner lab name (at least 2 characters).').max(255),
  contactPerson: optionalText(255),
  phone: z
    .string()
    .trim()
    .max(20)
    .regex(/^[0-9+\-\s()]*$/, 'The phone number can only contain digits, spaces, +, - and brackets.')
    .optional()
    .nullable(),
  email: z.union([z.string().trim().email('Enter a valid email address.').max(255), z.literal('')]).optional().nullable(),
  address: optionalText(500),
  notes: optionalText(2000),
});

export const listPartnerLabsSchema = z.object({
  query: z.object({ includeInactive: boolFlag, search: z.string().trim().max(100).optional() }),
});

export const createPartnerLabSchema = z.object({ body: partnerBody });

export const partnerLabIdSchema = z.object({ params: z.object({ id: z.string().uuid('Invalid partner lab ID') }) });

export const updatePartnerLabSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid partner lab ID') }),
  body: partnerBody,
});

export const setPartnerLabActiveSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid partner lab ID') }),
  body: z.object({ isActive: z.boolean(), reason: z.string().trim().max(500).optional() }),
});

export const listPartnerRatesSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid partner lab ID') }),
  query: z.object({ includeInactive: boolFlag }),
});

export const upsertPartnerRateSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid partner lab ID'), testId: z.string().uuid('Invalid test ID') }),
  body: z.object({
    price: z
      .number({ invalid_type_error: 'Enter the agreed price as a number.' })
      .min(0, 'The agreed price cannot be negative.')
      .max(1_000_000, 'The agreed price looks too high. Check it.')
      .refine((n) => Math.round(n * 100) === n * 100 || Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'Use at most 2 decimal places.'),
  }),
});

export const setPartnerRateActiveSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid partner lab ID'), testId: z.string().uuid('Invalid test ID') }),
  body: z.object({ isActive: z.boolean() }),
});

export const outsourceOrderSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid order ID') }),
  body: z.object({ partnerLabId: z.string().uuid('Choose a partner lab').nullable() }),
});

// ---------------- Statement + payments ----------------

export const statementQuerySchema = z.object({
  query: z.object({ month: month.optional(), partnerLabId: z.string().uuid().optional() }),
});

export const recordPaymentSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid partner lab ID') }),
  body: z.object({
    month,
    amount: z.number({ invalid_type_error: 'Enter the amount as a number.' }).positive('The amount must be more than zero.').max(100_000_000),
    paidOn: ymd,
    mode: z.enum(PAYMENT_MODES, { errorMap: () => ({ message: 'Choose how it was paid.' }) }),
    reference: optionalText(100),
    notes: optionalText(1000),
  }),
});

export const voidPaymentSchema = z.object({
  params: z.object({ paymentId: z.string().uuid('Invalid payment ID') }),
  body: z.object({ reason: z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(500) }),
});
