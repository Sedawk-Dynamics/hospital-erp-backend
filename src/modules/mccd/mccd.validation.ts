import { z } from 'zod';

export const addMccdSchema = z.object({
  body: z.object({
    // Links
    patientId: z.string().min(1, 'patientId is required'),
    visitId: z.string().optional(),
    admissionId: z.string().optional(),

    // Deceased identifiers
    deceasedName: z.string().trim().min(1, 'Deceased name is required'),
    age: z.preprocess(
      (v) => (v === '' || v === null || v === undefined ? undefined : Number(v)),
      z.number().min(0).optional(),
    ),
    gender: z.string().trim().optional(),
    uhid: z.string().trim().optional(),
    ipdAdmissionNo: z.string().trim().optional(),
    dateOfDeath: z.string().optional(),
    timeOfDeath: z.string().trim().optional(),

    // PART I — sequence of events
    immediateCause: z.string().trim().optional(),
    immediateCauseInterval: z.string().trim().optional(),
    antecedentCause: z.string().trim().optional(),
    antecedentCauseInterval: z.string().trim().optional(),
    underlyingCause: z.string().trim().optional(),
    underlyingCauseInterval: z.string().trim().optional(),

    // PART II
    otherContributingConditions: z.string().trim().optional(),

    // Legal flags
    mlcRegistered: z.boolean().optional(),
    policeIntimationSent: z.boolean().optional(),
    maternalDeath: z.boolean().optional(),

    // Certifier block
    certifyingPractitioner: z.string().trim().optional(),
    doctorRegistrationNo: z.string().trim().optional(),
    hospitalSeal: z.string().trim().optional(),
  }),
});

export type AddMccdInput = z.infer<typeof addMccdSchema>['body'];
