import { Gender } from "@prisma/client";
import { abdmRequest } from "../core/abdm-client";
import { abdmConfig } from "../core/config";
import { toAbdmError } from "../core/errors";
import { consentReqRecievedType, consentReqType, generateTokenType, healthInformationTransferType, linkCarecontextType, linkContextNotifyType, linkContextSmsNotifyType, patientCarecontextSchemaType, patientLinkCarecontextOnconfirmType, patientLinkCarecontextType } from "./validation";
import { randomUUID, createHash } from "node:crypto";
import { prisma } from "../../../config/database";
import { AppError } from "../../../shared/appError";
import { sendLinkOtp } from "./otp";
import { getToken } from "../core/gateway-token";
import { bundleBuilders } from "../fhir";
import { encryptBundle } from "../fidelius/encryption";
import { buildPatientCareContexts } from "./util/careContextBuilder";

// TODO (loader): map a care context + hiType to the right builder's input by
// reading the patient's records from our DB. Stub until the loaders are built.
const loadCareContextRecords = async (
    _careContext: any,
    _hiType: keyof typeof bundleBuilders,
    _consent: any,
    _from: Date | null,
    _to: Date | null
): Promise<any> => {
    throw new AppError("Record loader not implemented yet", 501);
};

export const generateToken = async (data: generateTokenType) => {
    const requestId = randomUUID();


    if (data.abhaAddress) {
        const sixMonthsAgo = new Date(Date.now() - 1000 * 60 * 60 * 24 * 180);
        const existing = await prisma.abdmHipLinkToken.findFirst({
            where: { abhaAddress: data.abhaAddress, linkToken: { not: null }, createdAt: { gte: sixMonthsAgo } },
            orderBy: { createdAt: "desc" },
        });
        if (existing?.linkToken) {
            return { reused: true, message: "Existing link token reused" };
        }
    }

    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/v3/token/generate-token`,
            headers: {
                "X-CM-ID": "sbx",
                "X-HIP-ID": data.hipId,
                "REQUEST-ID": requestId,
            },
            data: {
                abhaNumber: data.abhaNumber,
                abhaAddress: data.abhaAddress,
                name: data.name,
                gender: data.gender,
                yearOfBirth: data.yearOfBirth
            }
        })

        if (data.abhaNumber) {
            const patient = await prisma.patient.findFirst({ where: { abhaNumber: String(data.abhaNumber) } })
            await prisma.abdmHipLinkToken.create({
                data: {
                    requestId,
                    patientId: patient?.id ?? null,
                    abhaAddress: data.abhaAddress,
                    createdAt: new Date(),
                }
            })
        }
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const linkCarecontext = async (data: linkCarecontextType) => {
    const requestId = randomUUID();
    const abhaAddress = data.abhaAddress;
    // The link token arrives server-to-server via the generate-token callback and is
    // stored in abdm_hip_link_token; look up the latest for this patient (never trust the client).
    const tokenRow = abhaAddress
        ? await prisma.abdmHipLinkToken.findFirst({ where: { abhaAddress }, orderBy: { createdAt: "desc" } })
        : null;
    const linkToken = tokenRow?.linkToken;
    if (!linkToken) throw new Error(`No link token found for ${abhaAddress}. Generate a token first.`);
    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/hip/v3/link/carecontext`,
            headers: {
                "X-CM-ID": "sbx",
                "REQUEST-ID": requestId,
                "X-HIP-ID": data.hipId,
                "X-LINK-TOKEN": linkToken
            },
            data: {
                abhaNumber: data.abhaNumber,
                abhaAddress: data.abhaAddress,
                patient: data.patient,
            }
        })

        if (abhaAddress && linkToken) {
            const patient = await prisma.patient.findFirst({ where: { abhaAddress } });

            const token = await prisma.abdmHipLinkToken.findFirst({ where: { linkToken } });
            await prisma.abdmHipCareContextLink.create({
                data: {
                    requestId,
                    abhaAddress,
                    patientId: patient?.id ?? null,
                    hipId: data.hipId,
                    linkTokenId: token?.id,
                    careContexts: data.patient,
                    status: "REQUESTED",
                    createdAt: new Date()
                }
            })
        }
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

// Notify the CM about an update to an already-linked care context.
export const linkContextNotify = async (data: linkContextNotifyType) => {
    try {
        const a = data.notification;
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/hip/v3/link/context/notify`,
            headers: {
                "X-CM-ID": "sbx",
                "X-HIP-ID": data.hipId,
            },
            data: {
                notification: {
                    patient: { id: a.patient },              // wrap string → { id }
                    careContext: a.careContext,
                    hiTypes: a.hiTypes,
                    date: a.date,
                    hip: { id: data.hipId },                 // same value as X-HIP-ID
                }
            }
        })

        // notify succeeded (202) → stamp the flat table so the encounter flips UPDATED → LINKED
        // bump linkedAt = now, so lastUpdated > linkedAt is no longer true on the next fetch
        await prisma.abdmCareContext.updateMany({
            where: {
                abhaAddress: a.patient,
                careContextReference: a.careContext.careContextReference,
            },
            data: { status: "NOTIFIED", notifiedAt: new Date(), linkedAt: new Date() },
        });

        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}


export const linkCarecontextSms = async (data: linkContextSmsNotifyType) => {
    const smsRequestId=randomUUID()
    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/hip/v3/link/patient/links/sms/notify2`,
            headers: {
                "X-CM-ID": "sbx",
                "REQUEST-ID": smsRequestId,
            },
            data: {
                notification: {
                    phoneNo: data.phone,
                    hip: {
                        id: data.hipId,
                        name: data.hipName
                    }
                }
            }
        })

        // stamp the SMS request on the existing care-context-link row (same row as the earlier link)
        if (data.abhaAddress) {
            const link = await prisma.abdmHipCareContextLink.findFirst({
                where: { abhaAddress: data.abhaAddress },
                orderBy: { createdAt: "desc" },
            });
            if (link) {
                await prisma.abdmHipCareContextLink.update({
                    where: { id: link.id },
                    data: { smsRequestId, smsStatus: "REQUESTED" },
                });
            }
        }
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const patientCarecontext = async (data: patientCarecontextSchemaType) => {
    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover`,
            headers: {
                "X-CM-ID": "sbx",
                "X-HIU-ID": data.hiuId,
            },
            data: {
                transactionId: data.transactionId,
                patient: data.patient,
                matchedBy: data.matchedBy,
                response: {
                    requestId: data.requestId
                }
            }
        })

        await prisma.abdmUserCareContextLink.updateMany({
            where: { transactionId: data.transactionId },
            data: {
                careContexts: data.patient,
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const patientLinkCarecontext = async (data: patientLinkCarecontextType) => {
    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/user-initiated-linking/v3/link/care-context/on-init`,
            headers: {
                "X-CM-ID": "sbx",
            },
            data: {
                transactionId: data.transactionId,
                link: {
                    referenceNumber: data.linkReferenceNumber,
                    authenticationType: data.authType,
                    meta: {
                        communicationMedium: data.communicationMedium,
                        communicationHint: data.communicationHint,
                        communicationExpiry: data.communicationExpiry,
                    },
                },
                response: { requestId: data.requestId }
            }
        })

        await prisma.abdmUserCareContextLink.updateMany({
            where: { transactionId: data.transactionId },
            data: { linkRefNumber: data.linkReferenceNumber }
        })

        // send OTP to the patient (stub: fixed OTP; Firebase later)
        await sendLinkOtp(data.linkReferenceNumber);
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const patientLinkCarecontextOnconfirm = async (data: patientLinkCarecontextOnconfirmType) => {
    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/user-initiated-linking/v3/link/care-context/on-confirm`,
            headers: {
                "X-CM-ID": "sbx",
            },
            data: {
                patient: data.patient,
                response: { requestId: data.requestId }
            }
        })

        await prisma.abdmUserCareContextLink.updateMany({
            where: { transactionId: data.transactionId },
            data: { status: "LINKED" }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}


export const consentRequestNotify = async (data: consentReqType) => {
    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/consent/v3/request/hip/on-notify`,
            headers: {
                "X-CM-ID": "sbx",
            },
            data: {
                acknowledgement: data.acknowledgement,
                response: { requestId: data.requestId }
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}


export const consentRequestReceivedNotify = async (data: consentReqRecievedType) => {
    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/hip/on-request`,
            headers: {
                "X-CM-ID": "sbx",
            },
            data: {
                hiRequest: {
                    transactionId: data.transactionId,
                    sessionStatus: data.sessionStatus
                },
                response: { requestId: data.requestId }
            }
        })

        await prisma.abdmHipDataPush.updateMany({
            where: { transactionId: data.transactionId },
            data: { status: "ACKNOWLEDGED" }
        })

        void pushHealthInformation(data.transactionId);
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const healthInformationTransferNotify = async (data: healthInformationTransferType) => {
    try {
        const res = await abdmRequest({
            method: "POST",
            url: `${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/notify`,
            headers: {
                "X-CM-ID": "sbx",
            },
            data: {
                notification: {
                    consentId: data.consentId,
                    transactionId: data.transactionId,
                    doneAt: data.doneAt,
                    notifier: {
                        type: data.notifierType,
                        id: data.notificationId
                    },
                    statusNotification: {
                        sessionStatus: data.sessionStatus,
                        hipId: data.hipId,
                        statusResponses: data.statusResponses
                    }
                }
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}



export const pushHealthInformation = async (transactionId: string) => {
    const dataPushDetails = await prisma.abdmHipDataPush.findUnique({ where: { transactionId } });
    if (!dataPushDetails) throw new AppError('Data push details not found', 404);

    const dataPushUrl = dataPushDetails.dataPushUrl;
    const from = dataPushDetails.dateFrom;
    const to = dataPushDetails.dateTo;
    const keymaterial = dataPushDetails.keyMaterial;
    const consentId = dataPushDetails.consentId;

    const dataDetails = await prisma.abdmHipConsent.findUnique({ where: { consentId } });
    if (!dataDetails) throw new AppError('Consent not found', 404);
    if (dataDetails.status !== 'GRANTED') throw new AppError('Consent not active', 403);

    // HIU's key material from the request callback (public key + nonce)
    const hiuKey = keymaterial as any;
    const hiuPublicKey = hiuKey?.dhPublicKey?.keyValue;
    const hiuNonce = hiuKey?.nonce;
    if (!hiuPublicKey || !hiuNonce) throw new AppError('HIU key material missing', 400);

    // which records the consent allows: [{ patientReference, careContextReference }]
    const careContexts = (dataDetails.careContexts as any[]) ?? [];
    const hiTypes = dataDetails.hiTypes;

    // one page per care context (ABDM: one entry per page, fresh key per page)
    const entries: any[] = [];
    const statusResponses: any[] = [];
    let keyMaterialToSend: any = null;

    for (const cc of careContexts) {
        try {
            // TODO (loader): fetch this care context's records from our DB and map
            // them to the right builder input. hiType decides which builder.
            const hiType = hiTypes[0] as keyof typeof bundleBuilders;
            const builder = bundleBuilders[hiType];
            const recordInput: any = await loadCareContextRecords(cc, hiType, dataDetails, from, to); // TODO
            const bundle = builder(recordInput);

            // serialize → MD5 checksum of PLAINTEXT (hex) → encrypt
            const plaintext = JSON.stringify(bundle);
            const checksum = createHash('md5').update(plaintext).digest('hex');
            const { encryptedData, keyMaterial } = encryptBundle(plaintext, hiuPublicKey, hiuNonce);
            keyMaterialToSend = keyMaterial; // one entry/page → this page's key

            entries.push({
                content: encryptedData,
                media: 'application/fhir+json',
                checksum,
                careContextReference: cc.careContextReference,
            });
            statusResponses.push({
                careContextReference: cc.careContextReference,
                hiStatus: 'DELIVERED',
                description: 'Encrypted and pushed',
            });

            // push this page straight to the HIU's dataPushUrl (outside the gateway)
            const token = await getToken();
            await fetch(dataPushUrl, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    transactionId,
                    pageNumber: 1,
                    pageCount: 1,
                    entries: [entries[entries.length - 1]],
                    keyMaterial: keyMaterialToSend,
                }),
            });
        } catch (err) {
            statusResponses.push({
                careContextReference: cc.careContextReference,
                hiStatus: 'ERRORED',
                description: 'Failed to build/encrypt/push',
            });
        }
    }

    const allOk = statusResponses.every((s) => s.hiStatus === 'DELIVERED');
    const sessionStatus = allOk ? 'TRANSFERRED' : 'FAILED';

    // update our record
    await prisma.abdmHipDataPush.updateMany({
        where: { transactionId },
        data: { status: sessionStatus },
    });

    // notify the gateway the transfer finished
    await abdmRequest({
        method: 'POST',
        url: `${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/notify`,
        headers: { 'X-CM-ID': 'sbx' },
        data: {
            notification: {
                consentId,
                transactionId,
                doneAt: new Date().toISOString(),
                notifier: { type: 'HIP', id: dataDetails.hipId },
                statusNotification: {
                    hipId: dataDetails.hipId,
                    sessionStatus,
                    statusResponses,
                },
            },
        },
    });

    return { transactionId, sessionStatus };
}


export const fetchPatientsRecords=async(tenantId:string,patientId:string)=>{
    const patient = await prisma.patient.findFirst({ where: { id: patientId, tenantId } });
    if (!patient) throw new AppError('Patient not found', 404);

    const careContext = await buildPatientCareContexts(patientId);
    const Ids=careContext.map((a)=>a.referenceNumber);

    const linked=await prisma.abdmCareContext.findMany({
        where:{patientId,careContextReference:{in:Ids}},
        select:{careContextReference:true,linkedAt:true}
    })

    // map encounter reference → when it was last linked (latest row wins)
    const linkedAtByRef = new Map<string, Date>();
    for (const r of linked) {
        const prev = linkedAtByRef.get(r.careContextReference);
        if (!prev || r.linkedAt > prev) linkedAtByRef.set(r.careContextReference, r.linkedAt);
    }

    // NEW = never linked; UPDATED = a record was added after linking; LINKED = up to date.
    return careContext.map((c) => {
        const linkedAt = linkedAtByRef.get(c.referenceNumber);
        const status: 'NEW' | 'LINKED' | 'UPDATED' =
            !linkedAt ? 'NEW' : (c.lastUpdated > linkedAt ? 'UPDATED' : 'LINKED');
        return { ...c, isLinked: !!linkedAt, status };
    });
}





