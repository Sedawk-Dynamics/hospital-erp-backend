// NRCeS Wellness Record document bundle builder.
// Mostly Observations grouped into sections (vitals, measurements, etc).
// Pure function: map your DB rows -> these inputs, then call build.
// Codes are text-now / code-ready: pass loincCode or snomedCode to emit coding[].
import { randomUUID } from "node:crypto";
const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition";
const SNOMED = "http://snomed.info/sct";
const LOINC = "http://loinc.org";
const OBS_CATEGORY = "http://terminology.hl7.org/CodeSystem/observation-category";

// ---- inputs (dynamic) ----
type Coded = { text: string; loincCode?: string; snomedCode?: string; display?: string };
type Obs = { name: Coded; valueQuantity?: { value: number; unit: string }; valueText?: string };

export type WellnessRecordInput = {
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
    author?: {
        firstName: string;
        lastName?: string;
        licenseNumber?: string;
    };
    // --- optional observation sections ---
    vitalSigns?: Obs[];
    bodyMeasurement?: Obs[];
    physicalActivity?: Obs[];
    generalAssessment?: Obs[];
    womenHealth?: Obs[];
    lifestyle?: Obs[];
    documents?: { contentType: string; data: string; title?: string; typeText?: string; language?: string }[];
};

const now = () => new Date().toISOString();
const urn = (id: string) => `urn:uuid:${id}`;
const profile = (p: string) => ({ profile: [`${NRCES}/${p}`] });
const fullName = (p: { firstName: string; lastName?: string }) =>
    [p.firstName, p.lastName].filter(Boolean).join(" ");
const codeable = (c: Coded) => {
    const coding =
        c.loincCode ? [{ system: LOINC, code: c.loincCode, display: c.display ?? c.text }]
        : c.snomedCode ? [{ system: SNOMED, code: c.snomedCode, display: c.display ?? c.text }]
        : undefined;
    return { ...(coding ? { coding } : {}), text: c.text };
};
const section = (title: string, refs: string[]) => ({ title, entry: refs.map((r) => ({ reference: r })) });







export function buildWellnessRecordBundle(input: WellnessRecordInput) {
    const timestamp = input.date ?? now();
    const patientName = fullName(input.patient);
    const authorName = input.author ? fullName(input.author) : undefined;

    const bundleId = randomUUID();
    const compId = randomUUID();
    const patId = randomUUID();
    const pracId = randomUUID();

    // Build an Observation entry. category is OPTIONAL: the NRCeS WellnessRecord
    // example sets category "vital-signs" only on Vital Signs + Body Measurement,
    // and omits category on the other sections — so we match that.
    const buildObs = (category?: { code: string; display: string }) => (o: Obs) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "Observation", id, meta: profile("Observation"),
            status: "final",
            ...(category ? { category: [{ coding: [{ system: OBS_CATEGORY, code: category.code, display: category.display }], text: category.display }] } : {}),
            code: codeable(o.name),
            subject: { reference: urn(patId), display: patientName },
            effectiveDateTime: timestamp,
            ...(o.valueQuantity
                ? { valueQuantity: { value: o.valueQuantity.value, unit: o.valueQuantity.unit, system: "http://unitsofmeasure.org" } }
                : o.valueText ? { valueString: o.valueText } : {}),
        } };
    };

    const VITALS = { code: "vital-signs", display: "Vital Signs" };
    const vitalSigns = (input.vitalSigns ?? []).map(buildObs(VITALS));
    const bodyMeasurement = (input.bodyMeasurement ?? []).map(buildObs(VITALS));
    const physicalActivity = (input.physicalActivity ?? []).map(buildObs());   // no category (per NRCeS example)
    const generalAssessment = (input.generalAssessment ?? []).map(buildObs());
    const womenHealth = (input.womenHealth ?? []).map(buildObs());
    const lifestyle = (input.lifestyle ?? []).map(buildObs());

    // --- Document Reference(s) ---
    const documents = (input.documents ?? []).map((doc) => {
        const id = randomUUID();
        return { fullUrl: urn(id), resource: {
            resourceType: "DocumentReference", id, meta: profile("DocumentReference"),
            status: "current", docStatus: "final",
            type: { text: doc.typeText ?? "Wellness Record" },
            subject: { reference: urn(patId), display: patientName },
            content: [{ attachment: {
                contentType: doc.contentType, language: doc.language ?? "en-IN", data: doc.data,
                ...(doc.title ? { title: doc.title } : {}), creation: timestamp,
            } }],
        } };
    });

    // --- Composition sections (only ones with data) ---
    const sections: Record<string, unknown>[] = [];
    if (vitalSigns.length)        sections.push(section("Vital Signs", vitalSigns.map((e) => e.fullUrl)));
    if (bodyMeasurement.length)   sections.push(section("Body Measurement", bodyMeasurement.map((e) => e.fullUrl)));
    if (physicalActivity.length)  sections.push(section("Physical Activity", physicalActivity.map((e) => e.fullUrl)));
    if (generalAssessment.length) sections.push(section("General Assessment", generalAssessment.map((e) => e.fullUrl)));
    if (womenHealth.length)       sections.push(section("Women Health", womenHealth.map((e) => e.fullUrl)));
    if (lifestyle.length)         sections.push(section("Lifestyle", lifestyle.map((e) => e.fullUrl)));
    if (documents.length)         sections.push(section("Document Reference", documents.map((e) => e.fullUrl)));

    // --- Composition (index; always first entry) ---
    const composition = { fullUrl: urn(compId), resource: {
        resourceType: "Composition", id: compId, meta: profile("WellnessRecord"),
        language: "en-IN",
        identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
        status: "final",
        type: { text: "Wellness Record" },
        subject: { reference: urn(patId), display: patientName },
        date: timestamp,
        ...(authorName ? { author: [{ reference: urn(pracId), display: authorName }] } : {}),
        title: "Wellness Record",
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
            ...vitalSigns,
            ...bodyMeasurement,
            ...physicalActivity,
            ...generalAssessment,
            ...womenHealth,
            ...lifestyle,
            ...documents,
        ],
    };
}
