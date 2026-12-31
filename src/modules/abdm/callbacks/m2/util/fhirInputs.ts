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


// Prisma date-range filter for a field, only for the bounds supplied.
const dateFilter = (field: "createdAt" | "recordedAt", from?: string | Date | null, to?: string | Date | null) => {
    if (!from && !to) return {};
    return { [field]: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lte: new Date(to) } : {}) } };
};

export const medications = async (visitId: string, from?: string | Date | null, to?: string | Date | null) => {
    const prescriptions = await prisma.prescription.findMany({
        where: { visitId, ...dateFilter("createdAt", from, to) },
        include: { prescriptionItems: true },
    });
    return prescriptions.flatMap((p) =>
        p.prescriptionItems.map((it) => ({
            drugName: it.drugName,
            dosage: it.dosage ?? undefined,
            frequency: it.frequency ?? undefined,
            duration: it.duration ?? undefined,
            route: it.route ?? undefined,
            instructions: it.instructions ?? undefined,
        })),
    );
}

export const vitals = async (visitId: string, from?: string | Date | null, to?: string | Date | null) => {
    const rows = await prisma.vital.findMany({ where: { visitId, ...dateFilter("recordedAt", from, to) } });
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
        // biller feeds the mandatory Composition.author; fall back to a placeholder when unknown
        biller: (await practitionerByUserId(bill.generatedBy)) ?? { firstName: "Billing Desk" },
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


export const pastMedicalHistory = async (patientId: string) => {
    const row = await prisma.patientPersonalHistory.findUnique({ where: { patientId } });
    const text = row?.pastMedicalHistory?.trim();
    return text ? [{ text }] : [];
}

// Diagnostic reports — one entry per lab order and per imaging request on the visit.
// Resolve a user id -> practitioner (name + license, if the user is a doctor).
const practitionerByUserId = async (userId?: string | null) => {
    if (!userId) return undefined;
    const user = await prisma.user.findUnique({
        where: { id: userId },
        include: { doctorProfile: true },
    });
    if (!user) return undefined;
    return {
        firstName: user.firstName,
        lastName: user.lastName ?? undefined,
        licenseNumber: user.doctorProfile?.licenseNumber ?? undefined,
    };
};

// Fetch a stored file and return it as a base64 attachment; skip on any failure.
const fetchAsBase64 = async (url?: string | null, contentType = "application/pdf") => {
    if (!url) return undefined;
    try {
        const res = await fetch(url);
        if (!res.ok) return undefined;
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) return undefined;
        return { contentType, data: buf.toString("base64"), language: "en-IN" };
    } catch {
        return undefined;
    }
};

// Health documents — scanned/uploaded clinical files from patient_documents.
// Patient-level (no visit), so filtered by the consent date range on createdAt.
const HEALTH_DOC_TYPES = ["referral_letter", "external_report", "other"] as const;
const HEALTH_DOC_LABELS: Record<string, string> = {
    referral_letter: "Referral Letter",
    external_report: "External Report",
    other: "Health Document",
};
export const healthDocuments = async (patientId: string, from?: string | Date | null, to?: string | Date | null) => {
    const rows = await prisma.patientDocument.findMany({
        where: {
            patientId,
            documentType: { in: [...HEALTH_DOC_TYPES] },
            ...((from || to) ? { createdAt: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lte: new Date(to) } : {}) } } : {}),
        },
    });

    const entries = await Promise.all(rows.map(async (d) => {
        const file = await fetchAsBase64(d.fileUrl, d.mimeType ?? "application/pdf");
        if (!file) return undefined;
        return {
            date: d.createdAt.toISOString(),
            author: await practitionerByUserId(d.uploadedBy),
            document: {
                contentType: file.contentType,
                data: file.data,
                title: d.title,
                typeText: HEALTH_DOC_LABELS[d.documentType] ?? "Health Document",
                creation: d.createdAt.toISOString(),
                language: "en-IN",
            },
        };
    }));

    return entries.filter((e): e is NonNullable<typeof e> => !!e);
};

export const diagnosticReports = async (visitId: string, from?: string | Date | null, to?: string | Date | null) => {
    const [labs, imaging] = await Promise.all([
        prisma.labOrder.findMany({
            where: { visitId, ...dateFilter("createdAt", from, to) },
            include: {
                labOrderItems: { include: { test: { include: { loincRef: true } } } },
                labResults: true,
                labReport: true,
            },
        }),
        prisma.imagingRequest.findMany({ where: { visitId, ...dateFilter("createdAt", from, to) }, include: { imagingResult: true } }),
    ]);

    // one DiagnosticReport per test (lab order item); report.code + each observation carry LOINC
    const labReports = (await Promise.all(labs.map(async (l) => {
        const pdf = await fetchAsBase64(l.labReport?.pdfUrl);
        const lab = l.isThirdParty
            ? (l.thirdPartyLabName ? { name: l.thirdPartyLabName } : undefined)
            : await organization(l.tenantId);

        return Promise.all(l.labOrderItems.map(async (item, idx) => {
            const results = l.labResults.filter((r) => r.labOrderItemId === item.id);
            const verified = results.find((r) => r.verifiedBy);
            const loinc = item.test?.loincRef;
            return {
                date: l.createdAt.toISOString(),
                interpreter: await practitionerByUserId(verified?.verifiedBy),
                lab,
                report: {
                    test: {
                        text: item.test?.testName || l.notes || "Laboratory investigation",
                        loincCode: loinc?.loincNum ?? undefined,
                        display: loinc?.longCommonName ?? loinc?.displayName ?? undefined,
                    },
                    status: verified ? "final" : "preliminary",
                    issued: verified?.verifiedAt?.toISOString(),
                },
                observations: results.map((r) => {
                    const num = r.value != null && r.value.trim() !== "" && !isNaN(Number(r.value))
                        ? Number(r.value) : undefined;
                    return {
                        name: {
                            text: r.parameterName,
                            loincCode: loinc?.loincNum ?? undefined,
                            display: loinc?.longCommonName ?? loinc?.displayName ?? undefined,
                        },
                        // numeric → structured valueQuantity; non-numeric (e.g. "Positive") → text
                        ...(num !== undefined
                            ? { valueQuantity: { value: num, unit: r.unit ?? undefined } }
                            : { valueText: [r.value, r.unit].filter(Boolean).join(" ") || undefined }),
                        referenceRange: r.normalRange ?? undefined,
                    };
                }),
                // attach the order's report PDF only once (on the first test)
                attachments: idx === 0 && pdf ? [pdf] : undefined,
            };
        }));
    }))).flat();

    const imagingReports = await Promise.all(imaging.map(async (im) => {
        const pdf = await fetchAsBase64(im.imagingResult?.pdfReportUrl);
        return {
            date: im.createdAt.toISOString(),
            // the radiologist who signed the study
            interpreter: await practitionerByUserId(im.imagingResult?.signedBy),
            lab: await organization(im.tenantId),
            report: {
                test: { text: im.bodyPart || im.clinicalIndication || "Imaging study" },
                status: im.imagingResult?.signedAt ? "final" : "preliminary",
                conclusion: im.imagingResult?.impression ?? undefined,
                issued: im.imagingResult?.signedAt?.toISOString(),
            },
            attachments: pdf ? [pdf] : undefined,
        };
    }));

    return [...labReports, ...imagingReports];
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

// Investigation advice — free text stored under progress_notes.objective.investigations.
export const investigations = async (visitId: string) => {
    const notes = await prisma.progressNote.findMany({ where: { visitId } });
    return notes
        .map((n) => (n.objective as { investigations?: string } | null)?.investigations?.trim())
        .filter((t): t is string => !!t)
        .map((text) => ({ text }));
}

// Follow-up appointments — date + notes live in progress_notes.plan.
export const followUps = async (visitId: string) => {
    const notes = await prisma.progressNote.findMany({ where: { visitId } });
    return notes
        .map((n) => n.plan as { followUpDate?: string; followUpNotes?: string } | null)
        .filter((p): p is { followUpDate: string; followUpNotes?: string } => !!p?.followUpDate)
        .map((p) => {
            const d = new Date(p.followUpDate);
            const start = isNaN(d.getTime()) ? p.followUpDate : d.toISOString();
            return { start };
        });
}


export const ipChiefComplaint = async (admissionId: string) => {
    const ds = await prisma.dischargeSummary.findUnique({ where: { admissionId } });
    const c = ds?.chiefComplaint?.trim();
    if (c) return [{ text: c }];
    return ds?.visitId ? chiefComplaints(ds.visitId) : [];
}

export const carePlan = async (admissionId: string) => {
    const ds = await prisma.dischargeSummary.findUnique({ where: { admissionId } });
    if (!ds) return [];

    const plans: { title: string; description?: string; status?: string }[] = [];

    const instr = ds.dischargeInstructions?.trim();
    if (instr) plans.push({ title: "Discharge Instructions", description: instr, status: "active" });

    const followUpBits: string[] = [];
    if (ds.followUpInstructions?.trim()) followUpBits.push(ds.followUpInstructions.trim());
    if (ds.followUpDate) followUpBits.push(`On ${ds.followUpDate.toISOString().slice(0, 10)}`);
    else if (ds.followUpAfterValue && ds.followUpAfterUnit) {
        followUpBits.push(`After ${ds.followUpAfterValue} ${ds.followUpAfterUnit}`);
    }
    if (followUpBits.length) {
        plans.push({ title: "Follow-up", description: followUpBits.join(" — "), status: "active" });
    }

    return plans;
}

export const procedureSummary = async (admissionId: string) => {
    const ds = await prisma.dischargeSummary.findUnique({ where: { admissionId } });
    const procedure = ds?.proceduresSummary?.trim();
    return procedure ? [{ text: procedure }] : [];
}


// Discharge summary PDF → base64 DocumentReference; [] if no PDF or fetch fails.
export const dischargeDocument = async (admissionId: string) => {
    const ds = await prisma.dischargeSummary.findUnique({ where: { admissionId } });
    const pdf = await fetchAsBase64(ds?.pdfUrl);
    if (!pdf) return [];
    return [{
        contentType: pdf.contentType,
        data: pdf.data,
        title: "Discharge Summary",
        typeText: "Discharge Summary",
        creation: ds?.createdAt?.toISOString(),
        language: "en-IN",
    }];
}
