import { authenticate } from "../../../middleware/authenticate";
import { requirePermission } from "../../../middleware/authorize";
import { validate } from "../../../middleware/validate";
import { Router } from "express";
import * as controller from './controller';
import { consentDetailsSchema, consentReqSchema, consentRequestSchema, healthInformationNotifySchema, healthInformationRequestSchema, hiuOnNotifySchema } from "./validation";

export const m3Routes = Router();

m3Routes.post('/req-consent',
    authenticate,
    requirePermission('patients', 'create'),
    validate(consentRequestSchema),
    controller.requestConsent
)

m3Routes.post('/consent-status',
    authenticate,
    requirePermission('patients','read'),
    validate(consentReqSchema),
    controller.consentRequestStatus
);

// read the locally-stored consent status for a patient (updated by the on-notify callback)
m3Routes.get('/consent/:patientId/status',
    authenticate,
    requirePermission('patients','read'),
    controller.patientConsentStatus
);

m3Routes.post('/consent/hiu/on-notify',
    authenticate,
    requirePermission('patients', 'create'),
    validate(hiuOnNotifySchema),
    controller.hiuOnNotify
);

m3Routes.post('/consent/details',
    authenticate,
    requirePermission('patients',"create"),
    validate(consentDetailsSchema),
    controller.consentDetails
)

m3Routes.post('/health-information/request',
    authenticate,
    requirePermission('patients','create'),
    validate(healthInformationRequestSchema),
    controller.requestHealthInformation
)

m3Routes.post('/health-information/notify',
    authenticate,
    requirePermission('patients','create'),
    validate(healthInformationNotifySchema),
    controller.notifyHealthInformation
)

m3Routes.get('/health-information/request/status/:transactionId',
    authenticate,
    requirePermission('patients','create'),
    controller.healthInformationRequestStatus
)


m3Routes.get('/data-request/status/:patientId',
    authenticate,
    requirePermission('patients','create'),
    controller.fetchDataRequestStatus
)


m3Routes.get('/records/:transactionId'
    ,authenticate,
    requirePermission("patients","create"),
    controller.fetchRecievedRecords
)