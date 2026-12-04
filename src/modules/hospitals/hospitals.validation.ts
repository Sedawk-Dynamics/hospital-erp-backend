import { z } from 'zod';

/** Periods the combined-KPI view offers (gap #002). */
export const KPI_PERIODS = ['today', 'week', 'month'] as const;
export type KpiPeriod = (typeof KPI_PERIODS)[number];

export const createHospitalSchema = z.object({
  body: z.object({
    name: z
      .string()
      .min(2, 'Hospital name must be at least 2 characters')
      .max(255, 'Hospital name must be at most 255 characters'),
    slug: z
      .string()
      .min(2, 'Slug must be at least 2 characters')
      .max(100)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with hyphens')
      .optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    country: z.string().optional(),
    phone: z.string().optional(),
    email: z.string().email('Invalid email address').optional(),
    website: z.string().optional(),
    licenseNumber: z.string().optional(),
    hfrId: z.string().max(50).optional(),
  }),
});

export const updateHospitalSchema = z.object({
  body: z.object({
    name: z.string().min(2).max(255).optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    country: z.string().optional(),
    phone: z.string().optional(),
    email: z.string().email('Invalid email address').optional(),
    website: z.string().optional(),
    licenseNumber: z.string().optional(),
    hfrId: z.string().max(50).optional(),
  }),
  params: z.object({
    id: z.string().uuid('Invalid hospital ID'),
  }),
});

export const hospitalIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid hospital ID'),
  }),
});

export const groupKpisSchema = z.object({
  query: z.object({
    period: z.enum(KPI_PERIODS).optional(),
  }),
});

export type CreateHospitalInput =z.infer<typeof createHospitalSchema>['body'];
export type UpdateHospitalInput = z.infer<typeof updateHospitalSchema>['body'];
