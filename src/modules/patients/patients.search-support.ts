/**
 * The lookups patient search needs beside the literal match (gap 031): an old
 * MRN of a merged duplicate, an ABHA number however it was written, and when
 * each patient was last seen.
 */

import { prisma } from '../../config/database';
import { isAbhaAddressLike, isAbhaNumberLike } from '../../shared/patient-name-match';

/** A merge chain is one link long; this bound only guards against a loop. */
const MAX_MERGE_HOPS = 10;

/** The record a merged duplicate now lives on: follows mergedIntoId to its end. */
export async function currentRecordId(tenantId: string, patientId: string): Promise<string | null> {
  let id = patientId;
  for (let hop = 0; hop < MAX_MERGE_HOPS; hop++) {
    const row = await prisma.patient.findFirst({
      where: { id, tenantId },
      select: { id: true, mergedIntoId: true },
    });
    if (!row) return null;
    if (!row.mergedIntoId) return row.id;
    id = row.mergedIntoId;
  }
  return null;
}

/**
 * The records that a typed old MRN now points to, with that MRN. A merged
 * duplicate keeps its MRN; a merged temporary record has "-MERGED" added.
 */
export async function oldMrnTargets(tenantId: string, query: string): Promise<Map<string, string>> {
  const typed = query.trim();
  const found = new Map<string, string>();
  if (typed.length < 4) return found;
  const retired = await prisma.patient.findMany({
    where: {
      tenantId,
      mergedIntoId: { not: null },
      OR: [
        { mrn: { equals: typed, mode: 'insensitive' } },
        { mrn: { equals: `${typed}-MERGED`, mode: 'insensitive' } },
      ],
    },
    select: { mrn: true, mergedIntoId: true },
    take: 5,
  });
  for (const r of retired) {
    const current = await currentRecordId(tenantId, r.mergedIntoId!);
    if (current) found.set(current, r.mrn.replace(/-MERGED$/i, ''));
  }
  return found;
}

/**
 * Patients holding the typed ABHA number (12-3456-7890-1234 and 12345678901234
 * are the same number) or ABHA address. `tenantId` null searches every hospital.
 */
export async function abhaPatientIds(tenantId: string | null, query: string): Promise<string[]> {
  const typed = query.trim();
  if (isAbhaNumberLike(typed)) {
    const digits = typed.replace(/\D/g, '');
    const rows = tenantId
      ? await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM patients
          WHERE tenant_id = ${tenantId} AND is_active = true
            AND regexp_replace(coalesce(abha_number, ''), '[^0-9]', '', 'g') = ${digits}
          LIMIT 20`
      : await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM patients
          WHERE is_active = true
            AND regexp_replace(coalesce(abha_number, ''), '[^0-9]', '', 'g') = ${digits}
          LIMIT 20`;
    return rows.map((r) => r.id);
  }
  if (isAbhaAddressLike(typed)) {
    const rows = await prisma.patient.findMany({
      where: {
        ...(tenantId ? { tenantId } : {}),
        isActive: true,
        abhaAddress: { equals: typed, mode: 'insensitive' },
      },
      select: { id: true },
      take: 20,
    });
    return rows.map((r) => r.id);
  }
  return [];
}

/** The date of each patient's latest visit in this hospital. */
export async function lastVisitByPatient(tenantId: string, patientIds: string[]): Promise<Map<string, Date>> {
  if (!patientIds.length) return new Map();
  const rows = await prisma.visit.groupBy({
    by: ['patientId'],
    where: { tenantId, patientId: { in: patientIds } },
    _max: { visitDate: true },
  });
  const out = new Map<string, Date>();
  for (const r of rows) if (r._max.visitDate) out.set(r.patientId, r._max.visitDate);
  return out;
}
