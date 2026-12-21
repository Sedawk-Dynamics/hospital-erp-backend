// M2 user-initiated linking OTP — STUB.
// For now: fixed OTP held in memory, keyed by linkRefNumber.
// TODO: replace the send with Firebase (real SMS) and the store with Redis.

const FIXED_OTP = "123456";
const TTL_MS = 10 * 60 * 1000; // 10 minutes

type Entry = { otp: string; expiresAt: number };
const store = new Map<string, Entry>();

// Generate + "send" an OTP for a linking session.
// Returns the OTP so sandbox/testing can see it; drop the return once real SMS is in.
export const sendLinkOtp = async (linkRefNumber: string, mobile?: string): Promise<string> => {
    const otp = FIXED_OTP;
    store.set(linkRefNumber, { otp, expiresAt: Date.now() + TTL_MS });
    // TODO(firebase): send `otp` to `mobile` via SMS here.
    console.log(`[ABDM m2 otp] sent ${otp} for linkRef=${linkRefNumber} mobile=${mobile ?? "n/a"}`);
    return otp;
};

// Verify the OTP the patient entered (arrives in the confirm callback).
export const verifyLinkOtp = (linkRefNumber: string, token: string | number): boolean => {
    const entry = store.get(linkRefNumber);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
        store.delete(linkRefNumber);
        return false;
    }
    const ok = String(token) === entry.otp;
    if (ok) store.delete(linkRefNumber); // one-time use
    return ok;
};
