import { istDateStr } from '../../shared/date.utils';

/**
 * ADMIN-342: stays saved before admission / discharge kept their time hold a
 * bare date stored as UTC midnight, which prints as 05:30 AM IST. The real
 * moment is still on record elsewhere — the admission row's `createdAt`, the
 * discharge audit entry's `createdAt`. This decides whether that witness can
 * stand in for the stored value.
 *
 * Only a value at exactly 00:00:00.000 UTC is treated as "date only": a real
 * time never lands there by accident often enough to matter, and IST midnight
 * (what an earlier date-only entry now becomes) is left alone on purpose.
 * The witness must fall on the same IST day and not before the stored instant,
 * so a stay entered later for an earlier day (back-dated) is never moved onto
 * the day it was typed in.
 */
export function isLegacyDateOnly(stored: Date | null | undefined): boolean {
  return !!stored && stored.getUTCHours() === 0 && stored.getUTCMinutes() === 0
    && stored.getUTCSeconds() === 0 && stored.getUTCMilliseconds() === 0;
}

export function recoveredStayTime(stored: Date | null | undefined, witness: Date | null | undefined): Date | null {
  if (!stored || !witness || !isLegacyDateOnly(stored)) return null;
  if (istDateStr(witness) !== istDateStr(stored)) return null;
  if (witness.getTime() < stored.getTime()) return null;
  return witness;
}
