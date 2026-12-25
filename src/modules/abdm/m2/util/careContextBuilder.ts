import { prisma } from "../../../../config/database";

// One care context = a pointer (reference) to a patient's record, NOT the data itself.
// The data is only built + pushed later in M3 when an HIU requests it.
export type CareContext = {
    referenceNumber: string;   // the record's id — resolve to real data in M3
    display: string;
};

export type PatientCareContext = {
    referenceNumber: string;   // patient MRN (HIP's own patient id)
    display: string;           // patient name
    careContexts: CareContext[];
    hiType:
    | "Prescription"
    | "OPConsultation"
    | "Invoice"
    | "DiagnosticReport"
    | "DischargeSummary"
    | "WellnessRecord"
    | "ImmunizationRecord"
    | "HealthDocumentRecord";
    count: number;
};

// Build the care-context list for a patient from their actual records in the EMR.
// Each record type the patient has becomes one entry with its hiType.
export const buildPatientCareContexts = async (
    patientId: string
): Promise<PatientCareContext[]> => {
    const patient = await prisma.patient.findUnique({ where: { id: patientId } });
    if (!patient) return [];

    const patientRef = patient.id;   // HIP's internal patient id (stable)
    const name = [patient.firstName, patient.lastName].filter(Boolean).join(" ") || patientRef;

    const out: PatientCareContext[] = [];

    const add = (
        hiType: PatientCareContext["hiType"],
        label: string,
        records: { id: string; createdAt: Date }[]
    ) => {
        if (!records.length) return;
        out.push({
            referenceNumber: patientRef,
            display: name,
            hiType,
            count: records.length,
            careContexts: records.map((r) => ({
                referenceNumber: r.id,
                // date + time + short id suffix, so records on the same day are distinguishable
                display: `${label} ${r.createdAt.toISOString().slice(0, 16).replace("T", " ")} #${r.id.slice(0, 6)}`,
            })),
        });
    };

    const [prescriptions, visits, bills, labs, discharges, vitals] = await Promise.all([
        prisma.prescription.findMany({ where: { patientId }, select: { id: true, createdAt: true } }),
        prisma.visit.findMany({ where: { patientId }, select: { id: true, createdAt: true } }),
        prisma.bill.findMany({ where: { patientId }, select: { id: true, createdAt: true } }),
        prisma.labReport.findMany({ where: { patientId }, select: { id: true, createdAt: true } }),
        prisma.dischargeSummary.findMany({ where: { patientId }, select: { id: true, createdAt: true } }),
        prisma.vital.findMany({ where: { patientId }, select: { id: true, recordedAt: true } }),
    ]);

    add("Prescription", "Prescription", prescriptions);
    add("OPConsultation", "OP Consultation", visits);
    add("Invoice", "Invoice", bills);
    add("DiagnosticReport", "Lab Report", labs);
    add("DischargeSummary", "Discharge Summary", discharges);
    add("WellnessRecord", "Wellness Record", vitals.map(v => ({ id: v.id, createdAt: v.recordedAt })));

    // TODO: add when these tables exist in the HIMS:
    //   add("ImmunizationRecord", "Immunization", immunizations);
    //   add("HealthDocumentRecord", "Document", healthDocuments);

    return out;
};
