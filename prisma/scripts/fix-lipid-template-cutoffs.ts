/**
 * ADMIN-369: the platform Lipid Profile template stored its cut-offs as ranges
 * starting at 0 ("LDL 0–100", "Cholesterol/HDL ratio 0–5"). They are upper
 * limits only, so the template now keeps just the upper limit and prints
 * "≤ 100". The limits themselves do not change.
 *
 *   npm run db:fix-lipid-template-cutoffs            # shows what it would do
 *   npm run db:fix-lipid-template-cutoffs -- --apply # does it
 *
 * Only the platform templates are touched — parameter ids stay the same.
 * A hospital's own copy changes through Reference Ranges ("Use upper limit
 * only" on the catalogue review), which a pathologist approves.
 */
import { Prisma, PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');

const CUT_OFFS = new Set(['ldl cholesterol', 'triglycerides', 'non-hdl cholesterol', 'total cholesterol / hdl ratio', 'ldl / hdl ratio']);

type Param = { name?: unknown; refLow?: unknown; refHigh?: unknown; [k: string]: unknown };

export function upperOnly(params: Param[]): { params: Param[]; changed: string[] } {
  const changed: string[] = [];
  const out = params.map((p) => {
    const name = String(p.name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (CUT_OFFS.has(name) && p.refLow === 0 && typeof p.refHigh === 'number') {
      changed.push(`${String(p.name)}: 0–${p.refHigh} → ≤ ${p.refHigh}`);
      return { ...p, refLow: null };
    }
    return p;
  });
  return { params: out, changed };
}

async function main() {
  const templates = await prisma.labTestTemplate.findMany({ select: { id: true, name: true, version: true, parameters: true } });
  let n = 0;
  for (const t of templates) {
    if (!Array.isArray(t.parameters)) continue;
    const { params, changed } = upperOnly(t.parameters as Param[]);
    if (changed.length === 0) continue;
    n += 1;
    console.log(`  ${apply ? 'fixed' : 'would fix'} ${t.name}: ${changed.join('; ')}`);
    if (apply) {
      await prisma.labTestTemplate.update({
        where: { id: t.id },
        data: { parameters: params as unknown as Prisma.InputJsonValue, version: t.version + 1 },
      });
    }
  }
  console.log(`${apply ? 'Fixed' : 'Would fix'} ${n} template(s)${apply ? '' : ' (dry run — add --apply to fix)'}`);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
