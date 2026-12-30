import { prisma } from "../../../config/database";

type CallbackBody = {
    response?: { requestId?: string };
    [key: string]: unknown;
};

/**
 * Persist every incoming ABDM callback to abdm_callback_logs (audit / retry / dedup).
 * Shared by M2 (HIP) and M3 (HIU) callbacks. Never throws.
 *
 * Some callbacks (e.g. consent notify) carry REQUEST-ID only in the header, so the
 * caller passes it in via `extra.requestId`. With a requestId we dedup on
 * (endpoint, requestId); without one we just insert.
 */
export const recordCallback = async (
    endpoint: string,
    body: CallbackBody,
    extra?: { requestId?: string; transactionId?: string; consentId?: string; status?: string; error?: string },
) => {
    const requestId = extra?.requestId ?? body?.response?.requestId ?? null;
    const data = {
        endpoint,
        requestId,
        transactionId: extra?.transactionId ?? null,
        consentId: extra?.consentId ?? null,
        status: extra?.status ?? "PROCESSED",
        error: extra?.error ?? null,
        body: body as object,
    };
    try {
        if (!requestId) {
            await prisma.abdmCallbackLog.create({ data });
            return;
        }
        await prisma.abdmCallbackLog.upsert({
            where: { endpoint_requestId: { endpoint, requestId } },
            create: data,
            update: { status: data.status, error: data.error, transactionId: data.transactionId, consentId: data.consentId },
        });
    } catch (e) {
        console.log("[callback-log] failed", endpoint, e);
    }
};
