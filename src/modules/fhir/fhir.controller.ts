import { AuthenticatedRequest } from "../../shared/types";
import { NextFunction, Response } from "express";
import * as fhirService from './fhir.service';
import { sendResponse } from "../../shared/apiResponse";

export const patientDetails=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const patientId=req.params!.id as string;
        const tenantId=req.user!.tenantId as string;
        const data=await fhirService.patientDetails(patientId,tenantId);
        sendResponse({res,statusCode:200,message:"Patient details fetched",data});
    } catch (error) {
        next(error)
    }
}

export const patientObservations=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const patientId=req.query!.patient as string;
        const tenantId=req.user!.tenantId as string;
        const data=await fhirService.patientObservations(patientId,tenantId);
        sendResponse({res,statusCode:200,message:"Patient Observations details fetched",data});
    } catch (error) {
        next(error)
    }
}

export const patientDiagnosticReport=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
        const patientId=req.query!.patient as string;
        const tenantId=req.user!.tenantId as string;
        const data=await fhirService.patientDiagnosticReport(patientId,tenantId);
        sendResponse({res,statusCode:200,message:"Patient Diagnostic details fetched",data});
    } catch (error) {
        next(error)
    }
}


export const patientMedicationRequest=async(req:AuthenticatedRequest,res:Response,next:NextFunction)=>{
    try {
         const patientId=req.query!.patient as string;
        const tenantId=req.user!.tenantId as string;
        const data=await fhirService.patientMedicationRequest(patientId,tenantId);
        sendResponse({res,statusCode:200,message:"Patient Medication details fetched",data});
    } catch (error) {
        next(error);
    }
}



