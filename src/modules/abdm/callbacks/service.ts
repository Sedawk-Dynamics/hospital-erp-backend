import { prisma } from "@/config/database";
import { logger } from "../../../config/logger";

type CallbackBody = {
  response?: { requestId?: string };
  [key: string]: unknown;
};

const logAndAck = (tag: string, body: CallbackBody) => {
    console.log(`[ABDM ${tag}]`, JSON.stringify(body));
    return { acknowledged: true, requestId: body?.response?.requestId ?? null };
};

// on-init: carries consentRequest.id (store it) OR error
export const onConsentRequestInit = async (body: CallbackBody) =>{
    logAndAck("on-init", body);

}

// on-status: answer to a consent status query
export const onConsentRequestStatus = async (body: CallbackBody) =>
    logAndAck("on-status", body);

// notify: APPROVED / DENIED / REVOKED → carries the consent artefact id(s)
export const onConsentRequestNotify = async (body: CallbackBody) =>
    logAndAck("notify", body);

// on-fetch: fetched consent artefact details
export const onConsentFetch = async (body: CallbackBody) =>
    logAndAck("on-fetch", body);

// health-information/on-request: data request acknowledgement
export const onHealthInformationRequest = async (body: CallbackBody) =>
    logAndAck("hi-on-request", body);

export const onHealthInformationTransfer = async (body: CallbackBody) => {
    logAndAck('health-information0-data',body)
};
