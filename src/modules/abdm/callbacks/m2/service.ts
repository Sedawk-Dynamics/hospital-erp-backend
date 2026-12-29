// M2 (HIP) callbacks. ABDM calls these; log the whole body first, then read it.
import { AppError } from "../../../../shared/appError";
import { Prisma } from "@prisma/client";
import { prisma } from "../../../../config/database";
import { patientCarecontext, pushHealthInformation, consentRequestNotify, consentRequestReceivedNotify } from "../../m2/service";
import { buildPatientCareContexts, toLinkEntries } from "../../m2/util/careContextBuilder";
import { patientLinkCarecontext, patientLinkCarecontextOnconfirm, linkCarecontextSms } from "../../m2/service";
import { patientLinkCarecontextOnconfirmType } from "../../m2/validation";
import { randomUUID, verify } from "crypto";
import { recordCallback } from "../shared";

type OnGenerateTokenBody = {
  abhaAddress?: string;
  linkToken?: string | null;                 // the link token (nullable on failure)
  error?: { code?: string; message?: string } | null;
  message?: string;
  response?: { requestId?: string };         // echoes the generate-token REQUEST-ID
};

type OnCarecontextBody = {
  abhaAddress?: string;
  status?: string;                           // "Successfully Linked care context" | "Failed to link care context" | ...
  error?: { code?: string; message?: string } | null;
  message?: string;
  response?: { requestId?: string };         // echoes the link/carecontext REQUEST-ID
};


type ContextOnNotifyBody = {
  acknowledgement?: { status?: string };       // SUCCESS | ERRORED
  error?: { code?: string; message?: string } | null;
  response?: { requestId?: string };           // echoes the link/context/notify REQUEST-ID
};

type DiscoverBody = {
  transactionId?: string;
  patient?: {
    id?: string;
    verifiedIdentifiers?: { type?: string; value?: string }[];
    unverifiedIdentifiers?: { type?: string; value?: string }[];
    name?: string;
    gender?: string;
    yearOfBirth?: number;
  };
};


type LinkInitBody = {
  transactionId?: string;
  abhaAddress?: string;
  patient?: {
    referenceNumber?: string;
    display?: string;
    careContexts?: { referenceNumber?: string; display?: string }[];
    hiType?: string;
    count?: number;
  }[];
  error?: { code?: string; message?: string } | null;
};

type ConsentHipNotifyBody = {
  notification?: {
    status?: string;                 // GRANTED | REVOKED | EXPIRED | DENIED
    consentId?: string;
    consentDetail?: {
      schemaVersion?: string;
      consentId?: string;
      createdAt?: string;
      patient?: { id?: string };
      careContexts?: { patientReference?: string; careContextReference?: string }[];
      purpose?: { text?: string; code?: string; refUri?: string | null };
      hip?: { id?: string; name?: string; type?: string };
      hiu?: { id?: string; name?: string; type?: string };
      consentManager?: { id?: string };
      requester?: { name?: string; identifier?: { value?: string; type?: string; system?: string } };
      hiTypes?: string[];
      permission?: {
        accessMode?: string;
        dateRange?: { from?: string; to?: string };
        dataEraseAt?: string;
        frequency?: { unit?: string; value?: number; repeats?: number };
      };
    };
    signature?: string;
    grantAcknowledgement?: boolean;
  };
  error?: { code?: string; message?: string } | null;
  response?: { requestId?: string };   // echoes the consent notify REQUEST-ID
};

type HealthInformationRequestBody = {
  transactionId?: string;
  hiRequest?: {
    consent?: { id?: string };
    dateRange?: { from?: string; to?: string };
    dataPushUrl?: string;
    keyMaterial?: {
      cryptoAlg?: string;
      curve?: string;
      dhPublicKey?: { expiry?: string; parameters?: string; keyValue?: string };
      nonce?: string;
    };
  };
};

type LinkConfirmBody = {
  confirmation?: {
    token?: number;              // the OTP the patient entered
    linkRefNumber?: string;      // ties back to the init step
  };
};


const logAndAck = (tag: string, body: unknown) => {
  console.log(`[ABDM ${tag}]`, JSON.stringify(body));
  return { acknowledged: true };
};

export const onGenerateToken = async (data: OnGenerateTokenBody) => {
  const linkToken = data.linkToken;
  const requestId = data.response?.requestId;   // echoes the generate-token REQUEST-ID

  // ABDM does not send abhaAddress back — match the pending row by requestId
  if (linkToken && requestId) {
    const expiry = new Date();
    expiry.setMonth(expiry.getMonth() + 6);

    await prisma.abdmHipLinkToken.update({
      where: { requestId },
      data: { linkToken, expiry },
    });
  }
  return logAndAck("m2 on-generate-token", data);
};

export const onCarecontext = async (data: OnCarecontextBody) => {
  const requestId = data.response?.requestId;
  // Keep ABDM's own status string as-is on the row.
  const status = data.error ? "FAILED" : (data.status ?? "LINKED");
  // Success = ABDM's "Successfully Linked care context" (no error).
  const isLinked = !data.error && !!data.status?.toLowerCase().includes("successfully linked");
  if (requestId) {
    await prisma.abdmHipCareContextLink.updateMany({
      where: { requestId },
      data: { status }
    })

    // On a successful link, index each care context into the flat table
    // (source of truth for "what's linked"). JSON on the link row stays as audit.
    if (isLinked) {
      const link = await prisma.abdmHipCareContextLink.findFirst({ where: { requestId } });
      if (link) {
        let patient = link.patientId
          ? await prisma.patient.findFirst({ where: { id: link.patientId }, select: { id: true, phone: true } })
          : null;
        if (!patient && link.abhaAddress) {
          patient = await prisma.patient.findFirst({ where: { abhaAddress: link.abhaAddress }, select: { id: true, phone: true } });
        }
        const patientId = patient?.id ?? null;
        const groups = (link.careContexts as any[]) ?? [];
        if (patientId) {
          for (const g of groups) {
            const hiType = g?.hiType as string | undefined;
            for (const cc of (g?.careContexts ?? [])) {
              const ref = cc?.referenceNumber as string | undefined;
              if (!hiType || !ref) continue;
              await prisma.abdmCareContext.upsert({
                where: { patientId_careContextReference_hiType: { patientId, careContextReference: ref, hiType } },
                create: { patientId, abhaAddress: link.abhaAddress, careContextReference: ref, hiType, display: cc?.display ?? null, linkMode: "HIP", status: "LINKED", linkedAt: new Date() },
                update: { status: "LINKED", linkedAt: new Date() },
              });
            }
          }
        }

        // Notify the patient by SMS that records were linked (fire-and-forget).
        const phone = patient?.phone?.replace(/\D/g, "").slice(-10);
        if (phone && phone.length === 10) {
          void linkCarecontextSms({
            phone,
            hipId: link.hipId,
            hipName: process.env.ABDM_HIP_NAME ?? "Hospital",
            abhaAddress: link.abhaAddress,
          }).catch(() => { /* non-fatal: SMS is best-effort */ });
        }
      }
    }
  }
  return logAndAck("m2 on-link-carecontext", data)
}

export const contextOnNotify = async (data: ContextOnNotifyBody) => {
  return logAndAck("m2 context-on-notify", data)
}

export const smsNotify = async (data: ContextOnNotifyBody) => {
  const smsRequestId = data.response?.requestId;
  const status = data.acknowledgement?.status;   // SUCCESS | ERRORED
  if (smsRequestId && status) {
    await prisma.abdmHipCareContextLink.updateMany({
      where: { smsRequestId },
      data: { smsStatus: status },
    });
  }
  return logAndAck("m2 patient-sms-notify", data)
}

export const discover = async (data: DiscoverBody, requestId: string, hipId: string) => {
  const transactionId = data.transactionId;
  const abhaAddress = data.patient?.id;
  const patient = await prisma.patient.findFirst({ where: { abhaAddress } });
  const patientId = patient?.id;

  if (transactionId && abhaAddress) {
    await prisma.abdmUserCareContextLink.upsert({
      where: { transactionId },
      create: {
        transactionId,
        abhaAddress,
        patientId,
        requestId,
        status: "DISCOVERED"
      },
      update: {
        abhaAddress,
        patientId,
        requestId
      }
    })
  }

  // auto-reply on-discover with the patient's care contexts (references only)
  if (transactionId && requestId && hipId && patientId) {
    const encounters = await buildPatientCareContexts(patientId);
    const patientName = [patient?.firstName, patient?.lastName].filter(Boolean).join(" ") || patientId;
    const entries = toLinkEntries(patientId, patientName, encounters);
    if (entries.length) {
      // how the patient was identified (echo ABDM's verified identifier types, default MOBILE)
      const matchedBy = (data.patient?.verifiedIdentifiers ?? [])
        .map(i => i.type)
        .filter((t): t is string => !!t);
      await patientCarecontext({
        transactionId,
        requestId,
        hiuId: hipId,                      // X-HIU-ID = the searched facility (from X-HIP-ID header)
        matchedBy: matchedBy.length ? matchedBy : ["MOBILE"],
        patient: entries,
      });
    }
  }
  return logAndAck("m2 care-context-discover", data)
}

export const linkInit = async (data: LinkInitBody, requestId: string) => {
  const transactionId = data.transactionId;
  const status = data.error ? "FAILED" : "INITED";
  if (transactionId) {
    await prisma.abdmUserCareContextLink.updateMany({
      where: { transactionId },
      data: {
        status,
        requestId,
        abhaAddress: data.abhaAddress,        // same as discover; safe overwrite
        careContexts: data.patient,           // chosen subset to link
      }
    })
  }
  const linkReferenceNumber = randomUUID();

  if (transactionId && requestId) {
    await patientLinkCarecontext({
      transactionId, requestId, linkReferenceNumber,
      authType: "MEDIATED", communicationMedium: "MOBILE", communicationHint: "OTP sent to registered mobile", communicationExpiry: new Date(Date.now() + 5 * 60 * 1000).toISOString()
    })
  }
  return logAndAck("m2 link-care-context-init", data)
}

export const linkConfirm = async (data: LinkConfirmBody, requestId: string) => {
  const token = data.confirmation?.token;
  const linkReferenceNumber = data.confirmation?.linkRefNumber;

  if (linkReferenceNumber && token) {
    // sandbox: fixed OTP (in-memory store doesn't survive across init→confirm calls). TODO: Firebase/Redis.
    const otp = String(token) === "123456";
    if (otp) {
      const row = await prisma.abdmUserCareContextLink.findFirst({ where: { linkRefNumber: linkReferenceNumber } });
      if (row?.transactionId && row.patientId) {
        // the chosen encounter references (from the subset stored at link-init)
        const chosenRefs = new Set<string>();
        for (const p of ((row.careContexts ?? []) as any[])) {
          for (const c of (p?.careContexts ?? [])) if (c?.referenceNumber) chosenRefs.add(c.referenceNumber);
        }
        // rebuild the encounters, keep only the chosen ones, then shape for ABDM
        const encounters = await buildPatientCareContexts(row.patientId);
        const chosen = chosenRefs.size ? encounters.filter(e => chosenRefs.has(e.referenceNumber)) : encounters;
        const pt = await prisma.patient.findFirst({ where: { id: row.patientId }, select: { firstName: true, lastName: true } });
        const patientName = [pt?.firstName, pt?.lastName].filter(Boolean).join(" ") || row.patientId;
        const patient = toLinkEntries(row.patientId, patientName, chosen);
        if (patient.length) {
          await patientLinkCarecontextOnconfirm({
            transactionId: row.transactionId,
            patient: patient as patientLinkCarecontextOnconfirmType["patient"],
            requestId,
          });

          // user-initiated link confirmed → record each chosen encounter in the flat table (linkMode USER)
          const abhaAddress = row.abhaAddress ?? "";
          const now = new Date();
          for (const e of chosen) {
            await prisma.abdmCareContext.upsert({
              where: {
                patientId_careContextReference_hiType: {
                  patientId: row.patientId,
                  careContextReference: e.referenceNumber,
                  hiType: e.hiType,
                },
              },
              create: {
                patientId: row.patientId,
                abhaAddress,
                careContextReference: e.referenceNumber,
                hiType: e.hiType,
                display: e.display,
                linkMode: "USER",
                status: "LINKED",
                linkedAt: now,
              },
              update: { status: "LINKED", linkedAt: now },
            });
          }
        }
      }
    }
  }
  return logAndAck("m2 link-care-context-confirm", data)
}

export const consentHipNotify = async (data: ConsentHipNotifyBody, requestId: string) => {
  const n = data.notification;
  const cd = n?.consentDetail;

  const consentId = n?.consentId ?? cd?.consentId;
  const abhaAddress = cd?.patient?.id;
  const status = n?.status;
  const perm = cd?.permission;
  const toDate = (s?: string) => (s ? new Date(s) : null);

  if (consentId && abhaAddress) {
    const patient = await prisma.patient.findFirst({ where: { abhaAddress } });
    const values = {
      status: status ?? "GRANTED",
      abhaAddress,
      patientId: patient?.id ?? null,
      careContexts: cd?.careContexts ?? [],
      hiTypes: cd?.hiTypes ?? [],
      hiuId: cd?.hiu?.id ?? "",
      hipId: cd?.hip?.id ?? "",
      accessMode: perm?.accessMode ?? null,
      dateFrom: toDate(perm?.dateRange?.from),
      dateTo: toDate(perm?.dateRange?.to),
      dataEraseAt: toDate(perm?.dataEraseAt),
      frequency: perm?.frequency ?? undefined,
      purpose: cd?.purpose ?? undefined,
      requester: cd?.requester ?? undefined,
      consentManagerId: cd?.consentManager?.id ?? null,
      signature: n?.signature ?? null,
      consentCreatedAt: toDate(cd?.createdAt),
      raw: cd ?? undefined,
    };
    await prisma.abdmHipConsent.upsert({
      where: { consentId },
      create: { consentId, ...values },
      update: values,
    });
  }

  if (consentId && requestId) {
    try {
      await consentRequestNotify({
        acknowledgement: { status: "OK", consentId },
        requestId,
      });
    } catch (error) {
      console.log("consent-hip on-notify ack failed", consentId, error);
    }
  }

  await recordCallback("/api/v3/consent/request/hip/notify", data, {
    requestId,
    consentId: consentId ?? undefined,
    status: status ?? undefined,
  });

  return logAndAck("m2 consent-hip-notify", data)
}

export const healthInformationRequest = async (data: HealthInformationRequestBody, requestId: string) => {
  const transactionId = data?.transactionId;
  const consentId = data.hiRequest?.consent?.id;
  const from = data.hiRequest?.dateRange?.from;
  const to = data.hiRequest?.dateRange?.to;
  const datapushURL = data.hiRequest?.dataPushUrl;
  const keyMaterial = data.hiRequest?.keyMaterial;

  if (transactionId && consentId && datapushURL && keyMaterial) {
    const values = {
      consentId,
      dataPushUrl: datapushURL,
      dateFrom: from ? new Date(from) : null,
      dateTo: to ? new Date(to) : null,
      keyMaterial: keyMaterial as Prisma.InputJsonValue,
    };
    await prisma.abdmHipDataPush.upsert({
      where: { transactionId },
      create: { transactionId, ...values },
      update: values,
    })
  }

  if (transactionId && requestId) {
    try {
      await consentRequestReceivedNotify({
        transactionId,
        sessionStatus: "ACKNOWLEDGED",
        requestId,
      });
    } catch (error) {
      console.log("hip data-request ack failed", transactionId, error);
    }
  }

  if (transactionId) {
  pushHealthInformation(transactionId).catch((error) =>
    console.log("Hip information push failed", transactionId, error?.stack || error?.message || error),
  );
}

  await recordCallback("/api/v3/hip/health-information/request", data, {
    requestId,
    transactionId: transactionId ?? undefined,
    consentId: consentId ?? undefined,
  });

  return logAndAck("m2 health-information-request", data)
}














