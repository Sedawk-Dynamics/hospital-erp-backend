import { z } from 'zod';

export const consentRequestSchema = z.object({
  body: z.object({
    abhaAddress: z.string().min(1),
    hiTypes: z
      .array(
        z.enum([
          'DiagnosticReport',
          'DischargeSummary',
          'HealthDocumentRecord',
          'ImmunizationRecord',
          'OPConsultation',
          'Prescription',
          'WellnessRecord',
          'Invoice',
        ]),
      )
      .min(1, 'At least one HI type is required'),
    purposeCode: z.enum(['CAREMGT','BTG','PUBHLTH','HPAYMT','DSRCH','PATRQT']).default('CAREMGT'),
    from: z.string().datetime(),
    to: z.string().datetime(),
    dataEraseAt: z.string().datetime(),
    // optional overrides; else config/defaults
    hiuId: z.string().optional(),
    hipId: z.string().optional(),
  }),
});

export const consentReqSchema = z.object({
  body: z.object({
    consentRequestId: z.string(),
    hiuId: z.string(),
  }),
});


export const hiuOnNotifySchema = z.object({
  body: z.object({
    acknowledgement: z.array(z.object({
      status: z.string(),        // e.g. "OK"
      consentId: z.string(),     // the consent artefact id
    })).optional(),
    error: z.object({
      code: z.string(),
      message: z.string(),
    }).nullable().optional(),
    response: z.object({
      requestId: z.string(),     // the requestId from the notify callback
    }),
  }).refine(d => d.acknowledgement || d.error, {
    message: "Either acknowledgement or error is required",
  }),
});

export const consentDetailsSchema = z.object({
  body: z.object({
    consentId: z.string(),
    hiuId: z.string(),
  }),
});

// Health information data request. keyMaterial (ECDH) and dataPushUrl are
// generated/filled on the backend, so the caller only sends these.
export const healthInformationRequestSchema = z.object({
  body: z.object({
    consentId: z.string(),               // the GRANTED consent artefact id
    hiuId: z.string(),                   // for X-HIU-ID
    dateRange: z.object({
      from: z.string().datetime(),
      to: z.string().datetime(),
    }),
  }),
});


export const healthInformationNotifySchema = z.object({
  body: z.object({
    notification: z.object({
      consentId: z.string(),
      transactionId: z.string(),
      doneAt: z.string().datetime(),
      notifier: z.object({
        type: z.enum(['HIU', 'HIP']),
        id: z.string(),
      }),
      statusNotification: z.object({
        sessionStatus: z.string(),          // e.g. "RECEIVED"
        hipId: z.string(),
        statusResponses: z.array(z.object({
          careContextReference: z.string(),
          hiStatus: z.string(),             // e.g. "OK"
          description: z.string(),
        })),
      }),
    }),
  }),
});

export type HealthInformationNotifyType = z.infer<typeof healthInformationNotifySchema>['body'];
export type HealthInformationRequestType = z.infer<typeof healthInformationRequestSchema>['body'];
export type consentDetailsType = z.infer<typeof consentDetailsSchema>['body'];
export type HiuOnNotifyType = z.infer<typeof hiuOnNotifySchema>['body'];
export type ConsentRequestType = z.infer<typeof consentRequestSchema>['body'];
export type ConsentRequestStatusType = z.infer<typeof consentReqSchema>['body'];
