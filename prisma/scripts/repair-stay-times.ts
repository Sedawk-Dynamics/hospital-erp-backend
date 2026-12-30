/**
 * ADMIN-342: put the real time of day back on admissions and discharges that
 * were saved as a bare date (shown as 05:30 AM IST).
 *
 *   npm run db:repair-stay-times            # shows what it would do
 *   npm run db:repair-stay-times -- --apply # does it
 *
 * Admission time comes from when the admission was recorded (`createdAt`);
 * discharge time from the discharge entry in the audit log. Either is used
 * only when it is on the same India day as the stored date — a stay typed in
 * later for an earlier day is listed for a person to correct instead. Copies of
 * the same value (the IP visit date, the discharge summary, the payer case's
 * release time) move with it.
 */
import { PrismaClient } from '@prisma/client';
import { isLegacyDateOnly, recoveredStayTime } from '../../src/modules/clinical/stay-time-repair';
import { formatIST } from '../../src/shared/date.utils';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');

async function main() {
  const stays = await prisma.admission.findMany({
    select: {
      id: true, tenantId: true, visitId: true, admittedBy: true, admissionDate: true, dischargeDate: true, createdAt: true,
      patient: { select: { firstName: true, lastName: true, mrn: true } },
    },
    orderBy: [{ tenantId: 'asc' }, { createdAt: 'asc' }],
  });
  const todo = stays.filter((s) => isLegacyDateOnly(s.admissionDate) || isLegacyDateOnly(s.dischargeDate));
  console.log(`${todo.length} stay(s) with a date-only admission or discharge${apply ? '' : ' (dry run — add --apply to fix)'}`);

  let fixed = 0;
  let manual = 0;
  for (const s of todo) {
    const who = `${s.patient?.firstName ?? ''} ${s.patient?.lastName ?? ''}`.trim() || s.patient?.mrn || s.id;
    const admitAt = recoveredStayTime(s.admissionDate, s.createdAt);
    let dischargeAt: Date | null = null;
    if (isLegacyDateOnly(s.dischargeDate)) {
      const entries = await prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, entityType: 'admission', entityId: s.id },
        select: { createdAt: true, newValues: true },
        orderBy: { createdAt: 'asc' },
      });
      const entry = entries.find((e) => (e.newValues as { status?: string } | null)?.status === 'discharged');
      dischargeAt = recoveredStayTime(s.dischargeDate, entry?.createdAt);
    }
    const needAdmit = isLegacyDateOnly(s.admissionDate);
    const needDischarge = isLegacyDateOnly(s.dischargeDate);
    if ((needAdmit && !admitAt) || (needDischarge && !dischargeAt)) {
      manual += 1;
      console.log(`  needs a person: ${who} — ${needAdmit && !admitAt ? `admission ${formatIST(s.admissionDate)}` : ''}${needAdmit && !admitAt && needDischarge && !dischargeAt ? ', ' : ''}${needDischarge && !dischargeAt ? `discharge ${formatIST(s.dischargeDate!)}` : ''} has no same-day record of the real time`);
    }
    if (!admitAt && !dischargeAt) continue;
    const plan = [
      admitAt ? `admitted ${formatIST(s.admissionDate)} → ${formatIST(admitAt)}` : null,
      dischargeAt ? `discharged ${formatIST(s.dischargeDate!)} → ${formatIST(dischargeAt)}` : null,
    ].filter(Boolean).join('; ');
    if (!apply) {
      console.log(`  would fix ${who}: ${plan}`);
      continue;
    }
    await prisma.$transaction(async (tx) => {
      if (admitAt) {
        const done = await tx.admission.updateMany({ where: { id: s.id, admissionDate: s.admissionDate }, data: { admissionDate: admitAt } });
        if (done.count !== 1) throw new Error(`admission ${s.id} changed while repairing`);
        await tx.visit.updateMany({ where: { id: s.visitId, visitDate: s.admissionDate }, data: { visitDate: admitAt } });
        await tx.dischargeSummary.updateMany({ where: { admissionId: s.id, admissionDate: s.admissionDate }, data: { admissionDate: admitAt } });
      }
      if (dischargeAt && s.dischargeDate) {
        const done = await tx.admission.updateMany({ where: { id: s.id, dischargeDate: s.dischargeDate }, data: { dischargeDate: dischargeAt } });
        if (done.count !== 1) throw new Error(`admission ${s.id} changed while repairing`);
        await tx.dischargeSummary.updateMany({ where: { admissionId: s.id, dischargeDate: s.dischargeDate }, data: { dischargeDate: dischargeAt } });
        await tx.insuranceCase.updateMany({ where: { admissionId: s.id, physicalReleaseAt: s.dischargeDate }, data: { physicalReleaseAt: dischargeAt } });
      }
      // The audit log needs a user: the repair is filed against whoever admitted the stay.
      if (s.admittedBy) await tx.auditLog.create({
        data: {
          tenantId: s.tenantId,
          userId: s.admittedBy,
          action: 'update',
          entityType: 'admission',
          entityId: s.id,
          description: `Admission / discharge time restored from the record of when it happened (ADMIN-342): ${plan}`,
          oldValues: { admissionDate: s.admissionDate.toISOString(), dischargeDate: s.dischargeDate?.toISOString() ?? null },
          newValues: { admissionDate: (admitAt ?? s.admissionDate).toISOString(), dischargeDate: (dischargeAt ?? s.dischargeDate)?.toISOString() ?? null },
        },
      });
    });
    fixed += 1;
    console.log(`  fixed ${who}: ${plan}`);
  }
  console.log(`${apply ? 'Fixed' : 'Would fix'} ${apply ? fixed : todo.length - manual} stay(s); ${manual} need a person to enter the time.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
