// NRCeS OP Consultation document bundle builder.
// Pure function: map your DB rows -> these inputs, then call build.
// Each clinical section is OPTIONAL: pass it only when the visit has that data;
// an empty/absent group is dropped from BOTH section[] and the entries.
// Clinical codes are text-now / code-ready: pass snomedCode to emit coding[].
import { randomUUID } from "node:crypto";

const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition";
const SNOMED = "http://snomed.info/sct";

// ---- inputs (dynamic) ----
type Coded = { text: string; snomedCode?: string; snomedDisplay?: string };

export type OPConsultationInput = {
    bundleIdentifierSystem?: string;            // default http://hip.in
    date?: string;                              // ISO; default now
    patient: {
        abhaNumber: string;
        firstName: string;
        lastName?: string;
        gender: "male" | "female" | "other" | "unknown";
        dateOfBirth?: string;                   // YYYY-MM-DD
        phone?: string;
    };
    practitioner: {
        firstName: string;
        lastName?: string;
        licenseNumber?: string;
    };
    organization?: {
        name: string;
        facilityId?: string;                    // ABDM facility (PRN)
        phone?: string;
    };
    encounter?: {
        start?: string;                         // ISO; default = date
    };
    // --- optional clinical sections ---
    chiefComplaints?: Coded[];                  // -> Condition
    allergies?: Coded[];                        // -> AllergyIntolerance
    medicalHistory?: Coded[];                   // -> Condition
    investigations?: Coded[];                   // -> ServiceRequest
    medications?: {
        drugName: string; snomedCode?: string; snomedDisplay?: string;
        dosage?: string; frequency?: string; duration?: string;
    }[];                                        // -> MedicationRequest
    procedures?: (Coded & { performedDate?: string })[];  // -> Procedure
    followUps?: { start: string; end?: string }[];        // -> Appointment
};

const now = () => new Date().toISOString();
const urn = (id: string) => `urn:uuid:${id}`;
const profile = (p: string) => ({ profile: [`${NRCES}/${p}`] });
const fullName = (p: { firstName: string; lastName?: string }) =>
    [p.firstName, p.lastName].filter(Boolean).join(" ");
// SNOMED coding when a code is supplied, always a text; drops coding when absent.
const codeable = (c: Coded) => ({
    ...(c.snomedCode ? { coding: [{ system: SNOMED, code: c.snomedCode, display: c.snomedDisplay ?? c.text }] } : {}),
    text: c.text,
});
const section = (title: string, code: string, display: string, refs: string[]) => ({
    title,
    code: { coding: [{ system: SNOMED, code, display }] },
    entry: refs.map((r) => ({ reference: r })),
});









export function buildOPConsultationBundle(input: OPConsultationInput) {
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

    // --- Allergies -> AllergyIntolerance ---
    const allergies = (input.allergies ?? []).map((c) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "AllergyIntolerance", id, meta: profile("AllergyIntolerance"),
            clinicalStatus: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical", code: "active", display: "Active" }] },
            verificationStatus: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/allergyintolerance-verification", code: "confirmed", display: "Confirmed" }] },
            code: codeable(c), patient: { reference: urn(patId), display: patientName },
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

    // --- Investigation Advice -> ServiceRequest ---
    const investigations = (input.investigations ?? []).map((c) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "ServiceRequest", id, meta: profile("ServiceRequest"),
            status: "active", intent: "order",
            code: codeable(c), subject: { reference: urn(patId), display: patientName },
            authoredOn: timestamp.slice(0, 10),
        } };
    });

    // --- Medications -> MedicationRequest ---
    const medications = (input.medications ?? []).map((m) => {
        const id = randomUUID();
        const dosageText = [m.dosage, m.frequency, m.duration].filter(Boolean).join(" ");
        return { fullUrl: urn(id), resource: {
            resourceType: "MedicationRequest", id, meta: profile("MedicationRequest"),
            status: "active", intent: "order",
            medicationCodeableConcept: codeable({ text: m.drugName, snomedCode: m.snomedCode, snomedDisplay: m.snomedDisplay }),
            subject: { reference: urn(patId), display: patientName },
            authoredOn: timestamp.slice(0, 10),
            requester: { reference: urn(pracId), display: practitionerName },
            ...(dosageText ? { dosageInstruction: [{ text: dosageText }] } : {}),
        } };
    });

    // --- Procedure -> Procedure ---
    const procedures = (input.procedures ?? []).map((p) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "Procedure", id, meta: profile("Procedure"),
            status: "completed", code: codeable(p),
            subject: { reference: urn(patId), display: patientName },
            performedDateTime: p.performedDate ?? timestamp.slice(0, 10),
        } };
    });

    // --- Follow Up -> Appointment (no clinical SNOMED) ---
    const followUps = (input.followUps ?? []).map((f) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "Appointment", id, meta: profile("Appointment"),
            status: "booked", start: f.start, end: f.end ?? f.start,
            participant: [{ actor: { reference: urn(patId), display: patientName }, status: "accepted" }],
        } };
    });

    // --- Composition sections (only the ones with data) ---
    const sections: Record<string, unknown>[] = [];
    if (chiefComplaints.length) sections.push(section("Chief complaints", "422843007", "Chief complaint section", chiefComplaints.map((e) => e.fullUrl)));
    if (allergies.length)       sections.push(section("Allergies", "722446000", "Allergy record", allergies.map((e) => e.fullUrl)));
    if (medicalHistory.length)  sections.push(section("Medical History", "371529009", "History and physical report", medicalHistory.map((e) => e.fullUrl)));
    if (investigations.length)  sections.push(section("Investigation Advice", "721963009", "Order document", investigations.map((e) => e.fullUrl)));
    if (medications.length)     sections.push(section("Medications", "721912009", "Medication summary document", medications.map((e) => e.fullUrl)));
    if (procedures.length)      sections.push(section("Procedure", "371525003", "Clinical procedure report", procedures.map((e) => e.fullUrl)));
    if (followUps.length)       sections.push(section("Follow Up", "736271009", "Outpatient care plan", followUps.map((e) => e.fullUrl)));

    // --- Composition (index; always first entry) ---
    const composition = { fullUrl: urn(compId), resource: {
        resourceType: "Composition", id: compId, meta: profile("OPConsultRecord"),
        language: "en-IN",
        identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
        status: "final",
        type: { coding: [{ system: SNOMED, code: "371530004", display: "Clinical consultation report" }], text: "Clinical consultation report" },
        subject: { reference: urn(patId), display: patientName },
        encounter: { reference: urn(encId) },
        date: timestamp,
        author: [{ reference: urn(pracId), display: practitionerName }],
        title: "OP Consultation",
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
        class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB", display: "ambulatory" },
        subject: { reference: urn(patId), display: patientName },
        period: { start: input.encounter?.start ?? timestamp },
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
            ...allergies,
            ...medicalHistory,
            ...investigations,
            ...medications,
            ...procedures,
            ...followUps,
        ],
    };
}
