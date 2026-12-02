import { prisma } from "../../config/database"
import { AddMccdInput } from "./mccd.validation"
import { AppError } from "../../shared/appError";

export const addForm = async (tenantId: string, input: AddMccdInput) => {
  const newForm = await prisma.mccdCertificate.create({
    data: {
      tenantId,
      patientId: input.patientId,
      visitId: input.visitId || null,
      admissionId: input.admissionId || null,

      // Deceased identifiers
      deceasedName: input.deceasedName,
      age: input.age ?? null,
      gender: input.gender || null,
      uhid: input.uhid || null,
      ipdAdmissionNo: input.ipdAdmissionNo || null,
      dateOfDeath: input.dateOfDeath ? new Date(input.dateOfDeath) : null,
      timeOfDeath: input.timeOfDeath || null,

      // PART I — sequence of events
      immediateCause: input.immediateCause || null,
      immediateCauseInterval: input.immediateCauseInterval || null,
      antecedentCause: input.antecedentCause || null,
      antecedentCauseInterval: input.antecedentCauseInterval || null,
      underlyingCause: input.underlyingCause || null,
      underlyingCauseInterval: input.underlyingCauseInterval || null,

      // PART II
      otherContributingConditions: input.otherContributingConditions || null,

      // Legal flags
      mlcRegistered: input.mlcRegistered ?? false,
      policeIntimationSent: input.policeIntimationSent ?? false,
      maternalDeath: input.maternalDeath ?? false,

      // Certifier block
      certifyingPractitioner: input.certifyingPractitioner || null,
      doctorRegistrationNo: input.doctorRegistrationNo || null,
      hospitalSeal: input.hospitalSeal || null,
    },
  });

  return newForm;
};

export const fetchForm = async (tenantId: string, patientId: string) => {
  const data = await prisma.mccdCertificate.findFirst({
    where: { tenantId, patientId },
    orderBy: { createdAt: 'desc' },
  });
  return data;
};

export const updateForm = async (tenantId: string, mccdId: string, input: AddMccdInput) => {
  const mccd = await prisma.mccdCertificate.findUnique({ where: { id: mccdId } });
  if (!mccd || mccd.tenantId !== tenantId)
    throw new AppError('mccd certificate or data not found', 404);

  const data = await prisma.mccdCertificate.update({
    where: { id: mccdId },
    data: {
      visitId: input.visitId || null,
      admissionId: input.admissionId || null,

      // Deceased identifiers
      deceasedName: input.deceasedName,
      age: input.age ?? null,
      gender: input.gender || null,
      uhid: input.uhid || null,
      ipdAdmissionNo: input.ipdAdmissionNo || null,
      dateOfDeath: input.dateOfDeath ? new Date(input.dateOfDeath) : null,
      timeOfDeath: input.timeOfDeath || null,

      // PART I — sequence of events
      immediateCause: input.immediateCause || null,
      immediateCauseInterval: input.immediateCauseInterval || null,
      antecedentCause: input.antecedentCause || null,
      antecedentCauseInterval: input.antecedentCauseInterval || null,
      underlyingCause: input.underlyingCause || null,
      underlyingCauseInterval: input.underlyingCauseInterval || null,

      // PART II
      otherContributingConditions: input.otherContributingConditions || null,

      // Legal flags
      mlcRegistered: input.mlcRegistered ?? false,
      policeIntimationSent: input.policeIntimationSent ?? false,
      maternalDeath: input.maternalDeath ?? false,

      // Certifier block
      certifyingPractitioner: input.certifyingPractitioner || null,
      doctorRegistrationNo: input.doctorRegistrationNo || null,
      hospitalSeal: input.hospitalSeal || null,
    },
  });

  return data;
};