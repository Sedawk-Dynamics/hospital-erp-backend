import { sendResponse } from "../../../shared/apiResponse";
import { AuthenticatedRequest } from "../../../shared/types";
import { NextFunction } from "express";
import { Response } from "express";
import * as service from './service';
import { bridgeUrlType } from "./validation";

export const updateBridgeURL=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
       const result=await service.updateBridgeURL(req.body as bridgeUrlType);
       sendResponse({res,statusCode:202,message:"Bridge Url updated successfully",data:result}); 
    } catch (error) {
        next(error)
    }
}