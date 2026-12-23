import { buildPrescriptionBundle } from "./prescription";
import { buildOPConsultationBundle } from "./opConsultation";
import { buildDiagnosticReportBundle } from "./diagnosticReport";
import { buildDischargeSummaryBundle } from "./dischargeSummary";
import { buildImmunizationRecordBundle } from "./immunizationRecord";
import { buildHealthDocumentRecordBundle } from "./healthDocumentRecord";
import { buildWellnessRecordBundle } from "./wellnessRecord";
import { buildInvoiceBundle } from "./invoice";

// hiType (as sent/received in ABDM consent & care-context) -> bundle builder
export const bundleBuilders = {
  Prescription: buildPrescriptionBundle,
  OPConsultation: buildOPConsultationBundle,
  DiagnosticReport: buildDiagnosticReportBundle,
  DischargeSummary: buildDischargeSummaryBundle,
  ImmunizationRecord: buildImmunizationRecordBundle,
  HealthDocumentRecord: buildHealthDocumentRecordBundle,
  WellnessRecord: buildWellnessRecordBundle,
  Invoice: buildInvoiceBundle,
} as const;


