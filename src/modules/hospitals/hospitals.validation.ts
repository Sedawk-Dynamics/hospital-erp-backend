import { z } from 'zod';

/** Periods the combined-KPI view offers (gap #002). */
export const KPI_PERIODS = ['today', 'week', 'month'] as const;
export type KpiPeriod = (typeof KPI_PERIODS)[number];

/** What an owner can copy from one of their hospitals to another (gap #002). */
export const MASTER_KINDS = ['services', 'tariffs', 'rooms', 'roles'] as const;
export type MasterKind = (typeof MASTER_KINDS)[number];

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
    // The limits are the columns' own sizes: past them the save failed with a
    // server error instead of saying which field was too long.
    address: z.string().optional(),
    city: z.string().max(100, 'City must be at most 100 characters').optional(),
    state: z.string().max(100, 'State must be at most 100 characters').optional(),
    country: z.string().max(100, 'Country must be at most 100 characters').optional(),
    phone: z.string().max(20, 'Phone must be at most 20 characters').optional(),
    email: z.string().email('Invalid email address').max(255).optional(),
    website: z.string().max(255, 'Website must be at most 255 characters').optional(),
    licenseNumber: z.string().max(100, 'Licence number must be at most 100 characters').optional(),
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

const copyMastersBody = z
  .object({
    sourceTenantId: z.string({ required_error: 'Pick the hospital to copy from' }).uuid('Pick the hospital to copy from'),
    targetTenantId: z.string({ required_error: 'Pick the hospital to copy into' }).uuid('Pick the hospital to copy into'),
    masters: z
      .array(z.enum(MASTER_KINDS, { errorMap: () => ({ message: 'Masters can be services, tariffs, rooms or roles' }) }))
      .min(1, 'Pick at least one master to copy')
      .max(MASTER_KINDS.length),
  })
  .refine((b) => b.sourceTenantId !== b.targetTenantId, {
    message: 'The source and target are the same hospital. Pick a different hospital to copy into.',
    path: ['targetTenantId'],
  });

export const copyMastersPreviewSchema = z.object({ body: copyMastersBody });

export const copyMastersRunSchema = z.object({
  body: copyMastersBody.and(
    z.object({
      fingerprint: z
        .string({ required_error: 'Preview the copy first' })
        .regex(/^[a-f0-9]{64}$/, 'Preview the copy first'),
    }),
  ),
});

export type CreateHospitalInput =z.infer<typeof createHospitalSchema>['body'];
export type UpdateHospitalInput = z.infer<typeof updateHospitalSchema>['body'];
