import { prisma } from '../../config/database';
import {
  PatientMapContext,
  SnomedMapCandidate,
  SnomedMapResult,
  SnomedSearchResult,
} from './snomed.types';
import { labelFromAdvice, ruleSatisfied } from './snomed.utils';

const FSN = '900000000000003001';

export async function searchSnomedConcepts(q: string, limit = 20): Promise<SnomedSearchResult[]> {
  const search = q.trim().toLowerCase();
  if (!search) return [];

  const rows = await prisma.snomedDescription.findMany({
    where: {
      active: true,
      OR: [
        { searchTokens: { contains: search } },
        { conceptId: { startsWith: search } },
      ],
    },
    // A concept can have several matching synonyms. Read a wider window before
    // deduplicating so a synonym-heavy concept cannot crowd out every result.
    take: Math.min(limit * 4, 200),
    orderBy: [{ conceptId: 'asc' }, { typeId: 'asc' }],
    select: { conceptId: true, term: true, typeId: true },
  });

  const result = new Map<string, SnomedSearchResult>();
  for (const row of rows) {
    const existing = result.get(row.conceptId);

    if (!existing) {
      result.set(row.conceptId, { conceptId: row.conceptId, term: row.term });
    } else if (row.typeId === FSN) {
      // A concept-id search can match every synonym. Prefer the canonical FSN
      // in that case so the same concept always has a stable display name.
      existing.term = row.term;
    }
  }

  return Array.from(result.values()).slice(0, limit);
}

const NOT_POSSIBLE = 'MAPPING NOT POSSIBLE';
const NEEDS_SPEC = 'REQUIRES SPECIFICATION';

export async function selectedSnomed(
  snomedCode: string,
  ctx?: PatientMapContext,
): Promise<SnomedMapResult> {
  const rows = await prisma.snomedIcdMap.findMany({
    where: { referencedComponentId: snomedCode, active: true },
    orderBy: [{ mapGroup: 'asc' }, { mapPriority: 'asc' }],
    select: { mapGroup: true, mapPriority: true, mapRule: true, mapAdvice: true, mapTarget: true },
  });

  if (rows.length === 0) {
    return { snomedCode, status: 'unmapped', icdCodes: [] };
  }

  // Bucket rows by mapGroup — each group yields one ICD code (dual coding).
  const groups = new Map<number, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.mapGroup) ?? [];
    group.push(row);
    groups.set(row.mapGroup, group);
  }

  const icdCodes: string[] = [];
  const candidates: SnomedMapCandidate[] = [];
  let needsDetail = false;

  for (const group of groups.values()) {
    const sortedRows = [...group].sort((a, b) => a.mapPriority - b.mapPriority);

    // Group needs the doctor to specify (e.g. laterality) → collect choices + fallback.
    const specRows = sortedRows.filter((row) =>
      (row.mapAdvice ?? '').toUpperCase().includes('REQUIRES SPECIFICATION'),
    );
    if (specRows.length) {
      needsDetail = true;
      for (const row of specRows) {
        if (!row.mapTarget) continue;
        candidates.push({
          icdCode: row.mapTarget,
          label: labelFromAdvice(row.mapAdvice),
          advice: row.mapAdvice ?? '',
        });
      }
      const fallback = sortedRows.find((row) =>
        (row.mapRule ?? '').toUpperCase().includes('OTHERWISE TRUE'),
      );
      if (fallback?.mapTarget) icdCodes.push(fallback.mapTarget);
      continue;
    }

    // Normal group → first row whose rule passes wins.
    for (const row of sortedRows) {
      const advice = (row.mapAdvice ?? '').toUpperCase();
      if (advice.includes('MAPPING NOT POSSIBLE') || !row.mapTarget) break;
      if (ruleSatisfied(row.mapRule, ctx)) {
        icdCodes.push(row.mapTarget);
        break;
      }
    }
  }

  const status = needsDetail ? 'needs_detail' : icdCodes.length ? 'resolved' : 'unmapped';

  return {
    snomedCode,
    status,
    icdCodes: [...new Set(icdCodes)],
    ...(candidates.length ? { candidates } : {}),
  };
}