import { AppError } from '../../shared/appError';
import { formatRange, liveRanges, rangeHash } from './lab-range';

// ============================================================
// Gap 369 / ADMIN-369: catalogue review flags for the Lab Admin. Pure — no
// database — so every rule can be tested on its own.
//
// QA found placeholder text in live catalogue rows (Haemoglobin's specimen
// read "specimen collections notes", its instructions "description patient
// instructions"), near-duplicate thyroid tests, a single analyte priced above
// the panel that contains it, and lipid ranges like "LDL 0–100". Prices and
// ranges are clinical/commercial data a lab owner must decide on, so those are
// only FLAGGED here; nothing is changed.
// ============================================================

export type CatalogIssueKind = 'placeholder_text' | 'possible_duplicate' | 'price_above_panel' | 'range_review';

export interface CatalogIssue {
  kind: CatalogIssueKind;
  testIds: string[];
  testNames: string[];
  field?: string;
  message: string;
  /** Placeholder text the admin can blank from the banner. */
  clearable?: boolean;
}

export interface CatalogRow {
  id: string;
  testName: string;
  testCode?: string | null;
  description?: string | null;
  instructions?: string | null;
  specimen?: string | null;
  interpretation?: string | null;
  normalRange?: string | null;
  unit?: string | null;
  sampleType?: string | null;
  loincCode?: string | null;
  aliases?: string[] | null;
  price?: unknown;
  parameters?: unknown;
  isActive?: boolean;
}

// ─── Placeholder text ───

// Words that only ever appear in form-field labels or filler. A value made up
// entirely of these is a label typed into its own box, not real content.
const PLACEHOLDER_WORDS = new Set([
  'specimen', 'specimens', 'collection', 'collections', 'note', 'notes', 'description', 'descriptions',
  'patient', 'patients', 'instruction', 'instructions', 'interpretation', 'normal', 'range', 'ranges',
  'test', 'tests', 'sample', 'text', 'placeholder', 'enter', 'here', 'lorem', 'ipsum', 'dummy',
  'tbd', 'todo', 'xxx', 'xx', 'asdf', 'abc', 'qwerty', 'demo', 'details', 'info', 'clinical',
]);

// ADMIN-369: real one-word answers that happen to be label words ("Normal" as
// an interpretation or a qualitative range) must not be refused.
const REAL_VALUES = new Set(['normal']);

export function isPlaceholderText(value: string | null | undefined): boolean {
  if (!value) return false;
  const words = value.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  if (REAL_VALUES.has(words.join(' '))) return false;
  return words.every((w) => PLACEHOLDER_WORDS.has(w));
}

export const PLACEHOLDER_FIELDS = ['description', 'instructions', 'specimen', 'interpretation', 'normalRange'] as const;
export type PlaceholderField = (typeof PLACEHOLDER_FIELDS)[number];

/**
 * Fields the "Clear placeholder text" action may blank. normalRange is a live
 * reference range: it only changes through pathologist approval (gap 369).
 */
export const CLEARABLE_FIELDS: readonly PlaceholderField[] = ['description', 'instructions', 'specimen', 'interpretation'];

/** The labels the Test Catalog form shows for these fields. */
export const FIELD_LABELS: Record<PlaceholderField, string> = {
  description: 'Description',
  instructions: 'Patient instructions',
  specimen: 'Specimen / collection notes',
  interpretation: 'Clinical interpretation',
  normalRange: 'Normal range',
};

type TextFields = Partial<Record<PlaceholderField, string | null | undefined>>;

export function placeholderFields(row: TextFields): PlaceholderField[] {
  return PLACEHOLDER_FIELDS.filter((f) => isPlaceholderText(row[f]));
}

/**
 * ADMIN-369: refuse a save that would put placeholder text back. Applies to
 * every field sent, so an edit that leaves old placeholder text in place is
 * refused too, and the admin is told which field to clear.
 */
export function assertNoPlaceholderText(data: TextFields): void {
  const bad = placeholderFields(data);
  if (bad.length === 0) return;
  const list = bad.map((f) => `${FIELD_LABELS[f]} ("${data[f]}")`).join(', ');
  throw AppError.badRequest(
    `${list} ${bad.length === 1 ? 'looks' : 'look'} like placeholder text that only repeats the field's label. Write the real text or leave it blank.`,
    'PLACEHOLDER_TEXT',
  );
}

// ─── Names and analytes ───

const norm = (s: unknown) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/haem/g, 'hem')
    .replace(/[^a-z0-9%]+/g, ' ')
    .trim();

/** Name key that ignores case, punctuation and the bracketed analyte list. */
export function normaliseTestName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/haemo/g, 'hemo')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Canonical analyte -> the names labs commonly print for it. Only identity
// knowledge (what a name refers to); no clinical values.
const ANALYTES: Record<string, string[]> = {
  hemoglobin: ['hb', 'hgb', 'hemoglobin'],
  hematocrit: ['hct', 'pcv', 'packed cell volume', 'hematocrit'],
  rbc: ['rbc', 'red blood cell', 'red blood cells', 'red cell', 'red cells', 'erythrocyte', 'erythrocytes'],
  wbc: ['wbc', 'tlc', 'white blood cell', 'white blood cells', 'white cell', 'leucocyte', 'leucocytes', 'leukocyte', 'leukocytes'],
  platelets: ['plt', 'platelet', 'platelets'],
  mcv: ['mcv', 'mean corpuscular volume'],
  mch: ['mch', 'mean corpuscular hemoglobin'],
  mchc: ['mchc', 'mean corpuscular hemoglobin concentration'],
  rdw: ['rdw', 'rdw cv', 'red cell distribution width'],
  neutrophils: ['neutrophil', 'neutrophils'],
  lymphocytes: ['lymphocyte', 'lymphocytes'],
  t3: ['t3', 'triiodothyronine', 'tri iodothyronine'],
  t4: ['t4', 'thyroxine'],
  ft3: ['ft3', 'free t3', 'free triiodothyronine'],
  ft4: ['ft4', 'free t4', 'free thyroxine'],
  tsh: ['tsh', 'thyroid stimulating hormone', 'thyrotropin', 'ultrasensitive tsh', 'us tsh'],
  glucose: ['glucose', 'sugar', 'blood sugar', 'blood glucose'],
  hba1c: ['hba1c', 'glycated hemoglobin', 'glycosylated hemoglobin', 'a1c'],
  urea: ['urea', 'blood urea'],
  bun: ['bun', 'blood urea nitrogen', 'urea nitrogen'],
  creatinine: ['creatinine'],
  'uric acid': ['uric acid'],
  sodium: ['sodium', 'na'],
  potassium: ['potassium', 'k'],
  chloride: ['chloride', 'cl'],
  bicarbonate: ['bicarbonate', 'hco3'],
  calcium: ['calcium', 'ca'],
  phosphorus: ['phosphorus', 'phosphate', 'inorganic phosphorus'],
  magnesium: ['magnesium', 'mg'],
  protein: ['protein', 'total protein'],
  albumin: ['albumin'],
  globulin: ['globulin'],
  cholesterol: ['cholesterol', 'total cholesterol'],
  hdl: ['hdl', 'hdl cholesterol', 'hdl c', 'high density lipoprotein'],
  ldl: ['ldl', 'ldl cholesterol', 'ldl c', 'low density lipoprotein'],
  vldl: ['vldl', 'vldl cholesterol'],
  'non hdl': ['non hdl', 'non hdl cholesterol', 'non hdl c'],
  triglycerides: ['triglycerides', 'triglyceride', 'tg'],
  'cholesterol hdl ratio': ['cholesterol hdl ratio', 'total cholesterol hdl ratio', 'tc hdl ratio', 'chol hdl ratio'],
  'ldl hdl ratio': ['ldl hdl ratio'],
  bilirubin: ['bilirubin', 'total bilirubin'],
  alp: ['alp', 'alkaline phosphatase'],
  ast: ['ast', 'sgot', 'aspartate aminotransferase'],
  alt: ['alt', 'sgpt', 'alanine aminotransferase'],
  ggt: ['ggt', 'gamma gt', 'gamma glutamyl transferase'],
  iron: ['iron'],
  ferritin: ['ferritin'],
  'vitamin b12': ['vitamin b12', 'b12', 'cobalamin'],
  'vitamin d': ['vitamin d', 'vitamin d3', '25 oh vitamin d', '25 hydroxy vitamin d'],
  folate: ['folate', 'folic acid'],
  esr: ['esr', 'erythrocyte sedimentation rate'],
  crp: ['crp', 'c reactive protein'],
};

const LOOKUP = new Map<string, string>();
for (const [canonical, names] of Object.entries(ANALYTES)) {
  for (const n of names) LOOKUP.set(norm(n), canonical);
}

// Words that say how or where it is measured, not what.
const ANALYTE_FILLERS = new Set(['serum', 'plasma', 's', 'total', 'level', 'levels', 'count', 'estimation', 'test']);
const stripFillers = (s: string) =>
  norm(s)
    .split(' ')
    .filter((w) => w && !ANALYTE_FILLERS.has(w))
    .join(' ');

function lookupAnalyte(s: string): string | null {
  const n = norm(s);
  if (!n) return null;
  return LOOKUP.get(n) ?? LOOKUP.get(stripFillers(n)) ?? null;
}

/**
 * What a parameter measures. "Triiodothyronine (T3)", "Total T3" and "T3" are
 * one analyte; a bracketed qualifier that is not an alias stays, so
 * "Glucose (Fasting)" and "Glucose (PP)" remain different.
 */
export function analyteKey(name: unknown): string {
  const raw = String(name ?? '');
  const inside = [...raw.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]).join(' ').trim();
  const outside = raw.replace(/\([^)]*\)/g, ' ');
  const a = lookupAnalyte(outside);
  if (!inside) return a ?? stripFillers(outside);
  const b = lookupAnalyte(inside);
  if (a && b && a === b) return a;
  if (a && !b) return `${a} ${stripFillers(inside)}`.trim();
  if (!a && b) return b;
  return stripFillers(raw);
}

/** Analytes a test's NAME lists, e.g. "T3 T4 TSH" or "Thyroid Profile (T3, T4, TSH)". */
function namedAnalytes(testName: string): string[] {
  const inside = [...testName.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]);
  const outside = testName.replace(/\([^)]*\)/g, ' ');
  for (const part of [...inside, outside]) {
    const whole = lookupAnalyte(part);
    if (whole) return [whole];
    const words = norm(part)
      .split(' ')
      .filter((w) => w && w !== 'and' && !ANALYTE_FILLERS.has(w));
    if (words.length === 0) continue;
    const mapped = words.map((w) => LOOKUP.get(w) ?? null);
    if (mapped.every((m): m is string => m !== null)) return mapped;
  }
  return [];
}

const paramNames = (params: unknown): string[] =>
  Array.isArray(params)
    ? params
        .map((p) => (p && typeof p === 'object' ? (p as { name?: unknown }).name : null))
        .filter((n): n is string => typeof n === 'string' && n.trim() !== '')
    : [];

/** What a test measures: its result parameters, else what its name lists. Empty = unknown. */
export function testAnalytes(row: Pick<CatalogRow, 'testName' | 'parameters'>): Set<string> {
  const names = paramNames(row.parameters);
  return new Set(names.length > 0 ? names.map(analyteKey).filter(Boolean) : namedAnalytes(row.testName));
}

// Abbreviations and synonyms used in test names. Panel words ("profile",
// "panel", "function test") are dropped so TFT, Thyroid Profile and Thyroid
// Function Test share one key.
const NAME_EXPANSIONS: Record<string, string> = {
  tft: 'thyroid',
  lft: 'liver',
  kft: 'kidney',
  rft: 'kidney',
  renal: 'kidney',
  cbc: 'complete blood count',
  fbc: 'complete blood count',
  hemogram: 'complete blood count',
  full: 'complete',
  hb: 'hemoglobin',
  hgb: 'hemoglobin',
  sgot: 'ast',
  sgpt: 'alt',
};
const NAME_STOPWORDS = new Set([
  'test', 'tests', 'profile', 'panel', 'function', 'functions', 'screen', 'screening',
  'level', 'levels', 'serum', 'estimation', 'investigation', 'the', 'of', 'and',
]);

/** Name identity for duplicate checks: case, punctuation, word order and common abbreviations ignored. */
export function duplicateNameKey(name: string): string {
  const words = norm(String(name ?? '').replace(/\([^)]*\)/g, ' '))
    .split(' ')
    .filter(Boolean)
    .flatMap((w) => (NAME_EXPANSIONS[w] ?? w).split(' '))
    .filter((w) => !NAME_STOPWORDS.has(w));
  return [...new Set(words)].sort().join(' ');
}

/** Broad sample family, so serum vs plasma is a note but blood vs urine is a different test. */
function sampleFamily(row: Pick<CatalogRow, 'sampleType' | 'specimen'>): string | null {
  const specimen = isPlaceholderText(row.specimen) ? null : row.specimen;
  const text = norm(row.sampleType || specimen || '');
  if (!text) return null;
  if (/urine/.test(text)) return 'urine';
  if (/stool|faec|fec/.test(text)) return 'stool';
  if (/csf|cerebrospinal/.test(text)) return 'csf';
  if (/sputum/.test(text)) return 'sputum';
  if (/swab/.test(text)) return 'swab';
  if (/serum|plasma|blood|edta|citrate|fluoride|heparin|venous|capillary/.test(text)) return 'blood';
  return text;
}

export interface DuplicatePair {
  /** The two ids, sorted, joined by "|". */
  key: string;
  testIds: [string, string];
  testNames: [string, string];
  /** Why they look like the same test. */
  reasons: string[];
  /** Differences worth checking before retiring one. */
  notes: string[];
}

export const pairKey = (a: string, b: string) => [a, b].sort().join('|');

const ABBREVIATIONS = new Set([
  't3', 't4', 'ft3', 'ft4', 'tsh', 'rbc', 'wbc', 'mcv', 'mch', 'mchc', 'rdw', 'hdl', 'ldl', 'vldl',
  'alp', 'ast', 'alt', 'ggt', 'bun', 'esr', 'crp', 'hba1c',
]);
const list = (s: Set<string>) =>
  [...s]
    .sort()
    .map((x) => (ABBREVIATIONS.has(x) ? x.toUpperCase() : x))
    .join(', ');

/**
 * ADMIN-369: likely duplicates among ACTIVE tests, by what they measure
 * (analytes, sample, LOINC code) as well as by normalised name. Name alone
 * missed "Thyroid Profile" / "Thyroid Function Test" / "T3 T4 TSH".
 */
export function findDuplicatePairs(rows: CatalogRow[]): DuplicatePair[] {
  const active = rows.filter((r) => r.isActive !== false);
  const info = active.map((r) => ({
    row: r,
    nameKey: duplicateNameKey(r.testName),
    aliasKeys: new Set((r.aliases ?? []).map(duplicateNameKey).filter(Boolean)),
    analytes: testAnalytes(r),
    family: sampleFamily(r),
    loinc: norm(r.loincCode),
  }));
  const out: DuplicatePair[] = [];
  for (let i = 0; i < info.length; i++) {
    for (let j = i + 1; j < info.length; j++) {
      const a = info[i];
      const b = info[j];
      // Clear signs of two different tests.
      if (a.family && b.family && a.family !== b.family) continue;
      if (a.loinc && b.loinc && a.loinc !== b.loinc) continue;

      let shared = 0;
      for (const x of a.analytes) if (b.analytes.has(x)) shared++;
      const union = a.analytes.size + b.analytes.size - shared;
      const bothKnown = a.analytes.size > 0 && b.analytes.size > 0;
      const same = bothKnown && shared === union;
      const mostly = bothKnown && !same && Math.min(a.analytes.size, b.analytes.size) >= 3 && shared / union >= 0.75;
      // "Iron Profile" and "Iron" share a name word but not what they measure.
      if (bothKnown && !same && !mostly) continue;

      const reasons: string[] = [];
      if (a.nameKey && a.nameKey === b.nameKey) {
        reasons.push('Same name once case, punctuation and abbreviations are ignored');
      } else if (b.nameKey && a.aliasKeys.has(b.nameKey)) {
        reasons.push(`${b.row.testName} is a synonym of ${a.row.testName}`);
      } else if (a.nameKey && b.aliasKeys.has(a.nameKey)) {
        reasons.push(`${a.row.testName} is a synonym of ${b.row.testName}`);
      }
      if (same) reasons.push(`Both measure ${list(a.analytes)}`);
      if (mostly) reasons.push(`They share ${shared} of ${union} parameters`);
      if (a.loinc && a.loinc === b.loinc) reasons.push(`Same LOINC code (${a.row.loincCode})`);
      if (reasons.length === 0) continue;

      const notes: string[] = [];
      const st = (r: CatalogRow) => (r.sampleType ?? '').trim();
      if (st(a.row) && st(b.row) && st(a.row).toLowerCase() !== st(b.row).toLowerCase()) {
        notes.push(`Sample type differs: ${st(a.row)} / ${st(b.row)}`);
      }
      if (mostly) {
        const onlyA = [...a.analytes].filter((x) => !b.analytes.has(x));
        const onlyB = [...b.analytes].filter((x) => !a.analytes.has(x));
        if (onlyA.length) notes.push(`Only ${a.row.testName} has ${onlyA.join(', ')}`);
        if (onlyB.length) notes.push(`Only ${b.row.testName} has ${onlyB.join(', ')}`);
      }
      out.push({
        key: pairKey(a.row.id, b.row.id),
        testIds: [a.row.id, b.row.id],
        testNames: [a.row.testName, b.row.testName],
        reasons,
        notes,
      });
    }
  }
  return out;
}

// ─── Reference ranges ───

// Analytes every healthy person has a measurable amount of, so a reference
// interval cannot start at 0. "0–100" there is usually a cut-off ("< 100")
// typed as a range. Identity only; no limits are suggested.
const ALWAYS_PRESENT = new Set([
  'hemoglobin', 'hematocrit', 'rbc', 'wbc', 'platelets', 'mcv', 'mch', 'mchc', 'rdw', 'neutrophils', 'lymphocytes',
  'sodium', 'potassium', 'chloride', 'bicarbonate', 'calcium', 'phosphorus', 'magnesium',
  'glucose', 'urea', 'bun', 'creatinine', 'uric acid', 'protein', 'albumin', 'globulin',
  'cholesterol', 'hdl', 'ldl', 'vldl', 'non hdl', 'triglycerides', 'cholesterol hdl ratio', 'ldl hdl ratio',
  't3', 't4', 'ft3', 'ft4', 'tsh', 'alp', 'iron', 'ferritin', 'vitamin b12', 'folate', 'vitamin d', 'hba1c',
]);

// Results that legitimately have no unit.
const UNITLESS = /\b(ratio|index|inr|ph|specific gravity|score|grade)\b/;

export interface RangeFlag {
  /** "<testId>|<parameterKey>" */
  key: string;
  testId: string;
  testName: string;
  parameterKey: string;
  parameterName: string;
  rangeText: string;
  unit: string | null;
  problems: string[];
  /**
   * ADMIN-369: for a "0–X" cut-off, the same range with no lower limit (≤ X).
   * Offered as a one-click change request; a pathologist still approves it.
   */
  suggestUpperOnly: { refHigh: number; unit: string | null } | null;
  /** Fingerprint of the live range; an acknowledgement only counts while it matches. */
  hash: string;
}

const ZERO_START = /^\s*0+(\.0+)?\s*(-|–|to)\s*\d/;

/** ADMIN-369: live ranges worth a second look. Flags only; never a value. */
export function findRangeFlags(rows: CatalogRow[]): RangeFlag[] {
  const out: RangeFlag[] = [];
  for (const r of rows) {
    if (r.isActive === false) continue;
    // Blood levels only: 0–5 pus cells/HPF in urine is a real interval.
    const family = sampleFamily(r);
    const bloodish = family === null || family === 'blood';
    for (const live of liveRanges(r)) {
      const problems: string[] = [];
      const rangeText = formatRange(live);
      if (!rangeText) continue;
      const zeroLow = live.refLow === 0 || (live.refLow == null && live.refText != null && ZERO_START.test(live.refText));
      let suggestUpperOnly: RangeFlag['suggestUpperOnly'] = null;
      if (zeroLow && bloodish && !/hpf|lpf/i.test(live.unit ?? '') && ALWAYS_PRESENT.has(analyteKey(live.name))) {
        if (live.refLow === 0 && live.refHigh != null) suggestUpperOnly = { refHigh: live.refHigh, unit: live.unit };
        problems.push(
          `Lower limit is 0, but ${live.name} is always present in a healthy person. If the lab reports a cut-off (such as "below 100"), record only the upper limit.`,
        );
      }
      const numeric = live.refLow != null || live.refHigh != null || /\d/.test(live.refText ?? '');
      if (live.inputType === 'number' && numeric && !live.unit && !UNITLESS.test(norm(live.name))) {
        problems.push(`No unit is recorded, so ${rangeText} cannot be read correctly`);
      }
      if (problems.length === 0) continue;
      out.push({
        key: `${r.id}|${live.key}`,
        testId: r.id,
        testName: r.testName,
        parameterKey: live.key,
        parameterName: live.name,
        rangeText,
        unit: live.unit,
        problems,
        suggestUpperOnly,
        hash: rangeHash(live),
      });
    }
  }
  return out;
}

// ─── All flags, before acknowledgements ───

/** Placeholder text, duplicates and ranges. Price checks live in lab-price-guard. */
export function findCatalogIssues(rows: CatalogRow[]): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  for (const r of rows) {
    for (const f of placeholderFields(r)) {
      issues.push({
        kind: 'placeholder_text',
        testIds: [r.id],
        testNames: [r.testName],
        field: f,
        clearable: CLEARABLE_FIELDS.includes(f),
        message: `${r.testName}: ${FIELD_LABELS[f]} reads "${r[f]}", which is placeholder text`,
      });
    }
  }
  for (const p of findDuplicatePairs(rows)) {
    issues.push({
      kind: 'possible_duplicate',
      testIds: [...p.testIds],
      testNames: [...p.testNames],
      message: `Possible duplicates: ${p.testNames.join(' / ')} (${p.reasons.join('; ')})`,
    });
  }
  for (const f of findRangeFlags(rows)) {
    issues.push({
      kind: 'range_review',
      testIds: [f.testId],
      testNames: [f.testName],
      field: f.parameterKey,
      message: `${f.testName}, ${f.parameterName} (${f.rangeText}${f.unit ? ` ${f.unit}` : ''}): ${f.problems.join('; ')}`,
    });
  }
  return issues;
}
