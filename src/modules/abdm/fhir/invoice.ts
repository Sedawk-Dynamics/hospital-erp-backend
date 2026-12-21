// NRCeS Invoice document bundle builder.
// Pure function: map your DB rows -> these inputs, then call build.
// Each line item -> one ChargeItem (+ its Medication/product) + priceComponents
// on the Invoice.lineItem. Totals are passed in (caller computes).
import { randomUUID } from "node:crypto";

const NRCES = "https://nrces.in/ndhm/fhir/r4/StructureDefinition";
const SNOMED = "http://snomed.info/sct";
const BILLING = "https://nrces.in/ndhm/fhir/r4/CodeSystem/ndhm-billing-codes";
const PRICECOMP = "https://nrces.in/ndhm/fhir/r4/CodeSystem/ndhm-price-components";

// ---- inputs (dynamic) ----
export type InvoiceInput = {
    bundleIdentifierSystem?: string;            // default http://hip.in
    date?: string;                              // ISO; default now
    currency?: string;                          // default INR
    patient: {
        abhaNumber: string;
        firstName: string;
        lastName?: string;
        gender: "male" | "female" | "other" | "unknown";
        dateOfBirth?: string;
        phone?: string;
    };
    biller?: {                                  // the Practitioner / cashier on the bill
        firstName: string;
        lastName?: string;
        licenseNumber?: string;
    };
    invoice: {
        number?: string;                        // Invoice.identifier
        typeCode?: string;                      // ndhm-billing-codes, default "01"
        typeDisplay?: string;                   // default "Pharmacy"
        totalNet?: number;                      // payable (after tax/discount)
        totalGross?: number;                    // before adjustments
    };
    lineItems: {
        productName: string;                    // -> Medication.code.text
        productSnomed?: string;
        chargeCode?: string;                    // ndhm-billing-codes, default "05"
        chargeDisplay?: string;                 // default "Medicines"
        quantity?: { value: number; unit: string };
        rate?: number;                          // base
        mrp?: number;                           // informational
        discount?: number;                      // discount
        cgst?: number;                          // tax
        sgst?: number;                          // tax
    }[];
};

const now = () => new Date().toISOString();
const urn = (id: string) => `urn:uuid:${id}`;
const profile = (p: string) => ({ profile: [`${NRCES}/${p}`] });
const fullName = (p: { firstName: string; lastName?: string }) =>
    [p.firstName, p.lastName].filter(Boolean).join(" ");








export function buildInvoiceBundle(input: InvoiceInput) {
    const timestamp = input.date ?? now();
    const currency = input.currency ?? "INR";
    const patientName = fullName(input.patient);
    const billerName = input.biller ? fullName(input.biller) : undefined;

    const bundleId = randomUUID();
    const compId = randomUUID();
    const patId = randomUUID();
    const pracId = randomUUID();
    const invId = randomUUID();

    // Build one ChargeItem + one Medication per line item, and the matching
    // Invoice.lineItem (priceComponents from whichever amounts are present).
    const chargeItems: { fullUrl: string; resource: Record<string, unknown> }[] = [];
    const medications: { fullUrl: string; resource: Record<string, unknown> }[] = [];
    const invoiceLineItems: Record<string, unknown>[] = [];

    input.lineItems.forEach((li, idx) => {
        const medId = randomUUID();
        const chargeId = randomUUID();

        // Medication (the product)
        medications.push({ fullUrl: urn(medId), resource: {
            resourceType: "Medication", id: medId, meta: profile("Medication"),
            code: {
                ...(li.productSnomed ? { coding: [{ system: SNOMED, code: li.productSnomed, display: li.productName }] } : {}),
                text: li.productName,
            },
        } });

        // ChargeItem (the billed line)
        chargeItems.push({ fullUrl: urn(chargeId), resource: {
            resourceType: "ChargeItem", id: chargeId, meta: profile("ChargeItem"),
            status: "billed",
            code: { coding: [{ system: BILLING, code: li.chargeCode ?? "05", display: li.chargeDisplay ?? "Medicines" }] },
            subject: { reference: urn(patId), display: patientName },
            ...(billerName ? { performer: [{ actor: { reference: urn(pracId), display: billerName } }] } : {}),
            ...(li.quantity ? { quantity: { value: li.quantity.value, unit: li.quantity.unit } } : {}),
            productReference: { reference: urn(medId), display: li.productName },
        } });

        // priceComponents from the amounts supplied
        const priceComponent: Record<string, unknown>[] = [];
        const add = (type: string, code: string, display: string, value?: number) => {
            if (value === undefined) return;
            priceComponent.push({
                type,
                code: { coding: [{ system: PRICECOMP, code, display }] },
                amount: { value, currency },
            });
        };
        add("base", "01", "Rate", li.rate);
        add("informational", "00", "MRP", li.mrp);
        add("discount", "02", "Discount", li.discount);
        add("tax", "03", "CGST", li.cgst);
        add("tax", "04", "SGST", li.sgst);

        invoiceLineItems.push({
            sequence: idx + 1,
            chargeItemReference: { reference: urn(chargeId), display: "ChargeItem" },
            ...(priceComponent.length ? { priceComponent } : {}),
        });
    });

    // --- Invoice ---
    const invoice = { fullUrl: urn(invId), resource: {
        resourceType: "Invoice", id: invId, meta: profile("Invoice"),
        ...(input.invoice.number ? { identifier: [{ value: input.invoice.number }] } : {}),
        status: "issued",
        type: { coding: [{ system: BILLING, code: input.invoice.typeCode ?? "01", display: input.invoice.typeDisplay ?? "Pharmacy" }] },
        subject: { reference: urn(patId), display: patientName },
        date: timestamp,
        ...(billerName ? { participant: [{ actor: { reference: urn(pracId), display: billerName } }] } : {}),
        lineItem: invoiceLineItems,
        ...(input.invoice.totalNet !== undefined ? { totalNet: { value: input.invoice.totalNet, currency } } : {}),
        ...(input.invoice.totalGross !== undefined ? { totalGross: { value: input.invoice.totalGross, currency } } : {}),
    } };

    // --- Composition (index; always first entry) ---
    const composition = { fullUrl: urn(compId), resource: {
        resourceType: "Composition", id: compId, meta: profile("InvoiceRecord"),
        language: "en-IN",
        identifier: { system: "https://ndhm.in/phr", value: randomUUID() },
        status: "final",
        type: { text: "Invoice Record" },
        subject: { reference: urn(patId), display: patientName },
        date: timestamp,
        ...(billerName ? { author: [{ reference: urn(pracId), display: billerName }] } : {}),
        title: "Invoice",
        section: [{
            title: `${input.invoice.typeDisplay ?? "Pharmacy"} Invoice Details`,
            entry: [{ reference: urn(invId), type: "Invoice" }],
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

    // --- Practitioner (optional biller) ---
    const practitioner = input.biller ? { fullUrl: urn(pracId), resource: {
        resourceType: "Practitioner", id: pracId, meta: profile("Practitioner"),
        ...(input.biller.licenseNumber
            ? { identifier: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "MD", display: "Medical License number" }] },
                               system: "https://doctor.ndhm.gov.in", value: input.biller.licenseNumber }] }
            : {}),
        name: [{ text: billerName }],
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
            invoice,
            ...chargeItems,
            ...medications,
        ],
    };
}
