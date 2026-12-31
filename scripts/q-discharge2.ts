import 'dotenv/config';
import { prisma } from "../src/config/database";
(async () => {
  const d = await prisma.dischargeSummary.findUnique({ where: { admissionId: "eaab9106-76c3-4790-bf57-32faec4bf250" } });
  // print only non-null string columns + their values
  for (const [k, v] of Object.entries(d ?? {})) {
    if (typeof v === "string" && v.trim()) console.log(`${k}: ${v.slice(0, 120)}`);
  }
  await prisma.$disconnect();
})();
