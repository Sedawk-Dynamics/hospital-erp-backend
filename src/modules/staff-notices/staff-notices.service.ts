import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { istDateStr } from '../../shared/date.utils';

// Item 106: staff notices.
//
// The Hospital Admin posts a notice — title, message, the roles and/or
// departments it is for, start and end dates (India dates, both days
// included) and whether it must be acknowledged. After login, staff it is for
// see it as a banner; one that must be acknowledged stays until they press
// "I have read this". The report lists every member of staff it is for, with
// when they read and acknowledged it, and who has not.

/** Who posts notices: the Hospital Admin. */
export const NOTICE_ADMIN_ROLES = ['super_admin', 'admin', 'hospital_manager'] as const;
/** Never staff, so never a target. */
const NOT_STAFF = ['patient', 'super_admin'];
const DATE_RULE = /^\d{4}-\d{2}-\d{2}$/;

export interface NoticeInput {
  title: string;
  message: string;
  targetRoles: string[];
  targetDepartmentIds: string[];
  startDate: string;
  endDate: string;
  mustAcknowledge: boolean;
}

export interface Viewer {
  userId: string;
  roles: string[];
}

const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
const asDate = (s: string) => new Date(`${s}T00:00:00.000Z`);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const niceDate = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
};

export type NoticeState = 'scheduled' | 'showing' | 'ended' | 'withdrawn';
export function noticeState(n: { withdrawnAt: Date | null; startDate: Date; endDate: Date }, today = istDateStr()): NoticeState {
  if (n.withdrawnAt) return 'withdrawn';
  if (today < dateOnly(n.startDate)) return 'scheduled';
  if (today > dateOnly(n.endDate)) return 'ended';
  return 'showing';
}

// ── Who a notice is for ─────────────────────────────────────────────────────

interface StaffMember {
  userId: string;
  name: string;
  roles: string[];
  departmentIds: string[];
  departmentNames: string[];
}

/** The hospital's active staff, with their roles and departments. */
async function activeStaff(tenantId: string): Promise<StaffMember[]> {
  const users = await prisma.user.findMany({
    where: { tenantId, isActive: true },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      userRoles: { select: { role: { select: { name: true } } } },
      staffProfile: { select: { departmentId: true, department: { select: { name: true } } } },
      doctorProfile: { select: { departmentId: true, department: { select: { name: true } } } },
    },
  });
  return users
    .map((u) => {
      const profiles = [u.staffProfile, u.doctorProfile].filter(Boolean) as { departmentId: string; department: { name: string } | null }[];
      return {
        userId: u.id,
        name: [u.firstName, u.lastName].filter(Boolean).join(' ') || '—',
        roles: u.userRoles.map((r) => r.role.name),
        departmentIds: [...new Set(profiles.map((p) => p.departmentId))],
        departmentNames: [...new Set(profiles.map((p) => p.department?.name).filter(Boolean) as string[])],
      };
    })
    .filter((s) => s.roles.length > 0 && !s.roles.every((r) => NOT_STAFF.includes(r)));
}

/** Is this notice for this member of staff? Their role OR their department is listed. */
export function isFor(n: { targetRoles: string[]; targetDepartmentIds: string[] }, roles: string[], departmentIds: string[]) {
  return roles.some((r) => n.targetRoles.includes(r)) || departmentIds.some((d) => n.targetDepartmentIds.includes(d));
}

async function departmentsOf(tenantId: string, userId: string) {
  const [staff, doctor] = await Promise.all([
    prisma.staffProfile.findFirst({ where: { userId, tenantId }, select: { departmentId: true } }),
    prisma.doctorProfile.findFirst({ where: { userId, tenantId }, select: { departmentId: true } }),
  ]);
  return [staff?.departmentId, doctor?.departmentId].filter(Boolean) as string[];
}

/** The roles and departments the admin can choose from. */
export async function noticeTargets(tenantId: string) {
  const [roles, departments] = await Promise.all([
    prisma.role.findMany({ where: { tenantId, name: { notIn: NOT_STAFF } }, select: { name: true, description: true }, orderBy: { name: 'asc' } }),
    prisma.department.findMany({ where: { tenantId, isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
  ]);
  return { roles: roles.map((r) => ({ name: r.name, label: r.description || r.name })), departments };
}

// ── Admin ───────────────────────────────────────────────────────────────────

async function checkInput(tenantId: string, input: NoticeInput) {
  const title = input.title.trim();
  const message = input.message.trim();
  if (!title) throw AppError.badRequest('Give the notice a title');
  if (!message) throw AppError.badRequest('Write the message');
  if (!DATE_RULE.test(input.startDate) || !DATE_RULE.test(input.endDate)) throw AppError.badRequest('Dates must be YYYY-MM-DD');
  if (input.endDate < input.startDate) throw AppError.badRequest('The end date cannot be before the start date');
  const targetRoles = [...new Set(input.targetRoles.map((r) => r.trim()).filter(Boolean))];
  const targetDepartmentIds = [...new Set(input.targetDepartmentIds)];
  if (targetRoles.length === 0 && targetDepartmentIds.length === 0) throw AppError.badRequest('Choose at least one role or department the notice is for');
  if (targetRoles.some((r) => NOT_STAFF.includes(r))) throw AppError.badRequest('Notices are for staff only');
  if (targetRoles.length) {
    const known = await prisma.role.findMany({ where: { tenantId, name: { in: targetRoles } }, select: { name: true } });
    const missing = targetRoles.filter((r) => !known.some((k) => k.name === r));
    if (missing.length) throw AppError.badRequest(`This hospital has no role called ${missing.join(', ')}`);
  }
  if (targetDepartmentIds.length) {
    const found = await prisma.department.count({ where: { tenantId, id: { in: targetDepartmentIds } } });
    if (found !== targetDepartmentIds.length) throw AppError.badRequest('One of the chosen departments was not found in this hospital');
  }
  return { title, message, targetRoles, targetDepartmentIds };
}

type NoticeRow = Prisma.StaffNoticeGetPayload<{ include: { receipts: true } }>;

function view(n: NoticeRow, staff: StaffMember[]) {
  const reach = staff.filter((s) => isFor(n, s.roles, s.departmentIds));
  const ids = new Set(reach.map((s) => s.userId));
  const receipts = n.receipts.filter((r) => ids.has(r.userId));
  return {
    id: n.id,
    title: n.title,
    message: n.message,
    targetRoles: n.targetRoles,
    targetDepartmentIds: n.targetDepartmentIds,
    startDate: dateOnly(n.startDate),
    endDate: dateOnly(n.endDate),
    mustAcknowledge: n.mustAcknowledge,
    state: noticeState(n),
    withdrawnReason: n.withdrawnReason,
    reach: reach.length,
    read: receipts.length,
    acknowledged: receipts.filter((r) => r.acknowledgedAt).length,
    createdAt: n.createdAt,
  };
}

export async function listNotices(tenantId: string) {
  const [rows, staff] = await Promise.all([
    prisma.staffNotice.findMany({ where: { tenantId }, include: { receipts: true }, orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }] }),
    activeStaff(tenantId),
  ]);
  return rows.map((n) => view(n, staff));
}

async function loadNotice(tenantId: string, id: string) {
  const n = await prisma.staffNotice.findFirst({ where: { id, tenantId }, include: { receipts: true } });
  if (!n) throw AppError.notFound('Notice not found');
  return n;
}

const summary = (i: NoticeInput) =>
  `${niceDate(i.startDate)} to ${niceDate(i.endDate)}` + (i.mustAcknowledge ? ', must be acknowledged' : '');

export async function createNotice(tenantId: string, userId: string, input: NoticeInput) {
  const clean = await checkInput(tenantId, input);
  const n = await prisma.staffNotice.create({
    data: { tenantId, ...clean, startDate: asDate(input.startDate), endDate: asDate(input.endDate), mustAcknowledge: input.mustAcknowledge, createdBy: userId },
    include: { receipts: true },
  });
  await writeAudit({ tenantId, userId, action: 'create', entityType: 'staff_notice', entityId: n.id, description: `Staff notice "${clean.title}" posted — ${summary(input)}` });
  return view(n, await activeStaff(tenantId));
}

export async function updateNotice(tenantId: string, userId: string, id: string, input: NoticeInput) {
  const before = await loadNotice(tenantId, id);
  if (before.withdrawnAt) throw AppError.badRequest('This notice was withdrawn. Bring it back before changing it');
  const clean = await checkInput(tenantId, input);
  const n = await prisma.staffNotice.update({
    where: { id },
    data: { ...clean, startDate: asDate(input.startDate), endDate: asDate(input.endDate), mustAcknowledge: input.mustAcknowledge },
    include: { receipts: true },
  });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'staff_notice',
    entityId: id,
    description: `Staff notice "${clean.title}" changed — ${summary(input)}`,
    oldValues: { title: before.title, startDate: dateOnly(before.startDate), endDate: dateOnly(before.endDate), targetRoles: before.targetRoles, targetDepartmentIds: before.targetDepartmentIds, mustAcknowledge: before.mustAcknowledge },
    newValues: { title: clean.title, startDate: input.startDate, endDate: input.endDate, targetRoles: clean.targetRoles, targetDepartmentIds: clean.targetDepartmentIds, mustAcknowledge: input.mustAcknowledge },
  });
  return view(n, await activeStaff(tenantId));
}

export async function withdrawNotice(tenantId: string, userId: string, id: string, reason: string) {
  const n = await loadNotice(tenantId, id);
  if (n.withdrawnAt) throw AppError.badRequest('This notice is already withdrawn');
  const updated = await prisma.staffNotice.update({ where: { id }, data: { withdrawnAt: new Date(), withdrawnReason: reason.trim() }, include: { receipts: true } });
  await writeAudit({ tenantId, userId, action: 'update', entityType: 'staff_notice', entityId: id, description: `Staff notice "${n.title}" withdrawn`, reason: reason.trim() });
  return view(updated, await activeStaff(tenantId));
}

export async function restoreNotice(tenantId: string, userId: string, id: string) {
  const n = await loadNotice(tenantId, id);
  if (!n.withdrawnAt) throw AppError.badRequest('This notice is not withdrawn');
  const updated = await prisma.staffNotice.update({ where: { id }, data: { withdrawnAt: null, withdrawnReason: null }, include: { receipts: true } });
  await writeAudit({ tenantId, userId, action: 'update', entityType: 'staff_notice', entityId: id, description: `Staff notice "${n.title}" brought back` });
  return view(updated, await activeStaff(tenantId));
}

export async function noticeReport(tenantId: string, id: string) {
  const [n, staff] = await Promise.all([loadNotice(tenantId, id), activeStaff(tenantId)]);
  const byUser = new Map(n.receipts.map((r) => [r.userId, r]));
  const people = staff
    .filter((s) => isFor(n, s.roles, s.departmentIds))
    .map((s) => {
      const r = byUser.get(s.userId);
      return {
        userId: s.userId,
        name: s.name,
        roles: s.roles.filter((x) => !NOT_STAFF.includes(x)),
        departments: s.departmentNames,
        readAt: r?.readAt ?? null,
        acknowledgedAt: r?.acknowledgedAt ?? null,
        done: n.mustAcknowledge ? !!r?.acknowledgedAt : !!r,
      };
    })
    // Not done first, so the admin sees who to chase.
    .sort((a, b) => Number(a.done) - Number(b.done) || a.name.localeCompare(b.name));
  return { notice: view(n, staff), people };
}

// ── Staff, after login ──────────────────────────────────────────────────────

/** Notices showing today for this member of staff, with whether they read or acknowledged each. */
export async function myNotices(tenantId: string, viewer: Viewer) {
  if (viewer.roles.every((r) => NOT_STAFF.includes(r))) return [];
  const today = asDate(istDateStr());
  const [rows, departmentIds] = await Promise.all([
    prisma.staffNotice.findMany({
      where: { tenantId, withdrawnAt: null, startDate: { lte: today }, endDate: { gte: today } },
      include: { receipts: { where: { userId: viewer.userId } } },
      orderBy: [{ mustAcknowledge: 'desc' }, { startDate: 'desc' }],
    }),
    departmentsOf(tenantId, viewer.userId),
  ]);
  return rows
    .filter((n) => isFor(n, viewer.roles, departmentIds))
    .map((n) => ({
      id: n.id,
      title: n.title,
      message: n.message,
      startDate: dateOnly(n.startDate),
      endDate: dateOnly(n.endDate),
      mustAcknowledge: n.mustAcknowledge,
      readAt: n.receipts[0]?.readAt ?? null,
      acknowledgedAt: n.receipts[0]?.acknowledgedAt ?? null,
    }));
}

/** A notice the viewer may act on: showing today and meant for them. */
async function noticeForViewer(tenantId: string, viewer: Viewer, id: string) {
  const n = await prisma.staffNotice.findFirst({ where: { id, tenantId } });
  if (!n) throw AppError.notFound('Notice not found');
  const today = istDateStr();
  if (noticeState(n, today) !== 'showing') throw AppError.badRequest('This notice is no longer showing');
  if (!isFor(n, viewer.roles, await departmentsOf(tenantId, viewer.userId))) throw AppError.notFound('Notice not found');
  return n;
}

/** First sight: records when they read it. Pressing it again changes nothing. */
export async function markRead(tenantId: string, viewer: Viewer, id: string) {
  await noticeForViewer(tenantId, viewer, id);
  await prisma.staffNoticeReceipt.upsert({
    where: { noticeId_userId: { noticeId: id, userId: viewer.userId } },
    create: { tenantId, noticeId: id, userId: viewer.userId },
    update: {},
  });
  return { ok: true };
}

/** "I have read this". Kept at the first time they pressed it. */
export async function acknowledge(tenantId: string, viewer: Viewer, id: string) {
  const n = await noticeForViewer(tenantId, viewer, id);
  if (!n.mustAcknowledge) throw AppError.badRequest('This notice does not ask for acknowledgement');
  const now = new Date();
  const existing = await prisma.staffNoticeReceipt.findUnique({ where: { noticeId_userId: { noticeId: id, userId: viewer.userId } } });
  if (existing?.acknowledgedAt) return { acknowledgedAt: existing.acknowledgedAt };
  const r = await prisma.staffNoticeReceipt.upsert({
    where: { noticeId_userId: { noticeId: id, userId: viewer.userId } },
    create: { tenantId, noticeId: id, userId: viewer.userId, readAt: now, acknowledgedAt: now },
    update: { acknowledgedAt: now },
  });
  await writeAudit({ tenantId, userId: viewer.userId, action: 'update', entityType: 'staff_notice', entityId: id, description: `Acknowledged staff notice "${n.title}"` });
  return { acknowledgedAt: r.acknowledgedAt };
}
