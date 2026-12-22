import { AuthenticatedRequest } from "../../../shared/types";
import { NextFunction } from "express";
import { Response } from "express";
import * as service from './service';
import { sendResponse } from "../../../shared/apiResponse";
import { abhaAddressType, sendAadharOtpType, sendMobileOtpType, verifyAadharOtpType, verifyMobileOtpType } from "./validation";
import { getToken } from "../core/gateway-token";

export const sendAadhaarOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.sendAadharOtp(req.body as sendAadharOtpType);
        sendResponse({res,statusCode:200,message:"Aadhar OTP sent successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const verifyAadhaarOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.verifyAadhaarOtp(req.body as verifyAadharOtpType);
        sendResponse({res,statusCode:200,message:"Aadhar OTP verified successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const sendMobileOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.sendMobileOtp(req.body as sendMobileOtpType);
        sendResponse({res,statusCode:200,message:"Mobile OTP sent successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const verifyMobileOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.verifyMobileOtp(req.body as verifyMobileOtpType);
        sendResponse({res,statusCode:200,message:"Mobile OTP verified successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const getAddressSuggestions=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const suggestions=await service.getAddressSuggestions(req.query.txnId as string);
        sendResponse({res,statusCode:200,message:"Abha address suggestions fetched successfully",data:suggestions})
    } catch (error) {
        next(error)
    }
}

export const createAbhaAddress=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.createAbhaAddress(req.body as abhaAddressType);
        sendResponse({res,statusCode:200,message:"Abha address created successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const getProfile=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const token=req.headers['x-token'] as string;
        const result=await service.getProfile(token);
        sendResponse({res,statusCode:200,message:"Profile fetched successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const getAbdmCard=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const token=req.headers['x-token'] as string;
        const result=await service.getAbdmCard(token);
        res.set('Content-Type',"image/png");
        res.send(Buffer.from(result))
    } catch (error) {
        next(error)
    }
}

export const downloadAbhaCard = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const token = req.headers['x-token'] as string;
    const pdf = await service.downloadAbhaCard(token);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', 'attachment; filename="abha-card.pdf"');  // triggers download
    res.send(Buffer.from(pdf));
  } catch (error) { next(error); }
};