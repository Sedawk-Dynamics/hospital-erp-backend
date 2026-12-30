import { abdmRequest } from "../core/abdm-client";
import { abdmConfig } from "../core/config";
import { generateKeyMaterial, decryptBundle } from "../fidelius/encryption";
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

  // resolve the patient BEFORE calling ABDM, so we never leave a pending ABDM
  // consent request without a matching local row to receive its callbacks.
  const patient=await prisma.patient.findFirst({where:{abhaAddress:data.abhaAddress}});
  if(!patient)throw new AppError("patient not found",404);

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
  // use the fidelius CLI key (same curve/format the HIP's encrypt expects) — a Node
  // x25519 key (OID 1.3.101.110) is rejected by fidelius when it computes the shared secret.
  const hiuKey = generateKeyMaterial();
  const keyMaterial = {
    cryptoAlg: "ECDH",
    curve: "curve25519",
    dhPublicKey: {
      expiry: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      parameters: "Ephemeral public key",
      keyValue: hiuKey.x509PublicKey,
    },
    nonce: hiuKey.nonce,
  };

  const artefact = await prisma.abdmHiuConsentArtefact.findUnique({
    where: { artefactId: data.consentId },
    include: { consentRequest: true },
  });
  if (!artefact) throw new Error(`No granted consent artefact ${data.consentId}`);


  if (artefact.status !== "GRANTED") {
    throw new AppError(`Consent artefact is ${artefact.status}, not GRANTED`, 409);
  }
  if (artefact.dataEraseAt && artefact.dataEraseAt.getTime() < Date.now()) {
    throw new AppError("Consent has expired (data erase window passed)", 409);
  }

  const patientId = artefact.consentRequest.patientId;

  // clamp the requested window to the granted permission window — ABDM rejects (ABDM-1063)
  // any range outside it, and the grant's `to` froze at approval time.
  const grant = (artefact.permission as { dateRange?: { from?: string; to?: string } } | null)?.dateRange;
  const clampFrom = grant?.from && new Date(data.from) < new Date(grant.from) ? grant.from : data.from;
  const clampTo = grant?.to && new Date(data.to) > new Date(grant.to) ? grant.to : data.to;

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
            from :clampFrom,
            to:clampTo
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
        privateKey: hiuKey.privateKey, // fidelius private key (base64 string)
        nonce: hiuKey.nonce,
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
    transactionId: dataRequest.transactionId,
    received: received > 0,
    recordCount: received,
    requestedAt: dataRequest.createdAt,
  };
}


export const fetchRecievedRecords=async(transactionId:string,patientId:string)=>{
  const record=await prisma.abdmHiuHealthRecord.findFirst({where:{transactionId},orderBy:{receivedAt:"desc"}});
  if(!record)throw new AppError("health records not found",404);

  // the data request holds OUR (HIU) private key + nonce, and the owning patient
  const dataReq=await prisma.abdmHiuDataRequest.findUnique({where:{transactionId}});
  if(!dataReq)throw new AppError("data request not found",404);
  if(patientId && dataReq.patientId!==patientId){
    throw new AppError("records do not belong to this patient",403);
  }
  if(!dataReq.privateKey || !dataReq.nonce){
    throw new AppError("missing key material to decrypt",400);
  }

  const body=record.encryptedData as {
    entries?:{careContextReference?:string;content?:string}[];
    keyMaterial?:{nonce?:string;dhPublicKey?:{keyValue?:string}};
  };
  const entries=body?.entries??[];
  const senderNonce=body?.keyMaterial?.nonce;
  const senderPublicKey=body?.keyMaterial?.dhPublicKey?.keyValue;
  if(!senderNonce || !senderPublicKey){
    throw new AppError("push key material missing on the record",400);
  }

  // decrypt every entry → parsed FHIR bundle
  const bundles=entries.map((e)=>{
    if(!e.content) return {careContextReference:e.careContextReference,bundle:null};
    const json=decryptBundle({
      encryptedData:e.content,
      requesterPrivateKey:dataReq.privateKey!,
      requesterNonce:dataReq.nonce!,
      senderPublicKey,
      senderNonce,
    });
    let bundle:unknown=json;
    try{ bundle=typeof json==="string"?JSON.parse(json):json; }catch{ /* keep raw string */ }
    return {careContextReference:e.careContextReference,bundle};
  });

  return {transactionId,patientId:dataReq.patientId,count:bundles.length,bundles};
}






























































































































