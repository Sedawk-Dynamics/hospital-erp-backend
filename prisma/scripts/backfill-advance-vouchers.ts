/**
 * Gap item 283: give a receipt voucher number to every advance that was taken
 * before advances carried one (the "—" rows on A-10 Advances).
 *
 *   npm run db:backfill-advance-vouchers            # shows what it would do
 *   npm run db:backfill-advance-vouchers -- --apply # does it
 *
 * Only for a GST-registered hospital. The number is the next one in this
 * financial year's receipt voucher series, allotted today: a month already
 * filed and locked cannot take a new document dated inside it. The advance
 * keeps its own date and amount; nothing else on it changes.
 */
import { PrismaClient } from '@prisma/client';
import { allotDocumentNumber } from '../../src/modules/gst/gst-document.service';
import { getGstProfile } from '../../src/modules/hospital-settings/hospital-settings.service';
import { needsReceiptVoucher } from '../../src/modules/billing/bill-payment-ledger';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');

async function main() {
  const rows = await prisma.payment.findMany({
    where: { status: 'completed', paymentType: 'advance', voucherNumber: null },
    orderBy: [{ tenantId: 'asc' }, { paymentDate: 'asc' }],
    select: {
      id: true, tenantId: true, paymentDate: true, amount: true, paymentType: true, paymentMethod: true,
      voucherNumber: true, sourceAdvancePaymentId: true, transactionId: true, notes: true,
      bill: { select: { billNumber: true } },
      patient: { select: { firstName: true, lastName: true, mrn: true } },
    },
  });
  const todo = rows.filter((r) => needsReceiptVoucher({ ...r, paymentType: String(r.paymentType), paymentMethod: r.paymentMethod ? String(r.paymentMethod) : null, billNumber: r.bill?.billNumber ?? null }));
  console.log(`${todo.length} advance receipt(s) without a voucher${apply ? '' : ' (dry run — add --apply to number them)'}`);
  const registered = new Map<string, boolean>();
  for (const r of todo) {
    if (!registered.has(r.tenantId)) registered.set(r.tenantId, (await getGstProfile(r.tenantId)).registered);
    const who = `${r.patient?.firstName ?? ''} ${r.patient?.lastName ?? ''}`.trim() || r.patient?.mrn || '?';
    const line = `${r.paymentDate.toISOString().slice(0, 10)}  ₹${Number(r.amount).toFixed(2)}  ${who}`;
    if (!registered.get(r.tenantId)) {
      console.log(`  skip ${line} — hospital not GST-registered`);
      continue;
    }
    if (!apply) {
      console.log(`  would number ${line}`);
      continue;
    }
    const number = await prisma.$transaction(async (tx) => {
      const { invoiceNumber } = await allotDocumentNumber(tx, r.tenantId, 'receipt_voucher', new Date());
      const done = await tx.payment.updateMany({
        where: { id: r.id, voucherNumber: null },
        data: { voucherType: 'receipt_voucher', voucherNumber: invoiceNumber },
      });
      if (done.count !== 1) throw new Error(`advance ${r.id} was numbered by someone else`);
      return invoiceNumber;
    });
    console.log(`  numbered ${line} → ${number}`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
