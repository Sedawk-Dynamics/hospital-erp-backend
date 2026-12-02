// ---------------------------------------------------------------------------
// Gap #262, the hospital's HSN GST Master, rule A3: a medicine under HSN 3004
// is 5%, or 0% when it is one of the drugs named in Annexure I to Notification
// 10/2025-CT(R). Never 12% and never 18%, although both are rates the law knows
// for other goods, so the slab check alone lets them through.
//
// Only a rate the medicine carries itself is judged. A medicine with no rate of
// its own (no treatment, and 0 or blank) takes the HSN master's rate, which is
// 5% for every 3004 code.
// ---------------------------------------------------------------------------

import { AppError } from '../../shared/appError';
import { itemTaxContext } from '../../shared/gst-determination';
import { isNotifiedExemptMedicine } from '../drug-master/drug-gst.classifier';

export const MEDICINE_RATE_CODE = 'MEDICINE_RATE_NOT_ALLOWED';
export const MEDICINE_HEADING = '3004';
export const MEDICINE_RATE_PERCENT = 5;

export interface MedicineRateInput {
  hsnCode?: string | null;
  taxPercent?: unknown;
  gstTreatment?: string | null;
  /** Names the Annexure I check reads; any of them may carry the drug's name. */
  drugName?: string | null;
  genericName?: string | null;
  composition?: string | null;
}

/** Why this rate may not be set on this medicine, or null when it may. */
export function medicineRateRuleReason(input: MedicineRateInput): string | null {
  const hsn = String(input.hsnCode ?? '').replace(/\D/g, '');
  if (!hsn.startsWith(MEDICINE_HEADING)) return null;

  const own = itemTaxContext({ hsnCode: hsn, taxPercent: input.taxPercent, gstTreatment: input.gstTreatment });
  if (!own.itemTreatment) return null; // the HSN master decides: 5%
  const rate = own.itemTreatment === 'taxable' ? Number(own.itemRatePercent ?? 0) : 0;
  if (Math.abs(rate - MEDICINE_RATE_PERCENT) < 0.005) return null;

  const who = input.drugName ? `"${input.drugName}"` : 'This medicine';
  if (rate === 0) {
    const named = isNotifiedExemptMedicine({
      name: input.drugName,
      genericName: input.genericName,
      saltComposition: input.composition,
    });
    if (named) return null;
    return (
      `${who} is under HSN ${hsn}: 0% is only for the medicines named in Annexure I to ` +
      'Notification 10/2025-CT(R), and contraceptives belong under HSN 30066010. Use 5%.'
    );
  }
  return (
    `${who} is under HSN ${hsn}: a medicine is 5%, or 0% only if it is named in Annexure I to ` +
    `Notification 10/2025-CT(R). ${rate}% is not allowed.`
  );
}

/** Refuse to set a rate on a medicine that rule A3 does not allow. */
export function assertMedicineRateAllowed(input: MedicineRateInput): void {
  const reason = medicineRateRuleReason(input);
  if (reason) throw AppError.badRequest(reason, MEDICINE_RATE_CODE);
}
