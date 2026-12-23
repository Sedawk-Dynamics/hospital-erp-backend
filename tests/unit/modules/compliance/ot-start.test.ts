import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/modules/billing/billing.service', () => ({ billOtRequest: vi.fn() }));

import { prisma } from '../../../../src/config/database';
import { updateOTRequest } from '../../../../src/modules/compliance/compliance.service';
import { updateOtRequestSchema } from '../../../../src/modules/compliance/compliance.validation';
import { checkOtStart } from '../../../../src/modules/compliance/ot-start.service';

const T = 'tenant-1';
const SURGEON = 'user-9';
const db = prisma as any;
const CASE = {
  id: 'ot-1', status: 'scheduled', urgency: 'elective', procedureName: 'Appendectomy', otId: 'room-1', patientId: 'p', visitId: 'v',
  scheduledDate: new Date('2026-01-01T00:00:00Z'), surgeryRecord: null,
  doctor: { user: { id: SURGEON, firstName: 'Asha', lastName: 'Rao' } }, surgeon: null,
  anaesthetist: { user: { id: 'user-5', firstName: 'Ravi', lastName: 'K' } },
};
const consent = (decision: string) => ({
  otRequestId: 'ot-1', decision, signedByName: 'Sample', signedByRelation: 'Self', refusalReason: 'Afraid', createdAt: new Date(),
});
const lab = (status: string) => ({ test: { testName: 'CBC' }, labOrder: { status } });
const DOCTORS = [
  { id: 'd-1', user: { firstName: 'Asha', lastName: 'Rao' } },
  { id: 'd-2', user: { firstName: 'Meera', lastName: 'Shah' } },
];
const NO_CONSENT = { consentReason: 'Unconscious, no relative', consentDoctorIds: ['d-1', 'd-2'] };

/** Everything in order for a planned surgery, then changed by each test. */
function given(over: { emergency?: boolean; consent?: string | null; decision?: string | null; data?: object; labs?: unknown[]; orders?: number; status?: string; running?: object | null } = {}) {
  const { emergency = false, consent: c = 'agreed', decision = 'fit', data = {}, labs = [], orders = 1, status = 'scheduled', running = null } = over;
  const row = { ...CASE, urgency: emergency ? 'emergency' : 'elective', status };
  // The second lookup is for another operation running in the room.
  db.otRequest.findFirst.mockImplementation(async ({ where }: any) => (where.otId ? running : row));
  db.otConsent.findMany.mockResolvedValue(c ? [consent(c)] : []);
  db.otAnaesthesiaCheck.findFirst.mockResolvedValue(decision ? { decision, data } : null);
  db.labOrderItem.findMany.mockResolvedValue(labs);
  db.labOrder.count.mockResolvedValue(orders);
}
const start = (startOverride?: object, user = SURGEON) =>
  updateOTRequest(T, 'ot-1', user, { status: 'in_progress', startOverride } as any);
const saved = () => db.otRequest.update.mock.calls[0][0].data.surgeryRecord;
const audits = () => db.auditLog.create.mock.calls.map((c: any) => c[0].data);

beforeEach(() => {
  vi.resetAllMocks();
  db.operatingTheater.findFirst.mockResolvedValue({ id: 'room-1', name: 'OT-1' });
  db.$queryRaw.mockResolvedValue([]);
  db.$queryRawUnsafe.mockResolvedValue([]);
  db.hospitalForm.count.mockResolvedValue(1);
  db.doctorProfile.findMany.mockResolvedValue(DOCTORS);
  db.user.findUnique.mockResolvedValue({ firstName: 'Asha', lastName: 'Rao' });
  db.otRequest.update.mockImplementation(async (a: any) => ({ ...CASE, ...a.data }));
});

describe('Starting a planned surgery', () => {
  it('starts when everything is in order, and records who and when', async () => {
    given();
    await start();
    expect(saved()).toEqual({ started: { by: 'Asha Rao', at: expect.any(String) } });
    expect(audits().map((a: any) => a.description)).toEqual(['Surgery "Appendectomy" started']);
  });

  it.each([
    ['no booked time', { status: 'requested' }, 'OT_NOT_SCHEDULED'],
    ['cancelled', { status: 'cancelled' }, 'OT_NOT_SCHEDULED'],
    ['room in use', { running: { procedureName: 'Hernia', patient: { firstName: 'B', lastName: 'C' }, ot: { name: 'OT-1' } } }, 'OT_ROOM_IN_USE'],
    ['no consent', { consent: null }, 'OT_CONSENT_MISSING'],
    ['refused consent', { consent: 'refused' }, 'OT_CONSENT_REFUSED'],
    ['no anaesthesia check', { decision: null }, 'OT_ANAESTHESIA_MISSING'],
    ['not fit', { decision: 'not_fit' }, 'OT_NOT_FIT'],
    ['labs pending', { labs: [lab('sample_collected')] }, 'OT_LABS_PENDING'],
  ])('is blocked by %s, whatever reason is sent', async (_name, over, code) => {
    given(over);
    await expect(start({ ...NO_CONSENT, notFitReason: 'Go ahead' })).rejects.toMatchObject({ statusCode: 409, code });
    expect(db.otRequest.update).not.toHaveBeenCalled();
  });

  it('cannot skip the rules by going straight to completed', async () => {
    given({ consent: null });
    await expect(updateOTRequest(T, 'ot-1', SURGEON, { status: 'completed' } as any)).rejects.toMatchObject({ code: 'OT_CONSENT_MISSING' });
  });

  it('lists everything that is missing at once', async () => {
    given({ consent: null, decision: null, labs: [lab('ordered')] });
    expect((await checkOtStart(T, SURGEON, 'ot-1')).items.map((i) => i.state)).toEqual(['blocked', 'blocked', 'blocked']);
    await expect(start()).rejects.toThrow(/Consent is not signed.*Ravi K has not submitted.*CBC/);
  });
});

describe('Starting an emergency', () => {
  it('goes ahead without consent only with a reason and two different doctors', async () => {
    given({ emergency: true, consent: null });
    await expect(start()).rejects.toMatchObject({ code: 'OT_START_REASON' });
    await expect(start({ ...NO_CONSENT, consentDoctorIds: ['d-1', 'd-1'] })).rejects.toMatchObject({ code: 'OT_START_REASON' });
    await expect(start({ consentDoctorIds: ['d-1', 'd-2'] })).rejects.toMatchObject({ code: 'OT_START_REASON' });
    db.doctorProfile.findMany.mockResolvedValueOnce([DOCTORS[0]]);
    await expect(start(NO_CONSENT)).rejects.toThrow(/this hospital/);
    expect(db.otRequest.update).not.toHaveBeenCalled();
    await start(NO_CONSENT);
    expect(saved().started.withoutConsent).toEqual({
      reason: 'Unconscious, no relative', doctors: ['Dr. Asha Rao', 'Dr. Meera Shah'],
    });
    expect(audits()[1].description).toContain('without consent, agreed by Dr. Asha Rao and Dr. Meera Shah');
    expect(JSON.stringify(audits()[1])).toContain('Unconscious, no relative');
  });

  it('lets only the surgeon overrule not fit, with a reason', async () => {
    given({ emergency: true, decision: 'not_fit' });
    await expect(start({ notFitReason: 'Bleeding' }, 'admin-1')).rejects.toMatchObject({ code: 'OT_NOT_FIT' });
    await expect(start()).rejects.toMatchObject({ code: 'OT_START_REASON' });
    await start({ notFitReason: 'Bleeding' });
    expect(saved().started.notFitOverruled).toEqual({ reason: 'Bleeding' });
  });

  it('still needs the check, and a refusal still stops it', async () => {
    given({ emergency: true, decision: null });
    await expect(start(NO_CONSENT)).rejects.toMatchObject({ code: 'OT_ANAESTHESIA_MISSING' });
    given({ emergency: true, consent: 'refused' });
    await expect(start(NO_CONSENT)).rejects.toMatchObject({ code: 'OT_CONSENT_REFUSED' });
  });

  it('waits for the samples but not for the results', async () => {
    given({ emergency: true, labs: [lab('ordered')] });
    await start();
    expect(saved().started).toMatchObject({ labsPending: ['CBC'], samplesNotSent: true });
    vi.mocked(db.otRequest.update).mockClear();
    given({ emergency: true, orders: 0, data: { samples_sent: false } });
    await start();
    expect(saved().started.samplesNotSent).toBe(true);
    vi.mocked(db.otRequest.update).mockClear();
    given({ emergency: true, labs: [lab('sample_collected')] });
    await start();
    expect(saved().started.labsPending).toEqual(['CBC']);
  });
});

describe('Changing a booked surgery to an emergency', () => {
  const change = () => updateOTRequest(T, 'ot-1', SURGEON, { urgency: 'emergency' } as any);
  const alerts = () => db.notification.create.mock.calls.map((c: any) => c[0].data.title);
  beforeEach(() => {
    db.otRequest.update.mockImplementation(async (a: any) => ({ ...CASE, anaesthetistId: 'd-5', ...a.data }));
  });

  it('is saved, put in the audit trail and told to the anaesthetist who has yet to check', async () => {
    given({ consent: null, decision: null });
    db.otRequest.findFirst.mockResolvedValue({ ...CASE, anaesthetistId: 'd-5' });
    db.otAnaesthesiaCheck.count.mockResolvedValue(0);
    await change();
    expect(db.otRequest.update.mock.calls[0][0].data).toEqual({ urgency: 'emergency' });
    expect(audits()[0].description).toBe('Surgery "Appendectomy" changed from planned to emergency');
    expect(alerts()).toEqual(['URGENT: emergency surgery needs your check']);
  });

  it('does not ask for a check that is already done', async () => {
    given();
    db.otRequest.findFirst.mockResolvedValue({ ...CASE, anaesthetistId: 'd-5' });
    db.otAnaesthesiaCheck.count.mockResolvedValue(1);
    await change();
    expect(alerts()).toEqual([]);
  });

  it.each(['in_progress', 'completed', 'cancelled'])('is refused once the surgery is %s', async (status) => {
    given({ status });
    await expect(change()).rejects.toThrow(/has not started/);
    expect(db.otRequest.update).not.toHaveBeenCalled();
  });
});

describe('Around the start', () => {
  it('does not tell the admin the exact decision', async () => {
    given({ decision: 'not_fit' });
    const text = async (user: string) => (await checkOtStart(T, user, 'ot-1')).items[1].message;
    expect(await text(SURGEON)).toMatch(/Not fit/);
    expect(await text('admin-1')).not.toMatch(/not fit/i);
  });

  it('completes a running surgery without asking again, keeping the start', async () => {
    given({ consent: null, decision: null });
    const started = { by: 'Asha Rao', at: '2026-01-01T05:00:00.000Z' };
    db.otRequest.findFirst.mockResolvedValue({
      ...CASE, status: 'in_progress', actualStartTime: new Date('2026-01-01T05:00:00Z'), surgeryRecord: { started },
    });
    await updateOTRequest(T, 'ot-1', SURGEON, { status: 'completed' } as any);
    expect(saved()).toEqual({ started, completed: { by: 'Asha Rao', at: expect.any(String) } });
  });

  it('accepts a start override only in the right shape', () => {
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const ok = (startOverride: object) =>
      updateOtRequestSchema.safeParse({ params: { id }, body: { status: 'in_progress', startOverride } }).success;
    expect(ok({ consentReason: 'Unconscious', consentDoctorIds: [id, id] })).toBe(true);
    expect(ok({ consentReason: 'Unconscious', consentDoctorIds: [id] })).toBe(false);
    expect(ok({ notFitReason: ' ' })).toBe(false);
  });
});
