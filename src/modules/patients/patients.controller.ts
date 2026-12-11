import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../../shared/types';
import { sendResponse, sendPaginatedResponse } from '../../shared/apiResponse';
import { AppError } from '../../shared/appError';
import * as patientsService from './patients.service';
import * as tempService from './patients.temporary.service';
import * as deathService from './patients.death.service';
import * as fileService from './patients.file.service';
import * as mergeService from './patients.merge.service';

export async function create(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const tenantId = req.user!.tenantId;
    const patient = await patientsService.create(tenantId, req.body);
    sendResponse({
      res,
      statusCode: 201,
      message: 'Patient created successfully',
      data: patient,
    });
  } catch (err) {
    next(err);
  }
}

export async function findAll(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const tenantId = req.user!.tenantId;
    const { patients, total, page, limit } = await patientsService.findAll(
      tenantId,
      req.query as any,
    );
    sendPaginatedResponse(res, patients, total, page, limit, 'Patients retrieved successfully');
  } catch (err) {
    next(err);
  }
}

export async function findById(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const tenantId = req.user!.tenantId;
    const patient = await patientsService.findById(tenantId, req.params.id as string);
    sendResponse({
      res,
      message: 'Patient retrieved successfully',
      data: patient,
    });
  } catch (err) {
    next(err);
  }
}

export async function update(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const tenantId = req.user!.tenantId;
    const patient = await patientsService.update(tenantId, req.params.id as string, req.body);
    sendResponse({
      res,
      message: 'Patient updated successfully',
      data: patient,
    });
  } catch (err) {
    next(err);
  }
}

export async function searchPatients(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const tenantId = req.user!.tenantId;
    const patients = await patientsService.search(tenantId, req.query as any);
    sendResponse({
      res,
      message: 'Search results',
      data: patients,
    });
  } catch (err) {
    next(err);
  }
}

// Global (cross-hospital) lookup by phone/ABHA — find a person already on the
// ERP so the desk pre-fills instead of re-registering. Not tenant-scoped.
export async function globalLookup(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const result = await patientsService.globalLookup({
      phone: (req.query.phone as string) || undefined,
      abha: (req.query.abha as string) || undefined,
    });
    sendResponse({ res, message: 'Global patient lookup', data: result });
  } catch (err) {
    next(err);
  }
}

// Global (cross-hospital) patient search for the pickers — finds a person at any
// hospital; each result flags whether they already have a local record here.
export async function globalSearch(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const results = await patientsService.globalPatientSearch(
      req.user!.tenantId,
      (req.query.search as string) || '',
    );
    sendResponse({ res, message: 'Global patient search', data: results });
  } catch (err) {
    next(err);
  }
}

// Provision a local record (new MRN) for a cross-hospital patient the desk picked.
export async function provisionLocal(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const patient = await patientsService.provisionLocalPatient(
      req.user!.tenantId,
      req.body.sourcePatientId as string,
    );
    sendResponse({ res, statusCode: 201, message: 'Local patient record ready', data: patient });
  } catch (err) {
    next(err);
  }
}

// Unified cross-hospital history for a patient (read-only, aggregates every
// hospital the same person has visited).
export async function globalHistory(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const data = await patientsService.getGlobalPatientHistory(req.user!.tenantId, req.params.id as string);
    sendResponse({ res, message: 'Unified patient history', data });
  } catch (err) {
    next(err);
  }
}

// ── Centralized patient file ───────────────────────────────────────────────

/**
 * Everything this hospital holds on one patient, on one page.
 *
 * The tenant scope is decided in the service off the caller's roles — a
 * hospital user only ever reaches a patient registered at their own hospital;
 * super_admin reaches any. Passing both here rather than a pre-resolved tenant
 * keeps that decision in one place.
 */
export async function patientFile(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const data = await fileService.getPatientFile(
      { tenantId: req.user!.tenantId, roles: req.user!.roles ?? [] },
      req.params.id as string,
    );
    sendResponse({ res, message: 'Patient file', data });
  } catch (err) {
    next(err);
  }
}

/** Platform-wide patient directory. Route-gated to super_admin. */
export async function platformDirectory(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const q = req.query as Record<string, string | undefined>;
    const data = await fileService.getPlatformPatientDirectory({
      page: q.page ? Number(q.page) : undefined,
      limit: q.limit ? Number(q.limit) : undefined,
      search: q.search,
      tenantId: q.tenantId,
      isActive: q.isActive === undefined ? undefined : q.isActive === 'true',
    });
    sendResponse({ res, message: 'Platform patient directory', data });
  } catch (err) {
    next(err);
  }
}

/** Hospitals that have patients — the platform directory's filter. */
export async function platformHospitals(
  _req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const data = await fileService.getPlatformPatientHospitals();
    sendResponse({ res, message: 'Hospitals with patients', data });
  } catch (err) {
    next(err);
  }
}

export async function addEmergencyContact(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const contact = await patientsService.addEmergencyContact(req.params.id as string, req.body);
    sendResponse({
      res,
      statusCode: 201,
      message: 'Emergency contact added successfully',
      data: contact,
    });
  } catch (err) {
    next(err);
  }
}

export async function addAllergy(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const allergy = await patientsService.addAllergy(req.params.id as string, req.body);
    sendResponse({
      res,
      statusCode: 201,
      message: 'Allergy added successfully',
      data: allergy,
    });
  } catch (err) {
    next(err);
  }
}

export async function addFamilyHistory(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const history = await patientsService.addFamilyHistory(req.params.id as string, req.body);
    sendResponse({
      res,
      statusCode: 201,
      message: 'Family history added successfully',
      data: history,
    });
  } catch (err) {
    next(err);
  }
}

export async function addDocument(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const document = await patientsService.addDocument(req.params.id as string, req.body);
    sendResponse({
      res,
      statusCode: 201,
      message: 'Document added successfully',
      data: document,
    });
  } catch (err) {
    next(err);
  }
}

export async function getDocuments(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const documents = await patientsService.getDocuments(
      req.user!.tenantId,
      req.params.id as string,
    );
    sendResponse({ res, message: 'Patient documents retrieved successfully', data: documents });
  } catch (err) {
    next(err);
  }
}

export async function getVisitHistory(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const tenantId = req.user!.tenantId;
    const visits = await patientsService.getVisitHistory(tenantId, req.params.id as string);
    sendResponse({
      res,
      message: 'Visit history retrieved successfully',
      data: visits,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * List all patient profiles linked to a given user, scoped to current tenant.
 * Used by front-desk to show the family profiles already registered under a user.
 */
export async function findByUser(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const tenantId = req.user!.tenantId;
    const profiles = await patientsService.findByUser(
      req.params.userId as string,
      tenantId,
    );
    sendResponse({
      res,
      message: 'User patient profiles',
      data: profiles,
    });
  } catch (err) {
    next(err);
  }
}

// ── Temporary (provisional) patient ─────────────────────────

export async function createTemporary(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const patient = await tempService.createTemporaryPatient(
      req.user!.tenantId,
      req.user!.userId,
      req.body,
    );
    sendResponse({
      res,
      statusCode: 201,
      message: 'Temporary patient created successfully',
      data: patient,
    });
  } catch (err) {
    next(err);
  }
}

export async function registerTemporary(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const patient = await tempService.registerTemporaryPatient(
      req.user!.tenantId,
      req.user!.userId,
      req.params.id as string,
      req.body,
    );
    sendResponse({
      res,
      message: 'Temporary patient registered successfully',
      data: patient,
    });
  } catch (err) {
    next(err);
  }
}

// Gap 031: two registered records of one patient, side by side.
export async function duplicateMergePreview(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const data = await mergeService.previewMerge(
      req.user!.tenantId,
      req.params.id as string,
      req.query.mergeId as string,
    );
    sendResponse({ res, message: 'Merge preview', data });
  } catch (err) {
    next(err);
  }
}

export async function duplicateMerge(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const data = await mergeService.mergePatients(req.user!.tenantId, req.user!.userId, req.params.id as string, {
      mergeId: req.body.mergeId,
      reason: req.body.reason,
      choices: req.body.choices,
    });
    sendResponse({ res, message: `Merged ${data.retired.mrn} into ${data.kept.mrn}`, data });
  } catch (err) {
    next(err);
  }
}

export async function possibleDuplicates(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const data = await mergeService.findPossibleDuplicates(req.user!.tenantId, req.params.id as string);
    sendResponse({ res, message: 'Possible duplicates', data });
  } catch (err) {
    next(err);
  }
}

export async function mergeTemporary(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const result = await tempService.mergeTemporaryPatient(
      req.user!.tenantId,
      req.user!.userId,
      req.params.id as string,
      req.body.targetPatientId,
    );
    sendResponse({
      res,
      message: 'Temporary patient connected to existing patient successfully',
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

/** POST /patients/:id/death — record that a patient has died. */
export async function recordDeath(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const result = await deathService.recordPatientDeath(
      req.user!.tenantId,
      req.params.id as string,
      req.user!.userId,
      req.body,
    );
    sendResponse({ res, statusCode: 201, message: 'Death recorded', data: result });
  } catch (err) {
    next(err);
  }
}

/** DELETE /patients/:id/death — withdraw a death recorded in error. */
export async function clearDeath(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const result = await deathService.clearPatientDeath(
      req.user!.tenantId,
      req.params.id as string,
      req.user!.userId,
      req.body?.reason,
    );
    sendResponse({ res, message: 'Death record removed', data: result });
  } catch (err) {
    next(err);
  }
}


export const getEmergencyDetails=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
  try {
    const patientId=req.params.id as string;
    const tenantId=req.user!.tenantId as string;
    const result=await tempService.emergencyDetails(patientId,tenantId);
     sendResponse({ res, message: 'Patient Emergency Records fetched successfully', data: result });
  } catch (error) {
    next(error)
  }
}