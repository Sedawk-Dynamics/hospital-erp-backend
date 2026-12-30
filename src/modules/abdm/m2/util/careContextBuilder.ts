import { prisma } from "../../../../config/database";

export type HiType =
    | "Prescription"
    | "OPConsultation"
    | "Invoice"
    | "DiagnosticReport"
    | "DischargeSummary"
    | "WellnessRecord"
    | "ImmunizationRecord"
    | "HealthDocumentRecord";

export type PatientCareContext = {
    referenceNumber: string;   // the encounter id (visit or admission)
    display: string;           // non-clinical label, e.g. "OPD records 2026-12-26"
    date: Date;                // earliest record date in the encounter
    lastUpdated: Date;         // latest record date — compare vs linkedAt to detect changes
    hiType: HiType;            // representative type sent to ABDM (one per encounter)
    includes: HiType[];        // all content types in the encounter (display only, for the UI)
};

// ABDM link/discover/confirm shape: one entry per hiType, each listing the
// encounters (care contexts) of that type. Converts the encounter list above.
export type LinkEntry = {
    referenceNumber: string;   // patient identifier at the HIP
    display: string;           // patient name
    hiType: HiType;
    count: number;
    careContexts: { referenceNumber: string; display: string }[];
};

export const toLinkEntries = (
    patientRef: string,
    patientName: string,
    encounters: PatientCareContext[],
): LinkEntry[] => {
    const byType = new Map<HiType, PatientCareContext[]>();
    for (const e of encounters) {
        if (!byType.has(e.hiType)) byType.set(e.hiType, []);
        byType.get(e.hiType)!.push(e);
    }
    return [...byType.entries()].map(([hiType, encs]) => ({
        referenceNumber: patientRef,
        display: patientName || patientRef,
        hiType,
        count: encs.length,
        careContexts: encs.map((e) => ({ referenceNumber: e.referenceNumber, display: e.display })),
    }));
};

export const buildPatientCareContexts = async (
    patientId: string
): Promise<PatientCareContext[]> => {
    const patient = await prisma.patient.findUnique({ where: { id: patientId } });
    if (!patient) return [];

    const [prescriptions, visits, bills, labOrders, imagingRequests, discharges, vitals, admissions] = await Promise.all([
        prisma.prescription.findMany({ where: { patientId }, select: { visitId: true, createdAt: true } }),
        prisma.visit.findMany({ where: { patientId }, select: { id: true, appointmentId: true, createdAt: true } }),
        prisma.bill.findMany({ where: { patientId }, select: { id: true, visitId: true, admissionId: true, createdAt: true } }),
        prisma.labOrder.findMany({ where: { patientId }, select: { visitId: true, createdAt: true } }),
        prisma.imagingRequest.findMany({ where: { patientId }, select: { visitId: true, createdAt: true } }),
        prisma.dischargeSummary.findMany({ where: { patientId }, select: { visitId: true, admissionId: true, createdAt: true } }),
        prisma.vital.findMany({ where: { patientId }, select: { visitId: true, recordedAt: true } }),
        prisma.admission.findMany({ where: { patientId }, select: { id: true, visitId: true, admissionDate: true } }),
    ]);

    const visitToAdmission = new Map<string, string>();
    for (const a of admissions) visitToAdmission.set(a.visitId, a.id);

    // Map an appointment to the visit opened from it, so a booking invoice (raised on
    // the appointment, visit_id still null) can fold into that visit's care context.
    const appointmentToVisit = new Map<string, string>();
    for (const v of visits) if (v.appointmentId) appointmentToVisit.set(v.appointmentId, v.id);

    // For bills with no visit/admission, find their appointment via bill_items
    // (referenceType = 'appointment') → resolve to the visit.
    const noEncounterBillIds = bills.filter((b) => !b.visitId && !b.admissionId).map((b) => b.id);
    const billToVisit = new Map<string, string>();
    if (noEncounterBillIds.length) {
        const items = await prisma.billItem.findMany({
            where: { billId: { in: noEncounterBillIds }, referenceType: "appointment", referenceId: { not: null } },
            select: { billId: true, referenceId: true },
        });
        for (const it of items) {
            const visitId = it.referenceId ? appointmentToVisit.get(it.referenceId) : undefined;
            if (visitId) billToVisit.set(it.billId, visitId);
        }
    }

    type Group = { key: string; date: Date; lastUpdated: Date; hiType: HiType; label: string; includes: Set<HiType> };
    const groups = new Map<string, Group>();

    const add = (key: string, date: Date, hiType: HiType, label: string, content: HiType) => {
        if (!groups.has(key)) groups.set(key, { key, date, lastUpdated: date, hiType, label, includes: new Set<HiType>() });
        const g = groups.get(key)!;
        if (date < g.date) g.date = date;                   // earliest record date
        if (date > g.lastUpdated) g.lastUpdated = date;     // latest record date
        g.includes.add(content);                            // track every content type (display only)
    };

    const addByVisit = (visitId: string, date: Date, content: HiType) => {
        const admissionId = visitToAdmission.get(visitId);
        if (admissionId) add(admissionId, date, "DischargeSummary", "IPD records", content);
        else add(visitId, date, "OPConsultation", "OPD records", content);
    };

    for (const v of visits) addByVisit(v.id, v.createdAt, "OPConsultation");
    for (const p of prescriptions) addByVisit(p.visitId, p.createdAt, "Prescription");
    for (const v of vitals) addByVisit(v.visitId, v.recordedAt, "WellnessRecord");
    for (const l of labOrders) addByVisit(l.visitId, l.createdAt, "DiagnosticReport");
    for (const r of imagingRequests) addByVisit(r.visitId, r.createdAt, "DiagnosticReport");

    for (const a of admissions) add(a.id, a.admissionDate, "DischargeSummary", "IPD records", "DischargeSummary");
    for (const d of discharges) {
        if (d.admissionId) add(d.admissionId, d.createdAt, "DischargeSummary", "IPD records", "DischargeSummary");
        else addByVisit(d.visitId, d.createdAt, "DischargeSummary");
    }

    for (const b of bills) {
        const resolvedVisit = b.visitId ?? billToVisit.get(b.id);   // booking bill → its visit
        if (resolvedVisit) addByVisit(resolvedVisit, b.createdAt, "Invoice");
        else if (b.admissionId) add(b.admissionId, b.createdAt, "DischargeSummary", "IPD records", "Invoice");
        else add(b.id, b.createdAt, "Invoice", "Invoice", "Invoice");
    }

    return [...groups.values()].map((g) => ({
        referenceNumber: g.key,
        display: `${g.label} ${g.date.toISOString().slice(0, 10)}`,
        date: g.date,
        lastUpdated: g.lastUpdated,
        hiType: g.hiType,
        includes: [...g.includes],
    }));
};

// ---- Push side: resolve a granted care-context reference to its actual record rows ----

export type EncounterRecords = {
    reference: string;                 // the granted careContextReference
    kind: "OPD" | "IPD" | "BILL";
    visit?: any;
    admission?: any;
    discharge?: any;
    prescriptions: any[];
    vitals: any[];
    labOrders: any[];
    imagingRequests: any[];
    bills: any[];
};

/**
 * For each granted careContextReference (a visit id, admission id, or a
 * standalone bill id) fetch every record behind that encounter, filtered to
 * the consent's date window. This is the HIP push-side mirror of
 * buildPatientCareContexts: same encounter grouping, but it returns the full rows.
 */









export const fetchRecordsForReferences = async (
    patientId: string,
    references: string[],
    dateFrom?: Date | null,
    dateTo?: Date | null,
): Promise<EncounterRecords[]> => {
    if (!references.length) return [];

    // createdAt / recordedAt window (only the bounds that were given)
    const range = (field: "createdAt" | "recordedAt") => {
        const r: Record<string, Date> = {};
        if (dateFrom) r.gte = dateFrom;
        if (dateTo) r.lte = dateTo;
        return Object.keys(r).length ? { [field]: r } : {};
    };

    // Classify each reference: admission, visit, or bill.
    const admissions = await prisma.admission.findMany({ where: { patientId } });
    const admById = new Map(admissions.map((a) => [a.id, a]));

    const out: EncounterRecords[] = [];

    for (const ref of references) {
        const adm = admById.get(ref);

        if (adm) {
            // IPD: records live under the admission's visit; bills/discharge on the admission.
            const visitId = adm.visitId;
            const [visit, prescriptions, vitals, labOrders, imagingRequests, bills, discharge] =
                await Promise.all([
                    prisma.visit.findUnique({ where: { id: visitId }, include: { doctor: { include: { user: true } } } }),
                    prisma.prescription.findMany({ where: { patientId, visitId, ...range("createdAt") }, include: { prescriptionItems: true } }),
                    prisma.vital.findMany({ where: { patientId, visitId, ...range("recordedAt") } }),
                    prisma.labOrder.findMany({ where: { patientId, visitId, ...range("createdAt") } }),
                    prisma.imagingRequest.findMany({ where: { patientId, visitId, ...range("createdAt") } }),
                    prisma.bill.findMany({ where: { patientId, admissionId: ref, ...range("createdAt") }, include: { billItems: true } }),
                    prisma.dischargeSummary.findFirst({ where: { patientId, admissionId: ref } }),
                ]);
            out.push({ reference: ref, kind: "IPD", visit, admission: adm, discharge, prescriptions, vitals, labOrders, imagingRequests, bills });
            continue;
        }

        const visit = await prisma.visit.findFirst({ where: { id: ref, patientId }, include: { doctor: { include: { user: true } } } });
        if (visit) {
            // OPD: everything scoped to this visit.
            const [prescriptions, vitals, labOrders, imagingRequests, bills, discharge] =
                await Promise.all([
                    prisma.prescription.findMany({ where: { patientId, visitId: ref, ...range("createdAt") }, include: { prescriptionItems: true } }),
                    prisma.vital.findMany({ where: { patientId, visitId: ref, ...range("recordedAt") } }),
                    prisma.labOrder.findMany({ where: { patientId, visitId: ref, ...range("createdAt") } }),
                    prisma.imagingRequest.findMany({ where: { patientId, visitId: ref, ...range("createdAt") } }),
                    prisma.bill.findMany({ where: { patientId, visitId: ref, ...range("createdAt") }, include: { billItems: true } }),
                    prisma.dischargeSummary.findFirst({ where: { patientId, visitId: ref } }),
                ]);
            out.push({ reference: ref, kind: "OPD", visit, discharge, prescriptions, vitals, labOrders, imagingRequests, bills });
            continue;
        }

        // Standalone bill (no visit/admission) linked directly by its own id.
        const bill = await prisma.bill.findFirst({ where: { id: ref, patientId }, include: { billItems: true } });
        if (bill) {
            out.push({ reference: ref, kind: "BILL", prescriptions: [], vitals: [], labOrders: [], imagingRequests: [], bills: [bill] });
        }
    }

    return out;
};
