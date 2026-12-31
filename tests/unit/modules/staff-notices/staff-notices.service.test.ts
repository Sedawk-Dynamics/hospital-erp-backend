import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../src/shared/audit', () => ({ writeAudit: vi.fn(async () => undefined) }));

import { prisma } from '../../../../src/config/database';
import { writeAudit } from '../../../../src/shared/audit';
import {
  acknowledge,
  createNotice,
  isFor,
  markRead,
  myNotices,
  noticeReport,
  noticeState,
} from '../../../../src/modules/staff-notices/staff-notices.service';

// Item 106: staff notices — the four checks in the spec.

const T = 't1';
const NURSE = { userId: 'u-nurse', roles: ['nurse'] };
const DESK = { userId: 'u-desk', roles: ['front_desk'] };

const notice = (over: Record<string, unknown> = {}) => ({
  id: 'n1',
  tenantId: T,
  title: 'New hand-hygiene policy',
  message: 'Read the attached policy before your next shift.',
  targetRoles: ['nurse'],
  targetDepartmentIds: [] as string[],
  startDate: new Date('2027-01-01T00:00:00.000Z'),
  endDate: new Date('2027-01-07T00:00:00.000Z'),
  mustAcknowledge: true,
  withdrawnAt: null,
  withdrawnReason: null,
  createdBy: 'u-admin',
  createdAt: new Date(),
  updatedAt: new Date(),
  receipts: [] as unknown[],
  ...over,
});

const input = {
  title: 'New hand-hygiene policy',
  message: 'Read the attached policy before your next shift.',
  targetRoles: ['nurse'],
  targetDepartmentIds: [],
  startDate: '2027-01-01',
  endDate: '2027-01-07',
  mustAcknowledge: true,
};

const user = (id: string, first: string, role: string, departmentId?: string) => ({
  id,
  firstName: first,
  lastName: null,
  userRoles: [{ role: { name: role } }],
  staffProfile: departmentId ? { departmentId, department: { name: 'Ward A' } } : null,
  doctorProfile: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-03T04:00:00.000Z')); // 3 Jan, 9:30 AM India
});
afterEach(() => vi.useRealTimers());

describe('check 1: post to Nurses, 1–7 Jan, must acknowledge', () => {
  it('saves the notice with its dates and targets, and audits it', async () => {
    vi.mocked(prisma.role.findMany).mockResolvedValue([{ name: 'nurse' }] as any);
    vi.mocked(prisma.staffNotice.create).mockResolvedValue(notice() as any);

    const n = await createNotice(T, 'u-admin', input);

    const data = vi.mocked(prisma.staffNotice.create).mock.calls[0][0].data as any;
    expect(data).toMatchObject({ title: input.title, targetRoles: ['nurse'], mustAcknowledge: true });
    expect(data.startDate.toISOString().slice(0, 10)).toBe('2027-01-01');
    expect(data.endDate.toISOString().slice(0, 10)).toBe('2027-01-07');
    expect(n.state).toBe('showing');
    expect(vi.mocked(writeAudit).mock.calls[0][0]).toMatchObject({ action: 'create', entityType: 'staff_notice' });
  });

  it('refuses a notice for nobody, for patients, or ending before it starts', async () => {
    await expect(createNotice(T, 'u', { ...input, targetRoles: [] })).rejects.toThrow('Choose at least one role or department');
    await expect(createNotice(T, 'u', { ...input, targetRoles: ['patient'] })).rejects.toThrow('Notices are for staff only');
    await expect(createNotice(T, 'u', { ...input, endDate: '2026-12-31' })).rejects.toThrow('end date cannot be before');
    vi.mocked(prisma.role.findMany).mockResolvedValue([] as any);
    await expect(createNotice(T, 'u', { ...input, targetRoles: ['nurses'] })).rejects.toThrow('This hospital has no role called nurses');
    expect(prisma.staffNotice.create).not.toHaveBeenCalled();
  });

  it('a nurse logging in on 3 Jan gets the notice, asking for acknowledgement', async () => {
    vi.mocked(prisma.staffNotice.findMany).mockResolvedValue([notice()] as any);
    const mine = await myNotices(T, NURSE);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ title: 'New hand-hygiene policy', mustAcknowledge: true, acknowledgedAt: null });
    // Only notices showing today are asked for.
    const where = vi.mocked(prisma.staffNotice.findMany).mock.calls[0][0]!.where as any;
    expect(where.withdrawnAt).toBeNull();
    expect(where.startDate.lte.toISOString().slice(0, 10)).toBe('2027-01-03');
    expect(where.endDate.gte.toISOString().slice(0, 10)).toBe('2027-01-03');
  });

  it('"I have read this" records the time, once', async () => {
    vi.mocked(prisma.staffNotice.findFirst).mockResolvedValue(notice() as any);
    vi.mocked(prisma.staffNoticeReceipt.findUnique).mockResolvedValueOnce(null);
    vi.mocked(prisma.staffNoticeReceipt.upsert).mockResolvedValue({ acknowledgedAt: new Date() } as any);
    await acknowledge(T, NURSE, 'n1');
    expect(vi.mocked(prisma.staffNoticeReceipt.upsert).mock.calls[0][0].create).toMatchObject({ userId: 'u-nurse', noticeId: 'n1' });

    vi.mocked(prisma.staffNoticeReceipt.findUnique).mockResolvedValueOnce({ acknowledgedAt: new Date('2027-01-03T04:00:00Z') } as any);
    await acknowledge(T, NURSE, 'n1');
    expect(prisma.staffNoticeReceipt.upsert).toHaveBeenCalledTimes(1);
  });
});

describe('check 2: staff it is not for', () => {
  it('a Front Desk user does not get the nurses notice', async () => {
    vi.mocked(prisma.staffNotice.findMany).mockResolvedValue([notice()] as any);
    expect(await myNotices(T, DESK)).toEqual([]);
  });

  it('and cannot read or acknowledge it directly', async () => {
    vi.mocked(prisma.staffNotice.findFirst).mockResolvedValue(notice() as any);
    await expect(markRead(T, DESK, 'n1')).rejects.toThrow('Notice not found');
    await expect(acknowledge(T, DESK, 'n1')).rejects.toThrow('Notice not found');
  });

  it('a department notice reaches staff of that department, whatever their role', () => {
    const n = { targetRoles: [], targetDepartmentIds: ['dep-icu'] };
    expect(isFor(n, ['front_desk'], ['dep-icu'])).toBe(true);
    expect(isFor(n, ['nurse'], ['dep-opd'])).toBe(false);
  });

  it('patients get no notices at all', async () => {
    expect(await myNotices(T, { userId: 'p', roles: ['patient'] })).toEqual([]);
    expect(prisma.staffNotice.findMany).not.toHaveBeenCalled();
  });
});

describe('check 3: after 7 Jan', () => {
  it('the notice has ended and can no longer be acknowledged', async () => {
    expect(noticeState(notice(), '2027-01-08')).toBe('ended');
    vi.setSystemTime(new Date('2027-01-08T04:00:00.000Z'));
    vi.mocked(prisma.staffNotice.findFirst).mockResolvedValue(notice() as any);
    await expect(acknowledge(T, NURSE, 'n1')).rejects.toThrow('This notice is no longer showing');
  });

  it('reads scheduled, showing and withdrawn too', () => {
    expect(noticeState(notice(), '2026-12-31')).toBe('scheduled');
    expect(noticeState(notice(), '2027-01-07')).toBe('showing');
    expect(noticeState(notice({ withdrawnAt: new Date() }), '2027-01-03')).toBe('withdrawn');
  });
});

describe('check 4: the report', () => {
  it('lists every nurse with who acknowledged and who has not, not-done first, and leaves out other roles', async () => {
    vi.mocked(prisma.staffNotice.findFirst).mockResolvedValue(
      notice({ receipts: [{ userId: 'u-asha', readAt: new Date('2027-01-02T04:00Z'), acknowledgedAt: new Date('2027-01-02T04:05Z') }, { userId: 'u-bina', readAt: new Date('2027-01-03T04:00Z'), acknowledgedAt: null }] }) as any,
    );
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      user('u-asha', 'Asha', 'nurse', 'dep-a'),
      user('u-bina', 'Bina', 'nurse'),
      user('u-chitra', 'Chitra', 'nurse'),
      user('u-desk', 'Dev', 'front_desk'),
    ] as any);

    const r = await noticeReport(T, 'n1');

    expect(r.people.map((p) => [p.name, p.done])).toEqual([
      ['Bina', false],
      ['Chitra', false],
      ['Asha', true],
    ]);
    expect(r.people.find((p) => p.name === 'Bina')!.readAt).not.toBeNull();
    expect(r.people.find((p) => p.name === 'Asha')!.departments).toEqual(['Ward A']);
    expect(r.notice).toMatchObject({ reach: 3, read: 2, acknowledged: 1 });
  });
});
