// Item 025: the fields a hospital can put on its public self-registration form.
// Name, gender and the phone number (confirmed by a code) are always asked;
// everything else the Hospital Admin or MRD shows, hides or makes required.

export const FIELD_MODES = ['hidden', 'optional', 'required'] as const;
export type FieldMode = (typeof FIELD_MODES)[number];

export const SELF_REG_FIELDS = [
  { key: 'dateOfBirth', label: 'Date of birth', group: 'Demographics', default: 'required' },
  { key: 'email', label: 'Email', group: 'Demographics', default: 'optional' },
  { key: 'address', label: 'Address (street, city, state, PIN code)', group: 'Demographics', default: 'optional' },
  { key: 'bloodGroup', label: 'Blood group', group: 'Demographics', default: 'hidden' },
  { key: 'idProof', label: 'ID proof (type and number)', group: 'Identity', default: 'optional' },
  { key: 'abhaNumber', label: 'ABHA number', group: 'Identity', default: 'optional' },
  { key: 'consent', label: 'Consent tick box', group: 'Consent', default: 'required' },
  { key: 'insurance', label: 'Insurance (company and policy number)', group: 'Insurance', default: 'hidden' },
] as const satisfies ReadonlyArray<{ key: string; label: string; group: string; default: FieldMode }>;

export type SelfRegFieldKey = (typeof SELF_REG_FIELDS)[number]['key'];
export type FieldSettings = Record<SelfRegFieldKey, FieldMode>;

export const DEFAULT_CONSENT_TEXT =
  'I agree that the hospital may keep the details I give here to register me as a patient, and contact me about my care.';

/** The stored settings, with any field the hospital has not set yet at its default. */
export function withDefaults(stored: unknown): FieldSettings {
  const raw = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const out = {} as FieldSettings;
  for (const f of SELF_REG_FIELDS) {
    const v = raw[f.key];
    out[f.key] = (FIELD_MODES as readonly string[]).includes(v as string) ? (v as FieldMode) : f.default;
  }
  return out;
}
