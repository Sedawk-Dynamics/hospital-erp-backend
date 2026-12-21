import { AppError } from '../../shared/appError';
import { prisma } from '../../config/database';

export const patientDetails=async(patientId:string,tenantId:string)=>{
  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    include: { emergencyContacts: true },
  });
  if(!patient || patient.tenantId !== tenantId) throw new AppError('Patient not found',404);

  const fhirPatient = {
    resourceType: 'Patient',
    id: patient.id,
    meta: {
      lastUpdated: patient.updatedAt.toISOString(),
    },
    active: patient.isActive,
    identifier: [
      {
        system: 'https://cynapse.health/mrn',
        value: patient.mrn,
      },
      ...(patient.abhaNumber
        ? [{ system: 'https://abdm.gov.in/abha', value: patient.abhaNumber }]
        : []),
    ],
    name: [
      {
        use: 'official',
        family: patient.lastName ?? undefined,
        given: [patient.firstName],
      },
    ],
    gender: patient.gender ? patient.gender.toLowerCase() : 'unknown',
    birthDate: patient.dateOfBirth
      ? patient.dateOfBirth.toISOString().slice(0, 10)
      : undefined,
    telecom: [
      ...(patient.phone
        ? [{ system: 'phone', value: patient.phone }]
        : []),
      ...(patient.email
        ? [{ system: 'email', value: patient.email }]
        : []),
    ],
    address: [
      {
        line: [patient.addressLine1, patient.addressLine2].filter(Boolean),
        city: patient.city ?? undefined,
        district: patient.state ?? undefined,
        state: patient.state ?? undefined,
        postalCode: patient.postalCode ?? undefined,
        country: patient.country ?? undefined,
      },
    ],
    managingOrganization: {
      reference: `Organization/${patient.tenantId}`,
    },
    // Death: exact datetime if we have it, otherwise a boolean flag.
    ...(patient.deceasedAt
      ? { deceasedDateTime: patient.deceasedAt.toISOString() }
      : { deceasedBoolean: false }),
    ...(patient.maritalStatus
      ? { maritalStatus: { text: patient.maritalStatus } }
      : {}),
    ...(patient.preferredLanguage
      ? {
          communication: [
            {
              language: { text: patient.preferredLanguage },
              preferred: true,
            },
          ],
        }
      : {}),
    ...(patient.photoUrl
      ? { photo: [{ url: patient.photoUrl }] }
      : {}),
    ...(patient.emergencyContacts.length > 0
      ? {
          contact: patient.emergencyContacts.map((c) => ({
            relationship: [{ text: c.relationship }],
            name: { text: c.name },
            telecom: [
              { system: 'phone', value: c.phone },
              ...(c.email ? [{ system: 'email', value: c.email }] : []),
            ],
          })),
        }
      : {}),
  };
  return fhirPatient;
}




export const patientObservations=async(patientId:string,tenantId:string)=>{
  const patient=await prisma.patient.findUnique({where:{id:patientId}});
  if(!patient || patient.tenantId !== tenantId) throw new AppError('Patient not found',404);
  

}

export const patientDiagnosticReport=async(patientId:string,tenantId:string)=>{

}

export const patientMedicationRequest=async(patientId:string,tenantId:string)=>{

}
