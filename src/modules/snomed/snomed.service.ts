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
      active: 1,
      OR: [
        { term: { contains: search,mode:"insensitive" } },
      ],
    },
    take: Math.min(limit * 4, 200),
    orderBy: [{ conceptId: 'asc' }, { typeId: 'asc' }],
    select: { conceptId: true, term: true, typeId: true },
  });

  const result = new Map<BigInt, SnomedSearchResult>();
  for (const row of rows) {
    const existing = result.get(row.conceptId);

    if (!existing) {
      result.set(row.conceptId, { conceptId: row.conceptId.toString(), term: row.term });
    } else if (String(row.typeId) === FSN) {
      existing.term = row.term;
    }
  }

  return Array.from(result.values()).slice(0, limit);
}





const NOT_POSSIBLE = 'MAPPING NOT POSSIBLE';
const NEEDS_SPEC = 'REQUIRES SPECIFICATION';




export async function selectedSnomed(
  conceptId: bigint,
  ctx?: PatientMapContext,
): Promise<SnomedMapResult> {
  const rows = await prisma.snomedICDMapping.findMany({
    where: { referenceComponentId: conceptId, active: 1 },
    orderBy: [{ mapGroup: 'asc' }, { mapPriority: 'asc' }],
    select: { mapGroup: true, mapPriority: true, mapRule: true, mapAdvice: true, mapTarget: true },
  });

  if (rows.length === 0) {
    return { conceptId: conceptId.toString(), status: 'unmapped', icdCodes: [] };
  }

  const groups = new Map<number, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.mapGroup) ?? [];
    group.push(row);
    groups.set(row.mapGroup, group);
  }

  let candidates=[];
  let needsDetails=false;
  let icdCodes=[];

  for(const groupRows of groups.values()){
    const sortedRows=groupRows.sort((a,b)=>a.mapPriority - b.mapPriority);
    const specificationRequired=sortedRows.filter((a)=>a.mapAdvice?.toUpperCase().includes("REQUIRES SPECIFICATION"));
    if(specificationRequired.length>0){
      needsDetails=true;
      for(const row of specificationRequired){
        if(!row.mapTarget)continue;
        candidates.push({
          icdCode:row.mapTarget,
          label:labelFromAdvice(row.mapAdvice),
          advice:row.mapAdvice ?? ''
        })

        const fallback=sortedRows.find((a)=>a.mapRule?.toUpperCase().includes("OTHERWISE TRUE"))
        if(fallback?.mapTarget)icdCodes.push(fallback?.mapTarget);
        continue;
      }
    }

    for(const row of sortedRows){
      const advice=(row.mapAdvice ?? "").toUpperCase();
      if (advice.includes("MAPPING NOT POSSIBLE") || !row.mapTarget) break;
      if(ruleSatisfied(row.mapRule,ctx)){
        icdCodes.push(row.mapTarget);
        break;
      }
    }
  }

  const status=needsDetails?'needs_detail':icdCodes.length?'resolved':"unmapped"
  
  return {
    conceptId:conceptId.toString(),
    status,
    icdCodes:[...new Set(icdCodes)],
     ...(candidates.length ? { candidates } : {}),
  };  
}