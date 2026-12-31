import 'dotenv/config';
import { writeFileSync } from "node:fs";
import { prisma } from "../src/config/database";
import * as fhirInput from "../src/modules/abdm/callbacks/m2/util/fhirInputs";
import { bundleBuilders } from "../src/modules/abdm/fhir";

// Usage: npx tsx scripts/build-opconsult-from-db.ts <visitId>
async function main() {
    const visitId = process.argv[2];
    if (!visitId) throw new Error("Pass a visitId: npx tsx scripts/build-opconsult-from-db.ts <visitId>");

    const visit = await prisma.visit.findUnique({ where: { id: visitId } });
    if (!visit) throw new Error(`Visit ${visitId} not found`);

    const patientId = visit.patientId;
    const patientRow = await prisma.patient.findUnique({ where: { id: patientId }, select: { tenantId: true } });

    const patientInput = await fhirInput.patient(patientId);
    if (!patientInput) throw new Error("Patient not found / missing ABHA");
    const organizationInput = patientRow ? await fhirInput.organization(patientRow.tenantId) : undefined;

    const bundle = bundleBuilders.OPConsultation({
        date: visit.createdAt?.toISOString(),
        patient: patientInput,
        practitioner: (await fhirInput.practitioner(visitId)) ?? { firstName: "Attending" },
        organization: organizationInput,
        medicalHistory: await fhirInput.pastMedicalHistory(patientId),
        medications: await fhirInput.medications(visitId),
        chiefComplaints: await fhirInput.chiefComplaints(visitId),
        allergies: await fhirInput.allergies(patientId),
        investigations: await fhirInput.investigations(visitId),
        followUps: await fhirInput.followUps(visitId),
    });

    const out = "/private/tmp/claude-501/s/854105836730/scratchpad/opconsult-from-db.json";
    writeFileSync(out, JSON.stringify(bundle, null, 2));
    console.log(out);
    await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e.message); await prisma.$disconnect(); process.exit(1); });
