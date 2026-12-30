import { prisma } from "../../../../../config/database";
import { abdmConfig } from "../../../core/config";

// Patient demographics in the shape every bundle builder expects.
export const patient = async (patientId: string) => {
    const p = await prisma.patient.findUnique({ where: { id: patientId } });
    if (!p) return null;
    return {
        abhaNumber: p.abhaNumber ?? p.mrn,
        firstName: p.firstName,
        lastName: p.lastName ?? undefined,
        gender: (p.gender ?? "unknown") as "male" | "female" | "other" | "unknown",
        dateOfBirth: p.dateOfBirth ? p.dateOfBirth.toISOString().slice(0, 10) : undefined,
        phone: p.phone ?? undefined,
    };
}

// Prescription builder needs a richer patient (also id + mrn).
export const patientForPrescription = async (patientId: string) => {
    const p = await prisma.patient.findUnique({ where: { id: patientId } });
    if (!p) return null;
    return {
        id: p.id,
        mrn: p.mrn,
        abhaNumber: p.abhaNumber ?? p.mrn,
        firstName: p.firstName,
        lastName: p.lastName ?? "",
        gender: (p.gender ?? "unknown") as "male" | "female" | "other" | "unknown",
        dateOfBirth: p.dateOfBirth ? p.dateOfBirth.toISOString().slice(0, 10) : undefined,
        phone: p.phone ?? undefined,
    };
}

export const practitioner = async (visitId: string) => {
    const visit = await prisma.visit.findUnique({
        where: { id: visitId },
        include: { doctor: { include: { user: true } } },
    });
    const doc = visit?.doctor;
    if (!doc) return null;
    return {
        firstName: doc.user.firstName,
        lastName: doc.user.lastName ?? undefined,
        licenseNumber: doc.licenseNumber ?? undefined,
    };
}


export const medications = async (visitId: string) => {
    const prescriptions = await prisma.prescription.findMany({
        where: { visitId },
        include: { prescriptionItems: true },
    });
    return prescriptions.flatMap((p) =>
        p.prescriptionItems.map((it) => ({
            drugName: it.drugName,
            dosage: it.dosage ?? undefined,
            frequency: it.frequency ?? undefined,
            duration: it.duration ?? undefined,
        })),
    );
}

export const vitals = async (visitId: string) => {
    const rows = await prisma.vital.findMany({ where: { visitId } });
    return rows.flatMap((v) =>
        [
            { text: "Systolic Blood Pressure", value: v.bloodPressureSystolic, unit: "mm[Hg]" },
            { text: "Diastolic Blood Pressure", value: v.bloodPressureDiastolic, unit: "mm[Hg]" },
            { text: "Heart rate", value: v.pulseRate, unit: "/min" },
            { text: "Body temperature", value: v.temperature, unit: "Cel" },
            { text: "Respiratory rate", value: v.respiratoryRate, unit: "/min" },
            { text: "Oxygen saturation", value: v.oxygenSaturation, unit: "%" },
            { text: "Body weight", value: v.weightKg, unit: "kg" },
            { text: "Body height", value: v.heightCm, unit: "cm" },
            { text: "Body mass index", value: v.bmi, unit: "kg/m2" },
            { text: "Blood glucose", value: v.bloodSugar, unit: "mg/dL" },
        ]
            .filter((o) => o.value != null)
            .map((o) => ({ name: { text: o.text }, valueQuantity: { value: Number(o.value), unit: o.unit } })),
    );
}


export const invoice = async (billId: string) => {
    const bill = await prisma.bill.findUnique({ where: { id: billId }, include: { billItems: true } });
    if (!bill) return null;
    return {
        date: bill.createdAt.toISOString(),
        invoice: {
            number: bill.invoiceNumber ?? bill.billNumber,
            totalNet: Number(bill.totalAmount),
            totalGross: Number(bill.subtotal),
        },
        lineItems: bill.billItems.map((li) => ({
            productName: li.description,
            quantity: { value: li.quantity, unit: "unit" },
            rate: Number(li.unitPrice),
            discount: Number(li.discountAmount),
            cgst: Number(li.cgstAmount),
            sgst: Number(li.sgstAmount),
        })),
    };
}

export const diagnosis = async (visitId: string) => {
    const rows = await prisma.diagnosis.findMany({ where: { visitId } });
    return rows.map((d) => ({
        text: d.diagnosisName,
        snomedCode: d.snomedCode ?? undefined,
    }));
}

export const diagnosticReports = async (visitId: string) => {
    const [labs, imaging] = await Promise.all([
        prisma.labOrder.findMany({ where: { visitId }, include: { labResults: true } }),
        prisma.imagingRequest.findMany({ where: { visitId }, include: { imagingResult: true } }),
    ]);
    return [
        ...labs.map((l) => ({
            date: l.createdAt.toISOString(),
            report: { test: { text: l.notes || "Laboratory investigation" } },
            observations: l.labResults.map((r) => ({
                name: { text: r.parameterName },
                valueText: [r.value, r.unit].filter(Boolean).join(" ")
                    + (r.normalRange ? ` (ref ${r.normalRange})` : ""),
            })),
        })),
        // imaging → one DiagnosticReport each, with the radiologist's impression as conclusion
        ...imaging.map((im) => ({
            date: im.createdAt.toISOString(),
            report: {
                test: { text: im.bodyPart || im.clinicalIndication || "Imaging study" },
                conclusion: im.imagingResult?.impression ?? undefined,
            },
        })),
    ];
}



export const organization = async (tenantId: string) => {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!t) return undefined;
    return {
        name: t.name,
        facilityId: t.hfrId ?? abdmConfig.hipId,  // fall back to configured facility id
        phone: t.phone ?? undefined,
    };
}

export const chiefComplaints = async (visitId: string) => {
    const v = await prisma.visit.findUnique({ where: { id: visitId } });
    const c = v?.chiefComplaint || v?.nurseChiefComplaint;
    return c ? [{ text: c }] : [];
}

export const allergies = async (patientId: string) => {
    const rows = await prisma.patientAllergy.findMany({ where: { patientId } });
    return rows.map((a) => ({ text: a.reaction ? `${a.allergen} (${a.reaction})` : a.allergen }));
}