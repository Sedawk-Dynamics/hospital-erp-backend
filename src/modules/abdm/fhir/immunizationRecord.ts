// NRCeS Immunization Record document bundle builder.
// Structure/section-code are taken from the abdm-docs ImmunizationRecord example.
// Pure function: map your DB rows -> these inputs, then call build.
// Vaccine codes are text-now / code-ready: pass snomedCode to emit coding[].
import { randomUUID } from "node:crypto";

const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition";
const SNOMED = "http://snomed.info/sct";
const IMM_FORECAST = "http://terminology.hl7.org/CodeSystem/immunization-recommendation-status";

// ---- inputs (dynamic) ----
type Coded = { text: string; snomedCode?: string; display?: string };

export type ImmunizationRecordInput = {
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
    practitioner?: {
        firstName: string;
        lastName?: string;
        licenseNumber?: string;
    };
    organization?: {
        name: string;
        facilityId?: string;
        phone?: string;
    };
    immunizations: {                            // -> Immunization
        vaccine: Coded;
        occurrenceDate: string;                 // YYYY-MM-DD
        lotNumber?: string;
        primarySource?: boolean;                // default true
    }[];
    recommendations?: {                         // -> ImmunizationRecommendation
        vaccine: Coded;
        forecastCode?: string;                  // default "due"
        forecastDisplay?: string;               // default "Due"
        date?: string;                          // ISO; default = bundle date
    }[];
    documents?: { contentType: string; data: string; title?: string; typeText?: string; language?: string }[];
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

export function buildImmunizationRecordBundle(input: ImmunizationRecordInput) {
    const timestamp = input.date ?? now();
    const patientName = fullName(input.patient);
    const practitionerName = input.practitioner ? fullName(input.practitioner) : undefined;

    const bundleId = randomUUID();
    const compId = randomUUID();
    const patId = randomUUID();
    const pracId = randomUUID();
    const orgId = randomUUID();

    // --- Immunizations ---
    const immunizations = input.immunizations.map((im) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "Immunization", id, meta: profile("Immunization"),
            status: "completed",
            vaccineCode: codeable(im.vaccine),
            patient: { reference: urn(patId), display: patientName },
            occurrenceDateTime: im.occurrenceDate,
            primarySource: im.primarySource ?? true,
            ...(im.lotNumber ? { lotNumber: im.lotNumber } : {}),
        } };
    });

    // --- Immunization Recommendations (optional: next/due doses) ---
    const recommendations = (input.recommendations ?? []).map((rec) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "ImmunizationRecommendation", id, meta: profile("ImmunizationRecommendation"),
            patient: { reference: urn(patId), display: patientName },
            date: rec.date ?? timestamp,
            ...(input.organization ? { authority: { reference: urn(orgId) } } : {}),
            recommendation: [{
                vaccineCode: [codeable(rec.vaccine)],
                forecastStatus: { coding: [{ system: IMM_FORECAST, code: rec.forecastCode ?? "due", display: rec.forecastDisplay ?? "Due" }] },
            }],
        } };
    });

    // --- Document Reference(s) ---
    const documents = (input.documents ?? []).map((doc) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "DocumentReference", id, meta: profile("DocumentReference"),
            status: "current", docStatus: "final",
            type: { text: doc.typeText ?? "Immunization record" },
            subject: { reference: urn(patId), display: patientName },
            content: [{ attachment: {
                contentType: doc.contentType, language: doc.language ?? "en-IN", data: doc.data,
                ...(doc.title ? { title: doc.title } : {}), creation: timestamp,
            } }],
        } };
    });

    // --- Composition (index; always first entry). One section holds all entries. ---
    const sectionEntries = [...immunizations, ...recommendations, ...documents].map((e) => ({ reference: e.fullUrl }));
    const composition = { fullUrl: urn(compId), resource: {
        resourceType: "Composition", id: compId, meta: profile("ImmunizationRecord"),
        language: "en-IN",
        identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
        status: "final",
        type: { coding: [{ system: SNOMED, code: "41000179103", display: "Immunization record" }], text: "Immunization record" },
        subject: { reference: urn(patId), display: patientName },
        date: timestamp,
        ...(practitionerName ? { author: [{ reference: urn(pracId), display: practitionerName }] } : {}),
        title: "Immunization record",
        section: [{
            title: "Immunization record",
            code: { coding: [{ system: SNOMED, code: "41000179103", display: "Immunization record" }] },
            entry: sectionEntries,
        }],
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

    // --- Practitioner (optional) ---
    const practitioner = input.practitioner ? { fullUrl: urn(pracId), resource: {
        resourceType: "Practitioner", id: pracId, meta: profile("Practitioner"),
        ...(input.practitioner.licenseNumber
            ? { identifier: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MD", display: "Medical License number" }] },
                               system: "https://doctor.ndhm.gov.in", value: input.practitioner.licenseNumber }] }
            : {}),
        name: [{ text: practitionerName }],
    } } : null;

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
            ...(practitioner ? [practitioner] : []),
            ...(organization ? [organization] : []),
            ...immunizations,
            ...recommendations,
            ...documents,
        ],
    };
}
