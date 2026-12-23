import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/modules/billing/billing.service', () => ({ billOtRequest: vi.fn() }));

import { labPrefill } from '../../../../src/modules/compliance/ot-anaesthesia.forms';
import { prisma } from '../../../../src/config/database';
import { getOTRequestById, getOTRequests, updateOTRequest } from '../../../../src/modules/compliance/compliance.service';
import { submitAnaesthesiaCheckSchema } from '../../../../src/modules/compliance/compliance.validation';
import {
  alertAnaesthetist,
  getAnaesthesiaCheck,
  getAnaesthesiaReport,
  listAnaesthesiaCases,
  saveAnaesthesiaDraft,
  submitAnaesthesiaCheck,
} from '../../../../src/modules/compliance/ot-anaesthesia.service';

const T = 'tenant-1';
const ANAES = 'user-5';
const CASE = {
  id: 'ot-1', status: 'scheduled', urgency: 'elective', procedureName: 'Appendectomy', visitId: 'v-1',
  scheduledDate: new Date('2026-12-20T00:00:00Z'), scheduledStartTime: '10:00', ot: { name: 'OT-1' },
  patient: { id: 'pat-1', firstName: 'Sample', lastName: 'Patient' },
  doctor: { user: { id: 'user-9', firstName: 'Asha', lastName: 'Rao' } }, surgeon: null,
  anaesthetistId: 'doc-5', anaesthetist: { user: { id: ANAES } },
};
const VITALS = { bp_systolic: 120, bp_diastolic: 80, pulse: 72, spo2: 99 };
const FULL = { ...VITALS, allergies: 'None known', asa_status: 'ASA II', mallampati: 'Class I', difficult_airway: false };
const SHORT = { ...FULL, last_food: 'Rice at 9 pm', samples_sent: true };
const submit = (over: object = {}, user = ANAES) =>
  submitAnaesthesiaCheck(T, user, 'ot-1', { data: FULL, decision: 'fit', previousCheckId: null, ...over } as any);
const db = prisma as any;

beforeEach(() => {
  vi.resetAllMocks();
  db.otRequest.findFirst.mockResolvedValue(CASE);
  db.otAnaesthesiaCheck.findFirst.mockResolvedValue(null);
  db.otAnaesthesiaCheck.create.mockImplementation(async (a: any) => ({ id: 'chk-1', ...a.data }));
  db.otAnaesthesiaCheck.update.mockImplementation(async (a: any) => ({ id: a.where.id, ...a.data }));
  db.$transaction.mockImplementation((fn: any) => fn(prisma));
  for (const m of ['otAnaesthesiaCheck', 'otConsent', 'patientAllergy', 'labResult', 'labOrderItem']) db[m].findMany.mockResolvedValue([]);
});

describe('Who can open the anaesthesia check', () => {
  it('only the anaesthetist on the case, for every action', async () => {
    for (const user of ['admin-1', 'user-9']) {
      await expect(getAnaesthesiaCheck(T, user, 'ot-1')).rejects.toMatchObject({ statusCode: 403 });
      await expect(saveAnaesthesiaDraft(T, user, 'ot-1', { data: {} })).rejects.toMatchObject({ statusCode: 403 });
      await expect(submit({}, user)).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(db.otAnaesthesiaCheck.create).not.toHaveBeenCalled();
    await expect(getAnaesthesiaCheck(T, ANAES, 'ot-1')).resolves.toMatchObject({ request: { id: 'ot-1' } });
  });

  it('lists only the cases that name the caller, with what is done', async () => {
    db.otRequest.findMany.mockResolvedValue([CASE]);
    db.otAnaesthesiaCheck.findMany.mockResolvedValue([
      { otRequestId: 'ot-1', decision: null, submittedAt: null },
      { otRequestId: 'ot-1', decision: 'fit', submittedAt: new Date() },
    ]);
    expect(await listAnaesthesiaCases(T, ANAES)).toMatchObject([
      { id: 'ot-1', formType: 'full', hasDraft: true, check: { decision: 'fit' }, surgeonName: 'Dr. Asha Rao' },
    ]);
    expect(db.otRequest.findMany.mock.calls[0][0].where).toEqual({ tenantId: T, anaesthetist: { userId: ANAES } });
  });
});

describe('Filling the check', () => {
  it('gives the full form for planned and the short form for emergency', async () => {
    const keys = async () => (await getAnaesthesiaCheck(T, ANAES, 'ot-1')).form.fields.map((f) => f.key);
    expect(await keys()).toEqual(expect.arrayContaining(['ecg', 'mets', 'mouth_opening']));
    db.otRequest.findFirst.mockResolvedValue({ ...CASE, urgency: 'emergency' });
    const short = await keys();
    expect(short).toEqual(expect.arrayContaining(['allergies', 'spo2', 'mallampati', 'last_food', 'samples_sent']));
    expect(short).not.toContain('ecg');
  });

  it('saves an unfinished draft, then submits it as the same record', async () => {
    await saveAnaesthesiaDraft(T, ANAES, 'ot-1', { data: { pulse: 72 } });
    expect(db.otAnaesthesiaCheck.create.mock.calls[0][0].data).toMatchObject({ submittedAt: null, formType: 'full' });
    db.otAnaesthesiaCheck.findFirst.mockImplementation(async (a: any) => (a.where.submittedAt === null ? { id: 'draft-1' } : null));
    await submit();
    const { where, data } = db.otAnaesthesiaCheck.update.mock.calls[0][0];
    expect(where).toEqual({ id: 'draft-1' });
    expect(data).toMatchObject({ decision: 'fit', submittedAt: expect.any(Date), data: expect.objectContaining(VITALS) });
  });

  it('needs the required answers, and the meal and samples in an emergency', async () => {
    await expect(submit({ data: { ...FULL, spo2: undefined } })).rejects.toThrow(/SpO₂.*required/);
    await expect(submit({ data: { ...FULL, spo2: 990 } })).rejects.toThrow(/SpO₂/);
    db.otRequest.findFirst.mockResolvedValue({ ...CASE, urgency: 'emergency' });
    await expect(submit()).rejects.toThrow(/Last food.*required/);
    await submit({ data: SHORT });
    expect(db.otAnaesthesiaCheck.create.mock.calls[0][0].data.formType).toBe('short');
  });

  it('is locked once submitted, and once the surgery has started', async () => {
    db.otAnaesthesiaCheck.findFirst.mockImplementation(async (a: any) => (a.where.submittedAt === null ? null : { id: 'chk-0' }));
    await expect(submit()).rejects.toMatchObject({ code: 'OT_ANAESTHESIA_ALREADY_SUBMITTED' });
    // Checking again on purpose adds a new record and leaves the old one alone.
    await submit({ previousCheckId: 'chk-0' });
    expect(db.otAnaesthesiaCheck.create).toHaveBeenCalledTimes(1);
    expect(db.otAnaesthesiaCheck.update).not.toHaveBeenCalled();
    db.otRequest.findFirst.mockResolvedValue({ ...CASE, status: 'in_progress' });
    await expect(submit({ previousCheckId: 'chk-0' })).rejects.toThrow(/before the surgery starts/);
  });

  it('keeps the findings and the decision out of the audit trail', async () => {
    await submit({ decision: 'not_fit', remarks: 'Severe asthma' });
    const entry = JSON.stringify(db.auditLog.create.mock.calls);
    expect(entry).toContain('Anaesthesia check submitted');
    expect(entry).not.toMatch(/asthma|not_fit|ASA II/);
  });

  it('needs a reason unless the patient is simply fit', () => {
    const ok = (body: object) =>
      submitAnaesthesiaCheckSchema.safeParse({
        params: { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' }, body: { data: {}, previousCheckId: null, ...body },
      }).success;
    expect(ok({ decision: 'fit' })).toBe(true);
    expect(ok({ decision: 'not_fit' })).toBe(false);
    expect(ok({ decision: 'fit_high_risk', remarks: 'Low platelets' })).toBe(true);
    expect(ok({ decision: 'maybe' })).toBe(false);
  });
});

describe('Report to the surgeon', () => {
  const CHECK = { id: 'chk-1', otRequestId: 'ot-1', decision: 'fit_high_risk', remarks: 'Severe asthma', data: FULL, submittedAt: new Date() };

  it('is read by the surgeon and the anaesthetist only', async () => {
    db.otAnaesthesiaCheck.findMany.mockResolvedValue([CHECK]);
    for (const user of ['user-9', ANAES]) {
      expect((await getAnaesthesiaReport(T, user, 'ot-1')).checks).toEqual([CHECK]);
    }
    await expect(getAnaesthesiaReport(T, 'admin-1', 'ot-1')).rejects.toMatchObject({ statusCode: 403 });
    // With another surgeon named, the doctor who only asked for it is out.
    db.otRequest.findFirst.mockResolvedValue({ ...CASE, surgeon: { user: { id: 'user-7' } } });
    await expect(getAnaesthesiaReport(T, 'user-9', 'ot-1')).rejects.toMatchObject({ statusCode: 403 });
    await expect(getAnaesthesiaReport(T, 'user-7', 'ot-1')).resolves.toBeTruthy();
    // A draft is never part of the report.
    expect(db.otAnaesthesiaCheck.findMany.mock.calls[0][0].where.submittedAt).toEqual({ not: null });
  });

  it('shows everyone else only cleared or not cleared', async () => {
    db.otRequest.findMany.mockResolvedValue([CASE]);
    db.otAnaesthesiaCheck.findMany.mockResolvedValue([CHECK]);
    const row = async (user: string) =>
      ((await getOTRequests(T, { page: 1, limit: 10 } as any, user)).requests[0] as any).anaesthesia;
    expect(await row('admin-1')).toEqual({ status: 'cleared', canRead: false, submittedAt: CHECK.submittedAt });
    expect(await row('user-9')).toMatchObject({ canRead: true, decision: 'fit_high_risk' });
    const detail = JSON.stringify(await getOTRequestById(T, 'ot-1', 'admin-1'));
    expect(detail).toContain('"status":"cleared"');
    expect(detail).not.toMatch(/high_risk|asthma/);
    db.otAnaesthesiaCheck.findMany.mockResolvedValue([{ ...CHECK, decision: 'not_fit' }, CHECK]);
    expect(await row('admin-1')).toMatchObject({ status: 'not_cleared' });
  });

  it('tells the surgeon who submitted it, without the findings', async () => {
    db.otRequest.findFirst.mockResolvedValue({ ...CASE, anaesthetist: { user: { id: ANAES, firstName: 'Ravi', lastName: 'K' } } });
    await submit({ decision: 'not_fit', remarks: 'Severe asthma' });
    const sent = db.notification.create.mock.calls.map((c: any) => c[0].data);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      userId: 'user-9', title: 'Dr. Ravi K has submitted the report', referenceType: 'ot_anaesthesia_report', referenceId: 'ot-1',
    });
    expect(sent[0].message).toContain('Not fit');
    expect(sent[0].message).not.toContain('asthma');
    // A failed alert does not lose the report.
    db.notification.create.mockRejectedValue(new Error('down'));
    await expect(submit()).resolves.toMatchObject({ decision: 'fit' });
  });
});

describe('Alerting the anaesthetist', () => {
  const sent = () => db.notification.create.mock.calls.map((c: any) => c[0].data);

  it('alerts a newly named anaesthetist once, and urgently for an emergency', async () => {
    await alertAnaesthetist(T, 'desk', CASE as any, null);
    await alertAnaesthetist(T, 'desk', CASE as any, 'doc-5');
    await alertAnaesthetist(T, ANAES, CASE as any, null);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ userId: ANAES, referenceType: 'ot_anaesthesia_assigned', referenceId: 'ot-1' });
    expect(sent()[0].message).toContain('20/12/2026 at 10:00 in OT-1');
    await alertAnaesthetist(T, 'desk', { ...CASE, urgency: 'emergency' } as any, null);
    expect(sent()[1].title).toMatch(/URGENT/);
  });

  it('is sent when the anaesthetist is changed on a booking', async () => {
    db.otRequest.findFirst.mockResolvedValue({ ...CASE, status: 'requested', scheduledDate: null, anaesthetistId: null });
    db.otRequest.update.mockResolvedValue(CASE);
    db.$queryRaw.mockResolvedValue([]);
    db.$queryRawUnsafe?.mockResolvedValue?.([]);
    await updateOTRequest(T, 'ot-1', 'desk', { anaesthetistId: 'doc-5' } as any);
    expect(sent().some((n: any) => n.userId === ANAES)).toBe(true);
  });
});

describe('Lab results copied into the form', () => {
  const lab = (parameterName: string, value: string, unit: string | null, status = 'approved') => ({ parameterName, value, unit, status });
  it('fills only verified results whose name and unit are certain', () => {
    expect(
      labPrefill([
        lab('Haemoglobin', '12.4', 'gm/dL'), lab('Platelet Count', '2.5', 'lakh/cumm'), lab('INR', '1.1', null),
        lab('Urine Creatinine', '90', 'mg/dL'), lab('Serum Creatinine', '0.9', 'mg/dL', 'entered'),
      ]),
    ).toEqual({ hemoglobin: 12.4, inr: 1.1 });
    expect(labPrefill([lab('Platelets', '250', '10^3/µL'), lab('INR', 'Clotted', null)])).toEqual({ platelets: 250 });
  });
});
