// NRCeS Health Document Record bundle builder.
// The generic wrapper for an uploaded document (any scanned file / PDF).
// Pure function: map your DB rows -> these inputs, then call build.
import { randomUUID } from "node:crypto";

const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition";
const SNOMED = "http://snomed.info/sct";

// ---- inputs (dynamic) ----
export type HealthDocumentRecordInput = {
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
    author?: {                                  // uploading doctor (optional)
        firstName: string;
        lastName?: string;
        licenseNumber?: string;
    };
    documents: {                                // one DocumentReference each
        typeText?: string;                      // e.g. "Wellness Record", "Lab report"
        contentType: string;                    // e.g. "application/pdf"
        data: string;                           // base64
        title?: string;
        language?: string;
        creation?: string;                      // ISO
    }[];
};

const now = () => new Date().toISOString();
const urn = (id: string) => `urn:uuid:${id}`;
const profile = (p: string) => ({ profile: [`${NRCES}/${p}`] });
const fullName = (p: { firstName: string; lastName?: string }) =>
    [p.firstName, p.lastName].filter(Boolean).join(" ");






export function buildHealthDocumentRecordBundle(input: HealthDocumentRecordInput) {
    const timestamp = input.date ?? now();
    const patientName = fullName(input.patient);
    const authorName = input.author ? fullName(input.author) : undefined;

    const bundleId = randomUUID();
    const compId = randomUUID();
    const patId = randomUUID();
    const pracId = randomUUID();

    // --- DocumentReference(s) ---
    const documents = input.documents.map((doc) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "DocumentReference", id, meta: profile("DocumentReference"),
            status: "current",
            docStatus: "final",
            type: { text: doc.typeText ?? "Health Document" },
            subject: { reference: urn(patId), display: patientName },
            content: [{
                attachment: {
                    contentType: doc.contentType,
                    language: doc.language ?? "en-IN",
                    data: doc.data,
                    ...(doc.title ? { title: doc.title } : {}),
                    creation: doc.creation ?? timestamp,
                },
            }],
        } };
    });

    // --- Composition (index; always first entry) ---
    const composition = { fullUrl: urn(compId), resource: {
        resourceType: "Composition", id: compId, meta: profile("HealthDocumentRecord"),
        language: "en-IN",
        identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
        status: "final",
        type: { coding: [{ system: SNOMED, code: "419891008", display: "Record artifact" }], text: "Record artifact" },
        subject: { reference: urn(patId), display: patientName },
        date: timestamp,
        ...(authorName ? { author: [{ reference: urn(pracId), display: authorName }] } : {}),
        title: "Health Document",
        section: [{
            title: "Health Document",
            entry: documents.map((e) => ({ reference: e.fullUrl, type: "DocumentReference" })),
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

    // --- Practitioner (optional author) ---
    const practitioner = input.author ? { fullUrl: urn(pracId), resource: {
        resourceType: "Practitioner", id: pracId, meta: profile("Practitioner"),
        ...(input.author.licenseNumber
            ? { identifier: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MD", display: "Medical License number" }] },
                               system: "https://doctor.ndhm.gov.in", value: input.author.licenseNumber }] }
            : {}),
        name: [{ text: authorName }],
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
            ...documents,
        ],
    };
}
