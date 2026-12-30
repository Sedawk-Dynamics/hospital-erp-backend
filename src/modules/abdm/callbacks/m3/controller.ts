import { sendResponse } from "../../../../shared/apiResponse";
import { Request, Response, NextFunction } from "express";
import * as service from './service';

export const onConsentRequestInit=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.onConsentRequestInit(req.body );
        sendResponse({res,statusCode:200,message:"Consent reuqest initted successfullt",data:result})
    } catch (error) {
        next(error)
    }
}

export const onConsentRequestStatus=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.onConsentRequestStatus(req.body);
        sendResponse({res,statusCode:200,message:"Consent status callback received",data:result})
    } catch (error) {
        next(error)
    }
}

export const onConsentRequestNotify=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const requestId=req.headers['request-id'] as string | undefined;
        const result=await service.onConsentRequestNotify(req.body,requestId);
        sendResponse({res,statusCode:200,message:"Consent notify callback received",data:result})
    } catch (error) {
        next(error)
    }
}


export const onConsentFetch=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.onConsentFetch(req.body);
        sendResponse({res,statusCode:200,message:"Consent fetch callback received",data:result})
    } catch (error) {
        next(error)
    }
}

export const onHealthInformationRequest=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.onHealthInformationRequest(req.body);
        sendResponse({res,statusCode:200,message:"Health information request callback received",data:result})
    } catch (error) {
        next(error)
    }
}

// Encrypted health records pushed by the HIP to our dataPushUrl.
export const onHealthInformationTransfer=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.onHealthInformationTransfer(req.body);
        sendResponse({res,statusCode:200,message:"Health information transfer received",data:result})
    } catch (error) {
        next(error)
    }
}