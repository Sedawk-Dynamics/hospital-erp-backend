/**
 * ADMIN-349: read-only check of the pharmacy movement log against the source
 * documents. Changes nothing.
 *
 *   npm run db:check-stock-movement-log
 *
 * Per tenant it prints when the log starts and how many sales / transfers
 * predate it — those are rebuilt from their documents on every report and
 * ledger, so nothing needs repairing. It then lists any sale, dispense or drug
 * transfer made AFTER the log started that has no movement row: those would be
 * missing from Stock Out and Detailed Analysis, and mean a write path is not
 * logging (a code bug to fix, not data to patch).
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const tenants = await prisma.drugStockMovement.groupBy({ by: ['tenantId'], _min: { createdAt: true } });
  const logStart = new Map(tenants.map((t) => [t.tenantId, t._min.createdAt as Date]));
  const allTenants = await prisma.tenant.findMany({ select: { id: true, name: true } });
  let gaps = 0;
  for (const t of allTenants) {
    const start = logStart.get(t.id) ?? null;
    const before = start ? { lt: start } : undefined;
    const [preSales, preTransfers] = await Promise.all([
      prisma.dispensingRecord.count({ where: { tenantId: t.id, cancelledAt: null, ...(before ? { dispensedAt: before } : {}) } }),
      prisma.stockTransfer.count({
        where: { tenantId: t.id, drugBatchId: { not: null }, status: { in: ['dispatched', 'received'] }, ...(before ? { dispatchedAt: before } : {}) },
      }),
    ]);
    console.log(`${t.name}: log starts ${start ? start.toISOString() : '— (nothing logged yet)'}; ` +
      `${preSales} sale/dispense line(s) and ${preTransfers} drug transfer(s) before it are rebuilt from their documents`);
    if (!start) continue;

    const moves = await prisma.drugStockMovement.findMany({
      where: { tenantId: t.id },
      select: { referenceId: true, drugBatchId: true },
    });
    const has = new Set(moves.map((m) => `${m.referenceId}|${m.drugBatchId}`));
    const hasRef = new Set(moves.map((m) => m.referenceId));
    const dispenses = await prisma.dispensingRecord.findMany({
      where: { tenantId: t.id, cancelledAt: null, dispensedAt: { gte: start } },
      select: { id: true, billId: true, prescriptionId: true, drugBatchId: true, quantityDispensed: true, dispensedAt: true },
    });
    for (const d of dispenses) {
      const keys = [d.billId, d.id, d.prescriptionId].filter(Boolean).map((r) => `${r}|${d.drugBatchId}`);
      if (!keys.some((k) => has.has(k))) {
        gaps += 1;
        console.log(`  no movement: dispense ${d.id} (bill ${d.billId ?? '—'}) ${d.quantityDispensed} on ${d.dispensedAt.toISOString()}`);
      }
    }
    const transfers = await prisma.stockTransfer.findMany({
      where: { tenantId: t.id, drugBatchId: { not: null }, status: { in: ['dispatched', 'received'] }, dispatchedAt: { gte: start } },
      select: { id: true, transferNumber: true, dispatchedAt: true },
    });
    for (const tr of transfers) {
      if (!hasRef.has(tr.id)) {
        gaps += 1;
        console.log(`  no movement: transfer ${tr.transferNumber} on ${tr.dispatchedAt?.toISOString()}`);
      }
    }
  }
  console.log(gaps ? `${gaps} document(s) after the log start have no movement row.` : 'Every document since the log started has its movement row.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
