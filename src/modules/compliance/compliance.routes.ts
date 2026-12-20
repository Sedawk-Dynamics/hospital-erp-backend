import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { requirePermission, requireRoles } from '../../middleware/authorize';
import { validate } from '../../middleware/validate';
import {
  createTicketSchema,
  getTicketsQuerySchema,
  ticketIdParamSchema,
  updateTicketSchema,
  assignTicketSchema,
  closeTicketSchema,
  submitFeedbackSchema,
  getFeedbackQuerySchema,
  feedbackIdParamSchema,
  respondToFeedbackSchema,
  getAuditLogsQuerySchema,
  auditLogIdParamSchema,
  auditLogsByEntitySchema,
  createComplianceDocSchema,
  getComplianceDocsQuerySchema,
  complianceDocIdParamSchema,
  updateComplianceDocSchema,
  approveComplianceDocSchema,
  bookEmergencyOtSchema,
  createOtRequestSchema,
  emergencyRoomsSchema,
  getOtRequestsQuerySchema,
  otRequestIdParamSchema,
  approveOtRequestSchema,
  scheduleOtSchema,
  otScheduleResponseSchema,
  updateOtRequestSchema,
  otAnalyticsQuerySchema,
  createOtSchema,
  updateOtSchema,
  updateOtSettingsSchema,
  otIdParamSchema,
  otCalendarSchema,
  recordOtConsentSchema,
  saveAnaesthesiaDraftSchema,
  submitAnaesthesiaCheckSchema,
  otRoomHoursSchema,
  createOtBlockSchema,
  removeOtBlockSchema,
  reportIncidentSchema,
  getIncidentsQuerySchema,
  incidentIdParamSchema,
  updateIncidentSchema,
  investigateIncidentSchema,
  closeIncidentSchema,
} from './compliance.validation';
import * as controller from './compliance.controller';

export const complianceRoutes = Router();

// --- Tickets ---
complianceRoutes.post('/tickets', authenticate, requirePermission('tickets', 'create'), validate(createTicketSchema), controller.createTicket);
complianceRoutes.get('/tickets', authenticate, requirePermission('tickets', 'read'), validate(getTicketsQuerySchema), controller.getTickets);
complianceRoutes.get('/tickets/:id', authenticate, requirePermission('tickets', 'read'), validate(ticketIdParamSchema), controller.getTicketById);
complianceRoutes.put('/tickets/:id', authenticate, requirePermission('tickets', 'update'), validate(updateTicketSchema), controller.updateTicket);
complianceRoutes.patch('/tickets/:id/assign', authenticate, requirePermission('tickets', 'update'), validate(assignTicketSchema), controller.assignTicket);
complianceRoutes.patch('/tickets/:id/close', authenticate, requirePermission('tickets', 'approve'), validate(closeTicketSchema), controller.closeTicket);

// --- Feedback ---
complianceRoutes.post('/feedback', authenticate, requirePermission('compliance', 'create'), validate(submitFeedbackSchema), controller.submitFeedback);
complianceRoutes.get('/feedback', authenticate, requirePermission('compliance', 'read'), validate(getFeedbackQuerySchema), controller.getFeedback);
complianceRoutes.get('/feedback/:id', authenticate, requirePermission('compliance', 'read'), validate(feedbackIdParamSchema), controller.getFeedbackById);
complianceRoutes.post('/feedback/:id/respond', authenticate, requirePermission('compliance', 'update'), validate(respondToFeedbackSchema), controller.respondToFeedback);

// --- Audit Logs (read + export only --- logs are immutable) ---
complianceRoutes.get('/audit-logs', authenticate, requirePermission('audit_logs', 'read'), validate(getAuditLogsQuerySchema), controller.getAuditLogs);
complianceRoutes.get('/audit-logs/:id', authenticate, requirePermission('audit_logs', 'read'), validate(auditLogIdParamSchema), controller.getAuditLogById);
complianceRoutes.get('/audit-logs/entity/:entityType/:entityId', authenticate, requirePermission('audit_logs', 'read'), validate(auditLogsByEntitySchema), controller.getAuditLogsByEntity);

// --- Compliance Documents ---
complianceRoutes.post('/documents', authenticate, requirePermission('compliance', 'create'), validate(createComplianceDocSchema), controller.createComplianceDoc);
complianceRoutes.get('/documents', authenticate, requirePermission('compliance', 'read'), validate(getComplianceDocsQuerySchema), controller.getComplianceDocs);
complianceRoutes.get('/documents/:id', authenticate, requirePermission('compliance', 'read'), validate(complianceDocIdParamSchema), controller.getComplianceDocById);
complianceRoutes.put('/documents/:id', authenticate, requirePermission('compliance', 'update'), validate(updateComplianceDocSchema), controller.updateComplianceDoc);
complianceRoutes.patch('/documents/:id/approve', authenticate, requirePermission('compliance', 'approve'), validate(approveComplianceDocSchema), controller.approveComplianceDoc);

// --- OT Requests ---
// This is the live OT booking system: the OT module, the doctor's OT list and
// OT kit issue all read from here. (The parallel /clinical/ot-requests routes
// write the same table but nothing reads them.)
// Analytics endpoint comes first so it's not shadowed by the `:id` matcher.
complianceRoutes.get('/ot-requests/analytics', authenticate, requirePermission('ot_requests', 'read'), validate(otAnalyticsQuerySchema), controller.otAnalytics);
complianceRoutes.post('/ot-requests', authenticate, requirePermission('ot_requests', 'create'), validate(createOtRequestSchema), controller.createOTRequest);
complianceRoutes.get('/ot-requests', authenticate, requirePermission('ot_requests', 'read'), validate(getOtRequestsQuerySchema), controller.getOTRequests);
complianceRoutes.get('/ot-requests/:id', authenticate, requirePermission('ot_requests', 'read'), validate(otRequestIdParamSchema), controller.getOTRequestById);
complianceRoutes.patch('/ot-requests/:id', authenticate, requirePermission('ot_requests', 'update'), validate(updateOtRequestSchema), controller.updateOTRequest);
// What still stops this surgery from starting. The PATCH above enforces it.
complianceRoutes.get('/ot-requests/:id/start-check', authenticate, requirePermission('ot_requests', 'update'), validate(otRequestIdParamSchema), controller.getOtStartCheck);
// Emergency OT: a doctor takes a room that is free now.
complianceRoutes.get('/ot-emergency/rooms', authenticate, requirePermission('ot_requests', 'create'), validate(emergencyRoomsSchema), controller.getEmergencyOtRooms);
complianceRoutes.post('/ot-emergency', authenticate, requirePermission('ot_requests', 'create'), validate(bookEmergencyOtSchema), controller.bookEmergencyOtRoom);
// Approving and scheduling a theatre: the OT desk (hospital admin) and doctors.
complianceRoutes.patch('/ot-requests/:id/approve', authenticate, requirePermission('ot_requests', 'approve'), validate(approveOtRequestSchema), controller.approveOTRequest);
complianceRoutes.patch('/ot-requests/:id/schedule', authenticate, requirePermission('ot_requests', 'approve'), validate(scheduleOtSchema), controller.scheduleOT);
// The doctor's side of the reschedule loop — accept the proposed slot, ask for
// another time, or cancel. Gated on `update`; the service checks the caller
// actually owns the request.
complianceRoutes.patch('/ot-requests/:id/respond', authenticate, requirePermission('ot_requests', 'update'), validate(otScheduleResponseSchema), controller.respondToOtSchedule);

// Patients sign in the patient portal. These are for the hospital admin, who
// helps patients without portal access. Everyone else, doctors included, sees
// only whether it was agreed or refused, on the OT list.
const consentDesk = requireRoles('admin', 'hospital_manager', 'super_admin');
complianceRoutes.get('/ot-requests/:id/consent', authenticate, consentDesk, requirePermission('ot_requests', 'update'), validate(otRequestIdParamSchema), controller.getOtConsent);
complianceRoutes.post('/ot-requests/:id/consent', authenticate, consentDesk, requirePermission('ot_requests', 'update'), validate(recordOtConsentSchema), controller.recordOtConsent);

// The anaesthetist's check. The service lets in only the anaesthetist named on
// the case (and, for the report, its surgeon), so a hospital admin gets a 403
// here like everyone else.
complianceRoutes.get('/ot-anaesthesia/cases', authenticate, requirePermission('ot_requests', 'read'), controller.listAnaesthesiaCases);
complianceRoutes.get('/ot-requests/:id/anaesthesia-check', authenticate, requirePermission('ot_requests', 'read'), validate(otRequestIdParamSchema), controller.getAnaesthesiaCheck);
complianceRoutes.get('/ot-requests/:id/anaesthesia-report', authenticate, requirePermission('ot_requests', 'read'), validate(otRequestIdParamSchema), controller.getAnaesthesiaReport);
complianceRoutes.put('/ot-requests/:id/anaesthesia-check/draft', authenticate, requirePermission('ot_requests', 'update'), validate(saveAnaesthesiaDraftSchema), controller.saveAnaesthesiaDraft);
complianceRoutes.post('/ot-requests/:id/anaesthesia-check', authenticate, requirePermission('ot_requests', 'update'), validate(submitAnaesthesiaCheckSchema), controller.submitAnaesthesiaCheck);

// --- OT scheduling preferences (per tenant) ---
complianceRoutes.get('/ot-settings', authenticate, controller.getOtSchedulingSettings);
complianceRoutes.put('/ot-settings', authenticate, validate(updateOtSettingsSchema), controller.updateOtSchedulingSettings);

// --- Operating Theaters (rooms) CRUD ---
complianceRoutes.get('/operating-theaters', authenticate, controller.listOperatingTheaters);
complianceRoutes.post('/operating-theaters', authenticate, validate(createOtSchema), controller.createOperatingTheater);
complianceRoutes.put('/operating-theaters/:id', authenticate, validate(updateOtSchema), controller.updateOperatingTheater);
complianceRoutes.delete('/operating-theaters/:id', authenticate, validate(otIdParamSchema), controller.deleteOperatingTheater);
// Room calendar: anyone who can see OT bookings reads it; the service lets only
// the hospital admin change the hours or block time.
complianceRoutes.get('/operating-theaters/:id/calendar', authenticate, requirePermission('ot_requests', 'read'), validate(otCalendarSchema), controller.getOtRoomCalendar);
complianceRoutes.put('/operating-theaters/:id/hours', authenticate, validate(otRoomHoursSchema), controller.setOtRoomHours);
complianceRoutes.post('/operating-theaters/:id/blocks', authenticate, validate(createOtBlockSchema), controller.createOtRoomBlock);
complianceRoutes.delete('/operating-theaters/:id/blocks/:blockId', authenticate, validate(removeOtBlockSchema), controller.removeOtRoomBlock);

// --- Incidents ---
complianceRoutes.post('/incidents', authenticate, validate(reportIncidentSchema), controller.reportIncident);
complianceRoutes.get('/incidents', authenticate, validate(getIncidentsQuerySchema), controller.getIncidents);
complianceRoutes.get('/incidents/:id', authenticate, validate(incidentIdParamSchema), controller.getIncidentById);
complianceRoutes.put('/incidents/:id', authenticate, validate(updateIncidentSchema), controller.updateIncident);
complianceRoutes.patch('/incidents/:id/investigate', authenticate, validate(investigateIncidentSchema), controller.investigateIncident);
complianceRoutes.patch('/incidents/:id/close', authenticate, validate(closeIncidentSchema), controller.closeIncident);
