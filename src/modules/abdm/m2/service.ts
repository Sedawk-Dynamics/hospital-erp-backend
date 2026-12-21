import { Gender } from "@prisma/client";
import { abdmRequest } from "../core/abdm-client";
import { abdmConfig } from "../core/config";
import { toAbdmError } from "../core/errors";
import { consentReqRecievedType, consentReqType, generateTokenType, healthInformationTransferType, linkCarecontextType, linkContextNotifyType, linkContextSmsNotifyType, patientCarecontextSchemaType, patientLinkCarecontextOnconfirmType, patientLinkCarecontextType } from "./validation";
import { randomUUID } from "node:crypto";
import { prisma } from "../../../config/database";
import { AppError } from "@/shared/appError";
import { sendLinkOtp } from "./otp";

export const generateToken=async(data:generateTokenType)=>{
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/v3/token/generate-token`,
            headers:{
                "X-CM-ID":"sbx",
                "X-HIP-ID":data.hipId
            },
            data:{
                abhaNumber:data.abhaNumber,
                abhaAddress:data.abhaAddress,
                name:data.name,
                gender:data.gender,
                yearOfBirth:data.yearOfBirth
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const linkCarecontext=async(data:linkCarecontextType)=>{
    const requestId=randomUUID();
    const abhaAddress=data.abhaAddress;
    const linkToken=data.linkToken;
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/hip/v3/link/carecontext`,
            headers:{
                "X-CM-ID":"sbx",
                "REQUEST-ID":requestId,
                "X-HIP-ID":data.hipId,
                "X-LINK-TOKEN":data.linkToken
            },
            data:{
                abhaNumber:data.abhaNumber,
                abhaAddress:data.abhaAddress,
                patient:data.patient,
            }
        })

        if(abhaAddress && linkToken){
            const patient=await prisma.patient.findFirst({where:{abhaAddress}});

            const token=await prisma.abdmLinkToken.findFirst({where:{linkToken}});
            await prisma.abdmHipLinking.create({
                data:{
                    requestId,
                    abhaAddress,
                    patientId:patient?.id ?? null,
                    hipId:data.hipId,
                    linkTokenId:token?.id,
                    careContexts:data.patient,
                    status:"REQUESTED",
                    createdAt:new Date()
                }
            })
        }
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

// Notify the CM about an update to an already-linked care context.
export const linkContextNotify=async(data:linkContextNotifyType)=>{
    try {
        const a=data.notification;
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/hip/v3/link/context/notify`,
            headers:{
                "X-CM-ID":"sbx",
                "X-HIP-ID":data.hipId,
            },
            data:{
                notification:{
                    patient:{ id:a.patient },              // wrap string → { id }
                    careContext:a.careContext,
                    hiTypes:a.hiTypes,
                    date:a.date,
                    hip:{ id:data.hipId },                 // same value as X-HIP-ID
                }
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}


export const linkCarecontextSms=async(data:linkContextSmsNotifyType)=>{
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/hip/v3/link/patient/links/sms/notify2`,
            headers:{
                "X-CM-ID":"sbx",
            },
            data:{
                notification:{
                    phoneNo:data.phone,
                    hip:{
                        id:data.hipId,
                        name:data.hipName
                    }
                }
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const patientCarecontext=async(data:patientCarecontextSchemaType)=>{
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover`,
            headers:{
                "X-CM-ID":"sbx",
                "X-HIU-ID":data.hiuId,
            },
            data:{
                transactionId:data.transactionId,
                patient:data.patient,
                matchedBy:data.matchedBy,
                response:{
                    requestId:data.requestId
                }
            }
        })

        await prisma.abdmUserLinking.updateMany({
            where:{transactionId:data.transactionId},
            data:{
                careContexts:data.patient,
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const patientLinkCarecontext=async(data:patientLinkCarecontextType)=>{
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/user-initiated-linking/v3/link/care-context/on-init`,
            headers:{
                "X-CM-ID":"sbx",
            },
            data:{
                transactionId:data.transactionId,
                link:{
                    referenceNumber:data.linkReferenceNumber,
                    authenticationType:data.authType,
                    meta:{
                        communicationMedium:data.communicationMedium,
                        communicationHint:data.communicationHint,
                        communicationExpiry:data.communicationExpiry,
                    },
                },
                response:{requestId:data.requestId}
            }
        })

        await prisma.abdmUserLinking.updateMany({
            where:{transactionId:data.transactionId},
            data:{linkRefNumber:data.linkReferenceNumber}
        })

        // send OTP to the patient (stub: fixed OTP; Firebase later)
        await sendLinkOtp(data.linkReferenceNumber);
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const patientLinkCarecontextOnconfirm=async(data:patientLinkCarecontextOnconfirmType)=>{
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/user-initiated-linking/v3/link/care-context/on-confirm`,
            headers:{
                "X-CM-ID":"sbx",
            },
            data:{
                patient:data.patient,
                response:{requestId:data.requestId}
            }
        })

        await prisma.abdmUserLinking.updateMany({
            where:{transactionId:data.transactionId},
            data:{status:"LINKED"}
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}


export const consentRequestNotify=async(data:consentReqType)=>{
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/consent/v3/request/hip/on-notify`,
            headers:{
                "X-CM-ID":"sbx",
            },
            data:{
                acknowledgement:data.acknowledgement,
                response:{requestId:data.requestId}
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}


export const consentRequestReceivedNotify=async(data:consentReqRecievedType)=>{
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/hip/on-request`,
            headers:{
                "X-CM-ID":"sbx",
            },
            data:{
                hiRequest:{
                    transactionId:data.transactionId,
                    sessionStatus:data.sessionStatus
                },
                response:{requestId:data.requestId}
            }
        })

        await prisma.abdmHipDataRequest.updateMany({
            where:{transactionId:data.transactionId},
            data:{status:"ACKNOWLEDGED"}
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}

export const healthInformationTransferNotify=async(data:healthInformationTransferType)=>{
    try {
        const res=await abdmRequest({
            method:"POST",
            url:`${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/notify`,
            headers:{
                "X-CM-ID":"sbx",
            },
            data:{
                notification:{
                    consentId:data.consentId,
                    transactionId:data.transactionId,
                    doneAt:data.doneAt,
                    notifier:{
                        type:data.notifierType,
                        id:data.notificationId
                    },
                    statusNotification:{
                        sessionStatus:data.sessionStatus,
                        hipId:data.hipId,
                        statusResponses:data.statusResponses
                    }
                }
            }
        })
        return res;
    } catch (error) {
        throw toAbdmError(error)
    }
}




