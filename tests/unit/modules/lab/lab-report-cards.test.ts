import { describe, it, expect } from 'vitest';
import {
  buildRevenueReport,
  buildTatReport,
  buildVolumeReport,
  resolveRange,
} from '../../../../src/modules/lab/lab-report-cards.service';
import { csvCell, toCsv } from '../../../../src/modules/lab/lab-csv';

// Item 054 / 315: the three Lab Reports cards that used to say "Coming soon".

const test = (id: string, name: string, tat: number | null = null) => ({ id, testName: name, testCode: null, sampleType: null, turnaroundHours: tat });
const h = (iso: string) => new Date(iso);

describe('resolveRange', () => {
  const now = h('2026-12-21T10:00:00+05:30');

  it('defaults to this month so far (IST)', () => {
    const r = resolveRange({}, now);
    expect(r.fromDate).toBe('2026-12-01');
    expect(r.toDate).toBe('2026-12-21');
    expect(r.start.toISOString()).toBe('2026-11-30T18:30:00.000Z');
  });

  it('rejects a reversed range instead of quietly swapping it', () => {
    expect(() => resolveRange({ fromDate: '2026-12-10', toDate: '2026-12-01' }, now)).toThrow(/after the "to" date/);
  });

  it('rejects a range longer than a year', () => {
    expect(() => resolveRange({ fromDate: '2024-01-01', toDate: '2026-12-01' }, now)).toThrow(/366 days or less/);
  });

  it('rejects a malformed date', () => {
    expect(() => resolveRange({ fromDate: '21/12/2026' }, now)).toThrow(/YYYY-MM-DD/);
  });
});

describe('buildVolumeReport', () => {
  it('counts tests per test type, splitting in-house from outsourced and done from pending', () => {
    const cbc = test('t1', 'CBC');
    const lft = test('t2', 'LFT');
    const r = buildVolumeReport([
      { status: 'completed', test: cbc, labOrder: { isThirdParty: false } },
      { status: 'pending', test: cbc, labOrder: { isThirdParty: true } },
      { status: 'cancelled', test: cbc, labOrder: { isThirdParty: false } },
      { status: 'completed', test: lft, labOrder: { isThirdParty: false } },
    ]);
    expect(r.rows[0]).toMatchObject({ testName: 'CBC', total: 2, completed: 1, pending: 1, inHouse: 1, outsourced: 1 });
    expect(r.rows[1]).toMatchObject({ testName: 'LFT', total: 1 });
    expect(r.totals).toEqual({ total: 3, completed: 2, pending: 1, inHouse: 2, outsourced: 1 });
    expect(r.distinctTests).toBe(2);
  });

  it('returns an empty report, not an error, when nothing was ordered', () => {
    expect(buildVolumeReport([])).toEqual({ rows: [], totals: { total: 0, completed: 0, pending: 0, inHouse: 0, outsourced: 0 }, distinctTests: 0 });
  });
});

describe('buildTatReport', () => {
  it('measures from sample collection to publication and flags tests over their target', () => {
    const r = buildTatReport([
      {
        createdAt: h('2026-12-01T08:00:00Z'),
        labSamples: [{ collectedAt: h('2026-12-01T10:00:00Z') }, { collectedAt: h('2026-12-01T09:00:00Z') }],
        labReport: { publishedAt: h('2026-12-01T15:00:00Z') },
        labOrderItems: [{ status: 'completed', test: test('t1', 'CBC', 4) }],
      },
    ]);
    // Earliest collection 09:00 → published 15:00 = 6 h, over the 4 h target.
    expect(r.rows[0]).toMatchObject({ testName: 'CBC', count: 1, avgHours: 6, targetHours: 4, breaches: 1, breachRate: 100 });
    expect(r.summary).toMatchObject({ ordersMeasured: 1, avgHours: 6, breaches: 1 });
  });

  it('falls back to the order time when no collection was recorded, and skips unpublished orders', () => {
    const r = buildTatReport([
      {
        createdAt: h('2026-12-01T08:00:00Z'),
        labSamples: [],
        labReport: { publishedAt: h('2026-12-01T10:30:00Z') },
        labOrderItems: [{ status: 'completed', test: test('t1', 'CBC', 4) }],
      },
      {
        createdAt: h('2026-12-01T08:00:00Z'),
        labSamples: [],
        labReport: null,
        labOrderItems: [{ status: 'pending', test: test('t1', 'CBC', 4) }],
      },
    ]);
    expect(r.rows[0]).toMatchObject({ count: 1, avgHours: 2.5, breaches: 0 });
    expect(r.summary.ordersMeasured).toBe(1);
  });
});

describe('buildRevenueReport', () => {
  it('spreads a partly paid bill over its lines and subtracts partner cost for outsourced tests', () => {
    const r = buildRevenueReport(
      [
        // Bill of ₹1,000 with ₹500 paid: the ₹400 CBC line counts ₹200 collected.
        { totalAmount: 400, referenceId: 'i1', bill: { totalAmount: 1000, amountPaid: 500 } },
        { totalAmount: 600, referenceId: 'i2', bill: { totalAmount: 600, amountPaid: 600 } },
      ],
      [
        { id: 'i1', partnerCost: null, test: { id: 't1', testName: 'CBC' }, labOrder: { isThirdParty: false } },
        { id: 'i2', partnerCost: 350, test: { id: 't2', testName: 'Vitamin D' }, labOrder: { isThirdParty: true } },
      ],
    );
    const vit = r.rows.find((x) => x.testName === 'Vitamin D')!;
    const cbc = r.rows.find((x) => x.testName === 'CBC')!;
    expect(cbc).toMatchObject({ billed: 400, collected: 200, outstanding: 200, partnerCost: 0, net: 400 });
    expect(vit).toMatchObject({ billed: 600, collected: 600, outstanding: 0, outsourced: 1, partnerCost: 350, net: 250 });
    expect(r.totals).toEqual({ tests: 2, billed: 1000, collected: 800, outstanding: 200, partnerCost: 350, net: 650 });
  });

  it('never counts more than the line as collected, even on an overpaid bill', () => {
    const r = buildRevenueReport(
      [{ totalAmount: 300, referenceId: 'i1', bill: { totalAmount: 300, amountPaid: 500 } }],
      [{ id: 'i1', partnerCost: null, test: { id: 't1', testName: 'CBC' }, labOrder: { isThirdParty: false } }],
    );
    expect(r.rows[0]).toMatchObject({ collected: 300, outstanding: 0 });
  });
});

describe('CSV export', () => {
  it('neutralises spreadsheet formulas in text but keeps negative numbers as numbers', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell(-120.5)).toBe('-120.5');
    expect(csvCell('Rao, Asha')).toBe('"Rao, Asha"');
  });

  it('writes a BOM and CRLF rows so Excel opens it cleanly', () => {
    expect(toCsv(['A', 'B'], [[1, 'x']])).toBe('\ufeffA,B\r\n1,x\r\n');
  });
});
