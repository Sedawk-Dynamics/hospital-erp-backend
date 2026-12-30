/**
 * Gap item 279: bring GST changes made before the item change log existed into
 * it, from the general audit log, which kept the old and new values of drug and
 * service edits.
 *
 *   npm run db:backfill-gst-change-log            # shows what it would add
 *   npm run db:backfill-gst-change-log -- --apply # adds them
 *
 * Each recovered row keeps the date and the user of the audit entry and reads
 * "Recovered from the audit log". An entry already in the change log (same
 * item, same new values, within five minutes) is not added twice, so the
 * script is safe to run again.
 */
import { PrismaClient } from '@prisma/client';
import { itemChangeFromAudit, recordItemRateChanges, ensureItemRateChangeTable } from '../../src/modules/gst/gst-rate-log';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');
const FIVE_MIN = 5 * 60 * 1000;

async function main() {
  await ensureItemRateChangeTable();
  const entries = await prisma.auditLog.findMany({
    where: { entityType: { in: ['drug_formulary', 'service_tariff'] }, action: { in: ['create', 'update'] } },
    orderBy: { createdAt: 'asc' },
    select: { tenantId: true, entityType: true, entityId: true, action: true, oldValues: true, newValues: true, userId: true, createdAt: true },
  });
  const found = entries
    .map((e) => itemChangeFromAudit({ ...e, tenantId: e.tenantId ?? '', action: String(e.action) }))
    .filter((r): r is NonNullable<typeof r> => !!r && !!r.tenantId);

  const fresh = [];
  for (const r of found) {
    const at = r.changedAt!.getTime();
    const dup = await prisma.gstItemRateChange.findFirst({
      where: {
        tenantId: r.tenantId, itemId: r.itemId,
        changedAt: { gte: new Date(at - FIVE_MIN), lte: new Date(at + FIVE_MIN) },
        newRate: r.after.rate, newCode: r.after.code, newTreatment: r.after.treatment,
      },
      select: { id: true },
    });
    if (!dup) fresh.push(r);
  }
  console.log(`${entries.length} audit entries read, ${found.length} GST change(s) in them, ${fresh.length} not yet in the change log${apply ? '' : ' (dry run — add --apply to add them)'}`);
  for (const r of fresh) {
    console.log(`  ${r.changedAt!.toISOString().slice(0, 10)}  ${r.itemType} ${r.itemName ?? r.itemId}: ` +
      `${r.before?.rate ?? '—'}% ${r.before?.code ?? ''} ${r.before?.treatment ?? ''} → ${r.after.rate ?? '—'}% ${r.after.code ?? ''} ${r.after.treatment ?? ''}`);
  }
  if (apply && fresh.length) console.log(`added ${await recordItemRateChanges(fresh)}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
