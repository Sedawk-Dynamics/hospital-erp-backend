import 'dotenv/config';
import { writeFileSync } from "node:fs";
import { prisma } from "../src/config/database";
import * as fhirInput from "../src/modules/abdm/callbacks/m2/util/fhirInputs";
import { bundleBuilders } from "../src/modules/abdm/fhir";

// Usage: npx tsx scripts/build-discharge-from-db.ts <admissionId>
async function main() {
    const admissionId = process.argv[2];
    if (!admissionId) throw new Error("Pass an admissionId: npx tsx scripts/build-discharge-from-db.ts <admissionId>");

    const admission = await prisma.admission.findUnique({ where: { id: admissionId } });
    if (!admission) throw new Error(`Admission ${admissionId} not found`);

    const visitId = admission.visitId;
    const patientId = admission.patientId;
    const discharge = await prisma.dischargeSummary.findUnique({ where: { admissionId } });

    const patientRow = await prisma.patient.findUnique({ where: { id: patientId }, select: { tenantId: true } });
    const patientInput = await fhirInput.patient(patientId);
    if (!patientInput) throw new Error("Patient not found / missing ABHA");
    const organizationInput = patientRow ? await fhirInput.organization(patientRow.tenantId) : undefined;

    const bundle = bundleBuilders.DischargeSummary({
        date: admission.admissionDate?.toISOString(),
        patient: patientInput,
        practitioner: (await fhirInput.practitioner(visitId)) ?? { firstName: "Attending" },
        organization: organizationInput,
        encounter: {
            start: admission.admissionDate?.toISOString(),
            end: discharge?.createdAt?.toISOString(),
        },
        chiefComplaints: await fhirInput.ipChiefComplaint(admissionId),
        medicalHistory: await fhirInput.pastMedicalHistory(patientId),
        medications: await fhirInput.medications(visitId),
        investigations: (await fhirInput.diagnosticReports(visitId)).map((r) => ({
            test: r.report.test,
            conclusion: "conclusion" in r.report ? r.report.conclusion : undefined,
        })),
        carePlans: await fhirInput.carePlan(admissionId),
        procedures: await fhirInput.procedureSummary(admissionId),
        documents: await fhirInput.dischargeDocument(admissionId),
    });

    const out = "/private/tmp/claude-501/s/854105836730/scratchpad/discharge-from-db.json";
    writeFileSync(out, JSON.stringify(bundle, null, 2));
    console.log(out);
    await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e.message); await prisma.$disconnect(); process.exit(1); });
