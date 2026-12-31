import 'dotenv/config';
import { prisma } from "../src/config/database";
(async () => {
  const d = await prisma.dischargeSummary.findUnique({
    where: { admissionId: "eaab9106-76c3-4790-bf57-32faec4bf250" },
    select: { chiefComplaint: true, dischargeInstructions: true, followUpDate: true, followUpInstructions: true, followUpAfterValue: true, followUpAfterUnit: true, proceduresSummary: true, status: true, visitId: true },
  });
  console.log(JSON.stringify(d, null, 2));
  await prisma.$disconnect();
})();
