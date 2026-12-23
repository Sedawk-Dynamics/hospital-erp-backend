/**
 * Identity documents captured at registration: a government ID proof and the
 * ABHA number (Ayushman Bharat Health Account, the national health ID).
 *
 * One set of rules for the shape of each number, so the registration form, the
 * API and the duplicate check agree on what "the same number" means. The
 * frontend keeps a mirror of these rules in `src/lib/identity-documents.ts`.
 */

export const ID_PROOF_TYPES = [
  'aadhaar',
  'pan',
  'passport',
  'voter_id',
  'driving_licence',
  'other',
] as const;

export type IdProofType = (typeof ID_PROOF_TYPES)[number];

export const ID_PROOF_LABELS: Record<IdProofType, string> = {
  aadhaar: 'Aadhaar',
  pan: 'PAN card',
  passport: 'Passport',
  voter_id: 'Voter ID',
  driving_licence: 'Driving licence',
  other: 'Other ID',
};

/**
 * The number as it is stored and compared: upper case, without the spaces,
 * hyphens, dots and slashes people type between groups. "abcde 1234f" and
 * "ABCDE1234F" are one PAN.
 */
export function normaliseIdNumber(value: string): string {
  return value.replace(/[\s\-./]/g, '').toUpperCase();
}

// Aadhaar numbers carry a Verhoeff check digit, so most single-digit typos and
// swapped neighbours are caught at the desk instead of filed against the patient.
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function passesVerhoeff(digits: string): boolean {
  let c = 0;
  const reversed = digits.split('').reverse();
  for (let i = 0; i < reversed.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][Number(reversed[i])]];
  }
  return c === 0;
}

/**
 * Why this ID number cannot be right for its type, or null when it can.
 * Expects the number already normalised.
 */
export function idNumberProblem(type: IdProofType, number: string): string | null {
  if (!number) return `Enter the ${ID_PROOF_LABELS[type]} number`;
  switch (type) {
    case 'aadhaar':
      if (!/^\d{12}$/.test(number)) return 'Aadhaar number must be 12 digits';
      if (/^[01]/.test(number)) return 'Aadhaar numbers never start with 0 or 1 — check the number';
      if (!passesVerhoeff(number)) return 'This is not a valid Aadhaar number — check for a mistyped digit';
      return null;
    case 'pan':
      return /^[A-Z]{5}\d{4}[A-Z]$/.test(number) ? null : 'PAN must be 5 letters, 4 digits and a letter (e.g. ABCDE1234F)';
    case 'passport':
      return /^[A-Z]\d{7}$/.test(number) ? null : 'Passport number must be a letter followed by 7 digits (e.g. K1234567)';
    case 'voter_id':
      return /^[A-Z]{3}\d{7}$/.test(number) ? null : 'Voter ID must be 3 letters followed by 7 digits (e.g. ABC1234567)';
    case 'driving_licence':
      return /^[A-Z]{2}[0-9A-Z]{8,18}$/.test(number)
        ? null
        : 'Driving licence number must start with the 2-letter state code (e.g. MH1220110012345)';
    case 'other':
      return /^[0-9A-Z]{3,50}$/.test(number) ? null : 'ID number must be 3 to 50 letters or digits';
  }
}

/** ABHA number digits only — the form people type it in varies. */
export function abhaDigits(value: string): string {
  return value.replace(/\D/g, '');
}

/** Why this cannot be an ABHA number, or null when it can. */
export function abhaProblem(value: string): string | null {
  return abhaDigits(value).length === 14 ? null : 'ABHA number must be 14 digits (e.g. 12-3456-7890-1234)';
}

/** The ABHA number in its printed form, 12-3456-7890-1234. */
export function formatAbha(value: string): string {
  const d = abhaDigits(value);
  if (d.length !== 14) return value.trim();
  return `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6, 10)}-${d.slice(10)}`;
}

/** Last four characters only, for audit entries and messages. */
export function maskIdNumber(value: string | null | undefined): string | null {
  if (!value) return null;
  const clean = value.replace(/[\s-]/g, '');
  return clean.length <= 4 ? '••••' : `••••${clean.slice(-4)}`;
}
