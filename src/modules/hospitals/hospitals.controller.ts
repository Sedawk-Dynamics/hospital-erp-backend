import { Response, NextFunction } from 'express';
import { hospitalsService } from './hospitals.service';
import { sendResponse } from '../../shared/apiResponse';
import { AuthenticatedRequest } from '../../shared/types';
import { getGroupKpis, type KpiPeriod } from './group-kpis.service';
import { previewCopy, runCopy } from './copy-masters.service';

export const hospitalsController = {
  /** GET /hospitals/my/kpis?period=today|week|month — combined KPIs of every hospital I own. */
  getGroupKpis: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const period = (req.query.period as KpiPeriod | undefined) ?? 'today';
      const data = await getGroupKpis(req.user!.userId, period);
      sendResponse({ res, message: 'Combined KPIs retrieved successfully', data });
    } catch (error) {
      next(error);
    }
  },

  /** POST /hospitals/copy-masters/preview — what a copy would add and overwrite. */
  previewCopyMasters: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const data = await previewCopy(req.user!.userId, req.body);
      sendResponse({ res, message: 'Copy preview ready', data });
    } catch (error) {
      next(error);
    }
  },

  /** POST /hospitals/copy-masters/run — copy exactly what was previewed. */
  runCopyMasters: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const data = await runCopy(req.user!.userId, req.body);
      sendResponse({ res, message: 'Masters copied', data });
    } catch (error) {
      next(error);
    }
  },

  createHospital: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const hospital = await hospitalsService.createHospital(req.user!.userId, req.body);
      sendResponse({
        res,
        statusCode: 201,
        message: 'Hospital created successfully',
        data: hospital,
      });
    } catch (error) {
      next(error);
    }
  },

  listMyHospitals: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const hospitals = await hospitalsService.listMyHospitals(req.user!.userId);
      sendResponse({
        res,
        message: 'Hospitals retrieved successfully',
        data: hospitals,
      });
    } catch (error) {
      next(error);
    }
  },

  getMyHospital: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const hospital = await hospitalsService.getMyHospital(
        req.user!.userId,
        req.params.id as string,
      );
      sendResponse({
        res,
        message: 'Hospital retrieved successfully',
        data: hospital,
      });
    } catch (error) {
      next(error);
    }
  },

  switchHospital: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const result = await hospitalsService.switchHospital(
        req.user!.userId,
        req.params.tenantId as string,
      );
      sendResponse({
        res,
        message: 'Switched to hospital successfully',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  },

  getHospitalLimit: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const limit = await hospitalsService.getHospitalLimit(req.user!.userId);
      sendResponse({
        res,
        message: 'Hospital limit retrieved successfully',
        data: limit,
      });
    } catch (error) {
      next(error);
    }
  },

  updateMyHospital: async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const hospital = await hospitalsService.updateMyHospital(
        req.user!.userId,
        req.params.id as string,
        req.body,
      );
      sendResponse({
        res,
        message: 'Hospital updated successfully',
        data: hospital,
      });
    } catch (error) {
      next(error);
    }
  },
};
