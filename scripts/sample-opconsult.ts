import { buildOPConsultationBundle } from "../src/modules/abdm/fhir/opConsultation";
import { writeFileSync } from "node:fs";

const bundle = buildOPConsultationBundle({
    date: "2026-06-12T10:30:00.000Z",
    patient: {
        abhaNumber: "91-1234-5678-9012",
        firstName: "Rahul",
        lastName: "Sharma",
        gender: "male",
        dateOfBirth: "1990-05-20",
        phone: "+919876543210",
    },
    practitioner: { firstName: "Asha", lastName: "Mehta", licenseNumber: "DL-12345" },
    organization: { name: "City Hospital", facilityId: "IN0710000001", phone: "+914412345678" },
    encounter: { start: "2026-06-12T10:00:00.000Z" },
    chiefComplaints: [{ text: "Fever and cough for 3 days", snomedCode: "386661006" }],
    allergies: [{ text: "Penicillin" }],
    medicalHistory: [{ text: "Type 2 diabetes mellitus" }],
    investigations: [{ text: "Complete blood count advised" }],
    medications: [
        { drugName: "Paracetamol 500mg", dosage: "1 tablet", frequency: "twice a day", duration: "5 days" },
    ],
    followUps: [{ start: "2026-06-19T10:00:00.000Z" }],
});

const out = "/private/tmp/claude-501/s/854105836730/scratchpad/opconsult-bundle.json";
writeFileSync(out, JSON.stringify(bundle, null, 2));
console.log(out);
