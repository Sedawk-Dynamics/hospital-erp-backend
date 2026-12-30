import { Router } from 'express';
import { hospitalsController } from './hospitals.controller';
import { authenticate } from '../../middleware/authenticate';
import { requireRoles } from '../../middleware/authorize';
import { validate } from '../../middleware/validate';
import {
  createHospitalSchema,
  updateHospitalSchema,
  hospitalIdParamSchema,
  groupKpisSchema,
  copyMastersPreviewSchema,
  copyMastersRunSchema,
} from './hospitals.validation';

const router = Router();

// Create a hospital (super_admin or admin). An owner adds hospitals on their
// own, with no approval, up to their plan's limit (gap #002); the service
// checks they already own one, that the plan is active, and the limit.
router.post(
  '/',
  authenticate,
  requireRoles('admin', 'super_admin'),
  validate(createHospitalSchema),
  hospitalsController.createHospital,
);

// Switch to a hospital (generates new tokens for the hospital tenant)
router.post(
  '/switch/:tenantId',
  authenticate,
  hospitalsController.switchHospital,
);

// List my hospitals (any authenticated user)
router.get(
  '/my',
  authenticate,
  hospitalsController.listMyHospitals,
);

// Get hospital creation limit for current user
router.get(
  '/my/limit',
  authenticate,
  hospitalsController.getHospitalLimit,
);

// Combined KPIs across every hospital I own (gap #002). Only my own hospitals
// are read, so no role gate beyond login. Must stay above /my/:id, whose UUID
// check would otherwise reject "kpis".
router.get(
  '/my/kpis',
  authenticate,
  validate(groupKpisSchema),
  hospitalsController.getGroupKpis,
);

// Copy masters (services, tariffs, rooms, roles) from one of my hospitals to
// another (gap #002, Group Settings). Owners only: the service also checks the
// caller owns BOTH hospitals. Preview changes nothing; run copies exactly what
// the preview showed, and writes the audit log in both hospitals.
router.post(
  '/copy-masters/preview',
  authenticate,
  requireRoles('admin'),
  validate(copyMastersPreviewSchema),
  hospitalsController.previewCopyMasters,
);

router.post(
  '/copy-masters/run',
  authenticate,
  requireRoles('admin'),
  validate(copyMastersRunSchema),
  hospitalsController.runCopyMasters,
);

// Get a specific hospital I own
router.get(
  '/my/:id',
  authenticate,
  validate(hospitalIdParamSchema),
  hospitalsController.getMyHospital,
);

// Update a specific hospital I own
router.put(
  '/my/:id',
  authenticate,
  validate(updateHospitalSchema),
  hospitalsController.updateMyHospital,
);

export { router as hospitalsRoutes };
