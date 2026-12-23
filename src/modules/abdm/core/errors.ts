import { AppError } from '../../../shared/appError';

export type AbdmError = {
  code: string;          // normalized ABDM code, e.g. "ABDM-1204"
  httpStatus?: number;   // ABDM's HTTP status
  message: string;       // human-readable message
  hint?: string;         // what to do about it
  raw?: unknown;         // original body, for logging (never contains secrets)
};

// Known M1 codes → message + fix hint (from m1-error-codes.md)
const CODE_MAP: Record<string, { message: string; hint: string }> = {
  '900900': {
    message: 'Unclassified Authentication Failure',
    hint: 'Check BOTH tokens: Authorization (gateway) and X-token (user). Refresh and retry once.',
  },
  '900901': {
    message: 'Invalid Credentials',
    hint: 'Client id/secret or token rejected. Verify sandbox vs prod, then fetch a fresh session token.',
  },
  '900902': {
    message: 'Missing Credentials',
    hint: 'No credential reached ABDM. Ensure Authorization (and X-token where required) are set.',
  },
  'ABDM-1016': {
    message: 'Invalid Timestamp',
    hint: 'Send TIMESTAMP as UTC ISO-8601 with ms + Z. Check host clock drift.',
  },
  'ABDM-1017': {
    message: 'Invalid Transaction Id',
    hint: 'The txnId is wrong/expired. Restart the journey from request/otp.',
  },
  'ABDM-1094': {
    message: 'Access refused / X-token expired / invalid benefit',
    hint: 'Do not retry. Re-login for a fresh X-token, or fix BENEFIT_NAME, or wait for NHA to enable the feature.',
  },
  'ABDM-1114': {
    message: 'User not found',
    hint: 'On a login path this means nobody holds an ABHA — only then is it safe to create.',
  },
  'ABDM-1124': {
    message: 'Mobile already linked to 6 ABHA numbers',
    hint: 'Ask for a different communication mobile.',
  },
  'ABDM-1204': {
    message: 'Invalid Aadhaar OTP value',
    hint: 'Wrong/expired OTP. Let the user retry on the same screen with the same txnId.',
  },
  'ABDM-1207': {
    message: 'Details do not match Aadhaar records',
    hint: 'Verify the demographic details and try again.',
  },

  // ── M2 (HIP) codes ──────────────────────────────────────────────
  'ABDM-1006': {
    message: 'Bad request / invalid body',
    hint: 'Check the request body, scopes, count (1–20) and HIType against the spec.',
  },
  'ABDM-1010': {
    message: 'Validation failed',
    hint: 'A field failed ABDM validation. Compare the body field-by-field with the spec.',
  },
  'ABDM-1013': {
    message: 'Invalid ABHA Number',
    hint: 'Send the 14-digit ABHA number (no hyphens) that matches this patient.',
  },
  'ABDM-1026': {
    message: 'Invalid Link Token',
    hint: 'The link token is wrong/expired. Re-run generate-token and use the fresh one.',
  },
  'ABDM-1030': {
    message: 'Invalid / not-found request ID',
    hint: 'REQUEST-ID is malformed or unknown to ABDM. Send a fresh UUID per call.',
  },
  'ABDM-1035': {
    message: 'Invalid HIP ID',
    hint: 'X-HIP-ID does not match a registered HIP. Check the facility HIP id.',
  },
  'ABDM-1038': {
    message: 'ABHA address and Link token mismatch',
    hint: 'The link token was issued for a different ABHA address. Regenerate it for this patient.',
  },
  'ABDM-1051': {
    message: 'Invalid ABHA Number or ABHA Address',
    hint: 'Both identifiers must belong to the same patient. Recheck against the profile.',
  },
  'ABDM-1052': {
    message: "Invalid TransactionId or response's requestId",
    hint: 'The callback must echo the exact transactionId / requestId from the original call.',
  },
  'ABDM-1055': {
    message: 'Invalid HIP Id or PHR Id',
    hint: 'Verify X-HIP-ID and the patient PHR (ABHA address) are correct and registered.',
  },
  'ABDM-1057': {
    message: 'Invalid Care Contexts',
    hint: 'A care context reference is unknown or malformed. Match what you linked earlier.',
  },
  'ABDM-1060': {
    message: 'Invalid Patient Reference Number',
    hint: 'patientReference must be the id you registered the patient under at the HIP.',
  },
  'ABDM-1065': {
    message: 'Invalid X Auth token',
    hint: 'The patient X-Auth token is wrong/expired. Get a fresh one before linking.',
  },
  'ABDM-1066': {
    message: 'Invalid JWT token',
    hint: 'Gateway token rejected. Fetch a fresh session token (X-CM-ID: sbx) and retry once.',
  },
  'ABDM-1092': {
    message: 'Duplicate Link token request',
    hint: 'A generate-token for this patient is already in flight. Do not resend; wait for the callback.',
  },
  'ABDM-1112': {
    message: 'Invalid or already expired consent artefact id',
    hint: 'The consentId is expired/unknown. Do not retry; the consent must be re-granted.',
  },
  'ABDM-1149': {
    message: 'Intent type not supported at HIP end',
    hint: 'This discovery/link intent is not enabled for your HIP. Check registered capabilities.',
  },
  'ABDM-1407': {
    message: 'ABHA number is deactivated',
    hint: 'The patient must reactivate their ABHA before records can be linked/shared.',
  },
  'ABDM-2403': {
    message: 'Invalid X-CM-ID',
    hint: 'Send X-CM-ID: sbx in sandbox (the correct consent-manager id for the environment).',
  },
  'ABDM-2406': {
    message: 'Invalid API sequence / status flow',
    hint: 'Calls arrived out of order. Follow the documented flow (discover → init → confirm).',
  },
};

// Pull the code out of an ABDM body, wherever it sits, and normalize it.
const extractCode = (body: any): string | undefined => {
  // code can be inside `error`, or at the top level (e.g. ABDM-1094)
  const rawCode: string | undefined =
    body?.error?.code ?? body?.code ?? undefined;
  if (!rawCode) return undefined;

  // tolerate a trailing ": " or ":" — match on the code itself, not the separator
  return String(rawCode).split(':')[0].trim();
};

// Turn any axios/ABDM failure into an AppError the global errorHandler surfaces,
// carrying ABDM's OWN code + message (never our own words — a code can mean
// different things across modules) with our guidance kept as a separate hint.
export const toAbdmError = (err: any): AppError => {
  // Already normalized upstream — don't rewrap.
  if (err instanceof AppError) return err;

  const httpStatus: number | undefined = err?.response?.status;
  const body = err?.response?.data;

  // a failure can carry no body at all — handle that
  if (body === undefined || body === null || body === '') {
    return new AppError(
      err?.message || 'ABDM call failed with no response body',
      httpStatus ?? 502,
      'ABDM_NO_BODY',
    );
  }

  const code = extractCode(body) ?? 'ABDM_UNKNOWN';
  const known = CODE_MAP[code];

  // ABDM's own message is authoritative; our CODE_MAP text is only a hint.
  const message = body?.error?.message ?? body?.message ?? 'ABDM call failed';

  return new AppError(
    message,
    httpStatus ?? 502, // upstream failure → 502, not our own 500
    code,
    { hint: known?.hint, raw: body },
  );
};

















