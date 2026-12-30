import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import { AppError } from '../../../../src/shared/appError';
import {
  createVisit,
  getVisits,
  getVisitById,
  closeVisit,
  createAdmission,
  getAdmissions,
  assignAdmissionDoctor,
  dischargePatient,
  createTransfer,
  approveTransfer,
  recordVitals,
  getVitals,
  addDiagnosis,
  getDiagnoses,
  updateDiagnosis,
  deleteDiagnosis,
} from '../../../../src/modules/clinical/clinical.service';

// ─── Extend mocks for vital.count and diagnosis.count ───
(prisma.vital as any).count = vi.fn();
(prisma.diagnosis as any).count = vi.fn();

// ─── Shared fixtures ───

const TENANT_ID = 'tenant-1';
const USER_ID = 'user-1';

const mockPatient = {
  id: 'patient-1',
  mrn: 'MRN-001',
  firstName: 'Alice',
  lastName: 'Smith',
  tenantId: TENANT_ID,
  phone: '1234567890',
};

const mockDoctor = {
  id: 'doctor-1',
  tenantId: TENANT_ID,
  userId: 'user-doc-1',
  user: { firstName: 'Dr.', lastName: 'House' },
  department: { id: 'dept-1', name: 'General Medicine' },
};

const mockVisitActive = {
  id: 'visit-1',
  tenantId: TENANT_ID,
  patientId: 'patient-1',
  doctorId: 'doctor-1',
  visitType: 'op',
  visitDate: new Date('2026-03-09'),
  chiefComplaint: 'Headache',
  status: 'active',
};

const mockVisitCompleted = {
  ...mockVisitActive,
  id: 'visit-2',
  status: 'completed',
};

const mockVisitDischarged = {
  ...mockVisitActive,
  id: 'visit-3',
  status: 'discharged',
};

const mockBed = {
  id: 'bed-1',
  bedNumber: 'B-101',
  // Admission refuses a bed that is not free (or already held by this patient),
  // so the fixture has to carry a real status.
  status: 'available',
  currentPatientId: null,
  wardId: 'ward-1',
  room: { id: 'room-1', wardId: 'ward-1' },
};

const mockWard = {
  id: 'ward-1',
  name: 'General Ward',
};

const mockAdmission = {
  id: 'admission-1',
  tenantId: TENANT_ID,
  visitId: 'visit-1',
  patientId: 'patient-1',
  doctorId: 'doctor-1',
  wardId: 'ward-1',
  bedId: 'bed-1',
  admissionDate: new Date('2026-03-09'),
  status: 'admitted',
  admittedBy: USER_ID,
  patient: { id: 'patient-1', mrn: 'MRN-001', firstName: 'Alice', lastName: 'Smith' },
  doctor: { user: { firstName: 'Dr.', lastName: 'House' } },
  ward: { id: 'ward-1', name: 'General Ward' },
  bed: { id: 'bed-1', bedNumber: 'B-101' },
};

const mockTransfer = {
  id: 'transfer-1',
  tenantId: TENANT_ID,
  patientId: 'patient-1',
  visitId: 'visit-1',
  transferType: 'ward',
  fromWardId: 'ward-1',
  toWardId: 'ward-2',
  reason: 'Upgrade required',
  status: 'requested',
  requestedBy: USER_ID,
};

// ─── Tests ───

// A transaction client whose models materialise on demand, mirroring
// tests/setup.ts. Hand-listing `tx.admission` / `tx.visit` broke as soon as the
// service also touched tx.bed — and a missing model takes the whole file down.
function txProxy(overrides: Record<string, Record<string, unknown>> = {}) {
  const DELEGATE = ['findUnique','findFirst','findMany','create','createMany','update',
                    'updateMany','upsert','delete','deleteMany','count','aggregate','groupBy'];
  const models = new Map<string, Record<string, unknown>>();
  return new Proxy({} as any, {
    get(_t, prop: string | symbol) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      let m = models.get(prop);
      if (!m) {
        m = {};
        for (const fn of DELEGATE) m[fn] = vi.fn(async () => (fn === 'findMany' ? [] : undefined));
        Object.assign(m, overrides[prop] ?? {});
        models.set(prop, m);
      }
      return m;
    },
  });
}

/** Discharge is gated on a PUBLISHED discharge summary — stage one. */
function mockPublishedDischargeSummary() {
  vi.mocked(prisma.dischargeSummary.findFirst).mockResolvedValue({ id: 'ds-1' } as any);
}

describe('ClinicalService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ═══════════════════════════════════════════
  // createVisit
  // ═══════════════════════════════════════════
  describe('createVisit', () => {
    it('should create a visit successfully', async () => {
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue(mockDoctor as any);
      const createdVisit = {
        ...mockVisitActive,
        patient: { id: 'patient-1', mrn: 'MRN-001', firstName: 'Alice', lastName: 'Smith' },
        doctor: mockDoctor,
      };
      vi.mocked(prisma.visit.create).mockResolvedValue(createdVisit as any);

      const result = await createVisit(TENANT_ID, {
        patientId: 'patient-1',
        doctorId: 'doctor-1',
        visitType: 'op',
        visitDate: '2026-03-09',
        chiefComplaint: 'Headache',
      });

      expect(result).toEqual(createdVisit);
      expect(prisma.visit.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: TENANT_ID,
            patientId: 'patient-1',
            doctorId: 'doctor-1',
            visitType: 'op',
            chiefComplaint: 'Headache',
            status: 'active',
          }),
        }),
      );
    });

    it('should throw notFound if patient does not exist', async () => {
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(null);

      await expect(
        createVisit(TENANT_ID, {
          patientId: 'no-patient',
          doctorId: 'doctor-1',
          visitType: 'op',
          visitDate: '2026-03-09',
        }),
      ).rejects.toThrow('Patient not found');
    });

    it('should throw notFound if doctor does not exist', async () => {
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue(null);

      await expect(
        createVisit(TENANT_ID, {
          patientId: 'patient-1',
          doctorId: 'no-doctor',
          visitType: 'op',
          visitDate: '2026-03-09',
        }),
      ).rejects.toThrow('Doctor not found');
    });
  });

  // ═══════════════════════════════════════════
  // getVisits
  // ═══════════════════════════════════════════
  describe('getVisits', () => {
    it('should return visits with pagination', async () => {
      const visits = [
        { id: 'visit-1', status: 'active' },
        { id: 'visit-2', status: 'completed' },
      ];
      vi.mocked(prisma.visit.findMany).mockResolvedValue(visits as any);
      vi.mocked(prisma.visit.count).mockResolvedValue(2);

      const result = await getVisits(TENANT_ID, { page: 1, limit: 20 } as any);

      expect(result.visits).toEqual(visits);
      expect(result.total).toBe(2);
      expect(result.page).toBe(1);
      expect(result.limit).toBe(20);
    });
  });

  // ═══════════════════════════════════════════
  // getVisitById
  // ═══════════════════════════════════════════
  describe('getVisitById', () => {
    it('should throw notFound for non-existent visit', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(null);

      await expect(getVisitById(TENANT_ID, 'no-visit')).rejects.toThrow('Visit not found');
    });

    it('should return visit with details', async () => {
      const visitWithDetails = {
        ...mockVisitActive,
        patient: mockPatient,
        doctor: mockDoctor,
        admission: null,
        vitals: [],
        diagnoses: [],
      };
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(visitWithDetails as any);

      const result = await getVisitById(TENANT_ID, 'visit-1');

      expect(result.id).toBe('visit-1');
      expect(result.patient).toBeDefined();
      expect(result.doctor).toBeDefined();
    });
  });

  // ═══════════════════════════════════════════
  // closeVisit
  // ═══════════════════════════════════════════
  describe('closeVisit', () => {
    it('should close an active visit', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      const closedVisit = {
        ...mockVisitActive,
        status: 'completed',
        patient: { id: 'patient-1', mrn: 'MRN-001', firstName: 'Alice', lastName: 'Smith' },
        doctor: { user: { firstName: 'Dr.', lastName: 'House' } },
      };
      vi.mocked(prisma.visit.update).mockResolvedValue(closedVisit as any);

      const result = await closeVisit(TENANT_ID, 'visit-1');

      expect(result.status).toBe('completed');
      expect(prisma.visit.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'visit-1' },
          data: { status: 'completed' },
        }),
      );
    });

    it('should throw badRequest if visit is already completed', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitCompleted as any);

      await expect(closeVisit(TENANT_ID, 'visit-2')).rejects.toThrow('Visit is already closed');
    });

    it('should throw badRequest if visit is already discharged', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitDischarged as any);

      await expect(closeVisit(TENANT_ID, 'visit-3')).rejects.toThrow(
        'Visit has already been discharged',
      );
    });

    it('should throw notFound for non-existent visit on close', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(null);

      await expect(closeVisit(TENANT_ID, 'no-visit')).rejects.toThrow('Visit not found');
    });
  });

  // ═══════════════════════════════════════════
  // createAdmission
  // ═══════════════════════════════════════════
  describe('createAdmission', () => {
    it('should create an admission and mark bed as occupied', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.admission.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue(mockDoctor as any);
      vi.mocked(prisma.bed.findFirst).mockResolvedValue(mockBed as any);
      vi.mocked(prisma.admission.create).mockResolvedValue(mockAdmission as any);
      vi.mocked(prisma.visit.update).mockResolvedValue({} as any);

      const result = await createAdmission(TENANT_ID, USER_ID, {
        visitId: 'visit-1',
        patientId: 'patient-1',
        doctorId: 'doctor-1',
        wardId: 'ward-1',
        bedId: 'bed-1',
        admissionDate: '2026-03-09',
        admissionReason: 'Surgery',
      });

      // admissionType (ip / emergency / daycare) is attached to every
      // admission response now, so match the contract rather than the exact row.
      expect(result).toMatchObject(mockAdmission);
      expect(prisma.admission.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: TENANT_ID,
            visitId: 'visit-1',
            patientId: 'patient-1',
            doctorId: 'doctor-1',
            wardId: 'ward-1',
            bedId: 'bed-1',
            status: 'admitted',
            admittedBy: USER_ID,
          }),
        }),
      );
    });

    it('should throw notFound if visit does not exist for admission', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(null);

      await expect(
        createAdmission(TENANT_ID, USER_ID, {
          visitId: 'no-visit',
          patientId: 'patient-1',
          doctorId: 'doctor-1',
          wardId: 'ward-1',
          bedId: 'bed-1',
          admissionDate: '2026-03-09',
        }),
      ).rejects.toThrow('Visit not found');
    });

    it('should throw conflict if visit already has an admission', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.admission.findUnique).mockResolvedValue(mockAdmission as any);

      await expect(
        createAdmission(TENANT_ID, USER_ID, {
          visitId: 'visit-1',
          patientId: 'patient-1',
          doctorId: 'doctor-1',
          wardId: 'ward-1',
          bedId: 'bed-1',
          admissionDate: '2026-03-09',
        }),
      ).rejects.toThrow('This visit already has an admission');
    });

    it('should throw notFound if bed is not found in the specified ward', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.admission.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue(mockDoctor as any);
      vi.mocked(prisma.bed.findFirst).mockResolvedValue(null);

      await expect(
        createAdmission(TENANT_ID, USER_ID, {
          visitId: 'visit-1',
          patientId: 'patient-1',
          doctorId: 'doctor-1',
          wardId: 'ward-1',
          bedId: 'no-bed',
          admissionDate: '2026-03-09',
        }),
      ).rejects.toThrow('Bed not found in the specified ward');
    });
  });

  // ═══════════════════════════════════════════
  // getAdmissions
  // ═══════════════════════════════════════════
  describe('getAdmissions', () => {
    it('should return paginated admissions', async () => {
      const admissions = [mockAdmission];
      vi.mocked(prisma.admission.findMany).mockResolvedValue(admissions as any);
      vi.mocked(prisma.admission.count).mockResolvedValue(1);

      const result = await getAdmissions(TENANT_ID, { page: 1, limit: 20 } as any);

      // admissionType is attached to each row on the way out.
      expect(result.admissions[0]).toMatchObject(admissions[0]);
      expect(result.admissions).toHaveLength(admissions.length);
      expect(result.total).toBe(1);
    });

    // Emergency / Day Care are the SAME IP flow with a different tag, and the
    // front desk opens an emergency admission without naming a consultant. Left
    // out of "my patients", that admission belonged to nobody and appeared on
    // nobody's list.
    describe('doctor scope', () => {
      beforeEach(() => {
        vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue({ id: 'dp-1' } as any);
        vi.mocked(prisma.admission.findMany).mockResolvedValue([] as any);
        vi.mocked(prisma.admission.count).mockResolvedValue(0);
      });

      it('scopes to this doctor alone by default', async () => {
        await getAdmissions(TENANT_ID, { doctorUserId: 'user-1' } as any);
        const where = vi.mocked(prisma.admission.findMany).mock.calls[0][0]!.where as any;
        expect(where.doctorId).toBe('dp-1');
        expect(where.AND).toBeUndefined();
      });

      it('adds the unassigned admissions when asked', async () => {
        await getAdmissions(TENANT_ID, { doctorUserId: 'user-1', includeUnassigned: true } as any);
        const where = vi.mocked(prisma.admission.findMany).mock.calls[0][0]!.where as any;
        expect(where.doctorId).toBeUndefined();
        expect(where.AND).toContainEqual({ OR: [{ doctorId: 'dp-1' }, { doctorId: null }] });
      });

      // `search` already occupies where.OR — a second top-level OR would
      // silently replace it and the search box would stop working.
      it('does not clobber the search filter', async () => {
        await getAdmissions(TENANT_ID, {
          doctorUserId: 'user-1',
          includeUnassigned: true,
          search: 'sample',
        } as any);
        const where = vi.mocked(prisma.admission.findMany).mock.calls[0][0]!.where as any;
        expect(Array.isArray(where.OR)).toBe(true);
        expect(where.OR.length).toBeGreaterThan(0);
        expect(where.AND).toContainEqual({ OR: [{ doctorId: 'dp-1' }, { doctorId: null }] });
      });

      it('returns nothing when the user has no doctor profile', async () => {
        vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue(null as any);
        const res = await getAdmissions(TENANT_ID, { doctorUserId: 'user-1' } as any);
        expect(res.admissions).toEqual([]);
        expect(prisma.admission.findMany).not.toHaveBeenCalled();
      });
    });
  });

  // ═══════════════════════════════════════════
  // assignAdmissionDoctor — the missing half of a nullable doctorId
  // ═══════════════════════════════════════════
  describe('assignAdmissionDoctor', () => {
    beforeEach(() => {
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        id: 'adm-1',
        status: 'admitted',
        doctorId: null,
        patientId: 'patient-1',
      } as any);
      vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue({ id: 'dp-1' } as any);
      vi.mocked(prisma.admission.update).mockResolvedValue({ id: 'adm-1', doctorId: 'dp-1' } as any);
    });

    it('sets the consultant on an unassigned admission', async () => {
      const res = await assignAdmissionDoctor(TENANT_ID, 'adm-1', 'dp-1', 'user-1');

      expect(prisma.admission.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'adm-1' }, data: { doctorId: 'dp-1' } }),
      );
      expect(res.admissionType).toBe('ip');
    });

    it('clears the consultant when passed null', async () => {
      await assignAdmissionDoctor(TENANT_ID, 'adm-1', null, 'user-1');
      expect(prisma.admission.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { doctorId: null } }),
      );
      // No doctor to look up when clearing.
      expect(prisma.doctorProfile.findFirst).not.toHaveBeenCalled();
    });

    // Who is answerable for a stay is worth an audit row.
    it('records who changed it', async () => {
      await assignAdmissionDoctor(TENANT_ID, 'adm-1', 'dp-1', 'user-1');
      expect(prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            entityType: 'Admission',
            entityId: 'adm-1',
            userId: 'user-1',
            oldValues: { doctorId: null },
            newValues: { doctorId: 'dp-1' },
          }),
        }),
      );
    });

    it('rejects a doctor from another hospital', async () => {
      vi.mocked(prisma.doctorProfile.findFirst).mockResolvedValue(null as any);
      await expect(assignAdmissionDoctor(TENANT_ID, 'adm-1', 'dp-x', 'user-1')).rejects.toThrow(
        'Doctor not found at this hospital',
      );
      expect(prisma.admission.update).not.toHaveBeenCalled();
    });

    it('refuses to rewrite a discharged stay', async () => {
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        id: 'adm-1',
        status: 'discharged',
        doctorId: 'dp-old',
      } as any);
      await expect(assignAdmissionDoctor(TENANT_ID, 'adm-1', 'dp-1', 'user-1')).rejects.toThrow(
        'discharged admission',
      );
    });

    it('throws when the admission is not in this tenant', async () => {
      vi.mocked(prisma.admission.findFirst).mockResolvedValue(null as any);
      await expect(assignAdmissionDoctor(TENANT_ID, 'adm-1', 'dp-1', 'user-1')).rejects.toThrow(
        'Admission not found',
      );
    });
  });

  // ═══════════════════════════════════════════
  // dischargePatient
  // ═══════════════════════════════════════════
  describe('dischargePatient', () => {
    it('should discharge patient and free bed', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'admitted',
      } as any);

      const dischargedAdmission = {
        ...mockAdmission,
        status: 'discharged',
        dischargeDate: new Date(),
        dischargedBy: USER_ID,
      };

      vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) =>
        fn(txProxy({ admission: { update: vi.fn().mockResolvedValue(dischargedAdmission) } })),
      );

      const result = await dischargePatient(TENANT_ID, 'admission-1', USER_ID);

      expect(result.status).toBe('discharged');
      expect(result.dischargedBy).toBe(USER_ID);
    });

    it('is refused while a completed surgery has no cost on the bill', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({ ...mockAdmission, status: 'admitted' } as any);
      vi.mocked(prisma.otRequest.findMany).mockResolvedValueOnce([{ id: 'ot-1', procedureName: 'Knee surgery' }] as any);
      await expect(dischargePatient(TENANT_ID, 'admission-1', USER_ID)).rejects.toThrow(/surgery cost is not on the bill yet: Knee surgery/);
    });

    // #264: a refused final bill never fails the discharge, and never vanishes.
    it('says why the final bill was not issued, and that the charges are still there', async () => {
      const billing = await import('../../../../src/modules/billing/billing.service');
      const { AppError } = await import('../../../../src/shared/appError');
      const spy = vi.spyOn(billing, 'assembleDischargeBill').mockRejectedValue(
        AppError.conflict('This bill cannot be issued: Laser carries GST but has no SAC code.', 'SAC_REQUIRED'),
      );
      try {
        mockPublishedDischargeSummary();
        vi.mocked(prisma.admission.findFirst).mockResolvedValue({ ...mockAdmission, status: 'admitted' } as any);
        vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) =>
          fn(txProxy({ admission: { update: vi.fn().mockResolvedValue({ ...mockAdmission, status: 'discharged' }) } })),
        );
        const result: any = await dischargePatient(TENANT_ID, 'admission-1', USER_ID);
        expect(result.status).toBe('discharged');
        expect(result.dischargeBilling).toBeNull();
        expect(result.dischargeBillingError).toMatch(/Laser carries GST but has no SAC code.*draft bill/);
      } finally {
        spy.mockRestore();
      }
    });

    it('should create discharge summary on discharge (visit status set to discharged)', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'admitted',
      } as any);

      let visitUpdateData: any = null;
      vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) => {
        const tx = txProxy({
          admission: {
            update: vi.fn().mockResolvedValue({
              ...mockAdmission,
              status: 'discharged',
              dischargeDate: new Date(),
              dischargedBy: USER_ID,
            }),
          },
          visit: {
            update: vi.fn().mockImplementation((args: any) => {
              visitUpdateData = args;
              return {};
            }),
          },
        });
        return fn(tx);
      });

      await dischargePatient(TENANT_ID, 'admission-1', USER_ID);

      // Verify the visit status was set to discharged inside the transaction
      expect(visitUpdateData).toEqual(
        expect.objectContaining({
          where: { id: 'visit-1' },
          data: { status: 'discharged' },
        }),
      );
    });

    it('should throw badRequest if patient is already discharged', async () => {
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'discharged',
      } as any);

      await expect(dischargePatient(TENANT_ID, 'admission-1', USER_ID)).rejects.toThrow(
        'Patient is already discharged',
      );
    });

    it('should throw notFound for non-existent admission on discharge', async () => {
      vi.mocked(prisma.admission.findFirst).mockResolvedValue(null);

      await expect(dischargePatient(TENANT_ID, 'no-admission', USER_ID)).rejects.toThrow(
        'Admission not found',
      );
    });

    // Discharging with money outstanding drops the patient off every active-IP
    // worklist (they all filter status='admitted'), which silently writes the
    // balance off. The bill has to be settled first.
    it('should refuse to discharge while the bill is not cleared', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'admitted',
        depositAmount: 0,
      } as any);
      vi.mocked(prisma.bill.findMany).mockResolvedValue([
        {
          id: 'bill-1',
          amountPaid: 1000,
          discountAmount: 0,
          insuranceCoveredAmount: 0,
          billItems: [{ totalAmount: 5000, referenceType: null, referenceId: null }],
        },
      ] as any);

      await expect(dischargePatient(TENANT_ID, 'admission-1', USER_ID)).rejects.toThrow(
        /not cleared/i,
      );
    });

    it('should name the outstanding amount so the counter knows what to collect', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'admitted',
        depositAmount: 0,
      } as any);
      vi.mocked(prisma.bill.findMany).mockResolvedValue([
        {
          id: 'bill-1',
          amountPaid: 1000,
          discountAmount: 0,
          insuranceCoveredAmount: 0,
          billItems: [{ totalAmount: 5000, referenceType: null, referenceId: null }],
        },
      ] as any);
      vi.mocked(prisma.payment.aggregate).mockResolvedValue({ _sum: { amount: 1000 } } as any);
      vi.mocked(prisma.refund.aggregate).mockResolvedValue({ _sum: { amount: 0 } } as any);

      await expect(dischargePatient(TENANT_ID, 'admission-1', USER_ID)).rejects.toThrow('4000.00');
    });

    it('should not let a payer case waive an unpaid patient share', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'ready_to_discharge',
        depositAmount: 0,
      } as any);
      vi.mocked(prisma.bill.findMany).mockResolvedValue([
        {
          id: 'bill-1',
          amountPaid: 12000,
          discountAmount: 0,
          insuranceCoveredAmount: 12000,
          billItems: [{ totalAmount: 17900, referenceType: null, referenceId: null }],
        },
      ] as any);
      // The ₹12,000 in amountPaid is the TPA remittance. No patient/front-desk
      // collection exists, so the ₹5,900 patient share remains payable.
      vi.mocked(prisma.payment.aggregate).mockResolvedValue({ _sum: { amount: 0 } } as any);
      vi.mocked(prisma.refund.aggregate).mockResolvedValue({ _sum: { amount: 0 } } as any);

      await expect(
        dischargePatient(TENANT_ID, 'admission-1', USER_ID, {
          payerCaseId: 'payer-case-1',
          releaseUndertaking: 'Payer processing will continue after discharge.',
        }),
      ).rejects.toThrow(/5900\.00.*payable by the patient/i);
      expect(prisma.insuranceCase.findFirst).not.toHaveBeenCalled();
    });

    // The deposit already on file counts as money collected.
    it('should allow discharge when the deposit covers the charges', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'admitted',
        depositAmount: 5000,
      } as any);
      vi.mocked(prisma.bill.findMany).mockResolvedValue([
        {
          amountPaid: 0,
          discountAmount: 0,
          insuranceCoveredAmount: 0,
          billItems: [{ totalAmount: 5000, referenceType: null, referenceId: null }],
        },
      ] as any);
      vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) =>
        fn(
          txProxy({
            admission: {
              update: vi.fn().mockResolvedValue({ ...mockAdmission, status: 'discharged' }),
            },
          }),
        ),
      );

      const result = await dischargePatient(TENANT_ID, 'admission-1', USER_ID);
      expect(result.status).toBe('discharged');
    });

    // `force` is the LAMA / transfer-out / death override. It skips both gates,
    // so it must leave a reason behind.
    it('should require a reason when forcing past the discharge gates', async () => {
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'admitted',
      } as any);

      await expect(
        dischargePatient(TENANT_ID, 'admission-1', USER_ID, { force: true }),
      ).rejects.toThrow(/reason is required/i);
    });

    // `ready_to_discharge` is the state the counter acts on — the doctor has
    // signed off and the patient is waiting on the bill. Discharge must accept
    // it as a starting state, not just `admitted`.
    it('should discharge a patient who is already ready_to_discharge', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'ready_to_discharge',
        depositAmount: 0,
      } as any);
      vi.mocked(prisma.bill.findMany).mockResolvedValue([]);
      vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) =>
        fn(
          txProxy({
            admission: {
              update: vi.fn().mockResolvedValue({ ...mockAdmission, status: 'discharged' }),
            },
          }),
        ),
      );

      const result = await dischargePatient(TENANT_ID, 'admission-1', USER_ID);
      expect(result.status).toBe('discharged');
    });

    it('should still block a ready_to_discharge patient whose bill is unpaid', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'ready_to_discharge',
        depositAmount: 0,
      } as any);
      vi.mocked(prisma.bill.findMany).mockResolvedValue([
        {
          amountPaid: 0,
          discountAmount: 0,
          insuranceCoveredAmount: 0,
          billItems: [{ totalAmount: 2500, referenceType: null, referenceId: null }],
        },
      ] as any);

      await expect(dischargePatient(TENANT_ID, 'admission-1', USER_ID)).rejects.toThrow(
        /not cleared/i,
      );
    });

    // Gap item 337: a signed (finalized) summary is the clinical sign-off too.
    it('accepts a signed (finalized) discharge summary, not only a published one', async () => {
      mockPublishedDischargeSummary();
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({ ...mockAdmission, status: 'admitted' } as any);
      vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) =>
        fn(txProxy({ admission: { update: vi.fn().mockResolvedValue({ ...mockAdmission, status: 'discharged' }) } })),
      );

      // Only the clinical gate is under test; the bill gate may still refuse.
      await dischargePatient(TENANT_ID, 'admission-1', USER_ID).catch(() => undefined);

      const where = vi.mocked(prisma.dischargeSummary.findFirst).mock.calls[0][0]!.where as any;
      expect(where.status).toEqual({ in: ['finalized', 'published'] });
    });

    it('should discharge with an unpaid bill when forced with a reason', async () => {
      // No published summary and a live balance — both gates would normally fail.
      vi.mocked(prisma.dischargeSummary.findFirst).mockResolvedValue(null as any);
      vi.mocked(prisma.admission.findFirst).mockResolvedValue({
        ...mockAdmission,
        status: 'admitted',
        depositAmount: 0,
      } as any);
      vi.mocked(prisma.bill.findMany).mockResolvedValue([
        {
          amountPaid: 0,
          discountAmount: 0,
          insuranceCoveredAmount: 0,
          billItems: [{ totalAmount: 5000, referenceType: null, referenceId: null }],
        },
      ] as any);
      vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) =>
        fn(
          txProxy({
            admission: {
              update: vi.fn().mockResolvedValue({ ...mockAdmission, status: 'discharged' }),
            },
          }),
        ),
      );

      const result = await dischargePatient(TENANT_ID, 'admission-1', USER_ID, {
        force: true,
        reason: 'LAMA — patient left against medical advice',
      });
      expect(result.status).toBe('discharged');
    });
  });

  // ═══════════════════════════════════════════
  // createTransfer
  // ═══════════════════════════════════════════
  describe('createTransfer', () => {
    it('should create a transfer request', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      const createdTransfer = {
        ...mockTransfer,
        patient: { id: 'patient-1', mrn: 'MRN-001', firstName: 'Alice', lastName: 'Smith' },
        fromDoctor: null,
        toDoctor: null,
        fromWard: { id: 'ward-1', name: 'General Ward' },
        toWard: { id: 'ward-2', name: 'ICU' },
      };
      vi.mocked(prisma.patientTransfer.create).mockResolvedValue(createdTransfer as any);

      const result = await createTransfer(TENANT_ID, USER_ID, {
        patientId: 'patient-1',
        visitId: 'visit-1',
        transferType: 'ward',
        fromWardId: 'ward-1',
        toWardId: 'ward-2',
        reason: 'Upgrade required',
      });

      expect(result.status).toBe('requested');
      expect(prisma.patientTransfer.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: TENANT_ID,
            patientId: 'patient-1',
            visitId: 'visit-1',
            transferType: 'ward',
            status: 'requested',
            requestedBy: USER_ID,
          }),
        }),
      );
    });

    // Test Report 3 / C16. Nursing was given transfer authority so a ward
    // move no longer needs the front desk. One route serves both a placement
    // move and a consultant handoff, and the second rewrites visit, admission
    // and appointment doctorId — clinical responsibility, not placement.
    it('lets a nurse move a patient between wards', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      vi.mocked(prisma.patientTransfer.create).mockResolvedValue({ ...mockTransfer } as any);

      await expect(
        createTransfer(
          TENANT_ID,
          USER_ID,
          { patientId: 'patient-1', visitId: 'visit-1', transferType: 'ward_to_ward', toWardId: 'ward-2' } as any,
          ['nurse'],
        ),
      ).resolves.toBeDefined();
    });

    it('refuses to let a nurse reassign the consultant', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);

      await expect(
        createTransfer(
          TENANT_ID,
          USER_ID,
          { patientId: 'patient-1', visitId: 'visit-1', transferType: 'doctor_to_doctor', toDoctorId: 'doc-2' } as any,
          ['nurse'],
        ),
      ).rejects.toThrow(/clinical decision/i);
      // Refused before anything is written.
      expect(prisma.patientTransfer.create).not.toHaveBeenCalled();
    });

    it('refuses a nurse_admin consultant handoff too', async () => {
      await expect(
        createTransfer(
          TENANT_ID,
          USER_ID,
          { patientId: 'patient-1', visitId: 'visit-1', transferType: 'doctor_to_doctor', toDoctorId: 'doc-2' } as any,
          ['nurse_admin'],
        ),
      ).rejects.toThrow(/clinical decision/i);
    });

    it('still lets a doctor hand the consultant over', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      vi.mocked(prisma.patientTransfer.create).mockResolvedValue({ ...mockTransfer } as any);

      await expect(
        createTransfer(
          TENANT_ID,
          USER_ID,
          { patientId: 'patient-1', visitId: 'visit-1', transferType: 'doctor_to_doctor', toDoctorId: 'doc-2' } as any,
          ['doctor'],
        ),
      ).resolves.toBeDefined();
    });

    it('does not block someone who is a nurse AND a doctor here', async () => {
      // The weaker of two roles must not veto the stronger.
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      vi.mocked(prisma.patientTransfer.create).mockResolvedValue({ ...mockTransfer } as any);

      await expect(
        createTransfer(
          TENANT_ID,
          USER_ID,
          { patientId: 'patient-1', visitId: 'visit-1', transferType: 'doctor_to_doctor', toDoctorId: 'doc-2' } as any,
          ['nurse', 'doctor'],
        ),
      ).resolves.toBeDefined();
    });

    it('should throw notFound if visit does not exist for transfer', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(null);

      await expect(
        createTransfer(TENANT_ID, USER_ID, {
          patientId: 'patient-1',
          visitId: 'no-visit',
          transferType: 'ward',
          reason: 'Test',
        }),
      ).rejects.toThrow('Visit not found');
    });
  });

  // ═══════════════════════════════════════════
  // approveTransfer
  // ═══════════════════════════════════════════
  describe('approveTransfer', () => {
    it('should approve a transfer request', async () => {
      vi.mocked(prisma.patientTransfer.findFirst).mockResolvedValue(mockTransfer as any);
      const approvedTransfer = {
        ...mockTransfer,
        status: 'approved',
        approvedBy: 'admin-1',
        patient: { id: 'patient-1', mrn: 'MRN-001', firstName: 'Alice', lastName: 'Smith' },
        fromDoctor: null,
        toDoctor: null,
        fromWard: { id: 'ward-1', name: 'General Ward' },
        toWard: { id: 'ward-2', name: 'ICU' },
      };
      vi.mocked(prisma.patientTransfer.update).mockResolvedValue(approvedTransfer as any);
      const txUpdate = vi.fn().mockResolvedValue(approvedTransfer);
      // The approval is written inside a transaction, so the tx client — not the
      // top-level prisma mock — is what returns the updated row.
      vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) =>
        fn(txProxy({ patientTransfer: { update: txUpdate } })),
      );

      const result = await approveTransfer(TENANT_ID, 'transfer-1', 'admin-1');

      expect(result.status).toBe('approved');
      // The write happens on the TRANSACTION client, so assert through the tx
      // stub rather than the top-level prisma mock.
      expect(txUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'transfer-1' } }),
      );
    });

    it('should throw notFound if transfer does not exist', async () => {
      vi.mocked(prisma.patientTransfer.findFirst).mockResolvedValue(null);

      await expect(approveTransfer(TENANT_ID, 'no-transfer', 'admin-1')).rejects.toThrow(
        'Transfer not found',
      );
    });

    it('should throw badRequest if transfer is already approved', async () => {
      vi.mocked(prisma.patientTransfer.findFirst).mockResolvedValue({
        ...mockTransfer,
        status: 'approved',
      } as any);

      await expect(approveTransfer(TENANT_ID, 'transfer-1', 'admin-1')).rejects.toThrow(
        'Transfer has already been approved',
      );
    });
  });

  // ═══════════════════════════════════════════
  // recordVitals
  // ═══════════════════════════════════════════
  describe('recordVitals', () => {
    it('should record vital signs successfully', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      const createdVital = {
        id: 'vital-1',
        visitId: 'visit-1',
        patientId: 'patient-1',
        bloodPressureSystolic: 120,
        bloodPressureDiastolic: 80,
        pulseRate: 72,
        temperature: 98.6,
        respiratoryRate: 16,
        oxygenSaturation: 98,
        weightKg: 70,
        heightCm: 175,
        bmi: 22.9,
        recordedBy: USER_ID,
        recorder: { id: USER_ID, firstName: 'Nurse', lastName: 'Joy' },
      };
      vi.mocked(prisma.vital.create).mockResolvedValue(createdVital as any);

      const result = await recordVitals(TENANT_ID, USER_ID, ['nurse'], {
        visitId: 'visit-1',
        patientId: 'patient-1',
        bloodPressureSystolic: 120,
        bloodPressureDiastolic: 80,
        pulseRate: 72,
        temperature: 98.6,
        respiratoryRate: 16,
        oxygenSaturation: 98,
        weightKg: 70,
        heightCm: 175,
      });

      expect(result.id).toBe('vital-1');
      expect(result.bloodPressureSystolic).toBe(120);
      expect(result.bmi).toBe(22.9);
      expect(prisma.vital.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            visitId: 'visit-1',
            patientId: 'patient-1',
            bloodPressureSystolic: 120,
            bloodPressureDiastolic: 80,
            pulseRate: 72,
            temperature: 98.6,
            recordedBy: USER_ID,
          }),
        }),
      );
    });

    it('should throw badRequest if patient does not match the visit', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue({
        ...mockVisitActive,
        patientId: 'different-patient',
      } as any);

      await expect(
        recordVitals(TENANT_ID, USER_ID, ['nurse'], {
          visitId: 'visit-1',
          patientId: 'patient-1',
          bloodPressureSystolic: 120,
          bloodPressureDiastolic: 80,
        }),
      ).rejects.toThrow('Patient does not match the visit');
    });

    // Doctors examine patients too and record their own readings — the
    // nurse-only restriction was deliberately lifted (Phase 1 DR5). Every
    // vital carries recordedBy, so authorship is never ambiguous.
    it('allows a doctor to record vitals', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.vital.create).mockResolvedValue({ id: 'vital-1' } as any);

      await expect(
        recordVitals(TENANT_ID, USER_ID, ['doctor'], {
          visitId: 'visit-1',
          patientId: 'patient-1',
          bloodPressureSystolic: 120,
          bloodPressureDiastolic: 80,
        }),
      ).resolves.toBeDefined();
    });

    it('should reject front desk and other non-clinical roles', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);

      await expect(
        recordVitals(TENANT_ID, USER_ID, ['front_desk'], {
          visitId: 'visit-1',
          patientId: 'patient-1',
          bloodPressureSystolic: 120,
        }),
      ).rejects.toThrow(/clinical staff/);
    });

    it('should calculate BMI when weight and height are provided', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      vi.mocked(prisma.vital.create).mockImplementation(async (args: any) => {
        return { id: 'vital-2', ...args.data };
      });

      const result = await recordVitals(TENANT_ID, USER_ID, ['nurse'], {
        visitId: 'visit-1',
        patientId: 'patient-1',
        weightKg: 70,
        heightCm: 175,
      });

      // BMI = 70 / (1.75 * 1.75) = 22.857... => 22.9
      expect(result.bmi).toBe(22.9);
    });
  });

  // ═══════════════════════════════════════════
  // getVitals
  // ═══════════════════════════════════════════
  describe('getVitals', () => {
    it('should return paginated vitals for a patient', async () => {
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      const vitals = [
        { id: 'vital-1', bloodPressureSystolic: 120 },
        { id: 'vital-2', bloodPressureSystolic: 130 },
      ];
      vi.mocked(prisma.vital.findMany).mockResolvedValue(vitals as any);
      vi.mocked((prisma.vital as any).count).mockResolvedValue(2);

      const result = await getVitals(TENANT_ID, 'patient-1', { page: 1, limit: 20 } as any);

      expect(result.vitals).toEqual(vitals);
      expect(result.total).toBe(2);
    });
  });

  // ═══════════════════════════════════════════
  // addDiagnosis
  // ═══════════════════════════════════════════
  describe('addDiagnosis', () => {
    it('should add a diagnosis to a visit', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(mockVisitActive as any);
      const createdDiagnosis = {
        id: 'diag-1',
        visitId: 'visit-1',
        patientId: 'patient-1',
        icdCode: 'J06.9',
        diagnosisName: 'Upper Respiratory Infection',
        diagnosisType: 'primary',
        notes: 'Acute',
        diagnosedBy: USER_ID,
        diagnoser: { id: USER_ID, firstName: 'Dr.', lastName: 'House' },
        visit: { id: 'visit-1', visitDate: new Date(), visitType: 'op' },
      };
      vi.mocked(prisma.diagnosis.create).mockResolvedValue(createdDiagnosis as any);

      const result = await addDiagnosis(TENANT_ID, USER_ID, {
        visitId: 'visit-1',
        patientId: 'patient-1',
        icdCode: 'J06.9',
        diagnosisName: 'Upper Respiratory Infection',
        diagnosisType: 'primary',
        notes: 'Acute',
      });

      expect(result.id).toBe('diag-1');
      expect(result.diagnosisName).toBe('Upper Respiratory Infection');
      expect(prisma.diagnosis.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            visitId: 'visit-1',
            patientId: 'patient-1',
            icdCode: 'J06.9',
            diagnosisName: 'Upper Respiratory Infection',
            diagnosisType: 'primary',
            diagnosedBy: USER_ID,
          }),
        }),
      );
    });

    it('should throw notFound if visit does not exist for diagnosis', async () => {
      vi.mocked(prisma.visit.findFirst).mockResolvedValue(null);

      await expect(
        addDiagnosis(TENANT_ID, USER_ID, {
          visitId: 'no-visit',
          patientId: 'patient-1',
          diagnosisName: 'Test',
        }),
      ).rejects.toThrow('Visit not found');
    });
  });

  // ═══════════════════════════════════════════
  // getDiagnoses
  // ═══════════════════════════════════════════
  describe('getDiagnoses', () => {
    it('should return paginated diagnoses for a patient', async () => {
      vi.mocked(prisma.patient.findFirst).mockResolvedValue(mockPatient as any);
      const diagnoses = [{ id: 'diag-1', diagnosisName: 'Flu' }];
      vi.mocked(prisma.diagnosis.findMany).mockResolvedValue(diagnoses as any);
      vi.mocked((prisma.diagnosis as any).count).mockResolvedValue(1);

      const result = await getDiagnoses(TENANT_ID, 'patient-1', { page: 1, limit: 20 } as any);

      expect(result.diagnoses).toEqual(diagnoses);
      expect(result.total).toBe(1);
    });
  });

  // ═══════════════════════════════════════════
  // updateDiagnosis
  // ═══════════════════════════════════════════
  describe('updateDiagnosis', () => {
    it('should update a diagnosis', async () => {
      vi.mocked(prisma.diagnosis.findFirst).mockResolvedValue({
        id: 'diag-1',
        visitId: 'visit-1',
        patientId: 'patient-1',
        diagnosisName: 'Old Name',
      } as any);
      const updatedDiag = {
        id: 'diag-1',
        diagnosisName: 'Updated Diagnosis',
        icdCode: 'J11',
        diagnoser: { id: USER_ID, firstName: 'Dr.', lastName: 'House' },
        visit: { id: 'visit-1', visitDate: new Date(), visitType: 'op' },
      };
      vi.mocked(prisma.diagnosis.update).mockResolvedValue(updatedDiag as any);

      const result = await updateDiagnosis(TENANT_ID, 'diag-1', {
        diagnosisName: 'Updated Diagnosis',
        icdCode: 'J11',
      });

      expect(result.diagnosisName).toBe('Updated Diagnosis');
      expect(prisma.diagnosis.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'diag-1' },
          data: expect.objectContaining({
            diagnosisName: 'Updated Diagnosis',
            icdCode: 'J11',
          }),
        }),
      );
    });

    it('should throw notFound for non-existent diagnosis on update', async () => {
      vi.mocked(prisma.diagnosis.findFirst).mockResolvedValue(null);

      await expect(
        updateDiagnosis(TENANT_ID, 'no-diag', { diagnosisName: 'Test' }),
      ).rejects.toThrow('Diagnosis not found');
    });
  });

  // ═══════════════════════════════════════════
  // deleteDiagnosis
  // ═══════════════════════════════════════════
  describe('deleteDiagnosis', () => {
    it('should delete a diagnosis', async () => {
      vi.mocked(prisma.diagnosis.findFirst).mockResolvedValue({
        id: 'diag-1',
        visitId: 'visit-1',
      } as any);
      vi.mocked(prisma.diagnosis.delete).mockResolvedValue({} as any);

      await deleteDiagnosis(TENANT_ID, 'diag-1');

      expect(prisma.diagnosis.delete).toHaveBeenCalledWith({ where: { id: 'diag-1' } });
    });

    it('should throw notFound for non-existent diagnosis on delete', async () => {
      vi.mocked(prisma.diagnosis.findFirst).mockResolvedValue(null);

      await expect(deleteDiagnosis(TENANT_ID, 'no-diag')).rejects.toThrow(
        'Diagnosis not found',
      );
    });
  });
});
