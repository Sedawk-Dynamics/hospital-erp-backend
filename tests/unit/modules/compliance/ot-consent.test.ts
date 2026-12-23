import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/modules/billing/billing.service', () => ({ billOtRequest: vi.fn() }));

import { prisma } from '../../../../src/config/database';
import { getOTRequests, updateOTRequest } from '../../../../src/modules/compliance/compliance.service';
import {
  askPatientForConsent,
  getPortalConsent,
  listPortalConsents,
  recordOtConsent,
  recordPortalConsent,
} from '../../../../src/modules/compliance/ot-consent.service';
import { recordOtConsentSchema } from '../../../../src/modules/compliance/compliance.validation';
import { createSubmission, setOtConsentForm, updateHospitalForm } from '../../../../src/modules/forms/forms.service';

const TENANT = 'tenant-1';
const SIGNATURE = 'data:image/png;base64,iVBORw0KGgo=';
const field = (type: string, key: string, required = true) => ({ id: key, key, label: key, type, required, width: 'full' });
const SCHEMA = { version: 1, fields: [field('checkbox', 'understood'), field('signature', 'sign')] };
const FORM = { id: 'form-1', tenantId: TENANT, name: 'Surgery consent', version: 2, schema: SCHEMA, isPublished: true, archivedAt: null, isOtConsent: true };
const CASE = {
  id: 'ot-1', status: 'scheduled', procedureName: 'Appendectomy', urgency: 'emergency', otId: 'room-1',
  patient: { id: 'pat-1', firstName: 'Sample', lastName: 'Patient' },
  doctor: { user: { id: 'user-9' } }, surgeon: { user: { id: 'user-9' } }, anaesthetist: { user: { id: 'user-5' } },
};
const AGREE = {
  formId: 'form-1', formVersion: 2, decision: 'agreed' as const, signedByName: 'Sample Patient', signedByRelation: 'Self',
  data: { understood: true, sign: SIGNATURE } as Record<string, unknown>,
};
const REFUSE = { ...AGREE, decision: 'refused' as const, refusalReason: 'Wants a second opinion', data: {} };
const save = (over: object = {}) => recordOtConsent(TENANT, 'user-9', 'ot-1', { ...AGREE, ...over } as any);

beforeEach(() => {
  vi.resetAllMocks();
  (prisma.otRequest.findFirst as any).mockResolvedValue(CASE);
  (prisma.hospitalForm.findFirst as any).mockResolvedValue(FORM);
  (prisma.otConsent.create as any).mockImplementation(async (a: any) => ({ id: 'c-1', ...a.data }));
  (prisma.otConsent.findMany as any).mockResolvedValue([]);
  (prisma.auditLog.create as any).mockResolvedValue({});
  (prisma.$transaction as any).mockImplementation((fn: any) => fn(prisma));
  (prisma.hospitalForm.update as any).mockImplementation(async (a: any) => ({ ...FORM, ...a.data }));
});

describe('Recording OT consent', () => {
  it('keeps the signature, the wording shown and who signed', async () => {
    await save();
    expect((prisma.otConsent.create as any).mock.calls[0][0].data).toMatchObject({
      otRequestId: 'ot-1', patientId: 'pat-1', decision: 'agreed', formVersion: 2, formSnapshot: SCHEMA,
      signedByName: 'Sample Patient', recordedById: 'user-9', data: { understood: true, sign: SIGNATURE },
    });
  });

  it('will not accept an agreement without the signature or the tick', async () => {
    await expect(save({ data: { understood: true } })).rejects.toThrow(/sign.*required/);
    await expect(save({ data: { understood: false, sign: SIGNATURE } })).rejects.toThrow(/must be ticked/);
    await expect(save({ data: { understood: true, sign: 'yes' } })).rejects.toThrow(/drawn on screen/);
    expect(prisma.otConsent.create).not.toHaveBeenCalled();
  });

  it('saves a refusal with its reason, unsigned if need be, and alerts the other doctors', async () => {
    await save(REFUSE);
    expect((prisma.otConsent.create as any).mock.calls[0][0].data).toMatchObject({
      decision: 'refused', refusalReason: 'Wants a second opinion',
    });
    const alerts = (prisma.notification.createMany as any).mock.calls[0][0].data;
    expect(alerts.map((a: any) => a.userId)).toEqual(['user-5']);
  });

  it('refuses when no form is set, the form changed, or the surgery has started', async () => {
    (prisma.hospitalForm.findFirst as any).mockResolvedValue(null);
    await expect(save()).rejects.toMatchObject({ code: 'OT_CONSENT_FORM_MISSING' });
    (prisma.hospitalForm.findFirst as any).mockResolvedValue({ ...FORM, version: 3 });
    await expect(save()).rejects.toMatchObject({ code: 'OT_CONSENT_FORM_CHANGED' });
    (prisma.otRequest.findFirst as any).mockResolvedValue({ ...CASE, status: 'in_progress' });
    await expect(save()).rejects.toThrow(/before the surgery starts/);
  });

  it('needs a reason to refuse', () => {
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const ok = (body: object) => recordOtConsentSchema.safeParse({ params: { id }, body: { ...body, formId: id } }).success;
    expect(ok(AGREE)).toBe(true);
    expect(ok(REFUSE)).toBe(true);
    expect(ok({ ...REFUSE, refusalReason: undefined })).toBe(false);
  });
});

describe('Signing in the patient portal', () => {
  const MINE = ['pat-1'];
  const row = { ...CASE, tenantId: TENANT, visitId: 'visit-1', tenant: { name: 'City Hospital' }, consents: [] as unknown[] };

  it('alerts the doctors when the patient signs', async () => {
    await recordPortalConsent(MINE, 'patient-user', 'ot-1', AGREE as any);
    expect((prisma.otConsent.create as any).mock.calls[0][0].data).toMatchObject({ recordedById: 'patient-user' });
    const alerts = (prisma.notification.createMany as any).mock.calls[0][0].data;
    expect(alerts.map((a: any) => a.userId).sort()).toEqual(['user-5', 'user-9']);
    expect(alerts[0].title).toBe('Consent signed for surgery');
  });

  it("never opens or signs another patient's surgery", async () => {
    (prisma.otRequest.findFirst as any).mockImplementation(async ({ where }: any) =>
      !where.patientId || where.patientId.in.includes('pat-1') ? { ...CASE, tenantId: TENANT } : null,
    );
    await expect(getPortalConsent(['pat-2'], 'ot-1')).rejects.toMatchObject({ statusCode: 404 });
    await expect(recordPortalConsent([], 'x', 'ot-1', AGREE as any)).rejects.toMatchObject({ statusCode: 404 });
    expect(prisma.otConsent.create).not.toHaveBeenCalled();
  });

  it('lists surgeries of the current stay, but not unsigned ones of a finished stay', async () => {
    (prisma.otRequest.findMany as any).mockResolvedValue([row]);
    (prisma.hospitalForm.findMany as any).mockResolvedValue([{ tenantId: TENANT }]);
    (prisma.admission.findMany as any).mockResolvedValue([{ id: 'adm-1', visitId: 'visit-1', status: 'admitted' }]);
    expect(await listPortalConsents(MINE)).toMatchObject([
      { id: 'ot-1', admissionId: 'adm-1', formReady: true, consent: null },
    ]);
    (prisma.admission.findMany as any).mockResolvedValue([{ id: 'adm-1', visitId: 'visit-1', status: 'discharged' }]);
    expect(await listPortalConsents(MINE)).toEqual([]);
  });

  it('asks the patient to sign once a surgery is booked, if the hospital has a form', async () => {
    const booked = { id: 'ot-1', patientId: 'pat-1', procedureName: 'Appendectomy' };
    (prisma.patient.findFirst as any).mockResolvedValue({ userId: 'patient-user' });
    (prisma.patientHospitalConnection.findMany as any).mockResolvedValue([{ userId: 'patient-user' }]);
    await askPatientForConsent(TENANT, booked);
    const sent = (prisma.notification.createMany as any).mock.calls[0][0].data;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ userId: 'patient-user', referenceType: 'ot_consent_request' });

    (prisma.notification.createMany as any).mockClear();
    (prisma.hospitalForm.findFirst as any).mockResolvedValue(null);
    await askPatientForConsent(TENANT, booked);
    expect(prisma.notification.createMany).not.toHaveBeenCalled();
  });
});

describe('Consent and the surgery', () => {
  const row = (decision: string) => ({
    otRequestId: 'ot-1', decision, signedByName: 'Sample Patient', signedByRelation: 'Self',
    refusalReason: decision === 'refused' ? 'Afraid' : null, createdAt: new Date(),
  });
  const start = () => updateOTRequest(TENANT, 'ot-1', 'user-9', { status: 'in_progress' } as any);

  beforeEach(() => {
    (prisma.operatingTheater.findFirst as any).mockResolvedValue({ id: 'room-1', name: 'OT-1' });
    (prisma.$queryRaw as any)?.mockResolvedValue?.([]);
    (prisma.$queryRawUnsafe as any)?.mockResolvedValue?.([]);
    (prisma.otRequest.update as any).mockResolvedValue(CASE);
    // No other operation is running in the room.
    (prisma.otRequest.findFirst as any).mockImplementation(async ({ where }: any) => (where.otId ? null : CASE));
  });

  it('never starts a refused surgery, emergency included', async () => {
    (prisma.otConsent.findMany as any).mockResolvedValue([row('refused'), row('agreed')]);
    await expect(start()).rejects.toMatchObject({ code: 'OT_CONSENT_REFUSED', statusCode: 409 });
    expect(prisma.otRequest.update).not.toHaveBeenCalled();
  });

  it('starts when the patient agreed after refusing', async () => {
    (prisma.otConsent.findMany as any).mockResolvedValue([row('agreed'), row('refused')]);
    (prisma.otAnaesthesiaCheck.findFirst as any).mockResolvedValue({ decision: 'fit', data: {} });
    await start();
    expect(prisma.otRequest.update).toHaveBeenCalled();
  });

  it('shows the latest decision on the list, without the signature', async () => {
    (prisma.otRequest.findMany as any).mockResolvedValue([CASE]);
    (prisma.otRequest.count as any).mockResolvedValue(1);
    (prisma.billItem.findMany as any).mockResolvedValue([]);
    (prisma.serviceTariff.findMany as any).mockResolvedValue([]);
    (prisma.otConsent.findMany as any).mockResolvedValue([row('refused'), row('agreed')]);
    const { requests } = await getOTRequests(TENANT, { page: 1, limit: 10 } as any);
    expect((requests[0] as any).consent).toMatchObject({ decision: 'refused', refusalReason: 'Afraid' });
    expect((prisma.otConsent.findMany as any).mock.calls[0][0].select).not.toHaveProperty('data');
  });
});

describe('Choosing the OT consent form', () => {
  const choose = (roles = ['admin']) => setOtConsentForm(TENANT, 'admin-1', roles, 'form-1', true);

  it('releases the previous form', async () => {
    await choose();
    expect((prisma.hospitalForm.updateMany as any).mock.calls[0][0]).toMatchObject({
      where: { tenantId: TENANT, isOtConsent: true, id: { not: 'form-1' } }, data: { isOtConsent: false },
    });
    expect((prisma.hospitalForm.update as any).mock.calls[0][0].data).toEqual({ isOtConsent: true });
  });

  it('is for the hospital admin, and needs a published form with a required signature', async () => {
    await expect(choose(['doctor'])).rejects.toMatchObject({ statusCode: 403 });
    (prisma.hospitalForm.findFirst as any).mockResolvedValue({ ...FORM, isPublished: false });
    await expect(choose()).rejects.toThrow(/Publish the form first/);
    (prisma.hospitalForm.findFirst as any).mockResolvedValue({
      ...FORM, schema: { version: 1, fields: [field('signature', 'sign', false)] },
    });
    await expect(choose()).rejects.toMatchObject({ code: 'OT_CONSENT_NEEDS_SIGNATURE' });
  });

  it('cannot lose its signature on a later publish, or be filled from the forms list', async () => {
    const schema = { version: 1, fields: [field('text', 'note')] };
    await expect(
      updateHospitalForm(TENANT, ['admin'], 'form-1', { schema, isPublished: true } as any, 'admin-1'),
    ).rejects.toMatchObject({ code: 'OT_CONSENT_NEEDS_SIGNATURE' });
    await expect(
      createSubmission(TENANT, 'nurse-1', 'form-1', { patientId: 'pat-1', data: {} } as any),
    ).rejects.toThrow(/signs it in the patient portal/);
  });
});
