import { validate } from "../../../../middleware/validate";
import { Router } from "express"
import * as controller from './controller';

export const m2Callback=Router();

// mounted at /api/v3 — full ABDM webhook sub-paths below
m2Callback.post('/hip/token/on-generate-token',controller.onGenerateToken);

m2Callback.post('/link/on_carecontext',controller.onCarecontext);

m2Callback.post('/links/context/on-notify',controller.contextOnNotify);

m2Callback.post('/patients/sms/on-notify',controller.smsNotify)

m2Callback.post('/hip/patient/care-context/discover',controller.discover)

m2Callback.post('/hip/link/care-context/init',controller.linkInit)

m2Callback.post('/hip/link/care-context/confirm',controller.linkConfirm)

m2Callback.post('/consent/request/hip/notify',controller.consentHipNotify)

m2Callback.post('/hip/health-information/request',controller.healthInformationRequest)

