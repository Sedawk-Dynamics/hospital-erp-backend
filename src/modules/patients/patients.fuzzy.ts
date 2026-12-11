/**
 * Spelling-tolerant patient name lookup (gap 031).
 *
 * The literal search (`contains`) finds "Verma" only when "Verma" is typed. The
 * desk types names the way they sound — "Varma", "Dass", "Laxmi" — so this
 * asks Postgres (`pg_trgm`) for the rows whose full name reads like what was
 * typed, and `patient-name-match.ts` keeps the ones that really are the same
 * name spelt another way. Callers add these to the literal matches.
 *
 * Like the medicine and diagnosis lookups it is an extra: if `pg_trgm` cannot
 * be enabled it returns nothing and the literal search works as it always did.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { nameMatch, namePartOf, STRONG_NAME_SIMILARITY } from '../../shared/patient-name-match';

/** Low on purpose: this only gathers candidates; the name rules decide. */
const WORD_SIMILARITY_THRESHOLD = 0.3;
/** Fewer letters than this and every short name is "similar". */
export const FUZZY_MIN_LETTERS = 3;

/**
 * The full name as the index stores it. Used verbatim in the index and in the
 * query so Postgres can use one for the other.
 */
const FULL_NAME_SQL = `lower(first_name || ' ' || coalesce(last_name, ''))`;

let ready: Promise<void> | null = null;
let disabled = false;

export function ensurePatientTrgmReady(): Promise<void> {
  if (disabled) return Promise.reject(new Error('pg_trgm unavailable'));
  if (!ready) {
    ready = (async () => {
      await prisma.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      // An expression index: Prisma does not see it, so `db push` leaves it alone.
      try {
        await prisma.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS idx_trgm_patients_full_name ON patients USING gin ((${FULL_NAME_SQL}) gin_trgm_ops)`,
        );
      } catch (err) {
        logger.warn(`[patient-fuzzy] index setup skipped: ${(err as Error).message}`);
      }
    })().catch((err) => {
      ready = null;
      disabled = true;
      logger.warn(`[patient-fuzzy] pg_trgm disabled: ${(err as Error).message}`);
      throw err;
    });
  }
  return ready;
}

/**
 * Active patients in this hospital whose name is the typed name spelt another
 * way, with the database's similarity for each (0–1). Empty when the query has
 * too few letters or fuzzy matching is unavailable.
 */
export async function similarNamePatientIds(
  tenantId: string,
  query: string,
  limit = 60,
): Promise<Map<string, number>> {
  const typed = namePartOf(query);
  const found = new Map<string, number>();
  if (typed.replace(/\s/g, '').length < FUZZY_MIN_LETTERS) return found;

  let rows: Array<{ id: string; first_name: string; last_name: string | null; score: number }>;
  try {
    await ensurePatientTrgmReady();
    rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL pg_trgm.word_similarity_threshold = ${WORD_SIMILARITY_THRESHOLD}`);
      const fullName = Prisma.raw(FULL_NAME_SQL);
      return tx.$queryRaw<Array<{ id: string; first_name: string; last_name: string | null; score: number }>>(Prisma.sql`
        SELECT id, first_name, last_name, word_similarity(${typed}, ${fullName})::float AS score
        FROM patients
        WHERE tenant_id = ${tenantId}
          AND is_active = true
          AND ${typed} <% ${fullName}
        ORDER BY score DESC
        LIMIT ${limit}
      `);
    });
  } catch (err) {
    // Never let this break the literal search that runs beside it.
    logger.warn(`[patient-fuzzy] lookup skipped: ${(err as Error).message}`);
    return found;
  }

  for (const r of rows ?? []) {
    const m = nameMatch(typed, r.first_name, r.last_name);
    if (m.kind !== 'none' || r.score >= STRONG_NAME_SIMILARITY) found.set(r.id, Number(r.score));
  }
  return found;
}
