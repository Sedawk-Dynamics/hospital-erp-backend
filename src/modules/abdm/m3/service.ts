import { abdmRequest } from "../core/abdm-client";
import { abdmConfig } from "../core/config";
import { generateKeyMaterial } from "../core/key-material";
import { toAbdmError } from "../core/errors";
import { prisma } from '../../../config/database';
import { consentDetailsType, ConsentRequestStatusType, ConsentRequestType, HealthInformationNotifyType, HealthInformationRequestType, HiuOnNotifyType } from "./validation";
import { error } from "console";
import { getAbdmCard } from "../m1/service";
import { randomUUID } from "crypto";
import { AppError } from "../../../shared/appError";
import { patient } from "../callbacks/m2/util/fhirInputs";

// purpose code → ABDM's required matching text
const PURPOSE_TEXT: Record<string, string> = {
  CAREMGT: "Care Management",
  BTG: "Break the Glass",
  PUBHLTH: "Public Health",
  HPAYMT: "Healthcare Payment",
  DSRCH: "Disease Specific Healthcare Research",
  PATRQT: "Self Requested",
};

export const requestConsent = async (data: ConsentRequestType,userId:string) => {
  // caller may override; otherwise fall back to the facility's configured ids
  const hiuId = data.hiuId || abdmConfig.hiuId;
  const hipId = data.hipId || abdmConfig.hipId;

  const requestId=randomUUID();
  const user=await prisma.user.findUnique({where:{id:userId}});
  const userName=[user?.firstName, user?.lastName].filter(Boolean).join(" ");
  try {
    const res = await abdmRequest({
      method: "POST",
      url: `${abdmConfig.gatewayURl}/api/hiecm/consent/v3/request/init`,
      headers:{
        'X-CM-ID':"sbx",
        "REQUEST-ID":requestId
      },
      data: {
        consent: {
          purpose: { code: data.purposeCode, text: PURPOSE_TEXT[data.purposeCode], refUri: abdmConfig.refUri },
          patient: { id: data.abhaAddress },
          hip: { id: hipId },
          hiu: { id: hiuId },
          careContexts: [],
          requester: {
            name: userName,
            identifier: { value: abdmConfig.requesterIdValue, type: abdmConfig.requesterIdType, system: abdmConfig.refUri },
          },
          hiTypes: data.hiTypes,
          permission: {
            accessMode: "VIEW",                         // backend default
            dateRange: { from: data.from, to: data.to },
            dataEraseAt: data.dataEraseAt,
            frequency: { unit: "DAY", value: 1, repeats: 0 },   // backend default
          },
        },
      },
    });

    const patient=await prisma.patient.findFirst({where:{abhaAddress:data.abhaAddress}});
    if(!patient)throw new AppError("patient not found",404);

    await prisma.abdmHiuConsentRequest.create({
      data:{
        patientId:patient.id,
        requestedBy:userId,
        requestId:requestId,
        hiuId:hiuId,
        status:"REQUESTED",
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error);
  }
};


// read the locally-stored consent status for a patient (latest request first).
// the on-notify callback flips REQUESTED → GRANTED/DENIED; this just reflects it.
export const patientConsentStatus=async(patientId:string)=>{
  const row=await prisma.abdmHiuConsentRequest.findFirst({
    where:{patientId},
    orderBy:{createdAt:"desc"},
    select:{status:true,requestId:true,consentRequestId:true,artefactIds:true,updatedAt:true},
  });
  if(!row) return { status:null };     // no consent ever requested → UI shows "Fetch from ABHA"
  return {
    status:row.status,                 // REQUESTED | GRANTED | DENIED | EXPIRED | REVOKED
    requestId:row.requestId,
    consentRequestId:row.consentRequestId,
    artefactIds:row.artefactIds,
    updatedAt:row.updatedAt,
  };
}

export const consentRequestStatus=async(data:ConsentRequestStatusType)=>{
  try {
    const res=await abdmRequest({
      method:"POST",
      url:`${abdmConfig.gatewayURl}/api/hiecm/consent/v3/request/status`,
      headers:{
        "X-CM-ID":"sbx",
        "X-HIU-ID":data.hiuId
      },
      data:{
        consentRequestId:data.consentRequestId
      }
    })
    return res;
  } catch (error) {
      throw toAbdmError(error);
  }
}


export const hiuOnNotify=async(data:HiuOnNotifyType)=>{
  try {
    const res=await abdmRequest({
      method:"POST",
      url:`${abdmConfig.gatewayURl}/api/hiecm/consent/v3/request/hiu/on-notify`,
      headers:{
        "X-CM-ID":"sbx"
      },
      data:{
        acknowledgement:data.acknowledgement ?? [],
        error:data.error,
        response:data.response
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}

export const consentDetails=async(data:consentDetailsType)=>{
  try {
    const res=await abdmRequest({
      method:"POST",
      url:`${abdmConfig.gatewayURl}/api/hiecm/consent/v3/fetch`,
      headers:{
        "X-CM-ID":"sbx",
        "X-HIU-ID":data.hiuId,
      },
      data:{
        consentId:data.consentId
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


export const requestHealthInformation=async(data:HealthInformationRequestType)=>{
  const requestId=randomUUID();
  const hiuId = data.hiuId || abdmConfig.hiuId;
  const {privateKey,nonce, keyMaterial } = generateKeyMaterial();

  // Derive the patient from the consent chain (never trust a client-sent patientId).
  const artefact = await prisma.abdmHiuConsentArtefact.findUnique({
    where: { artefactId: data.consentId },
    include: { consentRequest: true },
  });
  if (!artefact) throw new Error(`No consent artefact found for ${data.consentId}`);
  const patientId = artefact.consentRequest.patientId;

  try {
    const res=await abdmRequest({
      method:"POST",
      url:`${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/request`,
      headers:{
        "REQUEST-ID":requestId,
        "X-CM-ID":"sbx",
        "X-HIU-ID":hiuId
      },
      data:{
        hiRequest:{
          consent:{
            id:data.consentId
          },
          dateRange:{
            from :data.from,
            to:data.to
          },
          dataPushUrl: `${abdmConfig.callbackBaseUrl}/api/v3/hiu/health-information/transfer`,
          keyMaterial,
        }
      }
    })
    await prisma.abdmHiuDataRequest.create({
      data:{
        patientId,                                                   // derived from the consent
        artefactId:data.consentId,                                   // what we requested, not the 202 body
        requestId,
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), // KeyObject → PEM string
        nonce,
        dataPushUrl:`${abdmConfig.callbackBaseUrl}/api/v3/hiu/health-information/transfer`,
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error);
  }
}


export const notifyHealthInformation=async(data:HealthInformationNotifyType)=>{
  try {
    const res=await abdmRequest({
      method:"POST",
      url:`${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/notify`,
      headers:{
        "X-CM-ID":"sbx",
      },
      data:{
        notification:data.notification,
      }
    })
    return res;
  } catch (error) {
    throw toAbdmError(error)
  }
}


export const healthInformationRequestStatus=async(transactionId:string)=>{
  try {
    const res=await abdmRequest({
      method:"GET",
      url:`${abdmConfig.gatewayURl}/api/hiecm/data-flow/v3/health-information/request/status/${transactionId}`,
      headers:{"X-CM-ID":"sbx"}
    })
    return res;
  } catch (error) {
    throw toAbdmError(error);
  }
}


export const fetchDataRequestStatus=async(patientId:string)=>{
  // latest fetch attempt for this patient
  const dataRequest = await prisma.abdmHiuDataRequest.findFirst({
    where: { patientId },
    orderBy: { createdAt: "desc" },
    select: { status: true, transactionId: true, createdAt: true },
  });
  if (!dataRequest) return { status: "NONE" };

  // data actually delivered?
  const received = dataRequest.transactionId
    ? await prisma.abdmHiuHealthRecord.count({ where: { transactionId: dataRequest.transactionId } })
    : 0;

  return {
    status: dataRequest.status,        // REQUESTED | TRANSFERRED | ...
    received: received > 0,
    recordCount: received,
    requestedAt: dataRequest.createdAt,
  };
}










































































