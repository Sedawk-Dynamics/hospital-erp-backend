import { authenticate } from "../../middleware/authenticate";
import { Router } from "express";
import * as mccdController from './mccd.controller';
import { validate } from "../../middleware/validate";
import { addMccdSchema } from "./mccd.validation";

export const mccdRoute=Router();

mccdRoute.post('/',authenticate,validate(addMccdSchema),mccdController.addForm);
mccdRoute.get('/',authenticate,mccdController.fetchForm);
mccdRoute.put('/:id',authenticate,mccdController.updateForm);

