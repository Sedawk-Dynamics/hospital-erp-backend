import { describe, it, expect } from 'vitest';
import { HSN_RATES, WITHDRAWN_HEADING_DEFAULTS } from '../../../src/seeds/hsn-gst-rates';
import { CLIENT_HSN_MASTER } from '../../../src/seeds/hsn-gst-client-master';

// The HSN -> GST master seeded on every boot: the hospital's HSN GST Master
// (gap #262) plus the few codes it neither lists nor contradicts.

const code = (s: string) => s.replace(/\D/g, '');
const rateOf = (hsn: string) => HSN_RATES.find((r) => code(r.hsn) === hsn)?.gst;

describe('HSN GST master seed', () => {
  it('carries every code in the hospital workbook, once each', () => {
    expect(CLIENT_HSN_MASTER).toHaveLength(202);
    const codes = HSN_RATES.map((r) => code(r.hsn));
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of codes) expect([4, 6, 8]).toContain(c.length);
  });

  it('has no retired or out-of-scope rate: never 12%, 28% or 40% (rules A1, A2, A4)', () => {
    for (const r of HSN_RATES) expect([0, 5, 18]).toContain(r.gst);
  });

  it('keeps every 3004 code at 5% (rule A3); 0% for medicines is by name, not by code', () => {
    const medicines = HSN_RATES.filter((r) => code(r.hsn).startsWith('3004'));
    expect(medicines.length).toBeGreaterThan(10);
    for (const r of medicines) expect(r.gst).toBe(5);
  });

  it('marks every 0% row exempt, as Notification 10/2025-CT(R) makes them', () => {
    const zeros = HSN_RATES.filter((r) => r.gst === 0);
    expect(zeros.length).toBeGreaterThan(0);
    for (const r of zeros) expect(r.treatment).toBe('exempt');
  });

  it('takes the workbook rate where the old table disagreed', () => {
    expect(rateOf('21069099')).toBe(5); // was 18%
    expect(rateOf('30064000')).toBe(18); // dental cements
    expect(rateOf('30065000')).toBe(18); // first-aid kits
    expect(rateOf('30066010')).toBe(0); // contraceptives
    expect(rateOf('90214090')).toBe(0); // complete hearing aids
    expect(rateOf('3004')).toBe(5);
  });

  it('switches off the heading defaults the workbook contradicts, and never seeds them', () => {
    expect([...WITHDRAWN_HEADING_DEFAULTS]).toEqual(['2106', '3006', '4015']);
    const codes = new Set(HSN_RATES.map((r) => code(r.hsn)));
    for (const c of WITHDRAWN_HEADING_DEFAULTS) expect(codes.has(c)).toBe(false);
  });

  it('keeps the codes the workbook neither lists nor contradicts', () => {
    expect(rateOf('3002')).toBe(5);
    expect(rateOf('9021')).toBe(5);
    expect(rateOf('9022')).toBe(5);
    expect(rateOf('30049010')).toBe(5);
    expect(rateOf('24039990')).toBe(18);
  });
});
