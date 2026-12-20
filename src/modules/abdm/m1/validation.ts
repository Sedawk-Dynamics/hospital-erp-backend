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

export type sendAadharOtpType=z.infer<typeof sendAadhaarOtpSchema>['body'];
export type verifyAadharOtpType=z.infer<typeof verifyAadhaarOtpSchema>['body'];
export type sendMobileOtpType=z.infer<typeof sendMobileOtpSchema>['body'];
export type verifyMobileOtpType=z.infer<typeof verifyAadhaarOtpSchema>['body'];
export type abhaAddressType=z.infer<typeof abhaAddressSchema>['body'];





