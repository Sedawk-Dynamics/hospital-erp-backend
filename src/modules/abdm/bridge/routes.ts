import { authenticate } from "../../../middleware/authenticate";
import { requireRoles } from "../../../middleware/authorize";
import { validate } from "../../../middleware/validate";
import { Router } from "express";
import * as controller from './contoller';
import { bridgeUrlSchema } from "./validation";

export const bridgeRoute=Router();

bridgeRoute.patch('/bridge/url',authenticate,requireRoles('superAdmin'),validate(bridgeUrlSchema),controller.updateBridgeURL);
