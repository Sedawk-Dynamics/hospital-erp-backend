import axios from "axios";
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
import { generateKeyMaterial, encryptBundle } from "../fidelius/encryption";
import { buildPatientCareContexts, fetchRecordsForReferences } from "./util/careContextBuilder";
import * as fhirInput from "../callbacks/m2/util/fhirInputs";
import { fhirRoutes } from "@/modules/fhir/fhir.routes";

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
    const smsRequestId = randomUUID()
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



export const fetchPatientsRecords = async (tenantId: string, patientId: string) => {
    const patient = await prisma.patient.findFirst({ where: { id: patientId, tenantId } });
    if (!patient) throw new AppError('Patient not found', 404);

    const careContext = await buildPatientCareContexts(patientId);
    const Ids = careContext.map((a) => a.referenceNumber);

    const linked = await prisma.abdmCareContext.findMany({
        where: { patientId, careContextReference: { in: Ids } },
        select: { careContextReference: true, linkedAt: true }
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

    const careContext = dataDetails.careContexts;
    const hiType = dataDetails.hiTypes;
    const dateFrom = dataDetails.dateFrom;
    const dateTo = dataDetails.dateTo;

    const patientId = dataDetails.patientId;
    if (!patientId) throw new AppError('Consent has no resolved patient', 400);

    const references = ((careContext as any[]) ?? [])
        .map((c) => c?.careContextReference)
        .filter((r): r is string => !!r);

    const effFrom = [from, dateFrom].filter(Boolean).sort((a, b) => +new Date(a!) - +new Date(b!)).pop() ?? null;
    const effTo = [to, dateTo].filter(Boolean).sort((a, b) => +new Date(a!) - +new Date(b!)).shift() ?? null;
    const encounters = await fetchRecordsForReferences(patientId, references, effFrom, effTo);


    const patientInput = await fhirInput.patient(patientId);
    if (!patientInput) throw new AppError('Patient not found', 404);
    const patientRow = await prisma.patient.findUnique({ where: { id: patientId }, select: { tenantId: true } });
    const organizationInput = patientRow ? await fhirInput.organization(patientRow.tenantId) : undefined;

    // one HIP key for the whole transfer — all entries encrypt with it, one keyMaterial is sent
    const hip = generateKeyMaterial();

    const bundles: { reference: string; hiType: string; bundle: unknown }[] = [];

    for (const a of encounters) {
        // the visit that owns this encounter's clinical rows (OPD: the reference; IPD: the admission's visit)
        const visitId = a.visit?.id;
        if (!visitId) continue;

        if (a.kind === 'OPD') {
            const bundle = bundleBuilders.OPConsultation({
                date: a.visit?.createdAt?.toISOString(),
                patient: patientInput,
                practitioner: (await fhirInput.practitioner(visitId)) ?? { firstName: 'Attending' },
                organization: organizationInput,
                medicalHistory: await fhirInput.pastMedicalHistory(patientId),
                medications: await fhirInput.medications(visitId, effFrom, effTo),
                chiefComplaints: await fhirInput.chiefComplaints(visitId),
                allergies: await fhirInput.allergies(patientId),
                investigations: await fhirInput.investigations(visitId),
                followUps: await fhirInput.followUps(visitId),
            });
            bundles.push({ reference: a.reference, hiType: 'OPConsultation', bundle });
        } else if (a.kind === 'IPD') {
            const bundle = bundleBuilders.DischargeSummary({
                date: a.admission?.admissionDate?.toISOString(),
                patient: patientInput,
                practitioner: (await fhirInput.practitioner(visitId)) ?? { firstName: 'Attending' },
                organization: organizationInput,
                encounter: {
                    start: a.admission?.admissionDate?.toISOString(),
                    end: a.discharge?.createdAt?.toISOString(),
                },
                chiefComplaints: await fhirInput.ipChiefComplaint(a.admission?.id ?? ''),
                medicalHistory: await fhirInput.pastMedicalHistory(patientId),
                medications: await fhirInput.medications(visitId, effFrom, effTo),
                investigations: (await fhirInput.diagnosticReports(visitId, effFrom, effTo)).map((r) => ({
                    test: r.report.test,
                    conclusion: "conclusion" in r.report ? r.report.conclusion : undefined,
                })),
                carePlans: await fhirInput.carePlan(a.admission?.id ?? ""),
                procedures: await fhirInput.procedureSummary(a.admission?.id ?? ""),
                documents: await fhirInput.dischargeDocument(a.admission?.id ?? ""),
            });
            bundles.push({ reference: a.reference, hiType: 'DischargeSummary', bundle });
        }

        const meds = await fhirInput.medications(visitId, effFrom, effTo);
        const rxPatient = await fhirInput.patientForPrescription(patientId);
        if (meds.length && rxPatient) {
            const doc = await fhirInput.practitioner(visitId);
            bundles.push({
                reference: a.reference,
                hiType: 'Prescription',
                bundle: bundleBuilders.Prescription({
                    date: a.visit?.createdAt?.toISOString(),
                    patient: rxPatient,
                    practitioner: {
                        firstName: doc?.firstName ?? 'Attending',
                        lastName: doc?.lastName ?? '',
                        licenseNumber: doc?.licenseNumber,
                    },
                    medications: meds,
                    conditions: (await fhirInput.diagnosis(visitId)).map((d) => ({
                        name: d.text,
                        snomedCode: d.snomedCode,
                    })),
                }),
            });
        }

        // DiagnosticReport — one bundle per lab order / imaging request on this visit
        const reports = await fhirInput.diagnosticReports(visitId, effFrom, effTo);
        for (const r of reports) {
            const bundle = bundleBuilders.DiagnosticReport({
                patient: patientInput,
                date: r.date,
                interpreter: r.interpreter,
                report: r.report,
                lab: r.lab,
                observations: "observations" in r ? r.observations : undefined,
                attachments: r.attachments,
            });
            bundles.push({ reference: a.reference, hiType: 'DiagnosticReport', bundle });
        }

        // WellnessRecord — the visit's vitals as one bundle
        const vitalSigns = await fhirInput.vitals(visitId, effFrom, effTo);
        if (vitalSigns.length) {
            bundles.push({
                reference: a.reference,
                hiType: 'WellnessRecord',
                bundle: bundleBuilders.WellnessRecord({
                    date: a.visit?.createdAt?.toISOString(),
                    patient: patientInput,
                    author: (await fhirInput.practitioner(visitId)) ?? undefined,



                    vitalSigns,
                }),
            });
        }

        // Invoice — one bundle per bill on this encounter
        for (const bill of a.bills) {
            const inv = await fhirInput.invoice(bill.id);
            if (!inv) continue;
            const bundle = bundleBuilders.Invoice({
                patient: patientInput,
                date: inv.date,
                biller: inv.biller,
                invoice: inv.invoice,
                lineItems: inv.lineItems,
            });
            bundles.push({ reference: a.reference, hiType: 'Invoice', bundle });
        }
    }

    // HealthDocument — patient-level uploaded clinical files (referral/external/other),
    // filtered by consent date range; attached to the first care-context reference.
    const docRef = references[0];
    if (docRef) {
        const docFrom = effFrom ? new Date(effFrom).toISOString() : null;
        const docTo = effTo ? new Date(effTo).toISOString() : null;
        for (const d of await fhirInput.healthDocuments(patientId, docFrom, docTo)) {
            const bundle = bundleBuilders.HealthDocumentRecord({
                date: d.date,
                patient: patientInput,
                author: d.author,
                documents: [d.document],
            });
            bundles.push({ reference: docRef, hiType: 'HealthDocument', bundle });
        }
    }

    // encrypt every bundle with the one HIP key → ABDM transfer entries (one keyMaterial for all)
    let keyMaterial;
    const entries = bundles.map((b) => {
        const enc = encryptBundle(JSON.stringify(b.bundle), hip, hiuPublicKey, hiuNonce);
        keyMaterial = enc.keyMaterial;
        return {
            careContextReference: b.reference,
            content: enc.encryptedData,
            media: 'application/fhir+json',
            checksum: createHash('md5').update(enc.encryptedData).digest('hex'),
        };
    });

    // unique care-context references, for the per-context status in the notify
    const refs = [...new Set(entries.map((e) => e.careContextReference))];

    // HIP → gateway data-flow notify (TRANSFERRED/FAILED)
    const notify = (sessionStatus: 'TRANSFERRED' | 'FAILED', hiStatus: 'DELIVERED' | 'ERRORED', description: string) =>
        abdmRequest({
            method: 'POST',
            url: `${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/notify`,
            headers: { 'X-CM-ID': 'sbx', 'REQUEST-ID': randomUUID() },
            data: {
                notification: {
                    consentId,
                    transactionId,
                    doneAt: new Date().toISOString(),
                    notifier: { type: 'HIP', id: abdmConfig.hipId },
                    statusNotification: {
                        hipId: abdmConfig.hipId,
                        sessionStatus,
                        statusResponses: refs.map((careContextReference) => ({ careContextReference, hiStatus, description })),
                    },
                },
            },
        });

    try {
        await axios.post(
            dataPushUrl,
            { pageNumber: 1, pageCount: 1, transactionId, entries, keyMaterial },
            { headers: { 'REQUEST-ID': randomUUID(), 'TIMESTAMP': new Date().toISOString() } },
        );
        await notify('TRANSFERRED', 'DELIVERED', 'Data delivered');
        await prisma.abdmHipDataPush.update({ where: { transactionId }, data: { status: 'TRANSFERRED' } });
    } catch (error) {
        await notify('FAILED', 'ERRORED', 'Data push failed').catch(() => { });
        await prisma.abdmHipDataPush.update({ where: { transactionId }, data: { status: 'FAILED' } }).catch(() => { });
        throw toAbdmError(error);
    }

    return { transactionId, entriesCount: entries.length };
}
