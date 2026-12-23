// NRCeS Discharge Summary document bundle builder.
// Structure/sections/section-codes are taken from the abdm-docs DischargeSummary
// example. Pure function: map your DB rows -> these inputs, then call build.
// Clinical codes are text-now / code-ready: pass snomedCode to emit coding[].
import { randomUUID } from "node:crypto";

const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition";
const SNOMED = "http://snomed.info/sct";

// ---- inputs (dynamic) ----
type Coded = { text: string; snomedCode?: string; display?: string };

export type DischargeSummaryInput = {
    bundleIdentifierSystem?: string;            // default http://hip.in
    date?: string;                              // ISO; default now
    patient: {
        abhaNumber: string;
        firstName: string;
        lastName?: string;
        gender: "male" | "female" | "other" | "unknown";
        dateOfBirth?: string;
        phone?: string;
    };
    practitioner: {
        firstName: string;
        lastName?: string;
        licenseNumber?: string;
    };
    organization?: {
        name: string;
        facilityId?: string;
        phone?: string;
    };
    encounter?: {
        start?: string;                         // admission date; default = date
        end?: string;                           // discharge date
    };
    // --- optional sections ---
    chiefComplaints?: Coded[];                  // -> Condition
    medicalHistory?: Coded[];                   // -> Condition
    investigations?: { test: Coded; conclusion?: string; status?: string }[]; // -> DiagnosticReport
    procedures?: (Coded & { performedDate?: string })[];                       // -> Procedure
    medications?: { drugName: string; snomedCode?: string; display?: string; dosage?: string; frequency?: string; duration?: string }[]; // -> MedicationRequest
    carePlans?: { title: string; description?: string; category?: Coded; status?: string }[]; // -> CarePlan
    documents?: { contentType: string; data: string; title?: string; typeText?: string; language?: string }[]; // -> DocumentReference
};

const now = () => new Date().toISOString();
const urn = (id: string) => `urn:uuid:${id}`;
const profile = (p: string) => ({ profile: [`${NRCES}/${p}`] });
const fullName = (p: { firstName: string; lastName?: string }) =>
    [p.firstName, p.lastName].filter(Boolean).join(" ");
const codeable = (c: Coded) => ({
    ...(c.snomedCode ? { coding: [{ system: SNOMED, code: c.snomedCode, display: c.display ?? c.text }] } : {}),
    text: c.text,
});
const section = (title: string, code: string, display: string, refs: string[]) => ({
    title,
    code: { coding: [{ system: SNOMED, code, display }] },
    entry: refs.map((r) => ({ reference: r })),
});







export function buildDischargeSummaryBundle(input: DischargeSummaryInput) {
    const timestamp = input.date ?? now();
    const patientName = fullName(input.patient);
    const practitionerName = fullName(input.practitioner);

    const bundleId = randomUUID();
    const compId = randomUUID();
    const patId = randomUUID();
    const pracId = randomUUID();
    const orgId = randomUUID();
    const encId = randomUUID();

    // --- Chief complaints -> Condition ---
    const chiefComplaints = (input.chiefComplaints ?? []).map((c) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "Condition", id, meta: profile("Condition"),
            clinicalStatus: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: "active", display: "Active" }] },
            code: codeable(c), subject: { reference: urn(patId), display: patientName },
        } };
    });

    // --- Medical History -> Condition ---
    const medicalHistory = (input.medicalHistory ?? []).map((c) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "Condition", id, meta: profile("Condition"),
            clinicalStatus: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: "active", display: "Active" }] },
            code: codeable(c), subject: { reference: urn(patId), display: patientName },
        } };
    });

    // --- Investigations -> DiagnosticReport ---
    const investigations = (input.investigations ?? []).map((iv) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "DiagnosticReport", id, meta: profile("DiagnosticReport"),
            status: iv.status ?? "final",
            code: codeable(iv.test),
            subject: { reference: urn(patId), display: patientName },
            issued: timestamp,
            ...(iv.conclusion ? { conclusion: iv.conclusion } : {}),
        } };
    });

    // --- Procedures -> Procedure ---
    const procedures = (input.procedures ?? []).map((p) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "Procedure", id, meta: profile("Procedure"),
            status: "completed", code: codeable(p),
            subject: { reference: urn(patId), display: patientName },
            performedDateTime: p.performedDate ?? timestamp.slice(0, 10),
        } };
    });

    // --- Medications -> MedicationRequest ---
    const medications = (input.medications ?? []).map((m) => {
        const id = randomUUID();
        const dosageText = [m.dosage, m.frequency, m.duration].filter(Boolean).join(" ");
        return { fullUrl: urn(id), resource: {
            resourceType: "MedicationRequest", id, meta: profile("MedicationRequest"),
            status: "active", intent: "order",
            medicationCodeableConcept: codeable({ text: m.drugName, snomedCode: m.snomedCode, display: m.display }),
            subject: { reference: urn(patId), display: patientName },
            authoredOn: timestamp.slice(0, 10),
            requester: { reference: urn(pracId), display: practitionerName },
            ...(dosageText ? { dosageInstruction: [{ text: dosageText }] } : {}),
        } };
    });

    // --- Care Plan -> CarePlan ---
    const carePlans = (input.carePlans ?? []).map((cp) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "CarePlan", id, meta: profile("CarePlan"),
            status: cp.status ?? "active", intent: "plan",
            ...(cp.category ? { category: [codeable(cp.category)] } : {}),
            title: cp.title,
            ...(cp.description ? { description: cp.description } : {}),
            subject: { reference: urn(patId), display: patientName },
        } };
    });

    // --- Document Reference(s) ---
    const documents = (input.documents ?? []).map((doc) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "DocumentReference", id, meta: profile("DocumentReference"),
            status: "current", docStatus: "final",
            type: { text: doc.typeText ?? "Discharge summary" },
            subject: { reference: urn(patId), display: patientName },
            content: [{ attachment: {
                contentType: doc.contentType, language: doc.language ?? "en-IN", data: doc.data,
                ...(doc.title ? { title: doc.title } : {}), creation: timestamp,
            } }],
        } };
    });

    // --- Composition sections (only ones with data) ---
    const sections: Record<string, unknown>[] = [];
    if (chiefComplaints.length) sections.push(section("Chief complaints", "422843007", "Chief complaint section", chiefComplaints.map((e) => e.fullUrl)));
    if (medicalHistory.length)  sections.push(section("Medical History", "1003642006", "Past medical history section", medicalHistory.map((e) => e.fullUrl)));
    if (investigations.length)  sections.push(section("Investigations", "721981007", "Diagnostic studies report", investigations.map((e) => e.fullUrl)));
    if (procedures.length)      sections.push(section("Procedures", "1003640003", "History of past procedure section", procedures.map((e) => e.fullUrl)));
    if (medications.length)     sections.push(section("Medications", "1003606003", "Medication history section", medications.map((e) => e.fullUrl)));
    if (carePlans.length)       sections.push(section("Care Plan", "734163000", "Care plan", carePlans.map((e) => e.fullUrl)));
    if (documents.length)       sections.push(section("Document Reference", "373942005", "Discharge summary", documents.map((e) => e.fullUrl)));

    // --- Composition (index; always first entry) ---
    const composition = { fullUrl: urn(compId), resource: {
        resourceType: "Composition", id: compId, meta: profile("DischargeSummaryRecord"),
        language: "en-IN",
        identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
        status: "final",
        type: { coding: [{ system: SNOMED, code: "373942005", display: "Discharge summary" }], text: "Discharge Summary" },
        subject: { reference: urn(patId), display: patientName },
        encounter: { reference: urn(encId) },
        date: timestamp,
        author: [{ reference: urn(pracId), display: practitionerName }],
        title: "Discharge Summary",
        section: sections,
    } };

    // --- Patient ---
    const patient = { fullUrl: urn(patId), resource: {
        resourceType: "Patient", id: patId, meta: profile("Patient"),
        identifier: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MR", display: "Medical record number" }] },
                       system: "https://healthid.ndhm.gov.in", value: input.patient.abhaNumber }],
        name: [{ text: patientName }],
        ...(input.patient.phone ? { telecom: [{ system: "phone", value: input.patient.phone, use: "home" }] } : {}),
        gender: input.patient.gender,
        ...(input.patient.dateOfBirth ? { birthDate: input.patient.dateOfBirth } : {}),
    } };

    // --- Practitioner ---
    const practitioner = { fullUrl: urn(pracId), resource: {
        resourceType: "Practitioner", id: pracId, meta: profile("Practitioner"),
        ...(input.practitioner.licenseNumber
            ? { identifier: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MD", display: "Medical License number" }] },
                               system: "https://doctor.ndhm.gov.in", value: input.practitioner.licenseNumber }] }
            : {}),
        name: [{ text: practitionerName }],
    } };

    // --- Organization (optional) ---
    const organization = input.organization ? { fullUrl: urn(orgId), resource: {
        resourceType: "Organization", id: orgId, meta: profile("Organization"),
        ...(input.organization.facilityId
            ? { identifier: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "PRN", display: "Provider number" }] },
                               system: "https://facility.ndhm.gov.in", value: input.organization.facilityId }] }
            : {}),
        name: input.organization.name,
        ...(input.organization.phone ? { telecom: [{ system: "phone", value: input.organization.phone, use: "work" }] } : {}),
    } } : null;

    // --- Encounter ---
    const encounter = { fullUrl: urn(encId), resource: {
        resourceType: "Encounter", id: encId, meta: profile("Encounter"),
        status: "finished",
        class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "IMP", display: "inpatient encounter" },
        subject: { reference: urn(patId), display: patientName },
        period: { start: input.encounter?.start ?? timestamp, ...(input.encounter?.end ? { end: input.encounter.end } : {}) },
    } };

    // --- assemble ---
    return {
        resourceType: "Bundle",
        id: bundleId,
        meta: {
            versionId: "1",
            lastUpdated: timestamp,
            profile: [`${NRCES}/DocumentBundle`],
            security: [{ system: "http://terminology.hl7.org/CodeSystem/v3-Confidentiality", code: "V", display: "very restricted" }],
        },
        identifier: { system: input.bundleIdentifierSystem ?? "http://hip.in", value: bundleId },
        type: "document",
        timestamp,
        entry: [
            composition,
            patient,
            practitioner,
            ...(organization ? [organization] : []),
            encounter,
            ...chiefComplaints,
            ...medicalHistory,
            ...investigations,
            ...procedures,
            ...medications,
            ...carePlans,
            ...documents,
        ],
    };
}
