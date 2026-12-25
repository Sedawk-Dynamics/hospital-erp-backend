import { bookAppointment } from '../../../modules/appointments/appointments.service';
import {z} from 'zod';

export const generateTokenSchema=z.object({
    body: z.object({
        abhaNumber:z.number(),
        abhaAddress:z.string(),
        name:z.string(),
        gender:z.string(),
        yearOfBirth:z.number(),
        hipId:z.string(),
    })
})


export type generateTokenType=z.infer<typeof generateTokenSchema>['body'];


const hiTypeEnum = z.enum([
    'DiagnosticReport','DischargeSummary','HealthDocumentRecord','ImmunizationRecord',
    'OPConsultation','Prescription','WellnessRecord','Invoice',
]);

export const linkCarecontextSchema = z.object({
    body: z.object({
        abhaNumber: z.number().optional(),     // one of abhaNumber / abhaAddress is mandatory
        abhaAddress: z.string().optional(),
        patient: z.array(z.object({
            referenceNumber: z.string(),       // your (HIP) id for the patient
            display: z.string(),
            careContexts: z.array(z.object({
                referenceNumber: z.string(),   // your id for this visit/episode
                display: z.string(),
            })).min(1),
            hiType: hiTypeEnum,
            count: z.number(),
        })).min(1),
        hipId: z.string(),                     // → X-HIP-ID
        linkToken: z.string().optional(),      // looked up server-side from abdm_hip_link_token
    }).refine(d => d.abhaNumber !== undefined || !!d.abhaAddress, {
        message: 'Either abhaNumber or abhaAddress is required',
    }),
});

export const linkContextNotifySchema=z.object({
    body:z.object({
        notification:z.object({
            patient:z.string(),
            careContext:z.object({
                patientReference:z.string(),
                careContextReference:z.string(),
            }),
            hiTypes: z.array(hiTypeEnum),
            date: z.string().datetime(),
        }),
        hipId:z.string(),                 // → X-HIP-ID header
    })
})

export const linkContextSmsNotifySchema=z.object({
    body:z.object({
        phone: z.string().regex(/^\d{10}$/, 'Phone must be 10 digits'),
        hipId:z.string(),
        hipName:z.string(),
        abhaAddress: z.string().optional(),            // to match the linked care-context row
        careContextReference: z.string().optional(),  // the care context this SMS is about
    })
})

export const patientCarecontextSchema=z.object({
    body:z.object({
        transactionId:z.string(),
        patient:z.array(z.object({
            referenceNumber:z.string(),
            display:z.string(),
            careContexts:z.array(z.object({
                referenceNumber:z.string(),
                display:z.string(),
            })).min(1),
            hiType:hiTypeEnum,
            count:z.number(),
        })).min(1),
        matchedBy:z.array(z.string()),
        requestId:z.string(),               // → response.requestId
        hiuId:z.string(),     
    })
})

export const patientLinkCarecontextSchema=z.object({
    body:z.object({
        transactionId:z.string(),
        requestId:z.string(),
        linkReferenceNumber:z.string(),
        authType:z.string(),
        communicationMedium:z.string(),
        communicationHint:z.string(),
        communicationExpiry:z.string().datetime(),
    })
})

export const patientLinkCarecontextOnconfirmSchema=z.object({
    body:z.object({
        transactionId:z.string(),
        patient:z.array(z.object({
            referenceNumber:z.string(),
            display:z.string(),
            careContexts:z.array(z.object({
                referenceNumber:z.string(),
                display:z.string(),
            })).min(1),
            hiType:hiTypeEnum,
            count:z.number(),
        })).min(1),
        requestId:z.string(),               // → response.requestId
    })
})

export const consentReqSchema=z.object({
    body:z.object({
        acknowledgement:z.object({
            status:z.string(),
            consentId:z.string()
        }),
        requestId:z.string(),
    })
})

export const consentReqRecievedSchema=z.object({
    body:z.object({
        transactionId:z.string(),
        sessionStatus:z.string(),
        requestId:z.string()
    })
})

export const healthInformationTransferSchema=z.object({
    body:z.object({
        consentId:z.string(),
        transactionId:z.string(),
        doneAt:z.string().datetime(),
        notifierType:z.string(),
        notificationId:z.string(),
        sessionStatus:z.string(),
        hipId:z.string(),
        statusResponses:z.array(z.object({
            careContextReference:z.string(),
            hiStatus:z.string(),
            description:z.string()
        }))
    })
})

export type healthInformationTransferType=z.infer<typeof healthInformationTransferSchema>['body'];
export type consentReqRecievedType=z.infer<typeof consentReqRecievedSchema>['body'];
export type consentReqType=z.infer<typeof consentReqSchema>['body']
export type patientLinkCarecontextOnconfirmType=z.infer<typeof patientLinkCarecontextOnconfirmSchema>['body']
export type patientLinkCarecontextType=z.infer<typeof patientLinkCarecontextSchema>['body'];
export type patientCarecontextSchemaType=z.infer<typeof patientCarecontextSchema>['body']
export type linkContextSmsNotifyType = z.infer<typeof linkContextSmsNotifySchema>['body'];
export type linkContextNotifyType = z.infer<typeof linkContextNotifySchema>['body'];
export type linkCarecontextType = z.infer<typeof linkCarecontextSchema>['body'];




























































































































































































































































