import { sendResponse } from "../../shared/apiResponse";
import { mergePrefixFirst } from "../../shared/medicine-search-rank";
import { AuthenticatedRequest } from "../../shared/types";
import { Request, Response } from "express";
import { NextFunction } from "express";
import * as mccdService from './mccd.service';
import { AddMccdInput } from "./mccd.validation";
import { NEVER, StringValidation } from "zod";


export const addForm = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
        const tenantId = req.user!.tenantId as string;
        const data = await mccdService.addForm(tenantId, req.body as AddMccdInput);
        sendResponse({ res, statusCode: 201, message: 'Mccd Details Added', data });
    } catch (error) {
        next(error);
    }
}

export const fetchForm = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
        const tenantId = req.user!.tenantId as string;
        const patientId=req.query.patientId as string;
        const data = await mccdService.fetchForm(tenantId,patientId);
        sendResponse({ res, statusCode: 200, message: 'Mccd Details Fetched', data });
    } catch (error) {
        next(error)
    }
}

export const updateForm=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const tenantId=req.user!.tenantId as string;
        const mccdId=req.params.id as string;
        const data = await mccdService.updateForm(mccdId,tenantId,req.body);
        sendResponse({ res, statusCode: 200, message: 'Mccd Details Updated ', data });
    } catch (error) {
        next(error)
    }
}