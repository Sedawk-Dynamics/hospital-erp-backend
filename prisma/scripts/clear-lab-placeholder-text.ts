/**
 * ADMIN-369: blank placeholder text in the lab catalogue — values that only
 * repeat a field's label, such as a specimen reading "specimen collections
 * notes" or instructions reading "description patient instructions".
 *
 *   npm run db:clear-lab-placeholder-text            # shows what it would do
 *   npm run db:clear-lab-placeholder-text -- --apply # does it
 *
 * Every hospital's catalogue, active and inactive tests, plus the platform
 * templates (a re-sync would otherwise bring the text back). Only description,
 * patient instructions, specimen notes and interpretation are blanked; a
 * placeholder normal range is listed but left for the pathologist, because
 * ranges only change through approval. Real text is never touched: the same
 * rule the save validation uses decides what is placeholder.
 */
import { PrismaClient } from '@prisma/client';
import { CLEARABLE_FIELDS, FIELD_LABELS, placeholderFields } from '../../src/modules/lab/lab-catalog-quality';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');

async function main() {
  const select = { id: true, description: true, instructions: true, specimen: true, interpretation: true } as const;
  const [tests, templates] = await Promise.all([
    prisma.labTestCatalog.findMany({
      select: { ...select, tenantId: true, testName: true, normalRange: true, isActive: true },
      orderBy: [{ tenantId: 'asc' }, { testName: 'asc' }],
    }),
    prisma.labTestTemplate.findMany({ select: { ...select, name: true }, orderBy: { name: 'asc' } }),
  ]);

  const rows = [
    ...tests.map((t) => ({ kind: 'test' as const, row: t, label: `tenant ${t.tenantId.slice(0, 8)}  ${t.testName}${t.isActive ? '' : ' (inactive)'}` })),
    ...templates.map((t) => ({ kind: 'template' as const, row: { ...t, normalRange: null }, label: `platform template  ${t.name}` })),
  ];
  let found = 0;
  let cleared = 0;
  console.log(apply ? 'Clearing placeholder text' : 'Dry run: add --apply to clear placeholder text');
  for (const { kind, row, label } of rows) {
    const flagged = placeholderFields(row);
    if (flagged.length === 0) continue;
    found++;
    const fields = flagged.filter((f) => CLEARABLE_FIELDS.includes(f)) as (typeof CLEARABLE_FIELDS)[number][];
    const kept = flagged.filter((f) => !fields.includes(f));
    const what = flagged.map((f) => `${FIELD_LABELS[f]}="${row[f]}"`).join(', ');
    if (kept.length) console.log(`  leave ${label}: ${kept.map((f) => FIELD_LABELS[f]).join(', ')} needs the pathologist (Reference Ranges)`);
    if (fields.length === 0) continue;
    if (!apply) {
      console.log(`  would clear ${label}: ${what}`);
      continue;
    }
    // Conditional on the text still being what was read.
    const where = { id: row.id, ...Object.fromEntries(fields.map((f) => [f, row[f]])) };
    const data = Object.fromEntries(fields.map((f) => [f, null]));
    const done =
      kind === 'test'
        ? await prisma.labTestCatalog.updateMany({ where, data })
        : await prisma.labTestTemplate.updateMany({ where, data });
    if (done.count === 1) {
      cleared++;
      console.log(`  cleared ${label}: ${what}`);
    } else {
      console.log(`  skipped ${label}: changed meanwhile`);
    }
  }
  console.log(`${found} row(s) with placeholder text${apply ? `, ${cleared} cleared` : ''}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
