import { AuthenticatedRequest } from "../../../shared/types";
import { NextFunction } from "express";
import { Response } from "express";
import * as service from './service';
import { sendResponse } from "../../../shared/apiResponse";
import { abhaAddressType, fetchAuthMethodsType, loginAadharNumberType, loginAbhaNumberType, loginMobileOtpType, selectAbhaType, sendAadharOtpType, sendMobileOtpType, verifyAadharOtpType, verifyLoginMobileOtpType, verifyMobileOtpType } from "./validation";
import { getToken } from "../core/gateway-token";
import { responseEncoding } from "node_modules/axios/index.cjs";
import { newPriceConflicts } from "@/modules/lab/lab-price-guard";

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

export const loginWithMobileNumber=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.loginWithMobileNumber(req.body as loginMobileOtpType);
        sendResponse({res,statusCode:200,message:"Otp sent successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const verifyMobilePhoneOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.verifyMobilePhoneOtp(req.body as verifyLoginMobileOtpType);
        sendResponse({res,statusCode:200,message:"Otp verified successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const selectAbha=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.selectAbha(req.body as selectAbhaType);
        sendResponse({res,statusCode:200,message:"Profile verified successfully",data:result})
    } catch (error) {
        next(error)
    }
}



export const loginAbhaNumber=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.loginAbhaNumber(req.body as loginAbhaNumberType);
        sendResponse({res,statusCode:200,message:"Otp sent successfully to aadhar number successfully",data:result})
    } catch (error) {
        next(error)
    }
}


export const veriyAbhaNumber=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.veriyAbhaNumber(req.body as any);
        sendResponse({res,statusCode:200,message:"Abha number verified successfully",data:result})
    } catch (error) {
        next(error)
    }
}


export const loginAbhaNumberMobile=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.loginAbhaNumberMobile(req.body as loginAbhaNumberType);
        sendResponse({res,statusCode:200,message:"Otp sent to mobile  successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const veriyAbhaNumberMobile=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.veriyAbhaNumberMobile(req.body as any);
        sendResponse({res,statusCode:200,message:"Abha number verified successfully",data:result})
    } catch (error) {
        next(error)
    }
}


export const fetchAuthMethods=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.fetchAuthMethods(req.body as fetchAuthMethodsType);
        sendResponse({res,statusCode:200,message:"Abha address auth methods fetched successfully",data:result});
    } catch (error) {
        next(error)
    }
}

export const requestAbhaAddressMobileOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.requestAbhaAddressMobileOtp(req.body as fetchAuthMethodsType);
        sendResponse({res,statusCode:200,message:"Otp sent to mobile successfully",data:result})
    } catch (error) {
        next(error)
    }
}

export const verifyAbhaAddressMobileOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.verifyAbhaAddressMobileOtp(req.body as verifyLoginMobileOtpType);
        sendResponse({res,statusCode:200,message:"Otp verified successfully",data:result});
    } catch (error) {
        next(error)
    }
}

export const fetchAbhaAddressProfile=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const token=req.headers['x-token'] as string;
        const result=await service.fetchAbhaAddressProfile(token);
        sendResponse({res,statusCode:200,message:"Abha address profiel fetched successfully",data:result});
    } catch (error) {
        next(error)
    }
}


export const requestAadharOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.requestAadharOtp(req.body as fetchAuthMethodsType);
        sendResponse({res,statusCode:200,message:"Abha address otp sent successfully",data:result});
    } catch (error) {
        next(error)
    }
}


export const verifyAadharOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.verifyAadharOtp(req.body as verifyLoginMobileOtpType);
        sendResponse({res,statusCode:200,message:"Abha address otp verified successfully",data:result});
    } catch (error) {
        next(error)
    }
}



export const requestAadharNumberOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.requestAadharNumberOtp(req.body as loginAadharNumberType);
        sendResponse({res,statusCode:200,message:" otp sent successfully on aadhar number",data:result});
    } catch (error) {
        next(error)
    }
}


export const verifyAadharNumberOtp=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const result=await service.verifyAadharNumberOtp(req.body as verifyLoginMobileOtpType);
        sendResponse({res,statusCode:200,message:" otp verified  successfully on aadhar number",data:result});
    } catch (error) {
        next(error)
    }
}