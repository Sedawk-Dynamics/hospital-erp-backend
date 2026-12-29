import { prisma } from "../../../../config/database";
import { AbdmConsentStatus } from "@prisma/client";
import { hiuOnNotify, consentDetails, notifyHealthInformation } from "../../m3/service";
import { abdmConfig } from "../../core/config";
import { recordCallback } from "../shared";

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
    return { acknowledged: true, requestId: body?.response?.requestId ?? null };
};

// on
export const onConsentRequestInit = async (body: OnInitBody) => {
    const requestId = body.response?.requestId;
    if (requestId && body.consentRequest?.id) {
        await prisma.abdmHiuConsentRequest.update({
            where: { requestId },
            data: { consentRequestId: body.consentRequest.id },
        });
    }
    await recordCallback("/api/v3/hiu/consent/request/on-init", body, { consentId: body.consentRequest?.id ?? undefined });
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

export const onConsentRequestNotify = async (body: NotifyBody, requestId?: string) => {
    const consentRequestId = body.notification?.consentRequestId;
    const status = body.notification?.status;
    const artefactIds = (body.notification?.consentArtefacts ?? []).map(a => a.id).filter(Boolean) as string[];
    if (consentRequestId && status) {
        await prisma.abdmHiuConsentRequest.update({
            where: { consentRequestId },
            data: { status: status as AbdmConsentStatus, artefactIds },
        });

        for (const artefactId of artefactIds) {
            await prisma.abdmHiuConsentArtefact.upsert({
                where: { artefactId },
                create: { artefactId, consentRequestId, status: status as AbdmConsentStatus },
                update: { status: status as AbdmConsentStatus },
            });
        }
        if (status === "GRANTED") {
            for (const artefactId of artefactIds) {
                try {
                    await consentDetails({ hiuId: abdmConfig.hiuId, consentId: artefactId });
                } catch (e) {
                    console.log("consent fetch failed", artefactId, e);
                }
            }
        }
    }
    await recordCallback("/api/v3/hiu/consent/request/notify", body, { requestId, consentId: consentRequestId, status });

    if (requestId) {
        try {
            await hiuOnNotify({
                acknowledgement: artefactIds.map(id => ({ status: "OK", consentId: id })),
                response: { requestId },
            });
        } catch (e) {
            console.log("hiu on-notify ack failed", requestId, e);
        }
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
            const hipId = (detail?.hip as { id?: string } | undefined)?.id ?? null;
            const eraseAt = (detail?.permission as { dataEraseAt?: string } | undefined)?.dataEraseAt;
            const data = {
                status: status as AbdmConsentStatus,
                hiTypes: detail?.hiTypes ?? [],
                signature: body.consent?.signature ?? null,
                permission: (detail?.permission ?? undefined) as any,
                careContexts: (detail?.careContexts ?? undefined) as any,
                hip: (detail?.hip ?? undefined) as any,
                hipId,
                dataEraseAt: eraseAt ? new Date(eraseAt) : null,
                raw: (detail ?? undefined) as any,
            };
            await prisma.abdmHiuConsentArtefact.upsert({
                where: { artefactId },
                create: { artefactId, consentRequestId: req.consentRequestId, ...data },
                update: data,
            });
        }
    }
    await recordCallback("/api/v3/hiu/consent/on-fetch", body, { consentId: artefactId ?? undefined, status });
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
    await recordCallback("/api/v3/hiu/health-information/on-request", body, {
        requestId,
        transactionId: transactionId ?? undefined,
        status: sessionStatus,
        error: body.error?.message,
    });
    return logAndAck("hi-on-request", body);
}

export const onHealthInformationTransfer = async (body: TransferBody) => {
  const transactionId = body.transactionId;
  if (transactionId) {
    const dataReq = await prisma.abdmHiuDataRequest.findUnique({ where: { transactionId } });
    if (dataReq) {
      await prisma.abdmHiuHealthRecord.create({
        data: {
          transactionId,
          consentArtefactId: dataReq.artefactId ?? undefined, // link for revoke/erase cleanup
          encryptedData: body as any,                         // whole raw bundle, decrypt later
        },
      });
      await prisma.abdmHiuDataRequest.update({
        where: { transactionId },
        data: { status: "TRANSFERRED" },
      });

      // HIU acknowledges receipt back to ABDM (notifier HIU, per-careContext hiStatus)
      const entries = (body.entries as { careContextReference?: string }[] | undefined) ?? [];
      const refs = [...new Set(entries.map((e) => e.careContextReference).filter(Boolean) as string[])];
      if (dataReq.artefactId) {
        try {
          await notifyHealthInformation({
            notification: {
              consentId: dataReq.artefactId,
              transactionId,
              doneAt: new Date().toISOString(),
              notifier: { type: "HIU", id: abdmConfig.hiuId },
              statusNotification: {
                sessionStatus: "OK",
                hipId: abdmConfig.hipId,
                statusResponses: refs.map((careContextReference) => ({
                  careContextReference,
                  hiStatus: "OK",
                  description: "Received",
                })),
              },
            },
          });
        } catch (e) {
          console.log("hiu receipt notify failed", transactionId, e);
        }
      }
    }
  }
  await recordCallback("/api/v3/hiu/health-information/transfer", body, { transactionId: transactionId ?? undefined });
  return logAndAck("hi-transfer", body);
};
