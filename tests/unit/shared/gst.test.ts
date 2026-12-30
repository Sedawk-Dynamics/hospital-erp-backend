import { describe, it, expect } from 'vitest';
import {
  r2,
  roundOffTotal,
  roundOffPharmacyTotal,
  splitTax,
  computeLineTax,
  equaliseHalves,
  scaleInclusiveTax,
  resolveDocumentType,
  checkGstin,
  isInterState,
  stateNameForCode,
  normalizeHsnSac,
  hsnForReturn,
  treatmentAllowsTax,
  isGstTreatment,
} from '../../../src/shared/gst';

describe('rounding', () => {
  it('rounds to paise', () => {
    expect(r2(95.238095)).toBe(95.24);
    expect(r2(0.005)).toBe(0.01);
    expect(r2(2.675)).toBe(2.68); // the classic float case that rounds down naively
  });

  it('survives a non-number', () => {
    expect(r2(NaN)).toBe(0);
    expect(r2(Infinity)).toBe(0);
  });

  it('a pharmacy bill with loose tablets rounds down, so it never goes above the MRP (#345)', () => {
    expect(roundOffPharmacyTotal(100.05, true)).toEqual({ rounded: 100, roundOff: -0.05 });
    expect(roundOffPharmacyTotal(63.7, true)).toEqual({ rounded: 63, roundOff: -0.7 });
    expect(roundOffPharmacyTotal(63, true)).toEqual({ rounded: 63, roundOff: 0 });
    // Whole strips only: the nearest rupee, as before.
    expect(roundOffPharmacyTotal(63.7, false)).toEqual({ rounded: 64, roundOff: 0.3 });
    // A sale under a rupee is not rounded to nothing.
    expect(roundOffPharmacyTotal(0.67, true)).toEqual({ rounded: 0.67, roundOff: 0 });
  });

  it('rounds the grand total to the rupee and keeps the difference visible', () => {
    expect(roundOffTotal(1200.4)).toEqual({ rounded: 1200, roundOff: -0.4 });
    expect(roundOffTotal(1200.6)).toEqual({ rounded: 1201, roundOff: 0.4 });
    expect(roundOffTotal(1200)).toEqual({ rounded: 1200, roundOff: 0 });
  });
});

describe('splitTax', () => {
  it('halves an intra-state tax into CGST and SGST', () => {
    expect(splitTax(900, false)).toEqual({ cgst: 450, sgst: 450, igst: 0 });
  });

  it('puts the whole of an inter-state tax into IGST', () => {
    expect(splitTax(900, true)).toEqual({ cgst: 0, sgst: 0, igst: 900 });
  });

  // The halves are reported separately, so they must add back to the tax
  // exactly — a stray paisa is a return that does not balance.
  it('gives an odd paisa to CGST and still sums to the tax', () => {
    const s = splitTax(11.43, false);
    expect(s.cgst).toBe(5.72);
    expect(s.sgst).toBe(5.71);
    expect(r2(s.cgst + s.sgst)).toBe(11.43);
  });

  it('splits nothing when there is no tax', () => {
    expect(splitTax(0, false)).toEqual({ cgst: 0, sgst: 0, igst: 0 });
    expect(splitTax(0, true)).toEqual({ cgst: 0, sgst: 0, igst: 0 });
  });
});

describe('computeLineTax — tax added on top (services, rooms)', () => {
  it('adds the rate to the price', () => {
    const l = computeLineTax({
      unitPrice: 6000,
      quantity: 3,
      ratePercent: 5,
      treatment: 'taxable',
      taxInclusive: false,
    });
    expect(l.taxableValue).toBe(18000);
    expect(l.taxAmount).toBe(900);
    expect(l.totalAmount).toBe(18900);
    expect(l.cgst).toBe(450);
    expect(l.sgst).toBe(450);
  });

  it('charges tax on the value after discount', () => {
    const l = computeLineTax({
      unitPrice: 1000,
      quantity: 1,
      discountAmount: 200,
      ratePercent: 18,
      treatment: 'taxable',
      taxInclusive: false,
    });
    expect(l.taxableValue).toBe(800);
    expect(l.taxAmount).toBe(144);
    expect(l.totalAmount).toBe(944);
  });
});

describe('computeLineTax — tax already inside the price (MRP)', () => {
  // A ₹100 strip must stay ₹100 on the bill. Adding the rate on top of an MRP
  // is what made the same medicine cost more on an IP bill than at the counter.
  it('digs the tax out of the price and leaves the total untouched', () => {
    const l = computeLineTax({
      unitPrice: 20,
      quantity: 2,
      ratePercent: 5,
      treatment: 'taxable',
      taxInclusive: true,
    });
    expect(l.totalAmount).toBe(40);
    expect(l.taxableValue).toBe(38.1);
    expect(l.taxAmount).toBe(1.9);
    expect(r2(l.taxableValue + l.taxAmount)).toBe(40);
  });

  it('handles the 18% supplement case', () => {
    const l = computeLineTax({
      unitPrice: 850,
      quantity: 1,
      ratePercent: 18,
      treatment: 'taxable',
      taxInclusive: true,
    });
    expect(l.totalAmount).toBe(850);
    expect(l.taxableValue).toBe(720.34);
    expect(l.taxAmount).toBe(129.66);
    expect(r2(l.taxableValue + l.taxAmount)).toBe(850);
  });

  it('discounts the MRP before digging the tax out', () => {
    const l = computeLineTax({
      unitPrice: 210,
      quantity: 1,
      discountAmount: 10,
      ratePercent: 5,
      treatment: 'taxable',
      taxInclusive: true,
    });
    expect(l.totalAmount).toBe(200);
    expect(l.taxableValue).toBe(190.48);
    expect(l.taxAmount).toBe(9.52); // 200 − 190.48
    expect(r2(l.taxableValue + l.taxAmount)).toBe(200);
    // The halves the invoice will print.
    expect(l.cgst).toBe(4.76);
    expect(l.sgst).toBe(4.76);
  });
});

describe('computeLineTax — the zeroes', () => {
  it.each(['exempt', 'nil_rated', 'non_gst', 'zero_rated'] as const)(
    'charges nothing on a %s line even when a rate is passed',
    (treatment) => {
      const l = computeLineTax({
        unitPrice: 500,
        quantity: 1,
        ratePercent: 18,
        treatment,
        taxInclusive: false,
      });
      expect(l.ratePercent).toBe(0);
      expect(l.taxAmount).toBe(0);
      expect(l.totalAmount).toBe(500);
      expect(l.taxableValue).toBe(500);
    },
  );

  it('treats a taxable line at nil rate as taxable-but-zero', () => {
    const l = computeLineTax({
      unitPrice: 22,
      quantity: 5,
      ratePercent: 0,
      treatment: 'taxable',
      taxInclusive: true,
    });
    expect(l.taxAmount).toBe(0);
    expect(l.taxableValue).toBe(110);
    expect(l.totalAmount).toBe(110);
  });
});

describe('computeLineTax — guards', () => {
  it('never lets a discount take a line below zero', () => {
    const l = computeLineTax({
      unitPrice: 100,
      quantity: 1,
      discountAmount: 500,
      ratePercent: 5,
      treatment: 'taxable',
      taxInclusive: false,
    });
    expect(l.discountAmount).toBe(100);
    expect(l.taxableValue).toBe(0);
    expect(l.totalAmount).toBe(0);
  });

  it('ignores a negative discount', () => {
    const l = computeLineTax({
      unitPrice: 100,
      quantity: 1,
      discountAmount: -50,
      ratePercent: 0,
      treatment: 'taxable',
      taxInclusive: false,
    });
    expect(l.discountAmount).toBe(0);
    expect(l.totalAmount).toBe(100);
  });

  it('ignores a negative rate', () => {
    const l = computeLineTax({
      unitPrice: 100,
      quantity: 1,
      ratePercent: -5,
      treatment: 'taxable',
      taxInclusive: false,
    });
    expect(l.taxAmount).toBe(0);
  });

  it('routes the whole tax to IGST when the supply crosses a state line', () => {
    const l = computeLineTax({
      unitPrice: 1000,
      quantity: 1,
      ratePercent: 18,
      treatment: 'taxable',
      taxInclusive: false,
      interState: true,
    });
    expect(l.igst).toBe(180);
    expect(l.cgst).toBe(0);
    expect(l.sgst).toBe(0);
  });
});

describe('scaleInclusiveTax', () => {
  it('brings the embedded tax down with a bill-level discount', () => {
    expect(scaleInclusiveTax(141.08, 0.9)).toBe(126.97);
  });

  it('never scales tax upward', () => {
    expect(scaleInclusiveTax(100, 1.5)).toBe(100);
  });

  it('treats nonsense as no tax', () => {
    expect(scaleInclusiveTax(100, -1)).toBe(0);
    expect(scaleInclusiveTax(100, NaN)).toBe(0);
  });
});

describe('resolveDocumentType', () => {
  it('calls an all-exempt bill a Bill of Supply', () => {
    expect(resolveDocumentType({ hasTaxable: false, hasExempt: true })).toEqual({
      documentType: 'bill_of_supply',
      requiresSeparateBillOfSupply: false,
    });
  });

  it('calls an empty bill a Bill of Supply rather than a tax invoice', () => {
    expect(resolveDocumentType({ hasTaxable: false, hasExempt: false }).documentType).toBe(
      'bill_of_supply',
    );
  });

  it('calls an all-taxable bill a Tax Invoice', () => {
    expect(resolveDocumentType({ hasTaxable: true, hasExempt: false }).documentType).toBe(
      'tax_invoice',
    );
  });

  // The ordinary hospital bill: a taxable room and an exempt surgery together,
  // for a patient who has no GSTIN.
  it('calls a mixed bill for an unregistered patient an Invoice-cum-Bill of Supply', () => {
    expect(resolveDocumentType({ hasTaxable: true, hasExempt: true })).toEqual({
      documentType: 'invoice_cum_bill_of_supply',
      requiresSeparateBillOfSupply: false,
    });
  });

  // Rule 46A only permits the combined document for an unregistered recipient.
  it('tells the caller a registered recipient is owed two documents', () => {
    expect(
      resolveDocumentType({ hasTaxable: true, hasExempt: true, recipientIsRegistered: true }),
    ).toEqual({ documentType: 'tax_invoice', requiresSeparateBillOfSupply: true });
  });
});

describe('checkGstin', () => {
  it('accepts a well-formed GSTIN and reads its state', () => {
    const c = checkGstin('27AAPFU0939F1ZV');
    expect(c.valid).toBe(true);
    expect(c.stateCode).toBe('27');
    expect(c.stateName).toBe('Maharashtra');
    expect(c.normalized).toBe('27AAPFU0939F1ZV');
  });

  it('normalises case and stray spaces', () => {
    expect(checkGstin('  27aapfu0939f1zv ').valid).toBe(true);
  });

  // A GSTIN one character wrong passes a regex, looks right on a purchase
  // invoice, and then silently fails to match anything in GSTR-2B.
  it('rejects a GSTIN whose check digit is wrong', () => {
    const c = checkGstin('27AAPFU0939F1ZA');
    expect(c.valid).toBe(false);
    expect(c.reason).toBe('Check digit does not match');
  });

  it('rejects an unknown state code', () => {
    expect(checkGstin('55AAPFU0939F1ZV').reason).toContain('not a GST state code');
  });

  it('rejects the wrong length', () => {
    expect(checkGstin('27AAPFU0939F1Z').reason).toContain('15 characters');
  });

  it('rejects a shape that is not a GSTIN', () => {
    expect(checkGstin('ABCDEFGHIJKLMNO').reason).toBe('Does not match the GSTIN format');
  });

  it('reports a missing GSTIN rather than throwing', () => {
    expect(checkGstin(null).reason).toBe('No GSTIN provided');
    expect(checkGstin('   ').reason).toBe('No GSTIN provided');
  });
});

describe('isInterState', () => {
  it('is inter-state when the codes differ', () => {
    expect(isInterState('27', '29')).toBe(true);
  });

  it('is intra-state when they match, however they were padded', () => {
    expect(isInterState('27', '27')).toBe(false);
    expect(isInterState('7', '07')).toBe(false);
  });

  // Charging IGST to a walk-in who cannot claim it takes money from them;
  // CGST+SGST in the wrong place is a correctable misclassification.
  it('assumes intra-state when either side is unknown', () => {
    expect(isInterState(null, '29')).toBe(false);
    expect(isInterState('27', undefined)).toBe(false);
  });
});

describe('state codes and HSN helpers', () => {
  it('names a state from its code', () => {
    expect(stateNameForCode('29')).toBe('Karnataka');
    expect(stateNameForCode('9')).toBe('Uttar Pradesh');
    expect(stateNameForCode('88')).toBeNull();
    expect(stateNameForCode(null)).toBeNull();
  });

  it('strips punctuation out of an HSN code', () => {
    expect(normalizeHsnSac('3004.90.99')).toBe('30049099');
    expect(normalizeHsnSac('3004 9099')).toBe('30049099');
    expect(normalizeHsnSac('abc')).toBeNull();
    expect(normalizeHsnSac(null)).toBeNull();
  });

  it('truncates a code to the width the return asks for', () => {
    expect(hsnForReturn('30049099', true)).toBe('300490');
    expect(hsnForReturn('30049099', false)).toBe('3004');
    expect(hsnForReturn('3004', true)).toBe('3004');
    expect(hsnForReturn(null, true)).toBeNull();
  });
});

describe('treatments', () => {
  it('lets only a taxable line carry a rate', () => {
    expect(treatmentAllowsTax('taxable')).toBe(true);
    expect(treatmentAllowsTax('exempt')).toBe(false);
    expect(treatmentAllowsTax('nil_rated')).toBe(false);
  });

  it('recognises its own treatment strings and nothing else', () => {
    expect(isGstTreatment('exempt')).toBe(true);
    expect(isGstTreatment('EXEMPT')).toBe(false);
    expect(isGstTreatment(0)).toBe(false);
  });
});

// Gap item 312: CGST and SGST are each half the rate on the same value — one
// figure, used for both heads — so they can never drift apart over a year.
describe('computeLineTax — equal CGST and SGST (gap item 312)', () => {
  it('gives both heads the same half on a line whose tax has an odd paisa', () => {
    const l = computeLineTax({
      unitPrice: 228.6, quantity: 1, ratePercent: 5, treatment: 'taxable', taxInclusive: false,
    });
    expect(l.cgst).toBe(l.sgst);
    expect(r2(l.cgst + l.sgst)).toBe(l.taxAmount);
    expect(r2(l.taxableValue + l.taxAmount)).toBe(l.totalAmount);
  });

  it('keeps an MRP line at its price while splitting the tax evenly', () => {
    for (const price of [40.01, 99.99, 123.45, 17.3]) {
      const l = computeLineTax({ unitPrice: price, quantity: 1, ratePercent: 12, treatment: 'taxable', taxInclusive: true });
      expect(l.cgst).toBe(l.sgst);
      expect(l.totalAmount).toBe(price);
      expect(r2(l.taxableValue + l.taxAmount)).toBe(price);
    }
  });

  it('leaves an inter-State line wholly IGST', () => {
    const l = computeLineTax({
      unitPrice: 228.6, quantity: 1, ratePercent: 5, treatment: 'taxable', taxInclusive: false, interState: true,
    });
    expect(l).toMatchObject({ cgst: 0, sgst: 0, igst: l.taxAmount });
  });
});

// Gap item 312 (retest): a draft line saved before the rule above.
describe('equaliseHalves', () => {
  const odd = { cgst: 0.03, sgst: 0.02, igst: 0, ratePercent: 5, taxableValue: 1.1, totalAmount: 1.15, taxInclusive: true };

  it('gives the same money a fresh line gets, for every old odd-paisa price', () => {
    let seen = 0;
    for (const ratePercent of [5, 18]) {
      for (const taxInclusive of [true, false]) {
        for (let paise = 1; paise <= 4000; paise += 1) {
          const unitPrice = paise / 100;
          const taxable = taxInclusive ? r2(unitPrice / (1 + ratePercent / 100)) : unitPrice;
          const tax = taxInclusive ? r2(unitPrice - taxable) : r2((unitPrice * ratePercent) / 100);
          const old = splitTax(tax, false);
          const fixed = equaliseHalves({
            ...old, ratePercent, taxableValue: taxable, totalAmount: r2(taxable + tax), taxInclusive,
          });
          if (old.cgst === old.sgst) { expect(fixed).toBeNull(); continue; }
          seen += 1;
          const fresh = computeLineTax({ unitPrice, quantity: 1, ratePercent, treatment: 'taxable', taxInclusive });
          expect(fixed).toEqual({
            cgst: fresh.cgst, sgst: fresh.sgst, taxAmount: fresh.taxAmount,
            taxableValue: fresh.taxableValue, totalAmount: fresh.totalAmount,
          });
        }
      }
    }
    expect(seen).toBeGreaterThan(1000);
  });

  it('keeps the price of an MRP line, and mirrors it on a return', () => {
    const sale = equaliseHalves(odd)!;
    expect(sale.totalAmount).toBe(1.15);
    expect(sale.cgst).toBe(sale.sgst);
    const back = equaliseHalves({ ...odd, cgst: -0.03, sgst: -0.02, taxableValue: -1.1, totalAmount: -1.15 })!;
    for (const k of Object.keys(sale) as Array<keyof typeof sale>) expect(back[k] + sale[k]).toBe(0);
  });

  it('leaves equal, IGST, untaxed and really different lines alone', () => {
    expect(equaliseHalves({ ...odd, sgst: 0.03 })).toBeNull();
    expect(equaliseHalves({ ...odd, cgst: 0, sgst: 0, igst: 0.05 })).toBeNull();
    expect(equaliseHalves({ ...odd, ratePercent: 0 })).toBeNull();
    expect(equaliseHalves({ ...odd, cgst: 5, sgst: 3 })).toBeNull();
  });
});
