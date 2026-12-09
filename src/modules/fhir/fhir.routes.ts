import express from "express";
import * as fhirController from './fhir.controller';
export const fhirRoutes = express.Router();


// --- Patient and Conditions --- //
fhirRoutes.get('/Patient/:id',fhirController.patientDetails);
fhirRoutes.get('/Observation',fhirController.patientObservations);
fhirRoutes.get('/DiagnosticReport',fhirController.patientDiagnosticReport);
fhirRoutes.get('/MedicationRequest',fhirController.patientMedicationRequest);
/* fhirRoutes.post('/Patient',fhirController.postPatientDetails);
fhirRoutes.put('/Patient/:id',fhirController.updatePatientDetails); */ 