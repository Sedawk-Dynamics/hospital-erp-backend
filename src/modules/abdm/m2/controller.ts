import { AuthenticatedRequest } from "../../../shared/types";
import { NextFunction } from "express";
import * as service from './service';
import { sendResponse } from "../../../shared/apiResponse";
import { Response } from "express";
import { consentReqRecievedType, consentReqType, generateTokenType, healthInformationTransferType, linkCarecontextType, linkContextNotifyType, linkContextSmsNotifyType, patientCarecontextSchemaType, patientLinkCarecontextOnconfirmType, patientLinkCarecontextType } from "./validation";

export const generateToken=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.generateToken(req.body as generateTokenType);
        sendResponse({res,statusCode:202,message:"Token request sent successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const linkCarecontext=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.linkCarecontext(req.body as linkCarecontextType);
        sendResponse({res,statusCode:202,message:"Care context link request sent successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const linkContextNotify=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.linkContextNotify(req.body as linkContextNotifyType);
        sendResponse({res,statusCode:202,message:"Care context update notified successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const linkCarecontextSms=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.linkCarecontextSms(req.body as linkContextSmsNotifyType);
        sendResponse({res,statusCode:202,message:"Care context sms notified requested successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const patientCarecontext=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.patientCarecontext(req.body as patientCarecontextSchemaType);
        sendResponse({res,statusCode:202,message:"Patient Care context data fetched successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const patientLinkCarecontext=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.patientLinkCarecontext(req.body as patientLinkCarecontextType);
        sendResponse({res,statusCode:202,message:"Patient Care context link successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const patientLinkCarecontextOnconfirm=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.patientLinkCarecontextOnconfirm(req.body as patientLinkCarecontextOnconfirmType);
        sendResponse({res,statusCode:202,message:"Patient Care context link successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const consentRequestNotify=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.consentRequestNotify(req.body as consentReqType);
        sendResponse({res,statusCode:202,message:"Consent request notification fetched successfully",data:result})
    } catch (error) {
        next(error)
    }
}


export const consentRequestReceivedNotify=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.consentRequestReceivedNotify(req.body as consentReqRecievedType);
        sendResponse({res,statusCode:202,message:"Consent request acknowledged successfully",data:result})
    } catch (error) {
        next(error)
    }
}


export const healthInformationTransferNotify=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.healthInformationTransferNotify(req.body as healthInformationTransferType);
        sendResponse({res,statusCode:202,message:"Health Information transfer status sent successfully",data:result})
    } catch (error) {
        next(error)
    }
}