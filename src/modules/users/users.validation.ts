import { z } from 'zod';

// Doctor-only profile fields — sent when the user has the doctor role. All
// optional; the service creates/updates the DoctorProfile when present.
// NOTE: hprId is NOT here — it lives on the User (applies to all clinical
// professionals, not just doctors).
// Keep in sync with the Prisma enum `DoctorSpecialty` and the frontend
// DOCTOR_SPECIALTIES list.
export const DOCTOR_SPECIALTIES = [
  'pediatrics_neonatology',
  'obstetrics_gynecology',
  'general_surgery_laparoscopy',
  'orthopedics_traumatology',
  'anesthesiology_perioperative',
  'cardiology_cath_lab',
  'nephrology_dialysis',
  'pulmonology_sleep',
  'gastroenterology_liver',
  'neurology_neurosurgery',
  'diabetology_endocrinology',
  'oncology',
  'psychiatry_mental_health',
] as const;

export const doctorProfileSchema = z.object({
  departmentId: z.string().uuid().optional(),
  specialization: z.string().max(255).optional(),
  specialty: z.enum(DOCTOR_SPECIALTIES).optional(),
  qualifications: z.string().max(1000).optional(),
  licenseNumber: z.string().max(100).optional(),
  experienceYears: z.number().int().min(0).max(80).optional(),
  issuingCouncil: z.string().max(255).optional(),
  licenseExpiry: z.coerce.date().optional(),
  signatureUrl: z.string().max(500).optional(),
});

export const createUserSchema = z.object({
  body: z.object({
    email: z.string().email('Invalid email address'),
    // Optional only when the person already works in another hospital of the
    // same owner: the new account then reuses their password (gap #002).
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(128, 'Password must not exceed 128 characters')
      .optional(),
    firstName: z.string().min(1, 'First name is required').max(100),
    lastName: z.string().min(1, 'Last name is required').max(100),
    phone: z.string().optional(),
    roleIds: z.array(z.string().uuid()).min(1, 'At least one role is required'),
    hprId: z.string().max(50).optional(),
    doctorProfile: doctorProfileSchema.optional(),
  }),
});

export const updateUserSchema = z.object({
  body: z.object({
    firstName: z.string().min(1).max(100).optional(),
    lastName: z.string().min(1).max(100).optional(),
    phone: z.string().optional(),
    email: z.string().email().optional(),
    isActive: z.boolean().optional(),
    roleIds: z.array(z.string().uuid()).min(1).optional(),
    hprId: z.string().max(50).optional(),
    doctorProfile: doctorProfileSchema.optional(),
  }),
  params: z.object({
    id: z.string().uuid('Invalid user ID'),
  }),
});

export const assignRoleSchema = z.object({
  body: z.object({
    roleId: z.string().uuid('Invalid role ID'),
  }),
  params: z.object({
    id: z.string().uuid('Invalid user ID'),
  }),
});

export const removeRoleParamsSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid user ID'),
    roleId: z.string().uuid('Invalid role ID'),
  }),
});

export const createRoleSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'Role name is required').max(100),
    slug: z
      .string()
      .min(1, 'Slug is required')
      .max(100)
      .regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with underscores'),
    description: z.string().max(500).optional(),
    isSystem: z.boolean().default(false),
  }),
});

export const updateRoleSchema = z.object({
  body: z.object({
    name: z.string().min(1).max(100).optional(),
    description: z.string().max(500).optional(),
  }),
  params: z.object({
    id: z.string().uuid('Invalid role ID'),
  }),
});

export const assignPermissionsSchema = z.object({
  body: z.object({
    permissionIds: z.array(z.string().uuid('Invalid permission ID')).min(1, 'At least one permission is required'),
  }),
  params: z.object({
    id: z.string().uuid('Invalid role ID'),
  }),
});

export const userIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid user ID'),
  }),
});

export type CreateUserInput = z.infer<typeof createUserSchema>['body'];
export type UpdateUserInput = z.infer<typeof updateUserSchema>['body'];
export type AssignRoleInput = z.infer<typeof assignRoleSchema>['body'];
export type CreateRoleInput = z.infer<typeof createRoleSchema>['body'];
export type UpdateRoleInput = z.infer<typeof updateRoleSchema>['body'];
export type AssignPermissionsInput = z.infer<typeof assignPermissionsSchema>['body'];

export const linkedAccountQuerySchema = z.object({
  query: z.object({
    email: z.string().email('Invalid email address'),
  }),
});
