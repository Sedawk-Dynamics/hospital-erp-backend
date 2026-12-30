import { AuthenticatedRequest } from "../../../shared/types";
import { NextFunction } from "express";
import { Response } from "express";
import { consentDetailsType, ConsentRequestStatusType, ConsentRequestType, HealthInformationNotifyType, HealthInformationRequestType, HiuOnNotifyType } from "./validation";
import * as service from './service';
import { sendResponse } from "../../../shared/apiResponse";
import { responseEncoding } from "node_modules/axios/index.cjs";

export const requestConsent=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const userId=req.user?.userId as string;
        const result=await service.requestConsent(req.body as ConsentRequestType,userId);
        sendResponse({res,statusCode:202,message:"Consent Requested successfully",data:result});
    } catch (error) {
        next(error)
    }
}


export const consentRequestStatus=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.consentRequestStatus(req.body as ConsentRequestStatusType );
        sendResponse({res,statusCode:202,message:"Consent Status Fetched successfully",data:result});
    } catch (error) {
        next(error)
    }
}

export const patientConsentStatus=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.patientConsentStatus(req.params.patientId as string);
        sendResponse({res,statusCode:200,message:"Consent status fetched successfully",data:result});
    } catch (error) {
        next(error)
    }
}

export const hiuOnNotify=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.hiuOnNotify(req.body as HiuOnNotifyType );
        sendResponse({res,statusCode:202,message:"HIU notification fetched successfully",data:result});
    } catch (error) {
        next(error);
    }
}

export const consentDetails=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.consentDetails(req.body as consentDetailsType );
        sendResponse({res,statusCode:202,message:"Consent Details successfully",data:result});
    } catch (error) {
        next(error)
    }
}

export const requestHealthInformation=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.requestHealthInformation(req.body as HealthInformationRequestType)
        sendResponse({res,statusCode:202,message:"Health information request sent successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const notifyHealthInformation=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
       const result=await service.notifyHealthInformation(req.body as HealthInformationNotifyType)
       sendResponse({res,statusCode:202,message:"Health information notification sent successfully",data:result}) 
    } catch (error) {
        next(error)
    }
}

export const healthInformationRequestStatus=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const transactionId=req.params.transactionId as string;
        const result=await service.healthInformationRequestStatus(transactionId);
        sendResponse({res,statusCode:200,message:"Health information request status fetched successfully",data:result}) 
    } catch (error) {
        next(error)
    }
}

export const fetchDataRequestStatus=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const patientId=req.params.patientId as string;
        const result=await service.fetchDataRequestStatus(patientId);
        sendResponse({res,statusCode:200,message:"Health information data request status fetched sucsessfully",data:result});
    } catch (error) {
        next(error)
    }
}

export const fetchRecievedRecords=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const transactionId=req.params.transactionId as string;
        const patientId=req.query.patientId as string;
        const result=await service.fetchRecievedRecords(transactionId,patientId);
        sendResponse({res,statusCode:200,message:"Pushed Health Records fetched successfully",data:result})
    } catch (error) {
        next(error)
    }
}