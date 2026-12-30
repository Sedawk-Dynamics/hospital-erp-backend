import { z } from 'zod';

export const sendAadhaarOtpSchema = z.object({
  body: z.object({
    aadhaar: z.string().regex(/^\d{12}$/, 'Aadhaar Number is not valid'),
    txnId: z.string().optional(),
    consent: z.literal(true, { errorMap: () => ({ message: 'Consent is required' }) }),
  }),
});

export const verifyAadhaarOtpSchema = z.object({
  body: z.object({
  otp: z.string().regex(/^\d{6}$/, 'OTP must be 6 digits'),
  txnId: z.string().min(1, 'txnId is required'),
  mobile: z.string().regex(/^\d{10}$/, 'Mobile must be 10 digits'), // from registration form
  patientId: z.string().optional(), // which patient to attach the ABHA number to
})
});

export const sendMobileOtpSchema = z.object({
  body: z.object({
  mobile: z.string().regex(/^\d{10}$/, 'Mobile must be 10 digits'),
  txnId: z.string().min(1),
})
})

export const verifyMobileOtpSchema = z.object({
  body: z.object({
  otp: z.string().regex(/^\d{6}$/, 'OTP must be 6 digits'),
  txnId: z.string().min(1),
})
})

export const abhaAddressSchema = z.object({
  body: z.object({
  abhaAddress: z.string().min(1, 'ABHA address is required'),
  txnId: z.string().min(1),
  patientId: z.string().optional(),
})
})

// Login to an existing ABHA by registered mobile — step 1: send OTP
export const loginMobileOtpSchema = z.object({
  body: z.object({
    phone: z.string().regex(/^\d{10}$/, 'Mobile must be 10 digits'),
  })
})

// Login to an existing ABHA by registered mobile — step 2: verify OTP
export const verifyLoginMobileOtpSchema = z.object({
  body: z.object({
    otp: z.string().regex(/^\d{6}$/, 'OTP must be 6 digits'),
    txnId: z.string().min(1, 'txnId is required'),
  })
})

// Login to an existing ABHA by registered mobile — step 3: select the ABHA account
export const selectAbhaSchema = z.object({
  body: z.object({
    abhaNumber: z.string().min(1, 'ABHA number is required'),
    abhaAddress: z.string().min(1, 'ABHA address is required'),
    txnId: z.string().min(1, 'txnId is required'),
    tToken: z.string().min(1, 'T-token is required'),
    patientId: z.string().optional(), // which patient to link the ABHA to
  })
})

// Login with ABHA number via Aadhaar OTP — step 1: send OTP (ABHA number only)
export const loginAbhaNumberSchema = z.object({
  body: z.object({
    abhaNumber: z.string().regex(/^\d{2}-?\d{4}-?\d{4}-?\d{4}$/, 'ABHA number must be 14 digits'),
  })
})

// Login with ABHA address — step 1: search the address for its allowed auth methods
export const fetchAuthMethodsSchema = z.object({
  body: z.object({
    abhaAddress: z.string().min(1, 'ABHA address is required'),
  })
})

// Login with an Aadhaar number — step 1: send OTP to the Aadhaar-linked mobile
export const loginAadharNumberSchema = z.object({
  body: z.object({
    aadharNumber: z.string().regex(/^\d{12}$/, 'Aadhaar number must be 12 digits'),
  })
})

export type sendAadharOtpType=z.infer<typeof sendAadhaarOtpSchema>['body'];
export type verifyAadharOtpType=z.infer<typeof verifyAadhaarOtpSchema>['body'];
export type sendMobileOtpType=z.infer<typeof sendMobileOtpSchema>['body'];
export type verifyMobileOtpType=z.infer<typeof verifyAadhaarOtpSchema>['body'];
export type abhaAddressType=z.infer<typeof abhaAddressSchema>['body'];
export type loginMobileOtpType=z.infer<typeof loginMobileOtpSchema>['body'];
export type verifyLoginMobileOtpType=z.infer<typeof verifyLoginMobileOtpSchema>['body'];
export type selectAbhaType=z.infer<typeof selectAbhaSchema>['body'];
export type loginAbhaNumberType=z.infer<typeof loginAbhaNumberSchema>['body'];
export type fetchAuthMethodsType=z.infer<typeof fetchAuthMethodsSchema>['body'];
export type loginAadharNumberType=z.infer<typeof loginAadharNumberSchema>['body'];





