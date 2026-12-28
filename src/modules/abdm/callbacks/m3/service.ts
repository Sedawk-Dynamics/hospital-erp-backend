import { prisma } from "../../../../config/database";
import { AbdmConsentStatus } from "@prisma/client";

type CallbackBody = {
  response?: { requestId?: string };
  [key: string]: unknown;
};

type OnInitBody = {
  consentRequest?: { id?: string | null };
  error?: { code: string; message: string } | null;
  response?: { requestId?: string };
};

type OnStatusBody = {
  consentRequest?: { id?: string | null; status?: string };
  error?: { code: string; message: string } | null;
  response?: { requestId?: string };
  resp?: string | null;
};

type NotifyBody = {
  notification?: {
    consentRequestId?: string;
    status?: string;                        // GRANTED / DENIED / REVOKED
    reason?: string | null;
    consentArtefacts?: { id: string }[];    // plural — store all
  };
  response?: { requestId?: string };
};

type OnRequestBody = {
  hiRequest?: { transactionId?: string; sessionStatus?: string };
  error?: { code: string; message: string } | null;
  response?: { requestId?: string };
};

type OnFetchBody = {
  consent?: {
    status?: string;
    signature?: string;
    consentDetail?: {
      consentId?: string;                   // = the artefact id
      hiTypes?: string[];
      hip?: unknown;
      permission?: unknown;
      careContexts?: unknown;
      [k: string]: unknown;
    };
  };
  response?: { requestId?: string };
};

type TransferBody = { transactionId?: string; [k: string]: unknown };


const logAndAck = (tag: string, body: CallbackBody) => {
    console.log(`[ABDM ${tag}]`, JSON.stringify(body));
    return { acknowledged: true, requestId: body?.response?.requestId ?? null };
};

// on-init: carries consentRequest.id (store it) OR error
export const onConsentRequestInit = async (body: OnInitBody) => {
    const requestId = body.response?.requestId;
    if (requestId && body.consentRequest?.id) {
        await prisma.abdmHiuConsentRequest.update({
            where: { requestId },
            data: { consentRequestId: body.consentRequest.id },
        });
    }
    return logAndAck("on-init", body);
}

// on-status: answer to a consent status query
export const onConsentRequestStatus = async (body: OnStatusBody) => {
    const consentRequestId = body.consentRequest?.id;
    const status = body.consentRequest?.status;   // REQUESTED/DENIED/EXPIRED/REVOKED
    if (consentRequestId && status) {
        await prisma.abdmHiuConsentRequest.update({
            where: { consentRequestId },
            data: { status: status as AbdmConsentStatus },
        });
    }
    return logAndAck("on-status", body);
}

// notify: APPROVED / DENIED / REVOKED → carries the consent artefact id(s)
export const onConsentRequestNotify = async (body: NotifyBody) => {
    const consentRequestId = body.notification?.consentRequestId;
    const status = body.notification?.status;
    // Store ALL artefact ids at once — one consent can produce several (plural rule).
    const artefactIds = (body.notification?.consentArtefacts ?? []).map(a => a.id);
    if (consentRequestId && status) {
        await prisma.abdmHiuConsentRequest.update({
            where: { consentRequestId },
            data: { status: status as AbdmConsentStatus, artefactIds },
        });
    }
    return logAndAck("notify", body);
}

// on-fetch: fetched consent artefact details
export const onConsentFetch = async (body: OnFetchBody) => {
    const detail = body.consent?.consentDetail;
    const artefactId = detail?.consentId;
    const status = body.consent?.status;
    if (artefactId && status) {
        // on-fetch carries the artefact id but not the parent consentRequestId —
        // find the request whose artefactIds array contains this id.
        const req = await prisma.abdmHiuConsentRequest.findFirst({
            where: { artefactIds: { has: artefactId } },
        });
        if (req?.consentRequestId) {
            const data = {
                status: status as AbdmConsentStatus,
                hiTypes: detail?.hiTypes ?? [],
                signature: body.consent?.signature ?? null,
                permission: (detail?.permission ?? undefined) as any,
                careContexts: (detail?.careContexts ?? undefined) as any,
                hip: (detail?.hip ?? undefined) as any,
                raw: (detail ?? undefined) as any,
            };
            await prisma.abdmHiuConsentArtefact.upsert({
                where: { artefactId },
                create: { artefactId, consentRequestId: req.consentRequestId, ...data },
                update: data,
            });
        }
    }
    return logAndAck("on-fetch", body);
}

// health-information/on-request: data request acknowledgement
export const onHealthInformationRequest = async (body: OnRequestBody) =>{
    const transactionId=body.hiRequest?.transactionId;
    const sessionStatus=body.hiRequest?.sessionStatus;
    const requestId=body.response?.requestId;
    if(requestId && transactionId && sessionStatus){
        await prisma.abdmHiuDataRequest.update({
        where: { requestId },
        data: { transactionId:transactionId,
            status: sessionStatus },
        });
    }
    return logAndAck("hi-on-request", body);
}

export const onHealthInformationTransfer = async (body: TransferBody) => {
  const transactionId = body.transactionId;
  if (transactionId) {
    const dataReq = await prisma.abdmHiuDataRequest.findUnique({ where: { transactionId } });
    if (dataReq) {
      await prisma.abdmHiuHealthRecord.create({
        data: { transactionId, encryptedData: body as any }, // whole raw bundle, decrypt later
      });
      await prisma.abdmHiuDataRequest.update({
        where: { transactionId },
        data: { status: "TRANSFERRED" },
      });
    }
  }
  return logAndAck("hi-transfer", body);
};
