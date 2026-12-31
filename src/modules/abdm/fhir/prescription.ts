
import { randomUUID } from "node:crypto";

const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition";
const SNOMED = "http://snomed.info/sct";

// ---- inputs (dynamic) ----
export type PrescriptionInput = {
    bundleIdentifierSystem?: string;            // default http://hip.in
    patient: {
        id:string;
        abhaNumber:string;
        mrn: string;                       // ABHA number / hospital MR no
        firstName: string;
        lastName:string;
        gender: "male" | "female" | "other" | "unknown";
        dateOfBirth?: string;                     // YYYY-MM-DD
        phone?: string;
    };
    practitioner: {
        firstName: string;
        lastName:string;
        licenseNumber?: string;
    };
    medications: {
        drugName: string;
        snomedCode?: string;                    // resolved; falls back to text
        snomedDisplay?: string;
        dosage?: string;                        // e.g. "1 tablet"
        frequency?: string;                     // e.g. "twice a day"
        duration?: string;                      // e.g. "5 days"
        route?: string;                         // e.g. "oral"
        instructions?: string;                  // e.g. "after food"
        conditionRef?: string;                  // urn:uuid of a condition below
    }[];
    conditions?: {
        id?: string;                            // optional caller id to link from meds
        snomedCode?: string;
        name: string;
    }[];
    date?: string;                              // ISO; default now
};

const now = () => new Date().toISOString();
const urn = (id: string) => `urn:uuid:${id}`;
const profile = (p: string) => ({ profile: [`${NRCES}/${p}`] });
const fullName = (p: { firstName: string; lastName?: string }) =>
    [p.firstName, p.lastName].filter(Boolean).join(" ");






export function buildPrescriptionBundle(input: PrescriptionInput) {
    const timestamp = input.date ?? now();
    const patientName = fullName(input.patient);
    const practitionerName = fullName(input.practitioner);

    // --- ids ---
    const bundleId = randomUUID();
    const compId   = randomUUID();
    const patId    = randomUUID();
    const pracId   = randomUUID();

    // --- Conditions (built first so meds can reference them) ---
    const condIdByKey = new Map<string, string>();
    const conditionResources = (input.conditions ?? []).map((c) => {
        const id = randomUUID();
        if (c.id) condIdByKey.set(c.id, id);
        return {
            fullUrl: urn(id),
            resource: {
                resourceType: "Condition",
                id,
                meta: profile("Condition"),
                clinicalStatus: {
                    coding: [{
                        system: "http://terminology.hl7.org/CodeSystem/condition-clinical",
                        code: "active", display: "Active",
                    }],
                },
                code: {
                    ...(c.snomedCode
                        ? { coding: [{ system: SNOMED, code: c.snomedCode, display: c.name }] }
                        : {}),
                    text: c.name,
                },
                subject: { reference: urn(patId), display: patientName },
            },
        };
    });

    // --- MedicationRequests ---
    const medResources = input.medications.map((m) => {
        const id = randomUUID();
        const dosageText = [m.dosage, m.frequency, m.duration, m.route, m.instructions].filter(Boolean).join(" ");
        const reason = m.conditionRef && condIdByKey.get(m.conditionRef);
        return {
            fullUrl: urn(id),
            resource: {
                resourceType: "MedicationRequest",
                id,
                meta: profile("MedicationRequest"),
                status: "active",
                intent: "order",
                medicationCodeableConcept: {
                    ...(m.snomedCode
                        ? { coding: [{ system: SNOMED, code: m.snomedCode, display: m.snomedDisplay ?? m.drugName }] }
                        : {}),
                    text: m.drugName,
                },
                subject: { reference: urn(patId), display: patientName },
                authoredOn: timestamp.slice(0, 10),
                requester: { reference: urn(pracId), display: practitionerName },
                ...(reason ? { reasonReference: [{ reference: urn(reason) }] } : {}),
                ...(dosageText ? { dosageInstruction: [{ text: dosageText }] } : {}),
            },
        };
    });

    // --- Composition (index; always first entry) ---
    const composition = {
        fullUrl: urn(compId),
        resource: {
            resourceType: "Composition",
            id: compId,
            meta: profile("PrescriptionRecord"),
            language: "en-IN",
            identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
            status: "final",
            type: {
                coding: [{ system: SNOMED, code: "440545006", display: "Prescription record" }],
                text: "Prescription record",
            },
            subject: { reference: urn(patId), display: patientName },
            date: timestamp,
            author: [{ reference: urn(pracId), display: practitionerName }],
            title: "Prescription record",
            section: [{
                title: "Prescription record",
                code: { coding: [{ system: SNOMED, code: "440545006", display: "Prescription record" }] },
                entry: medResources.map((e) => ({ reference: e.fullUrl, type: "MedicationRequest" })),
            }],
        },
    };

    // --- Patient ---
    const patient = {
        fullUrl: urn(patId),
        resource: {
            resourceType: "Patient",
            id: patId,
            meta: profile("Patient"),
            identifier: [{
                type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MR", display: "Medical record number" }] },
                system: "https://healthid.ndhm.gov.in",
                value: input.patient.abhaNumber,
            }],
            name: [{ text: patientName }],
            ...(input.patient.phone ? { telecom: [{ system: "phone", value: input.patient.phone, use: "home" }] } : {}),
            gender: input.patient.gender,
            ...(input.patient.dateOfBirth ? { birthDate: input.patient.dateOfBirth } : {}),
        },
    };

    // --- Practitioner ---
    const practitioner = {
        fullUrl: urn(pracId),
        resource: {
            resourceType: "Practitioner",
            id: pracId,
            meta: profile("Practitioner"),
            ...(input.practitioner.licenseNumber
                ? { identifier: [{
                        type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MD", display: "Medical License number" }] },
                        system: "https://doctor.ndhm.gov.in",
                        value: input.practitioner.licenseNumber,
                    }] }
                : {}),
            name: [{ text: practitionerName }],
        },
    };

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
        entry: [composition, patient, practitioner, ...medResources, ...conditionResources],
    };
}
