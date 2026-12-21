import { Router } from "express";
import * as controller from './controller';

export const callBackRoutes = Router();

// Consent request was registered → carries consentRequest.id
callBackRoutes.post('/consent/request/on-init', controller.onConsentRequestInit);

// Answer to a consent status query
callBackRoutes.post('/consent/request/on-status', controller.onConsentRequestStatus);

// Patient acted: APPROVED / DENIED / REVOKED → carries artefact ids
callBackRoutes.post('/consent/request/notify', controller.onConsentRequestNotify);

// Fetched consent artefact details
callBackRoutes.post('/consent/on-fetch', controller.onConsentFetch);

// Health information data request acknowledgement
callBackRoutes.post('/health-information/on-request', controller.onHealthInformationRequest);

// Encrypted health records pushed by the HIP → our dataPushUrl
callBackRoutes.post('/health-information/transfer', controller.onHealthInformationTransfer);

































































































