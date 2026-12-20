// ADMIN-369: catalogue review — placeholder text, duplicates by what tests
// measure, price and range acknowledgements, and the catalogue list scope.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import {
  analyteKey,
  assertNoPlaceholderText,
  duplicateNameKey,
  findDuplicatePairs,
  findRangeFlags,
  isPlaceholderText,
  type CatalogRow,
} from '../../../../src/modules/lab/lab-catalog-quality';
import {
  acknowledgePrice,
  acknowledgeRange,
  clearPlaceholderText,
  getCatalogQualityFlags,
  getDuplicatePairs,
  getRangeReview,
  markDistinct,
} from '../../../../src/modules/lab/lab-catalog-review.service';
import { createTest, getTests, updateTest } from '../../../../src/modules/lab/lab.service';

const T = 'tenant-1';
type Any = Record<string, any>;
const db = prisma as any;

const p = (name: string, over: Any = {}) => ({ id: name.toLowerCase().replace(/\W+/g, '-'), name, unit: 'x', inputType: 'number', ...over });

const thyroid: CatalogRow[] = [
  { id: 'tp', testName: 'Thyroid Profile', sampleType: 'Serum', parameters: [p('T3'), p('T4'), p('TSH')] },
  {
    id: 'tft',
    testName: 'Thyroid Function Test',
    sampleType: 'Serum',
    parameters: [p('Triiodothyronine (T3)'), p('Thyroxine (T4)'), p('Thyroid Stimulating Hormone (TSH)')],
  },
  { id: 'ttt', testName: 'T3 T4 TSH', sampleType: 'Blood' },
  // Not duplicates of the above:
  { id: 'tsh', testName: 'TSH', sampleType: 'Serum', parameters: [p('TSH')] },
  { id: 'free', testName: 'Free Thyroid Profile (FT3, FT4, TSH)', sampleType: 'Serum' },
];

const pairsOf = (rows: CatalogRow[]) => findDuplicatePairs(rows).map((x) => [...x.testIds].sort().join('+')).sort();

describe('duplicate detection by what tests measure', () => {
  it('finds the near-duplicate thyroid tests that name matching missed', () => {
    expect(pairsOf(thyroid)).toEqual(['tft+tp', 'tft+ttt', 'tp+ttt']);
    const tpTtt = findDuplicatePairs(thyroid).find((x) => x.key === 'tp|ttt')!;
    expect(tpTtt.reasons.join()).toMatch(/Both measure T3, T4, TSH/);
    expect(tpTtt.notes.join()).toMatch(/Sample type differs: Serum \/ Blood/);
  });

  it('normalises names: case, punctuation, abbreviations and synonyms', () => {
    expect(duplicateNameKey('TFT')).toBe(duplicateNameKey('Thyroid Function Test'));
    expect(duplicateNameKey('Thyroid profile')).toBe(duplicateNameKey('THYROID-PROFILE (T3, T4, TSH)'));
    expect(duplicateNameKey('Hb')).toBe(duplicateNameKey('Haemoglobin'));
    expect(duplicateNameKey('CBC')).toBe(duplicateNameKey('Complete Blood Count'));
    expect(analyteKey('Triiodothyronine (T3)')).toBe('t3');
    expect(analyteKey('Total T3')).toBe('t3');
    expect(analyteKey('Glucose (Fasting)')).not.toBe(analyteKey('Glucose (PP)'));
    expect(pairsOf([
      { id: 'hb', testName: 'Hb' },
      { id: 'haem', testName: 'Haemoglobin', parameters: [p('Hemoglobin')] },
      { id: 'cbc', testName: 'CBC', parameters: [p('Hemoglobin'), p('WBC'), p('Platelets')] },
    ])).toEqual(['haem+hb']);
  });

  it('does not pair tests that measure different things or use another sample', () => {
    expect(pairsOf([
      { id: 'ip', testName: 'Iron Profile', parameters: [p('Iron'), p('TIBC'), p('Transferrin saturation')] },
      { id: 'fe', testName: 'Serum Iron', parameters: [p('Iron')] },
      { id: 'gf', testName: 'Glucose', sampleType: 'Plasma', parameters: [p('Glucose (Fasting)')] },
      { id: 'gu', testName: 'Glucose', sampleType: 'Urine', parameters: [p('Glucose (Fasting)')] },
      { id: 'off', testName: 'TFT', isActive: false },
      { id: 'tp', testName: 'Thyroid Profile' },
    ])).toEqual([]);
  });

  it('uses synonyms and LOINC codes', () => {
    expect(pairsOf([
      { id: 'a', testName: 'Liver Panel', aliases: ['LFT'] },
      { id: 'b', testName: 'Hepatic profile' },
      { id: 'c', testName: 'Hepatic function', aliases: ['Liver Panel'] },
      { id: 'd', testName: 'Sugar random', loincCode: '2345-7' },
      { id: 'e', testName: 'RBS', loincCode: '2345-7' },
    ])).toEqual(['a+c', 'b+c', 'd+e']);
  });
});

describe('placeholder text', () => {
  it('keeps real one-word values and refuses label echoes on save', () => {
    expect(isPlaceholderText('Normal')).toBe(false);
    expect(isPlaceholderText('Clinical interpretation')).toBe(true);
    expect(() => assertNoPlaceholderText({ specimen: '3 mL EDTA', description: 'Description' })).toThrow(/Description/);
    expect(() => assertNoPlaceholderText({ instructions: 'Fasting 10-12 hours' })).not.toThrow();
  });
});

describe('reference range review flags', () => {
  const lipid: CatalogRow = {
    id: 'lp',
    testName: 'Lipid Profile',
    parameters: [
      p('LDL Cholesterol', { id: 'ldl', unit: 'mg/dL', refLow: 0, refHigh: 100 }),
      p('Total Cholesterol/HDL Ratio', { id: 'ratio', unit: null, refLow: 0, refHigh: 5 }),
      p('HDL Cholesterol', { id: 'hdl', unit: 'mg/dL', refLow: 40, refHigh: 60 }),
      p('SGPT', { id: 'alt', unit: 'U/L', refLow: 0, refHigh: 40 }),
      p('Haemoglobin', { id: 'hb', unit: null, refLow: 13, refHigh: 17 }),
      p('Remarks', { id: 'rem', inputType: 'text', unit: null, refRangeText: 'Negative' }),
    ],
  };

  it('flags a 0 lower limit where that is implausible, and missing units', () => {
    const flags = findRangeFlags([lipid]);
    expect(flags.map((f) => [f.parameterKey, f.problems.length])).toEqual([['ldl', 1], ['ratio', 1], ['hb', 1]]);
    expect(flags[0].problems[0]).toMatch(/Lower limit is 0/);
    expect(flags[1].problems[0]).toMatch(/Lower limit is 0/); // a ratio needs no unit
    expect(flags[2].problems[0]).toMatch(/No unit/);
  });

  it('leaves urine microscopy alone, where 0 is a real lower limit', () => {
    expect(findRangeFlags([{
      id: 'ur', testName: 'Urine Routine & Microscopy', sampleType: 'Urine',
      parameters: [p('Pus Cells (WBC)', { unit: '/HPF', refLow: 0, refHigh: 5 }), p('Red Blood Cells', { unit: '/HPF', refLow: 0, refHigh: 2 })],
    }])).toEqual([]);
  });

  it('never suggests a value', () => {
    const text = JSON.stringify(findRangeFlags([lipid]));
    expect(text).not.toMatch(/\b(70|130|3\.5)\b/);
  });

  it('offers a 0–X cut-off as "≤ X" using the lab\'s own upper limit, nothing new', () => {
    const [ldl, ratio, hb] = findRangeFlags([lipid]);
    expect(ldl.suggestUpperOnly).toEqual({ refHigh: 100, unit: 'mg/dL' });
    expect(ratio.suggestUpperOnly).toEqual({ refHigh: 5, unit: null });
    expect(hb.suggestUpperOnly).toBeNull(); // a missing unit is not a cut-off
  });

  it('flags non-HDL cholesterol "0–130" like LDL', () => {
    const [f] = findRangeFlags([{ id: 'nh', testName: 'Lipid', parameters: [p('Non-HDL Cholesterol', { id: 'nh', unit: 'mg/dL', refLow: 0, refHigh: 130 })] }]);
    expect(f?.suggestUpperOnly).toEqual({ refHigh: 130, unit: 'mg/dL' });
  });
});

describe('platform Lipid Profile template repair (ADMIN-369)', () => {
  it('drops only the 0 lower limit of the cut-offs, keeping ids and every limit', async () => {
    const { upperOnly } = await import('../../../../prisma/scripts/fix-lipid-template-cutoffs');
    const params = [
      { id: 'a', name: 'LDL Cholesterol', refLow: 0, refHigh: 100 },
      { id: 'b', name: 'Total Cholesterol / HDL Ratio', refLow: 0, refHigh: 5 },
      { id: 'c', name: 'HDL Cholesterol', refLow: 40, refHigh: 60 },
      { id: 'd', name: 'Triglycerides', refLow: 50, refHigh: 150 }, // already edited by someone: left alone
    ];
    const { params: out, changed } = upperOnly(params);
    expect(out).toEqual([
      { id: 'a', name: 'LDL Cholesterol', refLow: null, refHigh: 100 },
      { id: 'b', name: 'Total Cholesterol / HDL Ratio', refLow: null, refHigh: 5 },
      params[2],
      params[3],
    ]);
    expect(changed).toEqual(['LDL Cholesterol: 0–100 → ≤ 100', 'Total Cholesterol / HDL Ratio: 0–5 → ≤ 5']);
  });
});

// ─── Services, against a small in-memory table ───

let tests: Any[] = [];
let acks: Any[] = [];

function matches(row: Any, where: Any = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true;
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k]);
    if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
    return (row[k] ?? null) === v;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  const cat = db.labTestCatalog;
  const ack = db.labCatalogReviewAck;
  for (const m of [cat.findMany, cat.findFirst, cat.updateMany, ack.findMany, ack.findFirst, ack.upsert, ack.deleteMany]) m.mockReset();
  cat.findMany.mockImplementation(async ({ where }: Any) => tests.filter((r) => matches(r, where)).map((r) => ({ ...r })));
  cat.findFirst.mockImplementation(async ({ where }: Any) => {
    const r = tests.find((x) => matches(x, where));
    return r ? { ...r } : null;
  });
  cat.updateMany.mockImplementation(async ({ where, data }: Any) => {
    const hit = tests.filter((r) => matches(r, where));
    hit.forEach((r) => Object.assign(r, data));
    return { count: hit.length };
  });
  ack.findMany.mockImplementation(async ({ where }: Any) => acks.filter((a) => matches(a, where)));
  ack.findFirst.mockImplementation(async ({ where }: Any) => acks.find((a) => matches(a, where)) ?? null);
  ack.upsert.mockImplementation(async ({ where, create, update }: Any) => {
    const w = where.tenantId_kind_subjectKey;
    const found = acks.find((a) => a.tenantId === w.tenantId && a.kind === w.kind && a.subjectKey === w.subjectKey);
    if (found) return Object.assign(found, update);
    const row = { id: `ack-${acks.length + 1}`, acknowledgedAt: new Date(), fingerprint: null, ...create };
    acks.push(row);
    return row;
  });
  ack.deleteMany.mockImplementation(async ({ where }: Any) => {
    const before = acks.length;
    acks = acks.filter((a) => !matches(a, where));
    return { count: before - acks.length };
  });
  acks = [];
  tests = [
    {
      id: 'hb', tenantId: T, testName: 'Haemoglobin', price: 700, isActive: true, aliases: [], tags: [],
      specimen: 'specimen collections notes', instructions: 'description patient instructions', description: 'Measures Hb',
      parameters: [{ id: 'p-hb', name: 'Hemoglobin', unit: 'g/dL', refLow: 13, refHigh: 17 }],
    },
    {
      id: 'cbc', tenantId: T, testName: 'Complete Blood Count (CBC)', price: 350, isActive: true, aliases: [], tags: [],
      parameters: [{ id: 'p-hb', name: 'Hemoglobin', unit: 'g/dL' }, { id: 'p-wbc', name: 'WBC', unit: '10^3/uL' }],
    },
    { id: 'tp', tenantId: T, testName: 'Thyroid Profile', isActive: true, aliases: [], tags: [], parameters: [p('T3'), p('T4'), p('TSH')] },
    { id: 'ttt', tenantId: T, testName: 'T3 T4 TSH', isActive: true, aliases: [], tags: [] },
    {
      id: 'lp', tenantId: T, testName: 'Lipid Profile', isActive: true, aliases: [], tags: [],
      parameters: [{ id: 'ldl', name: 'LDL', unit: 'mg/dL', refLow: 0, refHigh: 100 }],
    },
  ];
});

const kinds = async () => (await getCatalogQualityFlags(T)).map((i) => i.kind).sort();

describe('clearing placeholder text', () => {
  it('blanks only the placeholder fields, conditionally, and audits it', async () => {
    const out = await clearPlaceholderText(T, 'admin-1', ['admin'], ['hb', 'cbc']);
    expect(out.cleared).toEqual([{ testId: 'hb', testName: 'Haemoglobin', fields: ['instructions', 'specimen'] }]);
    expect(tests[0]).toMatchObject({ specimen: null, instructions: null, description: 'Measures Hb' });
    expect(db.labTestCatalog.updateMany.mock.calls[0][0].where).toMatchObject({
      id: 'hb', specimen: 'specimen collections notes', instructions: 'description patient instructions',
    });
    const audit = db.auditLog.create.mock.calls.at(-1)[0].data;
    expect(audit.description).toMatch(/Placeholder text cleared: Haemoglobin/);
    expect(audit.oldValues).toEqual({ instructions: 'description patient instructions', specimen: 'specimen collections notes' });
    expect(await kinds()).not.toContain('placeholder_text');
  });

  it('is refused for a role that cannot edit the catalogue', async () => {
    await expect(clearPlaceholderText(T, 'u', ['doctor'], ['hb'])).rejects.toMatchObject({ statusCode: 403 });
    expect(tests[0].specimen).toBe('specimen collections notes');
  });
});

describe('answering review flags', () => {
  it('a pair marked as different tests stops being flagged', async () => {
    expect((await getDuplicatePairs(T)).map((d) => d.key)).toEqual(['tp|ttt']);
    expect(await kinds()).toContain('possible_duplicate');
    await expect(markDistinct(T, 'admin-1', ['admin'], { testIds: ['ttt', 'tp'], reason: 'no' })).rejects.toMatchObject({ statusCode: 400 });
    await markDistinct(T, 'admin-1', ['admin'], { testIds: ['ttt', 'tp'], reason: 'Different analyser and report format' });
    expect(acks[0]).toMatchObject({ kind: 'duplicate_distinct', subjectKey: 'tp|ttt' });
    expect((await getDuplicatePairs(T))[0].distinct).toMatchObject({ reason: 'Different analyser and report format' });
    expect(await kinds()).not.toContain('possible_duplicate');
  });

  it('a price kept with a reason stops nagging, without changing the price', async () => {
    expect(await kinds()).toContain('price_above_panel');
    await expect(acknowledgePrice(T, 'admin-1', ['admin'], { testId: 'cbc', panelId: 'hb', reason: 'Agreed rate' }))
      .rejects.toMatchObject({ code: 'NOT_FLAGGED' });
    await acknowledgePrice(T, 'admin-1', ['admin'], { testId: 'hb', panelId: 'cbc', reason: 'Outsourced assay' });
    expect(tests[0]).toMatchObject({ price: 700, priceOverridePrice: 700, priceOverrideReason: 'Outsourced assay' });
    expect(await kinds()).not.toContain('price_above_panel');
    tests[0].price = 750; // moved by another route: the answer lapses
    expect(await kinds()).toContain('price_above_panel');
  });

  it('a range kept with a reason counts only while the range is unchanged', async () => {
    expect((await getRangeReview(T)).map((r) => r.key)).toEqual(['lp|ldl']);
    await acknowledgeRange(T, 'path', ['lab_supervisor'], { testId: 'lp', parameterKey: 'ldl', reason: 'Lab prints a cut-off' });
    expect((await getRangeReview(T))[0].acknowledged).toMatchObject({ reason: 'Lab prints a cut-off' });
    expect(await kinds()).not.toContain('range_review');
    tests[4].parameters[0].refHigh = 130;
    expect((await getRangeReview(T))[0].acknowledged).toBeNull();
    expect(tests[4].parameters[0].refLow).toBe(0); // never changed by the review
  });

  it('shows a range change already waiting for the pathologist instead of offering it again', async () => {
    vi.mocked(prisma.labRangeProposal.findMany).mockResolvedValueOnce([{ testId: 'lp', parameterKey: 'ldl' }] as never);
    const [row] = await getRangeReview(T);
    expect(row).toMatchObject({ key: 'lp|ldl', awaitingApproval: true, suggestUpperOnly: { refHigh: 100 } });
    expect((await getRangeReview(T))[0].awaitingApproval).toBe(false);
  });

  it('technicians cannot answer flags', async () => {
    await expect(acknowledgeRange(T, 't', ['lab_technician'], { testId: 'lp', parameterKey: 'ldl', reason: 'whatever' }))
      .rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('saving tests', () => {
  it('refuses placeholder text on create and on edit', async () => {
    await expect(createTest(T, ['admin'], { testName: 'Ferritin', specimen: 'Specimen / collection notes', isActive: true } as any))
      .rejects.toMatchObject({ statusCode: 400, code: 'PLACEHOLDER_TEXT' });
    await expect(updateTest(T, ['admin'], 'hb', { instructions: 'description patient instructions' } as any))
      .rejects.toMatchObject({ code: 'PLACEHOLDER_TEXT' });
  });

  it('an emptied text box clears the field', async () => {
    tests[0].rangeVersion = 0;
    db.labTestCatalog.findFirstOrThrow.mockResolvedValueOnce({ ...tests[0] });
    await updateTest(T, ['admin'], 'hb', { specimen: '', instructions: '  ' } as any);
    const data = db.labTestCatalog.updateMany.mock.calls.at(-1)[0].data;
    expect(data).toMatchObject({ specimen: null, instructions: null });
    expect(data.description).toBeUndefined();
  });

  it('lists every test, not only LOINC-linked ones, unless asked', async () => {
    db.labTestCatalog.count.mockResolvedValue(0);
    await getTests(T, {} as any);
    expect(db.labTestCatalog.findMany.mock.calls.at(-1)[0].where.loincMasterId).toBeUndefined();
    await getTests(T, { loincOnly: true } as any);
    expect(db.labTestCatalog.findMany.mock.calls.at(-1)[0].where.loincMasterId).toEqual({ not: null });
  });
});
