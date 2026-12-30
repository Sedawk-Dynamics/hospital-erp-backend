import { Router } from 'express';
import { authenticate } from '../../../middleware/authenticate';
import { requirePermission } from '../../../middleware/authorize';
import { validate } from '../../../middleware/validate';
import * as controller from './controller';
import {
  sendAadhaarOtpSchema,
  verifyAadhaarOtpSchema,
  sendMobileOtpSchema,
  verifyMobileOtpSchema,
  abhaAddressSchema,
  loginMobileOtpSchema,
  verifyLoginMobileOtpSchema,
  selectAbhaSchema,
  loginAbhaNumberSchema,
  fetchAuthMethodsSchema,
  loginAadharNumberSchema,
} from './validation';

export const m1Routes = Router();

// All ABHA creation happens during patient registration → 'patients','create'.
// Adjust the permission if your RBAC uses a different resource/action.

// 1. Send Aadhaar OTP for enrolment
m1Routes.post(
  '/enroll/aadhaar/send-otp',
  authenticate,
  requirePermission('patients', 'create'),
  validate(sendAadhaarOtpSchema),
  controller.sendAadhaarOtp,
);

// 2. Verify Aadhaar OTP → creates the ABHA number
m1Routes.post(
  '/enroll/aadhaar/verify-otp',
  authenticate,
  requirePermission('patients', 'create'),
  validate(verifyAadhaarOtpSchema),
  controller.verifyAadhaarOtp,
);

// 3. Send OTP to verify a different communication mobile
m1Routes.post(
  '/enroll/mobile/send-otp',
  authenticate,
  requirePermission('patients', 'create'),
  validate(sendMobileOtpSchema),
  controller.sendMobileOtp,
);

// 4. Verify communication mobile OTP
m1Routes.post(
  '/enroll/mobile/verify-otp',
  authenticate,
  requirePermission('patients', 'create'),
  validate(verifyMobileOtpSchema),
  controller.verifyMobileOtp,
);

// 5. Get ABHA address suggestions
m1Routes.get(
  '/enroll/address/suggestions',
  authenticate,
  requirePermission('patients', 'create'),
  controller.getAddressSuggestions,
);

// 6. Create the ABHA address
m1Routes.post(
  '/enroll/address',
  authenticate,
  requirePermission('patients', 'create'),
  validate(abhaAddressSchema),
  controller.createAbhaAddress,
);

// 7. Get ABHA profile / card (needs the user's X-token)
m1Routes.get(
  '/profile',
  authenticate,
  requirePermission('patients', 'read'),
  controller.getProfile,
);


// 7. Get ABHA Card image 
m1Routes.get(
  '/card',
  authenticate,
  requirePermission('patients', 'read'),
  controller.getAbdmCard,
);


// 8. Download ABHA Card image 
m1Routes.get(
  '/card/download',
  authenticate,
  requirePermission('patients', 'read'),
  controller.downloadAbhaCard,
);


m1Routes.post('/mobile/login/request/otp',
  authenticate,
  requirePermission('patients','create'),
  validate(loginMobileOtpSchema),
  controller.loginWithMobileNumber
)

m1Routes.post('/mobile/login/verify/otp',
  authenticate,
  requirePermission('patients','create'),
  validate(verifyLoginMobileOtpSchema),
  controller.verifyMobilePhoneOtp
)

m1Routes.post('/mobile/profile/verify/user',
  authenticate,
  requirePermission('patients','create'),
  validate(selectAbhaSchema),
  controller.selectAbha
)


m1Routes.post('/abha/login/request/aadhar-otp',
  authenticate,
  requirePermission('patients','create'),
  validate(loginAbhaNumberSchema),
  controller.loginAbhaNumber
)


m1Routes.post('/abha/login/verify/aadhar-otp',
  authenticate,
  requirePermission('patients','create'),
  validate(verifyLoginMobileOtpSchema),
  controller.veriyAbhaNumber
)


m1Routes.post('/abha/login/request/mobile-otp',
  authenticate,
  requirePermission('patients','create'),
  validate(loginAbhaNumberSchema),
  controller.loginAbhaNumberMobile
)


m1Routes.post('/abha/login/verify/mobile-otp',
  authenticate,
  requirePermission('patients','create'),
  validate(verifyLoginMobileOtpSchema),
  controller.veriyAbhaNumberMobile
)

m1Routes.post('/abha-address/login/otp-methods',
  authenticate,
  requirePermission('patients','create'),
  validate(fetchAuthMethodsSchema),
  controller.fetchAuthMethods
)



m1Routes.post('/abha-address/login/request/mobile-otp',
  authenticate,
  requirePermission('patients','create'),
  validate(fetchAuthMethodsSchema),
  controller.requestAbhaAddressMobileOtp
)

m1Routes.post('/abha-address/login/verify/mobile-otp',
  authenticate,
  requirePermission('patients','create'),
  validate(verifyLoginMobileOtpSchema),
  controller.verifyAbhaAddressMobileOtp
)

m1Routes.get('/abha-address/mobile/profile',
  authenticate,
  requirePermission('patients','create'),
  controller.fetchAbhaAddressProfile
)


m1Routes.post('/abha-address/login/request/aadhar-otp',
  authenticate,
  requirePermission('patients','create'),
  validate(fetchAuthMethodsSchema),
  controller.requestAadharOtp
)

m1Routes.post('/abha-address/login/verify/aadhar-otp',
  authenticate,
  requirePermission('patients','create'),
  validate(verifyLoginMobileOtpSchema),
  controller.verifyAadharOtp
)

m1Routes.post('/abha-address/login/request/aadhar',
  authenticate,
  requirePermission('patients','create'),
  validate(loginAadharNumberSchema),
  controller.requestAadharNumberOtp
)


m1Routes.post('/abha-address/login/verify/aadhar',
  authenticate,
  requirePermission('patients','create'),
  validate(verifyLoginMobileOtpSchema),
  controller.verifyAadharNumberOtp
)
