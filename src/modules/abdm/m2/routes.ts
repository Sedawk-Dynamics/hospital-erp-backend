import { authenticate } from '../../../middleware/authenticate';
import { requirePermission } from '../../../middleware/authorize';
import { validate } from '../../../middleware/validate';
import {Router} from 'express';
import * as controller from './controller';
import { consentReqRecievedSchema, consentReqSchema, generateTokenSchema, healthInformationTransferSchema, linkCarecontextSchema, linkContextNotifySchema, linkContextSmsNotifySchema, patientCarecontextSchema, patientLinkCarecontextOnconfirmSchema, patientLinkCarecontextSchema } from './validation';

export const m2Routes=Router();

/* FLOW - 1 */
m2Routes.post('/generate-token',
    authenticate,
    requirePermission("patients","create"),
    validate(generateTokenSchema),
    controller.generateToken
)

/* FLOW - 2 */
m2Routes.post('/link/carecontext',
    authenticate,
    requirePermission("patients","create"),
    validate(linkCarecontextSchema),
    controller.linkCarecontext
)

m2Routes.post('/link/context/notify',
    authenticate,
    requirePermission("patients","create"),
    validate(linkContextNotifySchema),
    controller.linkContextNotify
)

m2Routes.post('/link/sms/notify',
    authenticate,
    requirePermission("patients","create"),
    validate(linkContextSmsNotifySchema),
    controller.linkCarecontextSms
)

/* FLOW - 3 */
m2Routes.post('/patient/care-context/on-discover',
    authenticate,
    requirePermission("patients","create"),
    validate(patientCarecontextSchema),
    controller.patientCarecontext
)

m2Routes.post('/patient/link/care-context/on-init',
    authenticate,
    requirePermission("patients","create"),
    validate(patientLinkCarecontextSchema),
    controller.patientLinkCarecontext
)

m2Routes.post('/patient/link/care-context/on-confirm',
    authenticate,
    requirePermission("patients","create"),
    validate(patientLinkCarecontextOnconfirmSchema),
    controller.patientLinkCarecontextOnconfirm
)

/* FLOW - 4 */
m2Routes.post('/consent/request/hip/on-notify',
    authenticate,
    requirePermission("patients","create"),
    validate(consentReqSchema),
    controller.consentRequestNotify
)

m2Routes.post('/health-information/hip/on-request',
    authenticate,
    requirePermission("patients","create"),
    validate(consentReqRecievedSchema),
    controller.consentRequestReceivedNotify
)

m2Routes.post('/health-information/notify',
    authenticate,
    requirePermission("patients","create"),
    validate(healthInformationTransferSchema),
    controller.healthInformationTransferNotify
)