import { Router, Response, NextFunction } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { AuthenticatedRequest } from '../../shared/types';
import { sendResponse } from '../../shared/apiResponse';
import { AppError } from '../../shared/appError';
import * as patientPortalService from './patient-portal.service';
import { uploadSingle } from '../../services/upload.service';
import { validate } from '../../middleware/validate';
import * as patientportalController from './patient-portal.controller';

// Patient and clinician write the SAME medical-history rows, so the portal
// validates against the same schemas the clinical routes use — otherwise a
// patient could push a value the enum columns reject and get a 500.
import {
  upsertPersonalHistorySchema,
  familyHistorySchema,
  allergySchema,
} from '../medical-history/medical-history.validation';
import { updateProfileSchema } from './patient-portal.validation';
import { otRequestIdParamSchema, recordOtConsentSchema } from '../compliance/compliance.validation';

const router = Router();

// All patient portal routes require authentication only (no permission checks)
router.use(authenticate);

// ────────────────────────────────────────────────────────────
// Hospital Discovery & Connections
// ────────────────────────────────────────────────────────────

// GET /patient-portal/hospitals — Lookup by code or name
router.get('/hospitals', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.lookupHospital(req.user!.userId, {
      code: req.query.code as string | undefined,
      search: req.query.search as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Hospitals', data: result.data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/connections
router.get('/connections', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const connections = await patientPortalService.getMyConnections(req.user!.userId);
    sendResponse({ res, statusCode: 200, message: 'My connections', data: connections });
  } catch (err) {
    next(err);
  }
});

// POST /patient-portal/connections
router.post('/connections', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { tenantId, message } = req.body;
    if (!tenantId) {
      sendResponse({ res, statusCode: 400, message: 'tenantId is required' });
      return;
    }
    const connection = await patientPortalService.requestConnection(
      req.user!.userId,
      req.user!.email,
      tenantId,
      message,
    );
    sendResponse({ res, statusCode: 201, message: 'Connection request sent', data: connection });
  } catch (err) {
    next(err);
  }
});

// DELETE /patient-portal/connections/:id
router.delete('/connections/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    await patientPortalService.cancelConnection(req.user!.userId, req.params.id as string);
    sendResponse({ res, statusCode: 200, message: 'Connection request cancelled' });
  } catch (err) {
    next(err);
  }
});

// ────────────────────────────────────────────────────────────
// Patient Portal Data
// ────────────────────────────────────────────────────────────

// GET /patient-portal/profile
router.get('/profile', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const profile = await patientPortalService.getPatientProfile(req.user!.userId, req.user!.email, req.query.profileId as string | undefined);
    sendResponse({ res, statusCode: 200, message: 'Patient profile', data: profile });
  } catch (err) {
    next(err);
  }
});

router.put('/profile/:id',authenticate,validate(updateProfileSchema),patientportalController.profileUpdate) ;

// GET /patient-portal/profiles — list every family-member patient profile under this user
router.get('/profiles', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.listMyProfiles(req.user!.userId, req.user!.email);
    sendResponse({ res, statusCode: 200, message: 'My patient profiles', data });
  } catch (err) {
    next(err);
  }
});

// POST /patient-portal/profiles — add a new family-member patient profile under this user
router.post('/profiles', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { firstName, lastName, dateOfBirth, gender, phone, email, relationship, bloodGroup, tenantId, allowDuplicate } = req.body;
    if (!firstName || !relationship) {
      sendResponse({ res, statusCode: 400, message: 'firstName and relationship are required' });
      return;
    }
    const data = await patientPortalService.createMyProfile(req.user!.userId, {
      firstName, lastName, dateOfBirth, gender, phone, email, relationship, bloodGroup, tenantId,
      allowDuplicate,
    });
    sendResponse({ res, statusCode: 201, message: 'Profile added', data });
  } catch (err) {
    next(err);
  }
});

// ────────────────────────────────────────────────────────────
// Appointment Booking
// ────────────────────────────────────────────────────────────

// GET /patient-portal/all-hospitals — List all active hospitals for booking (paginated)
router.get('/all-hospitals', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getAllHospitalsForBooking(req.user!.userId,{
      search: req.query.search as string | undefined,
      page: req.query.page ? parseInt(req.query.page as string, 10) : undefined,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'All hospitals', data: result.data, meta: result.meta });
  } catch (err) { next(err); }
});

// GET /patient-portal/departments?tenantId=xxx
router.get('/departments', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const tenantId = req.query.tenantId as string;
    if (!tenantId) { sendResponse({ res, statusCode: 400, message: 'tenantId is required' }); return; }
    const result = await patientPortalService.getDepartmentsForBooking(req.user!.userId, tenantId);
    sendResponse({ res, statusCode: 200, message: 'Departments', data: result.data });
  } catch (err) { next(err); }
});

// GET /patient-portal/doctors?tenantId=xxx&departmentId=xxx&search=xxx
router.get('/doctors', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const tenantId = req.query.tenantId as string;
    if (!tenantId) { sendResponse({ res, statusCode: 400, message: 'tenantId is required' }); return; }
    const result = await patientPortalService.getDoctorsForBooking(req.user!.userId, tenantId, {
      departmentId: req.query.departmentId as string | undefined,
      search: req.query.search as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Doctors', data: result.data });
  } catch (err) { next(err); }
});

// GET /patient-portal/doctors/:id/slots?tenantId=xxx&date=YYYY-MM-DD
router.get('/doctors/:id/slots', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const tenantId = req.query.tenantId as string;
    const date = req.query.date as string;
    if (!tenantId || !date) { sendResponse({ res, statusCode: 400, message: 'tenantId and date are required' }); return; }
    const result = await patientPortalService.getDoctorSlotsForPatient(
      req.user!.userId, tenantId, req.params.id as string, date,
    );
    sendResponse({ res, statusCode: 200, message: 'Available slots', data: result });
  } catch (err) { next(err); }
});

// GET /patient-portal/consultation-quote?tenantId=xxx&doctorId=xxx&date=YYYY-MM-DD
// What this booking would cost, with the follow-up rule that decided it (gap #019).
router.get('/consultation-quote', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const tenantId = req.query.tenantId as string;
    const doctorId = req.query.doctorId as string;
    const date = req.query.date as string | undefined;
    if (!tenantId || !doctorId) { sendResponse({ res, statusCode: 400, message: 'tenantId and doctorId are required' }); return; }
    if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) { sendResponse({ res, statusCode: 400, message: 'date must be YYYY-MM-DD' }); return; }
    const data = await patientPortalService.getConsultationQuote(
      req.user!.userId, req.user!.email, tenantId, { doctorId, date },
    );
    sendResponse({ res, statusCode: 200, message: 'Consultation quote', data });
  } catch (err) { next(err); }
});

// POST /patient-portal/book-appointment
router.post('/book-appointment', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { tenantId, doctorId, appointmentDate, startTime, endTime, reason } = req.body;
    if (!tenantId || !doctorId || !appointmentDate || !startTime || !endTime) {
      sendResponse({ res, statusCode: 400, message: 'tenantId, doctorId, appointmentDate, startTime, endTime are required' });
      return;
    }
    const appointment = await patientPortalService.bookAppointmentAsPatient(
      req.user!.userId, req.user!.email, tenantId,
      { doctorId, appointmentDate, startTime, endTime, reason },
    );
    sendResponse({ res, statusCode: 201, message: 'Appointment booked successfully', data: appointment });
  } catch (err) { next(err); }
});

// POST /patient-portal/appointments/:id/cancel
router.post('/appointments/:id/cancel', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const appointment = await patientPortalService.cancelAppointmentAsPatient(
      req.user!.userId, req.user!.email, req.params.id as string,
    );
    sendResponse({ res, statusCode: 200, message: 'Appointment cancelled', data: appointment });
  } catch (err) { next(err); }
});

// GET /patient-portal/appointments
router.get('/appointments', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getPatientAppointments(req.user!.userId, req.user!.email, {
      status: req.query.status as string | undefined,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      sortOrder: (req.query.sortOrder as 'asc' | 'desc') || undefined,
      tenantId: req.query.tenantId as string | undefined,
      profileId: req.query.profileId as string | undefined,
      upcoming: req.query.upcoming === 'true' || req.query.upcoming === '1',
    });
    sendResponse({ res, statusCode: 200, message: 'Patient appointments', data: result.data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/open-orders — pending lab + imaging orders raised by
// the patient's doctors. The patient uses this to know which department to
// visit (sample collection, imaging room) for in-flight investigations.
router.get('/open-orders', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getPatientOpenOrders(
      req.user!.userId,
      req.user!.email,
      {
        tenantId: req.query.tenantId as string | undefined,
        profileId: req.query.profileId as string | undefined,
        includeCompleted: req.query.includeCompleted === 'true',
      },
    );
    sendResponse({ res, statusCode: 200, message: 'Patient open orders', data: result.data });
  } catch (err) {
    next(err);
  }
});

// POST /patient-portal/orders/:type/:id/mark-done — patient self-completes
// a lab / imaging order (they had it done elsewhere), optionally attaching
// a report file. The order's status flips to completed so the lab worklist
// no longer sees it; the doctor + nurse get a "Marked done by patient" badge.
router.post(
  '/orders/:type/:id/mark-done',
  (req: any, res: any, next: any) => uploadSingle('file')(req, res, next),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { type, id } = req.params as { type: string; id: string };
      if (type !== 'lab' && type !== 'imaging') {
        return res.status(400).json({ success: false, message: 'type must be "lab" or "imaging"' });
      }
      const file = (req as any).file as Express.Multer.File | undefined;
      const notes = (req.body?.notes as string | undefined)?.trim() || undefined;
      const data = await patientPortalService.markPatientOrderDoneExternally(
        req.user!.userId,
        req.user!.email,
        { orderType: type, orderId: id, file, notes },
      );
      sendResponse({ res, statusCode: 200, message: 'Order marked as done', data });
    } catch (err) {
      next(err);
    }
  },
);

// GET /patient-portal/lab-reports
router.get('/lab-reports', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getPatientLabReports(req.user!.userId, req.user!.email, {
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      tenantId: req.query.tenantId as string | undefined,
      profileId: req.query.profileId as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Patient lab reports', data: result.data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/imaging-reports
router.get('/imaging-reports', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getPatientImagingReports(req.user!.userId, req.user!.email, {
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      tenantId: req.query.tenantId as string | undefined,
      profileId: req.query.profileId as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Patient imaging reports', data: result.data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/prescriptions
router.get('/prescriptions', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getPatientPrescriptions(req.user!.userId, req.user!.email, {
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      tenantId: req.query.tenantId as string | undefined,
      profileId: req.query.profileId as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Patient prescriptions', data: result.data });
  } catch (err) {
    next(err);
  }
});

// ── Miscellaneous Records (patient-uploaded documents) ──────
router.get('/documents', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.listMyDocuments(req.user!.userId, req.user!.email, req.query.tenantId as string | undefined, req.query.profileId as string | undefined);
    sendResponse({ res, message: 'Documents', data });
  } catch (err) { next(err); }
});

router.post(
  '/documents',
  (req: any, res: any, next: any) => uploadSingle('file')(req, res, next),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const file = (req as any).file;
      if (!file) return next(new Error('No file uploaded'));
      const { title, documentType, notes } = req.body || {};
      const data = await patientPortalService.createMyDocument(
        req.user!.userId,
        req.user!.email,
        file,
        { title, documentType, notes },
        req.query.tenantId as string | undefined,
         req.query.profileId as string | undefined,
      );
      sendResponse({ res, statusCode: 201, message: 'Document uploaded', data });
    } catch (err) { next(err); }
  },
);

router.delete('/documents/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    await patientPortalService.deleteMyDocument(req.user!.userId, req.user!.email, req.params.id as string, req.query.tenantId as string | undefined, req.query.profileId as string | undefined);
    sendResponse({ res, message: 'Document deleted' });
  } catch (err) { next(err); }
});

// ── Current Medications (patient read-only, combined) ───────
router.get('/current-medications', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.listMyCurrentMedications(req.user!.userId, req.user!.email, req.query.tenantId as string | undefined, req.query.profileId as string | undefined);
    sendResponse({ res, message: 'Current medications', data });
  } catch (err) { next(err); }
});

// ── Medical History (patient self-service) ──────────────────
router.get('/medical-history/personal', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.getMyPersonalHistory(req.user!.userId, req.user!.email, req.query.tenantId as string | undefined, req.query.profileId as string | undefined);
    sendResponse({ res, message: 'Personal history', data });
  } catch (err) { next(err); }
});

router.put('/medical-history/personal', validate(upsertPersonalHistorySchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.upsertMyPersonalHistory(req.user!.userId, req.user!.email, req.body, req.query.tenantId as string | undefined,req.query.profileId as string | undefined);
    sendResponse({ res, message: 'Personal history saved', data });
  } catch (err) { next(err); }
});

router.get('/medical-history/family', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.listMyFamilyHistory(req.user!.userId, req.user!.email, req.query.tenantId as string | undefined);
    sendResponse({ res, message: 'Family history', data });
  } catch (err) { next(err); }
});

router.post('/medical-history/family', validate(familyHistorySchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.createMyFamilyHistory(req.user!.userId, req.user!.email, req.body, req.query.tenantId as string | undefined);
    sendResponse({ res, statusCode: 201, message: 'Family history added', data });
  } catch (err) { next(err); }
});

router.put('/medical-history/family/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.updateMyFamilyHistory(req.user!.userId, req.user!.email, req.params.id as string, req.body);
    sendResponse({ res, message: 'Family history updated', data });
  } catch (err) { next(err); }
});

router.delete('/medical-history/family/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    await patientPortalService.deleteMyFamilyHistory(req.user!.userId, req.user!.email, req.params.id as string);
    sendResponse({ res, message: 'Family history deleted' });
  } catch (err) { next(err); }
});

router.get('/medical-history/allergies', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.listMyAllergies(req.user!.userId, req.user!.email, req.query.tenantId as string | undefined);
    sendResponse({ res, message: 'Allergies', data });
  } catch (err) { next(err); }
});

router.post('/medical-history/allergies', validate(allergySchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.createMyAllergy(req.user!.userId, req.user!.email, req.body, req.query.tenantId as string | undefined);
    sendResponse({ res, statusCode: 201, message: 'Allergy added', data });
  } catch (err) { next(err); }
});

router.put('/medical-history/allergies/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.updateMyAllergy(req.user!.userId, req.user!.email, req.params.id as string, req.body);
    sendResponse({ res, message: 'Allergy updated', data });
  } catch (err) { next(err); }
});

router.delete('/medical-history/allergies/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    await patientPortalService.deleteMyAllergy(req.user!.userId, req.user!.email, req.params.id as string);
    sendResponse({ res, message: 'Allergy deleted' });
  } catch (err) { next(err); }
});

// ── Consultation Summaries (OP-flow, signed by doctor) ──────
router.get(
  '/consultation-summaries',
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const data = await patientPortalService.getPatientConsultationSummaries(
        req.user!.userId,
        req.user!.email,
        {
          tenantId: req.query.tenantId as string | undefined,
          profileId: req.query.profileId as string | undefined,
        },
      );
      sendResponse({ res, statusCode: 200, message: 'Consultation summaries', data });
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  '/consultation-summaries/:id',
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const data = await patientPortalService.getPatientConsultationSummaryById(
        req.user!.userId,
        req.user!.email,
        req.params.id as string,
      );
      sendResponse({ res, statusCode: 200, message: 'Consultation summary', data });
    } catch (err) {
      next(err);
    }
  },
);

// GET /patient-portal/discharge-summaries
router.get('/discharge-summaries', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.getPatientDischargeSummaries(req.user!.userId, req.user!.email,req.query.profileId as string | undefined);
    sendResponse({ res, statusCode: 200, message: 'Discharge summaries', data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/discharge-summaries/:id
router.get('/discharge-summaries/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.getPatientDischargeSummaryById(
      req.user!.userId,
      req.user!.email,
      req.params.id as string,
    );
    sendResponse({ res, statusCode: 200, message: 'Discharge summary', data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/discharge-summaries/:id/pdf
router.get('/discharge-summaries/:id/pdf', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    // Ownership + published check (throws 404 if this summary isn't the patient's).
    const summary = await patientPortalService.getPatientDischargeSummaryById(
      req.user!.userId,
      req.user!.email,
      req.params.id as string,
    );
    const tenantId = (summary as any).patient?.tenant?.id as string | undefined;
    if (!tenantId) throw AppError.notFound('Discharge summary not found');

    // Build the full PDF document, patient-visible only (strips doctor-hidden pins).
    const { buildDischargeDocument } = await import('../mrd/mrd.service');
    const document = await buildDischargeDocument(tenantId, req.params.id as string, {
      onlyPatientVisible: true,
    });

    const { streamDischargeSummaryPdf } = await import('../mrd/discharge-summary-pdf');
    streamDischargeSummaryPdf(res, document);
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/admissions — the patient's IP hospitalizations
router.get('/admissions', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getPatientAdmissions(req.user!.userId, req.user!.email, {
      tenantId: req.query.tenantId as string | undefined,
      profileId: req.query.profileId as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Hospitalizations', data: result.data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/admissions/:id — full detail of one hospitalization
router.get('/admissions/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.getPatientAdmissionDetail(
      req.user!.userId,
      req.user!.email,
      req.params.id as string,
    );
    sendResponse({ res, statusCode: 200, message: 'Hospitalization detail', data });
  } catch (err) {
    next(err);
  }
});

// Surgery consent: the surgeries waiting for a signature, one form, and signing.
router.get('/ot-consents', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.getMySurgeryConsents(
      req.user!.userId,
      req.user!.email,
      req.query.profileId as string | undefined,
    );
    sendResponse({ res, statusCode: 200, message: 'Surgery consents', data });
  } catch (err) {
    next(err);
  }
});

router.get('/ot-consents/:id', validate(otRequestIdParamSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.getMySurgeryConsent(
      req.user!.userId,
      req.user!.email,
      req.params.id as string,
    );
    sendResponse({ res, statusCode: 200, message: 'Surgery consent', data });
  } catch (err) {
    next(err);
  }
});

router.post('/ot-consents/:id', validate(recordOtConsentSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.signMySurgeryConsent(
      req.user!.userId,
      req.user!.email,
      req.params.id as string,
      req.body,
    );
    sendResponse({ res, statusCode: 201, message: 'Consent saved', data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/drug-history
router.get('/drug-history', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.getPatientDrugHistory(req.user!.userId, req.user!.email, {
      tenantId: req.query.tenantId as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Drug history', data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/follow-ups
router.get('/follow-ups', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getPatientFollowUps(req.user!.userId, req.user!.email, {
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      tenantId: req.query.tenantId as string | undefined,
      profileId: req.query.profileId as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Patient follow-ups', data: result.data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/billing
router.get('/insurance-cases', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await patientPortalService.getPatientInsuranceCases(req.user!.userId, req.user!.email, {
      tenantId: req.query.tenantId as string | undefined,
      profileId: req.query.profileId as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Patient insurance and payer cases', data });
  } catch (err) {
    next(err);
  }
});

// GET /patient-portal/billing
router.get('/billing', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await patientPortalService.getPatientBills(req.user!.userId, req.user!.email, {
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      tenantId: req.query.tenantId as string | undefined,
      profileId: req.query.profileId as string | undefined,
    });
    sendResponse({ res, statusCode: 200, message: 'Patient bills', data: result.data });
  } catch (err) {
    next(err);
  }
});

// ────────────────────────────────────────────────────────────
// Payment
// ────────────────────────────────────────────────────────────

// GET /patient-portal/payment-info?tenantId=xxx
router.get('/payment-info', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const tenantId = req.query.tenantId as string;
    if (!tenantId) { sendResponse({ res, statusCode: 400, message: 'tenantId is required' }); return; }
    const result = await patientPortalService.getPaymentInfo(tenantId);
    sendResponse({ res, statusCode: 200, message: 'Payment info', data: result });
  } catch (err) { next(err); }
});

// POST /patient-portal/create-payment-order
router.post('/create-payment-order', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { appointmentId } = req.body;
    if (!appointmentId) {
      sendResponse({ res, statusCode: 400, message: 'appointmentId is required' });
      return;
    }
    const result = await patientPortalService.createPatientPaymentOrder(
      req.user!.userId, req.user!.email, { appointmentId },
    );
    sendResponse({ res, statusCode: 201, message: 'Payment order created', data: result });
  } catch (err) { next(err); }
});

// POST /patient-portal/verify-payment
router.post('/verify-payment', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      sendResponse({ res, statusCode: 400, message: 'razorpay_order_id, razorpay_payment_id, razorpay_signature are required' });
      return;
    }
    const result = await patientPortalService.verifyPatientPayment({
      razorpay_order_id, razorpay_payment_id, razorpay_signature,
    });
    sendResponse({ res, statusCode: 200, message: 'Payment verified', data: result });
  } catch (err) { next(err); }
});

// POST /patient-portal/create-bill-payment-order
// Pay an already-generated bill (lab / pharmacy / room / consultation) online.
// Verification reuses POST /patient-portal/verify-payment above.
router.post('/create-bill-payment-order', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { billId } = req.body;
    if (!billId) {
      sendResponse({ res, statusCode: 400, message: 'billId is required' });
      return;
    }
    const result = await patientPortalService.createPatientBillPaymentOrder(
      req.user!.userId, req.user!.email, { billId },
    );
    sendResponse({ res, statusCode: 201, message: 'Bill payment order created', data: result });
  } catch (err) { next(err); }
});

// POST /patient-portal/confirm-frontdesk-payment
router.post('/confirm-frontdesk-payment', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { appointmentId } = req.body;
    if (!appointmentId) {
      sendResponse({ res, statusCode: 400, message: 'appointmentId is required' });
      return;
    }
    const result = await patientPortalService.confirmFrontdeskPayment(
      req.user!.userId, req.user!.email, { appointmentId },
    );
    sendResponse({ res, statusCode: 201, message: 'Front desk payment confirmed', data: result });
  } catch (err) { next(err); }
});


router.post('/registration-fee',authenticate,patientportalController.getRegistrationFees)

export { router as patientPortalRoutes };







