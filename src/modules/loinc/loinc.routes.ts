import { Router } from 'express';
import * as loincController from './loinc.controller';
import { authenticate } from '../../middleware/authenticate';

export const loincRoutes = Router();

// Lab tests from the LOINC master table (optional ?q= search)
loincRoutes.get('/', authenticate, loincController.fetchLabTest);
loincRoutes.get('/:loincNum',authenticate,loincController.fetchLabTestById);
