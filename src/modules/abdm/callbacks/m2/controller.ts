import { NextFunction, Request, Response } from "express";
import * as service from './service';
import { sendResponse } from "../../../../shared/apiResponse";

export const onGenerateToken=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.onGenerateToken(req.body);
        sendResponse({res,statusCode:200,message:"Token received successfully",data:result});
    } catch (error) {
        next(error)
    }
}

export const onCarecontext=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.onCarecontext(req.body);
        sendResponse({res,statusCode:200,message:"Care context link successfully",data:result});
    } catch (error) {
        next(error)
    }
}

export const contextOnNotify=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.contextOnNotify(req.body);
        sendResponse({res,statusCode:200,message:"Context notify acknowledged",data:result});
    } catch (error) {
        next(error)
    }
}

export const smsNotify=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const result=await service.smsNotify(req.body);
        sendResponse({res,statusCode:200,message:"Patient sms notify acknowledged",data:result});
    } catch (error) {
        next(error)
    }
}

export const discover=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const requestId=req.headers['request-id']
        const hipId=req.headers['x-hip-id']
        const result=await service.discover(req.body,requestId as string,hipId as string);
        sendResponse({res,statusCode:200,message:"Discover request acknowledged",data:result});
    } catch (error) {
        next(error)
    }
}

export const linkInit=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const requestId=req.headers['request-id'] as string;
        const result=await service.linkInit(req.body,requestId);
        sendResponse({res,statusCode:200,message:"Link init acknowledged",data:result});
    } catch (error) {
        next(error)
    }
}

export const linkConfirm=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const requestId=req.headers['request-id'] ;
        const result=await service.linkConfirm(req.body,requestId as string);
        sendResponse({res,statusCode:200,message:"Link confirm acknowledged",data:result});
    } catch (error) {
        next(error)
    }
}

export const consentHipNotify=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const requestId=req.headers['request-id'] as string;
        const result=await service.consentHipNotify(req.body,requestId);
        sendResponse({res,statusCode:200,message:"Consent notification acknowledged",data:result});
    } catch (error) {
        next(error)
    }
}

export const healthInformationRequest=async(req:Request,res:Response,next:NextFunction)=>{
    try {
        const requestId=req.headers['request-id'] as string;
        const result=await service.healthInformationRequest(req.body,requestId);
        sendResponse({res,statusCode:200,message:"Health information request acknowledged",data:result});
    } catch (error) {
        next(error)
    }
}