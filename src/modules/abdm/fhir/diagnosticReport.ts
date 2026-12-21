// NRCeS Diagnostic Report document bundle builder.
// Pure function: map your DB rows -> these inputs, then call build.
// Codes are text-now / code-ready: pass snomedCode or loincCode to emit coding[].
// Lab results can go as discrete Observations (result[]) and/or a PDF
// (presentedForm). Pass whichever you have.
import { randomUUID } from "node:crypto";

const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition";
const SNOMED = "http://snomed.info/sct";
const LOINC = "http://loinc.org";

// ---- inputs (dynamic) ----
type Coded = { text: string; snomedCode?: string; loincCode?: string; display?: string };

export type DiagnosticReportInput = {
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
    interpreter?: {                             // reporting doctor -> resultsInterpreter
        firstName: string;
        lastName?: string;
        licenseNumber?: string;
    };
    lab?: {                                     // performing lab -> performer (Organization)
        name: string;
        facilityId?: string;
        phone?: string;
    };
    report: {
        test: Coded;                            // what was tested (LOINC/SNOMED/text)
        status?: string;                        // default "final"
        conclusion?: string;
        issued?: string;                        // ISO; default = date
    };
    observations?: {                            // discrete result values -> Observation
        name: Coded;
        valueText?: string;
        valueQuantity?: { value: number; unit: string };
    }[];
    attachments?: {                             // report files -> presentedForm
        contentType: string;                    // e.g. "application/pdf"
        data: string;                           // base64
        language?: string;
    }[];
};

const now = () => new Date().toISOString();
const urn = (id: string) => `urn:uuid:${id}`;
const profile = (p: string) => ({ profile: [`${NRCES}/${p}`] });
const fullName = (p: { firstName: string; lastName?: string }) =>
    [p.firstName, p.lastName].filter(Boolean).join(" ");
// Prefers LOINC, then SNOMED; always carries text. Drops coding when neither code given.
const codeable = (c: Coded) => {
    const coding =
        c.loincCode ? [{ system: LOINC, code: c.loincCode, display: c.display ?? c.text }]
        : c.snomedCode ? [{ system: SNOMED, code: c.snomedCode, display: c.display ?? c.text }]
        : undefined;
    return { ...(coding ? { coding } : {}), text: c.text };
};







export function buildDiagnosticReportBundle(input: DiagnosticReportInput) {
    const timestamp = input.date ?? now();
    const issued = input.report.issued ?? timestamp;
    const patientName = fullName(input.patient);
    const interpreterName = input.interpreter ? fullName(input.interpreter) : undefined;
    const bundleId = randomUUID();
    const compId = randomUUID();
    const patId = randomUUID();
    const pracId = randomUUID();
    const orgId = randomUUID();
    const reportId = randomUUID();

    // --- Observations (discrete result values) ---
    const observations = (input.observations ?? []).map((o) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "Observation", id, meta: profile("Observation"),
            status: "final",
            code: codeable(o.name),
            subject: { reference: urn(patId), display: patientName },
            ...(o.valueQuantity
                ? { valueQuantity: { value: o.valueQuantity.value, unit: o.valueQuantity.unit, system: "http://unitsofmeasure.org" } }
                : o.valueText ? { valueString: o.valueText } : {}),
        } };
    });

    // --- DiagnosticReport (the core result) ---
    const report = { fullUrl: urn(reportId), resource: {
        resourceType: "DiagnosticReport", id: reportId, meta: profile("DiagnosticReport"),
        status: input.report.status ?? "final",
        code: codeable(input.report.test),
        subject: { reference: urn(patId), display: patientName },
        issued,
        ...(input.lab ? { performer: [{ reference: urn(orgId), display: input.lab.name }] } : {}),
        ...(interpreterName ? { resultsInterpreter: [{ reference: urn(pracId), display: interpreterName }] } : {}),
        ...(observations.length ? { result: observations.map((e) => ({ reference: e.fullUrl })) } : {}),
        ...(input.report.conclusion ? { conclusion: input.report.conclusion } : {}),
        ...(input.attachments?.length
            ? { presentedForm: input.attachments.map((a) => ({ contentType: a.contentType, language: a.language ?? "en-IN", data: a.data })) }
            : {}),
    } };

    // --- Composition (index; always first entry) ---
    const composition = { fullUrl: urn(compId), resource: {
        resourceType: "Composition", id: compId, meta: profile("DiagnosticReportRecord"),
        language: "en-IN",
        identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
        status: "final",
        type: { coding: [{ system: SNOMED, code: "721981007", display: "Diagnostic studies report" }], text: "Diagnostic studies report" },
        subject: { reference: urn(patId), display: patientName },
        date: timestamp,
        ...(interpreterName ? { author: [{ reference: urn(pracId), display: interpreterName }] } : {}),
        title: "Diagnostic Report",
        section: [{
            title: input.report.test.text,
            code: { coding: [{ system: SNOMED, code: "721981007", display: "Diagnostic studies report" }] },
            entry: [{ reference: urn(reportId), type: "DiagnosticReport" }],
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

    // --- Practitioner (optional interpreter) ---
    const practitioner = input.interpreter ? { fullUrl: urn(pracId), resource: {
        resourceType: "Practitioner", id: pracId, meta: profile("Practitioner"),
        ...(input.interpreter.licenseNumber
            ? { identifier: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MD", display: "Medical License number" }] },
                               system: "https://doctor.ndhm.gov.in", value: input.interpreter.licenseNumber }] }
            : {}),
        name: [{ text: interpreterName }],
    } } : null;

    // --- Organization (optional lab) ---
    const organization = input.lab ? { fullUrl: urn(orgId), resource: {
        resourceType: "Organization", id: orgId, meta: profile("Organization"),
        ...(input.lab.facilityId
            ? { identifier: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "PRN", display: "Provider number" }] },
                               system: "https://facility.ndhm.gov.in", value: input.lab.facilityId }] }
            : {}),
        name: input.lab.name,
        ...(input.lab.phone ? { telecom: [{ system: "phone", value: input.lab.phone, use: "work" }] } : {}),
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
            report,
            ...observations,
        ],
    };
}












































































