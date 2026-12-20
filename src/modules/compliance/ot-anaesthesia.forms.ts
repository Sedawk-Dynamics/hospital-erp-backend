import { formSchemaShape, type FormSchemaJson } from '../forms/forms.validation';

// ============================================================
// The two pre-anaesthesia check forms. They are built in, not authored in
// Patient Forms, and use the same field types so the same screens draw them.
//
//   full  — planned surgery: the PAC form
//   short — emergency: vitals, airway, allergies, last meal, samples
//
// Each submitted check keeps a copy of its form, so wording can change here
// without changing old reports.
// ============================================================

type Width = 'full' | 'half' | 'third' | 'quarter';
const base = (key: string, label: string, required: boolean, width: Width) => ({ id: key, key, label, required, width });

const section = (key: string, label: string, helpText?: string) => ({
  ...base(key, label, false, 'full'), type: 'section', helpText,
});
const text = (key: string, label: string, width: Width, required = false, placeholder?: string) => ({
  ...base(key, label, required, width), type: 'text', maxLength: 500, placeholder,
});
const long = (key: string, label: string, required = false, placeholder?: string, width: Width = 'full') => ({
  ...base(key, label, required, width), type: 'textarea', rows: 2, maxLength: 2000, placeholder,
});
/** `min`/`max` only catch typing mistakes; they are not clinical limits. */
const measure = (
  key: string, label: string, unit: string, min: number, max: number,
  { required = false, step = 1, width = 'quarter' as Width, placeholder = undefined as string | undefined } = {},
) => ({ ...base(key, label, required, width), type: 'number_unit', unit, min, max, step, placeholder });
/** Yes / No / not answered. A tick box cannot tell "No" from "not asked". */
const yesno = (key: string, label: string, required = false) => ({ ...base(key, label, required, 'quarter'), type: 'yesno' });
const asOptions = (values: string[]) => values.map((v) => ({ value: v, label: v }));
const select = (key: string, label: string, options: string[], required = false, width: Width = 'quarter') => ({
  ...base(key, label, required, width), type: 'select', options: asOptions(options),
});

const VITALS = [
  measure('bp_systolic', 'BP systolic', 'mmHg', 20, 300, { required: true }),
  measure('bp_diastolic', 'BP diastolic', 'mmHg', 0, 200, { required: true }),
  measure('pulse', 'Pulse', '/min', 0, 300, { required: true }),
  measure('spo2', 'SpO₂', '%', 0, 100, { required: true }),
  measure('resp_rate', 'Respiratory rate', '/min', 0, 100),
  measure('temperature', 'Temperature', '°C', 25, 50, { step: 0.1 }),
  measure('weight', 'Weight', 'kg', 0.3, 400, { step: 0.1 }),
];
const ASA = select('asa_status', 'ASA physical status', ['ASA I', 'ASA II', 'ASA III', 'ASA IV', 'ASA V', 'ASA VI'], true);
const MALLAMPATI = select('mallampati', 'Modified Mallampati class', ['Class I', 'Class II', 'Class III', 'Class IV'], true);
const DENTITION = select('dentition', 'Dentition and oral cavity', ['Intact', 'Loose teeth', 'Removable dentures', 'No teeth']);
const DIFFICULT_AIRWAY = yesno('difficult_airway', 'Summon difficult airway cart', true);
const ALLERGIES = long('allergies', 'Allergies', true, 'Write "None known" if there are none');
const TECHNIQUE = select('anaesthesia_plan', 'Planned anaesthesia', [
  'General', 'Spinal', 'Epidural', 'Combined spinal epidural', 'Nerve block', 'Sedation (MAC)',
], false, 'third');

const fullForm = {
  version: 2,
  fields: [
    section('s_status', 'Section 1: Surgical case and ASA physical status'),
    ASA,
    { ...base('asa_emergency', 'Add "E" (emergency) to ASA', false, 'quarter'), type: 'checkbox' },
    long('mets', 'Clinical assessment and functional capacity (METs)', false, 'Other illnesses, METs and risk notes', 'half'),
    yesno('htn_controlled', 'Hypertension controlled'),
    yesno('acei_arb_held', 'ACEi / ARB held this morning'),
    yesno('dm_controlled', 'Diabetes controlled'),
    yesno('sglt2i_held', 'SGLT2i held 48 hours'),
    measure('antiplatelet_hold', 'Antiplatelet stopped for', 'days', 0, 60),

    section('s_airway', 'Section 2: Airway assessment'),
    MALLAMPATI,
    measure('mouth_opening', 'Mouth opening', 'cm', 0, 10, { step: 0.1, placeholder: 'Normal 3.0 or more' }),
    measure('thyromental', 'Thyromental distance', 'cm', 0, 15, { step: 0.1, placeholder: 'Normal 6.5 or more' }),
    measure('sternomental', 'Sternomental distance', 'cm', 0, 25, { step: 0.1, placeholder: 'Normal 12.5 or more' }),
    select('neck_movement', 'Neck extension and mobility', ['Normal (over 35°)', 'Mild limitation', 'Severe restriction']),
    select('lip_bite', 'Upper lip bite test (ULBT)', ['Class I', 'Class II', 'Class III']),
    DENTITION,
    DIFFICULT_AIRWAY,

    section(
      's_fasting',
      'Section 3: Fasting (NPO)',
      'Minimum fasting: clear liquids 2 hours · breast milk 4 hours · infant formula or light meal 6 hours · fried or fatty food 8 hours',
    ),
    measure('fasting_clear', 'Clear liquids stopped for', 'hours', 0, 72, { step: 0.5, width: 'third', placeholder: '2 hours or more' }),
    measure('fasting_solid', 'Solid food stopped for', 'hours', 0, 72, { step: 0.5, width: 'third', placeholder: '6 to 8 hours or more' }),
    text('last_food', 'Nature of last food taken', 'third', false, 'Last meal'),

    section('s_tests', 'Section 4: Baseline investigations', 'Use results from the last 30 days.'),
    measure('hemoglobin', 'Hemoglobin', 'g/dL', 0, 30, { step: 0.1 }),
    measure('platelets', 'Platelets', '10³/µL', 0, 5000),
    measure('inr', 'PT / INR', 'ratio', 0, 20, { step: 0.01 }),
    measure('creatinine', 'S. creatinine', 'mg/dL', 0, 30, { step: 0.01 }),
    measure('crossmatch', 'Crossmatch', 'units PRBC', 0, 50, { width: 'third' }),
    text('ecg', '12-lead ECG findings', 'third', false, 'Rhythm and ST-T findings'),
    text('chest_xray', 'Chest X-ray (PA) findings', 'third', false, 'Lung fields and heart size'),

    section('s_vitals', 'Section 5: Allergies, medicines, vitals and plan'),
    ALLERGIES,
    long('medicines', 'Current medicines', false, undefined, 'half'),
    long('previous_anaesthesia', 'Previous anaesthesia and any problem', false, undefined, 'half'),
    ...VITALS,
    measure('height', 'Height', 'cm', 20, 250, { step: 0.1 }),
    TECHNIQUE,
    long('instructions', 'Instructions before surgery', false, 'e.g. fasting time, medicines to stop or continue'),
  ],
};

const shortForm = {
  version: 2,
  fields: [
    section('s_status', 'Section 1: Surgical case and ASA physical status'),
    ASA,
    section('s_airway', 'Section 2: Airway assessment'),
    MALLAMPATI,
    DENTITION,
    DIFFICULT_AIRWAY,
    section('s_vitals', 'Section 3: Allergies, last meal and vitals'),
    ALLERGIES,
    text('last_food', 'Last food or drink, and when', 'full', true),
    ...VITALS,
    section('s_samples', 'Section 4: Urgent samples and plan'),
    {
      ...base('samples', 'Samples sent to the lab', false, 'full'),
      type: 'multiselect',
      options: asOptions(['Blood group and crossmatch', 'CBC', 'PT / INR', 'Electrolytes', 'Creatinine', 'Blood sugar', 'Blood gas']),
    },
    yesno('samples_sent', 'All needed samples sent', true),
    TECHNIQUE,
  ],
};

export type AnaesthesiaFormType = 'full' | 'short';

export const ANAESTHESIA_FORMS: Record<AnaesthesiaFormType, FormSchemaJson> = {
  full: formSchemaShape.parse(fullForm),
  short: formSchemaShape.parse(shortForm),
};

/** Tests copied into the form, only when the name and the unit are certain. */
const LAB_FIELDS = [
  { key: 'hemoglobin', name: /^(ha?emoglobin|hb|hgb)$/, unit: /^g(m|ms)?\/dl$/ },
  { key: 'platelets', name: /^platelets?( count)?$/, unit: /^(x?10(\^?3|³)\/[uµμ]l|k\/[uµμ]l)$/ },
  { key: 'inr', name: /^(pt ?[/-] ?)?inr$/, unit: /^(ratio)?$/ },
  { key: 'creatinine', name: /^(s\.?|serum)? ?creatinine$/, unit: /^mg\/dl$/ },
];

/** Verified results of this stay that fill the Investigations section. */
export function labPrefill(
  labs: Array<{ parameterName: string; value: string | null; unit: string | null; status: string }>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { key, name, unit } of LAB_FIELDS) {
    const hit = labs.find(
      (l) =>
        l.status === 'approved' &&
        name.test(l.parameterName.trim().toLowerCase()) &&
        unit.test((l.unit ?? '').toLowerCase().replace(/\s/g, '')),
    );
    const value = hit?.value?.trim() ? Number(hit.value) : NaN;
    if (Number.isFinite(value)) out[key] = value;
  }
  return out;
}
