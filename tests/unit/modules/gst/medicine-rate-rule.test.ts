import { describe, it, expect } from 'vitest';
import {
  assertMedicineRateAllowed,
  MEDICINE_RATE_CODE,
  medicineRateRuleReason,
} from '../../../../src/modules/gst/medicine-rate-rule';
import { AppError } from '../../../../src/shared/appError';

// #262, the hospital's HSN GST Master rule A3: a 3004 medicine is 5%, or 0%
// only when it is named in Annexure I to Notification 10/2025-CT(R).

const med = (over: Record<string, unknown> = {}) => ({ hsnCode: '30049099', drugName: 'Paracetamol 500mg', ...over });

describe('rule A3: what a 3004 medicine may carry', () => {
  it('allows 5%, in any way the code is written', () => {
    for (const hsnCode of ['3004', '300490', '30049099', '3004.90.99', '3004 90 99']) {
      expect(medicineRateRuleReason(med({ hsnCode, taxPercent: 5 }))).toBeNull();
    }
  });

  it('refuses 18%, and the retired 12% too, naming the medicine and the rule', () => {
    for (const taxPercent of [18, 12, 40, 28, '18']) {
      const reason = medicineRateRuleReason(med({ taxPercent }));
      expect(reason).toContain('"Paracetamol 500mg" is under HSN 30049099');
      expect(reason).toContain(`${Number(taxPercent)}% is not allowed`);
    }
  });

  it('allows 0% only for a drug named in Annexure I, found by name, generic or salt', () => {
    for (const gstTreatment of ['exempt', 'nil_rated']) {
      expect(medicineRateRuleReason(med({ gstTreatment, taxPercent: 0 }))).toMatch(/only for the medicines named in Annexure I/);
      expect(medicineRateRuleReason(med({ gstTreatment, drugName: 'Darzalex 400mg Injection', genericName: 'Daratumumab' }))).toBeNull();
      expect(medicineRateRuleReason(med({ gstTreatment, drugName: 'Hemlibra 60mg', composition: 'Emicizumab (60mg)' }))).toBeNull();
      expect(medicineRateRuleReason(med({ gstTreatment, drugName: 'Asciminib 40mg Tablet' }))).toBeNull();
    }
  });

  it('points a contraceptive at 30066010 instead of 0% under 3004', () => {
    expect(medicineRateRuleReason(med({ drugName: 'Ovral L', gstTreatment: 'exempt' }))).toContain('30066010');
  });

  it('leaves a medicine with no rate of its own to the HSN master', () => {
    expect(medicineRateRuleReason(med({ taxPercent: 0 }))).toBeNull();
    expect(medicineRateRuleReason(med({ taxPercent: null }))).toBeNull();
    expect(medicineRateRuleReason(med({ taxPercent: 0, gstTreatment: 'taxable' }))).toBeNull();
  });

  it('does not judge anything outside heading 3004', () => {
    for (const hsnCode of ['2106', '21069099', '3006', '30064000', '3003', '33051090', null, '', '300']) {
      expect(medicineRateRuleReason(med({ hsnCode, taxPercent: 18 }))).toBeNull();
    }
  });

  it('refuses with a 400 and its own code', () => {
    try {
      assertMedicineRateAllowed(med({ taxPercent: 18 }));
      throw new Error('should have failed');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect([(err as AppError).statusCode, (err as AppError).code]).toEqual([400, MEDICINE_RATE_CODE]);
    }
    expect(() => assertMedicineRateAllowed(med({ taxPercent: 5 }))).not.toThrow();
  });
});
