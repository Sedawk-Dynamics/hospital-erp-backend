import { Request, Response, NextFunction } from 'express';
import { fetchLabTest as fetchLabTestFromMaster } from './loinc.service';
import * as loincService from './loinc.service';
import { sendResponse } from '../../shared/apiResponse';
import { reportsQuerySchema } from '../insurance/insurance.validation';

// GET /loinc — paginated lab tests from the LOINC master table (optional ?q= search)
export const fetchLabTest = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const page = Number(req.query.page) || 1;
        const limit = Number(req.query.limit) || 50;
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const { data, total, totalPages } = await fetchLabTestFromMaster(page, limit, q);
        sendResponse({
            res,
            statusCode: 200,
            message: 'Lab tests fetched',
            data,
            meta: { page, limit, total, totalPages },
        });
    } catch (error) {
        next(error);
    }
};


export const fetchLabTestById = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const loincCode = req.params.loincNum as string;
        const data = await loincService.fetchLabTestById(loincCode);
        sendResponse({
            res,
            statusCode: 200,
            message: 'Lab fetched by id',
            data,
        });
    } catch (error) {
        next(error)
    }
}