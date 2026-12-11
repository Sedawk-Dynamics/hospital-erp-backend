// ---------------------------------------------------------------------------
// Patient search matching and ranking (gap 031) — the pure part.
//
// The desk types a UHID (MRN), a phone number, an ABHA number or a name, and
// the name is often spelt the way it sounds: "Priya Varma" for Priya Verma,
// "Mohan Dass" for Mohan Das, "Laxmi" for Lakshmi. Identifiers are matched
// exactly; names are matched with spelling tolerance. This file decides, for
// one patient row, whether and how well it matches what was typed, and orders
// the results best first. It reads nothing: the search service supplies rows.
// ---------------------------------------------------------------------------

/** Why a row is in the results. Shown to the desk beside the name. */
export type MatchedBy =
  | 'mrn'
  /** The MRN of a duplicate that was merged into this record. */
  | 'old_mrn'
  | 'abha'
  | 'phone'
  | 'name'
  /** Spelt differently, sounds or reads the same. */
  | 'similar_name'
  /** Matched on something else the search covers (e.g. email). */
  | 'other';

// ── Names ──────────────────────────────────────────────────────────────────

/** Lowercase words of a name, letters only. */
export function nameWords(...parts: Array<string | null | undefined>): string[] {
  return parts
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
}

/**
 * A key that two spellings of the same spoken name share. Tuned for how Indian
 * names are written in English: aspirated consonants lose their h (bh, dh, kh,
 * sh, th…), w/v, z/j, q/k, c/k and x/ks are the same sound, y is a vowel,
 * vowels after the first letter are dropped and doubled letters collapse.
 *
 *   verma, varma → vrm        sharma, sarma → srm      das, dass → ds
 *   lakshmi, laxmi → lksm     jyoti, jyothi → jt       chaudhary, choudhury → kdr
 */
export function soundKey(word: string): string {
  let s = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return '';
  s = s
    .replace(/ph/g, 'f')
    .replace(/([bcdgjkpst])h/g, '$1')
    .replace(/x/g, 'ks')
    .replace(/ck/g, 'k')
    .replace(/[cq]/g, 'k')
    .replace(/w/g, 'v')
    .replace(/z/g, 'j')
    .replace(/y/g, 'i');
  const first = /[aeiou]/.test(s[0]) ? 'a' : s[0];
  return (first + s.slice(1).replace(/[aeiou]/g, '')).replace(/(.)\1+/g, '$1');
}

/** Edit distance with adjacent swaps, giving up once it passes `max`. */
export function editDistance(a: string, b: string, max = 3): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows: number[][] = [];
  for (let i = 0; i <= a.length; i++) {
    rows.push(new Array<number>(b.length + 1).fill(0));
    rows[i][0] = i;
  }
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, rows[i - 2][j - 2] + 1);
      }
      rows[i][j] = d;
      rowMin = Math.min(rowMin, d);
    }
    if (rowMin > max) return max + 1;
  }
  return rows[a.length][b.length];
}

/** Typos allowed for a word of this length: none under 4 letters. */
const typoAllowance = (len: number) => (len >= 7 ? 2 : len >= 4 ? 1 : 0);

const WORD_SCORE = { exact: 1, prefix: 0.9, sound: 0.8, typo: 0.75 } as const;

/** How well one typed word matches one word of a name; 0 for no match. */
export function wordMatchScore(typed: string, word: string): number {
  if (!typed || !word) return 0;
  if (typed === word) return WORD_SCORE.exact;
  if (word.startsWith(typed)) return WORD_SCORE.prefix;
  const a = soundKey(typed);
  const b = soundKey(word);
  // A two-letter key ("rm") is shared by too many different names (Ram, Rima,
  // Roma) to count on its own; it also needs the spelling to be close.
  if (a && a === b && (a.length >= 3 || editDistance(typed, word, 1) <= 1)) return WORD_SCORE.sound;
  const allowed = typoAllowance(Math.min(typed.length, word.length));
  if (allowed > 0 && editDistance(typed, word, allowed) <= allowed) return WORD_SCORE.typo;
  // A typo in a word still being typed: "mohn" for "moh(an)".
  if (typed.length >= 4 && word.length > typed.length) {
    const head = word.slice(0, typed.length);
    if (editDistance(typed, head, 1) <= 1) return WORD_SCORE.typo;
  }
  return 0;
}

export type NameMatchKind = 'exact' | 'prefix' | 'similar' | 'none';

/**
 * Does the typed name match this patient's name? Every typed word must match
 * some word of the name. Word order does not matter ("verma priya").
 */
export function nameMatch(
  typed: string,
  firstName: string | null | undefined,
  lastName: string | null | undefined,
): { kind: NameMatchKind; score: number } {
  const query = nameWords(typed);
  const words = nameWords(firstName, lastName);
  if (!query.length || !words.length) return { kind: 'none', score: 0 };

  if (query.join(' ') === words.join(' ')) return { kind: 'exact', score: 1 };

  let total = 0;
  let weakest: number = WORD_SCORE.exact;
  for (const q of query) {
    const best = Math.max(...words.map((w) => wordMatchScore(q, w)));
    if (best === 0) return { kind: 'none', score: 0 };
    total += best;
    weakest = Math.min(weakest, best);
  }
  const score = total / query.length;
  return { kind: weakest >= WORD_SCORE.prefix ? 'prefix' : 'similar', score };
}

// ── Identifiers ────────────────────────────────────────────────────────────

const digitsOf = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');
const last10 = (s: string | null | undefined) => digitsOf(s).slice(-10);

/** An ABHA number is 14 digits, usually written 12-3456-7890-1234. */
export const isAbhaNumberLike = (q: string) =>
  /^[\d\s-]+$/.test(q.trim()) && digitsOf(q).length === 14;

/** An ABHA address: name@abdm (or @sbx in the sandbox). */
export const isAbhaAddressLike = (q: string) => /^[\w.-]+@[a-z]+$/i.test(q.trim());

/** Only digits and phone punctuation, and enough of them to be a number. */
export const isPhoneLike = (q: string) =>
  /^[+\d\s()-]+$/.test(q.trim()) && digitsOf(q).length >= 7 && !isAbhaNumberLike(q);

/** Letters left after removing digits — what a name search works on. */
export const namePartOf = (q: string) => nameWords(q).join(' ');

// ── One row ────────────────────────────────────────────────────────────────

export interface MatchCandidate {
  id: string;
  mrn: string;
  firstName: string | null;
  lastName: string | null;
  phone?: string | null;
  email?: string | null;
  abhaNumber?: string | null;
  abhaAddress?: string | null;
  /** MRNs of duplicates merged into this record. */
  oldMrns?: string[];
  /** The trigram similarity the database gave this row's name, if it was a fuzzy candidate. */
  nameSimilarity?: number;
  lastVisitAt?: Date | string | null;
}

export interface MatchResult {
  matchedBy: MatchedBy;
  /** Lower is better: identifiers, then exact names, then partial, then similar. */
  tier: number;
  /** Within a tier, higher is better. */
  score: number;
  /** The old MRN that found this record, when matchedBy is 'old_mrn'. */
  oldMrn?: string;
}

/** Trigram similarity that counts as a close spelling with nothing else to go on. */
export const STRONG_NAME_SIMILARITY = 0.5;

/**
 * Why and how well `c` matches `query`, or null when it does not.
 *
 * `strict` rows came back from the literal search (contains, phone digits) and
 * always stay in the results; this only ranks them. A fuzzy candidate must
 * earn its place here.
 */
export function scoreMatch(query: string, c: MatchCandidate, strict = false): MatchResult | null {
  const q = query.trim();
  const lower = q.toLowerCase();
  if (!lower) return null;

  // 1. Identifiers, exactly.
  if (c.mrn && c.mrn.toLowerCase() === lower) return { matchedBy: 'mrn', tier: 0, score: 1 };
  const oldMrn = c.oldMrns?.find((m) => m.toLowerCase() === lower || m.toLowerCase() === `${lower}-merged`);
  if (oldMrn) return { matchedBy: 'old_mrn', tier: 0, score: 1, oldMrn };
  if (isAbhaNumberLike(q) && digitsOf(c.abhaNumber) === digitsOf(q)) return { matchedBy: 'abha', tier: 1, score: 1 };
  if (isAbhaAddressLike(q) && (c.abhaAddress ?? '').toLowerCase() === lower) {
    return { matchedBy: 'abha', tier: 1, score: 1 };
  }
  if (isPhoneLike(q)) {
    const typed = last10(q);
    const phone = last10(c.phone);
    if (phone && phone === typed) return { matchedBy: 'phone', tier: 1, score: 1 };
    if (phone && phone.includes(digitsOf(q))) return { matchedBy: 'phone', tier: 3, score: 0.6 };
  }

  // 2. Names.
  const typedName = namePartOf(q);
  if (typedName) {
    const m = nameMatch(typedName, c.firstName, c.lastName);
    if (m.kind === 'exact') return { matchedBy: 'name', tier: 2, score: 1 };
    if (m.kind === 'prefix') return { matchedBy: 'name', tier: 3, score: m.score };
    // Inside a word ("ish" in "Manish") is how the literal search has always matched.
    const full = nameWords(c.firstName, c.lastName).join(' ');
    if (full.includes(typedName)) return { matchedBy: 'name', tier: 3, score: 0.5 };
    if (m.kind === 'similar') return { matchedBy: 'similar_name', tier: 4, score: m.score };
    if ((c.nameSimilarity ?? 0) >= STRONG_NAME_SIMILARITY) {
      return { matchedBy: 'similar_name', tier: 4, score: c.nameSimilarity! * 0.8 };
    }
  }

  // 3. Part of an MRN ("0005"), or the email.
  if (c.mrn && c.mrn.toLowerCase().includes(lower)) return { matchedBy: 'mrn', tier: 3, score: 0.4 };
  if (c.email && c.email.toLowerCase().includes(lower)) return { matchedBy: 'other', tier: 3, score: 0.3 };

  return strict ? { matchedBy: 'other', tier: 3, score: 0.1 } : null;
}

// ── A list ─────────────────────────────────────────────────────────────────

const time = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : 0);
const sortName = (c: MatchCandidate) => `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim().toLowerCase();

/**
 * Score every candidate, drop those that do not match, best first. Ties go to
 * the patient seen most recently — the one the desk is likelier to mean.
 */
export function rankMatches<T extends MatchCandidate>(
  query: string,
  candidates: T[],
  strictIds: ReadonlySet<string> = new Set(),
): Array<T & MatchResult> {
  const ranked: Array<T & MatchResult> = [];
  for (const c of candidates) {
    const r = scoreMatch(query, c, strictIds.has(c.id));
    if (r) ranked.push({ ...c, ...r });
  }
  return ranked.sort(
    (a, b) =>
      a.tier - b.tier ||
      b.score - a.score ||
      time(b.lastVisitAt) - time(a.lastVisitAt) ||
      sortName(a).localeCompare(sortName(b)),
  );
}

/**
 * Could these two rows be one person registered twice? Used to warn at
 * registration and to suggest records to merge. A similar name is not enough
 * on its own; it must come with the same date of birth, phone or ABHA.
 */
type PersonFacts = {
  firstName: string | null;
  lastName: string | null;
  dateOfBirth?: Date | string | null;
  gender?: string | null;
  phone?: string | null;
  abhaNumber?: string | null;
};

/** Male vs female, both recorded. "Other" or blank says nothing either way. */
function gendersConflict(a?: string | null, b?: string | null): boolean {
  const known = (g?: string | null) => (g === 'male' || g === 'female' ? g : null);
  return !!known(a) && !!known(b) && known(a) !== known(b);
}

export function looksLikeSamePerson(a: PersonFacts, b: PersonFacts): { likely: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (a.abhaNumber && digitsOf(a.abhaNumber) === digitsOf(b.abhaNumber)) reasons.push('same ABHA number');
  const aName = nameWords(a.firstName, a.lastName).join(' ');
  const name = nameMatch(aName, b.firstName, b.lastName);
  const reverse = nameMatch(nameWords(b.firstName, b.lastName).join(' '), a.firstName, a.lastName);
  const nameKind = name.kind !== 'none' ? name.kind : reverse.kind;
  if (nameKind === 'exact') reasons.push('same name');
  else if (nameKind !== 'none') reasons.push('similar name');
  const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : '');
  if (day(a.dateOfBirth) && day(a.dateOfBirth) === day(b.dateOfBirth)) reasons.push('same date of birth');
  if (last10(a.phone).length >= 7 && last10(a.phone) === last10(b.phone)) reasons.push('same phone');

  const identity = reasons.includes('same ABHA number');
  const named = nameKind !== 'none';
  const corroborated = reasons.includes('same date of birth') || reasons.includes('same phone');
  // Twins of different sexes share a surname, a birthday and often a phone, and
  // their first names can be one letter apart. Only an ABHA match overrides that.
  const twins = gendersConflict(a.gender, b.gender);
  return { likely: identity || (named && corroborated && !twins), reasons };
}
