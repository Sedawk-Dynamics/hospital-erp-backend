import { describe, it, expect } from 'vitest';
import { findCatalogIssues, isPlaceholderText, normaliseTestName } from '../../../../src/modules/lab/lab-catalog-quality';
import { allPriceConflicts } from '../../../../src/modules/lab/lab-price-guard';
import { isPlatformTestRecord } from '../../../../src/modules/lab/lab-units.service';

describe('lab catalogue review flags (gap 369)', () => {
  it('detects the placeholder text QA found, not real content', () => {
    expect(isPlaceholderText('specimen collections notes')).toBe(true);
    expect(isPlaceholderText('description patient instructions')).toBe(true);
    expect(isPlaceholderText('3 mL EDTA whole blood (purple top)')).toBe(false);
    expect(isPlaceholderText('Fasting 10-12 hours')).toBe(false);
    expect(isPlaceholderText(null)).toBe(false);
  });

  it('flags near-duplicate names and an analyte priced above its panel', () => {
    const issues = findCatalogIssues([
      { id: 'a', testName: 'Thyroid Profile (T3, T4, TSH)', price: 500 },
      { id: 'b', testName: 'Thyroid profile', price: 450 },
      { id: 'c', testName: 'Free Thyroid Profile (FT3, FT4, TSH)', price: 600 },
      { id: 'h', testName: 'Haemoglobin', price: 700, specimen: 'specimen collections notes' },
      { id: 'cbc', testName: 'Complete Blood Count (CBC)', price: 350, parameters: [{ name: 'Hemoglobin' }, { name: 'WBC' }] },
    ]);
    expect(issues.map((i) => i.kind)).toContain('placeholder_text');
    const dups = issues.filter((i) => i.kind === 'possible_duplicate');
    expect(dups.map((d) => [...d.testIds].sort())).toEqual([['a', 'b']]);
    // ADMIN-369: price checks moved to lab-price-guard (acknowledgeable there).
    const price = allPriceConflicts([
      { id: 'h', testName: 'Haemoglobin', price: 700 },
      { id: 'cbc', testName: 'Complete Blood Count (CBC)', price: 350, parameters: [{ name: 'Hemoglobin' }, { name: 'WBC' }] },
    ]);
    expect([price[0].testId, price[0].panelId]).toEqual(['h', 'cbc']);
    expect(normaliseTestName('Haemoglobin')).toBe('hemoglobin');
  });
});

describe('platform test unit groups (gap 314)', () => {
  it("hides QA/staging global groups but never a hospital's own rows", () => {
    expect(isPlatformTestRecord({ tenantId: null, code: 'qa_units', name: 'QA Units — QA STAGING ONLY - edited group' })).toBe(true);
    expect(isPlatformTestRecord({ tenantId: null, code: 'concentration', name: 'Concentration' })).toBe(false);
    expect(isPlatformTestRecord({ tenantId: 't1', code: 'qa_units', name: 'QA Units' })).toBe(false);
  });
});
