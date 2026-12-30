import { createHash, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { getRequestContext } from '../../config/request-context';
import { AppError } from '../../shared/appError';
import { ownedHospitals } from './group-kpis.service';
import { MASTER_KINDS, type MasterKind } from './hospitals.validation';

// Copy masters between two hospitals of one owner (gap #002, "Group Settings →
// Copy masters"). The owner picks what to copy, sees every add and overwrite
// first, then runs exactly that.
//
// Rules:
//  - Only the owner of BOTH hospitals may preview or copy.
//  - Rows are only added or updated in the target. Nothing is deleted or
//    switched off; a row the target has switched off is left as it is.
//  - "Overwrite" makes a matching row the same as the source, blanks included;
//    the preview shows every field that will change, from and to.
//  - The run re-builds the plan inside its transaction and refuses if it no
//    longer matches the preview the owner saw (the fingerprint).
//  - Each copy writes an audit row in both hospitals, in the same transaction,
//    so a copy can never exist without its record.

export { MASTER_KINDS, type MasterKind };

export type ItemAction = 'add' | 'overwrite' | 'same' | 'skip';
export type Scalar = string | number | boolean | null;

export interface FieldChange {
  field: string;
  label: string;
  from: Scalar;
  to: Scalar;
}

export interface PreviewItem {
  type: 'service' | 'tariff' | 'floor' | 'ward' | 'beds' | 'role';
  action: ItemAction;
  name: string;
  detail?: string | null;
  /** How many rows this line stands for (a ward's beds); 1 when absent. */
  count?: number;
  changes?: FieldChange[];
  note?: string | null;
}

export interface MasterSection {
  master: MasterKind;
  counts: Record<ItemAction, number>;
  /** Adds, overwrites and skips; unchanged rows only when there is a note. */
  items: PreviewItem[];
}

type Db = Prisma.TransactionClient;

type Op =
  | { op: 'createFloor'; data: Prisma.FloorUncheckedCreateInput }
  | { op: 'createWard'; data: Prisma.WardUncheckedCreateInput }
  | { op: 'updateWard'; id: string; data: Prisma.WardUncheckedUpdateInput }
  | { op: 'createBeds'; wardId: string; bumpTotal: boolean; rows: Prisma.BedCreateManyInput[] }
  | { op: 'createServices'; rows: Prisma.ServiceTariffCreateManyInput[] }
  | { op: 'updateService'; id: string; data: Prisma.ServiceTariffUncheckedUpdateInput }
  | { op: 'createRole'; data: Prisma.RoleUncheckedCreateInput; permissionIds: string[] }
  | { op: 'updateRole'; id: string; description?: string | null; permissionIds: string[] };

interface GstState {
  rate: number;
  code: string | null;
  treatment: string | null;
}

interface GstLogEntry {
  itemId: string;
  itemName: string;
  before: GstState | null;
  after: GstState;
}

interface Plan {
  sections: MasterSection[];
  ops: Op[];
  gstLog: GstLogEntry[];
  fingerprint: string;
}

interface Hospital {
  id: string;
  name: string;
  hospitalCode: string | null;
  isActive: boolean;
}

export const COPY_ERROR_CODES = {
  sameHospital: 'SAME_HOSPITAL',
  notOwner: 'NOT_GROUP_OWNER',
  targetInactive: 'TARGET_INACTIVE',
  stale: 'PREVIEW_OUT_OF_DATE',
  nothing: 'NOTHING_TO_COPY',
  conflict: 'COPY_CONFLICT',
} as const;

// ─── small helpers ──────────────────────────────────────────────────────────

const key = (s: string) => s.trim().toLowerCase();

const money = (v: Scalar) =>
  v === null ? '—' : `₹${Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type FieldKind = 'money' | 'num' | 'text' | 'bool' | 'date';

function scalar(v: unknown, kind: FieldKind): Scalar {
  if (v === null || v === undefined) return null;
  if (kind === 'money' || kind === 'num') return Number(v);
  if (kind === 'bool') return Boolean(v);
  if (kind === 'date') return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
  const t = String(v).trim();
  return t === '' ? null : t;
}

function emptySection(master: MasterKind): MasterSection {
  return { master, counts: { add: 0, overwrite: 0, same: 0, skip: 0 }, items: [] };
}

function push(section: MasterSection, item: PreviewItem) {
  section.counts[item.action] += item.count ?? 1;
  if (item.action !== 'same' || item.note) section.items.push(item);
}

/** First row per key wins; callers order rows so the active one comes first. */
function indexBy<T>(rows: T[], keyOf: (r: T) => string | null) {
  const map = new Map<string, T>();
  for (const r of rows) {
    const k = keyOf(r);
    if (k !== null && !map.has(k)) map.set(k, r);
  }
  return map;
}

export function normalizeMasters(masters: readonly string[]): MasterKind[] {
  return MASTER_KINDS.filter((m) => masters.includes(m));
}

export function totalsOf(sections: MasterSection[]) {
  const totals: Record<ItemAction, number> = { add: 0, overwrite: 0, same: 0, skip: 0 };
  for (const s of sections) for (const a of Object.keys(totals) as ItemAction[]) totals[a] += s.counts[a];
  return totals;
}

const CATEGORY_LABEL: Record<string, string> = {
  consultation: 'Consultation',
  surgery: 'Surgery',
  room: 'Room',
  lab: 'Lab',
  radiology: 'Radiology',
  pharmacy: 'Pharmacy',
  procedure: 'Procedure',
  other: 'Other',
};

const WARD_TYPE_LABEL: Record<string, string> = {
  general: 'General',
  semi_private: 'Semi-private',
  private_ward: 'Private',
  icu: 'ICU',
  nicu: 'NICU',
  picu: 'PICU',
  emergency: 'Emergency',
};

// ─── who may copy ───────────────────────────────────────────────────────────

/** Both hospitals must be the caller's own; the target must be active. */
export async function resolvePair(userId: string, sourceTenantId: string, targetTenantId: string) {
  if (sourceTenantId === targetTenantId) {
    throw AppError.badRequest(
      'The source and target are the same hospital. Pick a different hospital to copy into.',
      COPY_ERROR_CODES.sameHospital,
    );
  }
  const owned = await ownedHospitals(userId);
  const source = owned.find((h) => h.id === sourceTenantId);
  const target = owned.find((h) => h.id === targetTenantId);
  if (!source || !target) {
    throw new AppError(
      'Only the owner of both hospitals can copy masters between them.',
      403,
      COPY_ERROR_CODES.notOwner,
    );
  }
  if (!target.isActive) {
    throw AppError.badRequest(
      `${target.name} is inactive. Masters can only be copied into an active hospital.`,
      COPY_ERROR_CODES.targetInactive,
    );
  }
  return { source: source as Hospital, target: target as Hospital };
}

// ─── services and tariffs ───────────────────────────────────────────────────

/** The price and GST of a service: what "tariffs" overwrites. */
const TARIFF_FIELDS: ReadonlyArray<readonly [string, string, FieldKind]> = [
  ['basePrice', 'Price', 'money'],
  ['gstRatePercent', 'GST %', 'num'],
  ['sacCode', 'SAC', 'text'],
  ['gstTreatment', 'GST treatment', 'text'],
  ['isCosmetic', 'Cosmetic', 'bool'],
  ['gstEffectiveFrom', 'GST effective from', 'date'],
  ['otTheatreCharge', 'OT theatre charge', 'money'],
  ['otSurgeonCharge', 'Surgeon charge', 'money'],
  ['otAnaesthesiaCharge', 'Anaesthesia charge', 'money'],
  ['otAssistantCharge', 'Assistant charge', 'money'],
];
const GST_FIELDS = new Set(['gstRatePercent', 'sacCode', 'gstTreatment', 'isCosmetic', 'gstEffectiveFrom']);

type TariffRow = Awaited<ReturnType<Db['serviceTariff']['findMany']>>[number];

const gstState = (r: Pick<TariffRow, 'gstRatePercent' | 'sacCode' | 'gstTreatment'>): GstState => ({
  rate: Number(r.gstRatePercent),
  code: r.sacCode ?? null,
  treatment: r.gstTreatment ?? null,
});

async function planServices(
  db: Db,
  source: Hospital,
  target: Hospital,
  want: { services: boolean; tariffs: boolean },
  out: { ops: Op[]; gstLog: GstLogEntry[] },
) {
  const [src, tgt] = await Promise.all([
    db.serviceTariff.findMany({
      where: { tenantId: source.id, isActive: true },
      orderBy: [{ category: 'asc' }, { serviceName: 'asc' }],
    }),
    db.serviceTariff.findMany({
      where: { tenantId: target.id },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
    }),
  ]);

  // A service is the same service when its code matches, or else its name
  // within the same category.
  const byCode = indexBy(tgt, (t) => (t.serviceCode ? key(t.serviceCode) : null));
  const byName = indexBy(tgt, (t) => `${t.category}|${key(t.serviceName)}`);

  const services = emptySection('services');
  const tariffs = emptySection('tariffs');
  const newRows: Prisma.ServiceTariffCreateManyInput[] = [];
  const seen = new Set<string>();

  for (const s of src) {
    const codeKey = s.serviceCode ? key(s.serviceCode) : null;
    const nameKey = `${s.category}|${key(s.serviceName)}`;
    const name = s.serviceCode ? `${s.serviceName} (${s.serviceCode})` : s.serviceName;
    const category = CATEGORY_LABEL[s.category] ?? String(s.category);

    const dupKey = codeKey ? `code:${codeKey}` : `name:${nameKey}`;
    if (seen.has(dupKey)) {
      if (want.services) push(services, { type: 'service', action: 'skip', name, detail: category, note: 'Listed twice in the source; copied once.' });
      continue;
    }
    seen.add(dupKey);

    const match = (codeKey ? byCode.get(codeKey) : undefined) ?? byName.get(nameKey);

    if (!match) {
      if (!want.services) continue;
      const id = randomUUID();
      newRows.push({
        id,
        tenantId: target.id,
        serviceName: s.serviceName,
        serviceCode: s.serviceCode,
        category: s.category,
        basePrice: s.basePrice,
        gstRatePercent: s.gstRatePercent,
        sacCode: s.sacCode,
        gstTreatment: s.gstTreatment,
        isCosmetic: s.isCosmetic,
        gstEffectiveFrom: s.gstEffectiveFrom,
        modality: s.modality,
        otTheatreCharge: s.otTheatreCharge,
        otSurgeonCharge: s.otSurgeonCharge,
        otAnaesthesiaCharge: s.otAnaesthesiaCharge,
        otAssistantCharge: s.otAssistantCharge,
        // This hospital's own GST sign-off is still to come.
        gstApproved: false,
        isActive: true,
      });
      out.gstLog.push({ itemId: id, itemName: s.serviceName, before: null, after: gstState(s) });
      push(services, {
        type: 'service',
        action: 'add',
        name,
        detail: `${category} · ${money(Number(s.basePrice))} · GST ${Number(s.gstRatePercent)}%`,
      });
      continue;
    }

    if (!match.isActive) {
      const section = want.services ? services : tariffs;
      push(section, {
        type: want.services ? 'service' : 'tariff',
        action: 'skip',
        name,
        detail: category,
        note: 'Switched off in this hospital, so it is left as it is.',
      });
      continue;
    }

    if (want.services) push(services, { type: 'service', action: 'same', name });
    if (!want.tariffs) continue;

    const changes: FieldChange[] = [];
    for (const [field, label, kind] of TARIFF_FIELDS) {
      const from = scalar((match as Record<string, unknown>)[field], kind);
      const to = scalar((s as Record<string, unknown>)[field], kind);
      if (from !== to) changes.push({ field, label, from, to });
    }
    if (changes.length === 0) {
      push(tariffs, { type: 'tariff', action: 'same', name });
      continue;
    }

    const data: Record<string, unknown> = {};
    for (const c of changes) data[c.field] = (s as Record<string, unknown>)[c.field];
    const gstChanged = changes.some((c) => GST_FIELDS.has(c.field));
    // As in a manual edit: a changed classification is no longer the one the
    // auditor approved.
    const withdraw = gstChanged && match.gstApproved;
    if (withdraw) data.gstApproved = false;
    out.ops.push({ op: 'updateService', id: match.id, data });
    if (gstChanged) {
      out.gstLog.push({ itemId: match.id, itemName: match.serviceName, before: gstState(match), after: gstState(s) });
    }
    push(tariffs, {
      type: 'tariff',
      action: 'overwrite',
      name,
      detail: category,
      changes,
      note: withdraw ? 'Its GST approval is withdrawn; approve it again after the copy.' : null,
    });
  }

  if (newRows.length) out.ops.push({ op: 'createServices', rows: newRows });
  return [want.services ? services : null, want.tariffs ? tariffs : null].filter(Boolean) as MasterSection[];
}

// ─── rooms: floors, wards, beds ─────────────────────────────────────────────

async function planRooms(db: Db, source: Hospital, target: Hospital, out: { ops: Op[] }) {
  const [sFloors, sWards, tFloors, tWards, tDepts] = await Promise.all([
    db.floor.findMany({ where: { tenantId: source.id, isActive: true }, orderBy: { level: 'asc' } }),
    db.ward.findMany({
      where: { tenantId: source.id, isActive: true },
      orderBy: { name: 'asc' },
      include: {
        department: { select: { name: true } },
        beds: { select: { bedNumber: true, bedType: true }, orderBy: { bedNumber: 'asc' } },
      },
    }),
    db.floor.findMany({ where: { tenantId: target.id }, orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }] }),
    db.ward.findMany({
      where: { tenantId: target.id },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
      include: { beds: { select: { bedNumber: true } } },
    }),
    db.department.findMany({
      where: { tenantId: target.id, isActive: true },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true },
    }),
  ]);

  const rooms = emptySection('rooms');

  // Floors: same name, or else the floor already at that level (the target
  // allows one floor per name and one per level).
  const floorByName = indexBy(tFloors, (f) => key(f.name));
  const floorByLevel = indexBy(tFloors, (f) => String(f.level));
  const floorMap = new Map<string, string>();
  for (const f of sFloors) {
    const byName = floorByName.get(key(f.name));
    if (byName) {
      floorMap.set(f.id, byName.id);
      push(rooms, {
        type: 'floor',
        action: 'same',
        name: f.name,
        note: byName.isActive ? null : 'Switched off in this hospital; wards copied onto it stay there.',
      });
      continue;
    }
    const atLevel = floorByLevel.get(String(f.level));
    if (atLevel) {
      floorMap.set(f.id, atLevel.id);
      push(rooms, {
        type: 'floor',
        action: 'same',
        name: f.name,
        detail: `Level ${f.level}`,
        note: `Level ${f.level} is "${atLevel.name}" in this hospital; its wards go there.`,
      });
      continue;
    }
    const id = randomUUID();
    floorMap.set(f.id, id);
    out.ops.push({
      op: 'createFloor',
      data: { id, tenantId: target.id, name: f.name, level: f.level, description: f.description, isActive: true },
    });
    push(rooms, { type: 'floor', action: 'add', name: f.name, detail: `Level ${f.level}` });
  }

  const wardByName = indexBy(tWards, (w) => key(w.name));
  const deptByName = indexBy(tDepts, (d) => key(d.name));
  const wardDetail = (w: { wardType: string | null; dailyCharge: unknown }) =>
    [w.wardType ? WARD_TYPE_LABEL[w.wardType] ?? w.wardType : null, w.dailyCharge != null ? `${money(Number(w.dailyCharge))}/day` : null]
      .filter(Boolean)
      .join(' · ') || null;
  const bedRows = (wardId: string, beds: Array<{ bedNumber: string; bedType: unknown }>) =>
    beds.map((b) => ({
      tenantId: target.id,
      wardId,
      bedNumber: b.bedNumber,
      bedType: b.bedType as Prisma.BedCreateManyInput['bedType'],
      status: 'available' as const,
    }));
  const bedList = (beds: Array<{ bedNumber: string }>) => beds.map((b) => b.bedNumber).join(', ');

  for (const w of sWards) {
    const t = wardByName.get(key(w.name));

    if (!t) {
      const id = randomUUID();
      const deptName = w.department?.name ?? null;
      const dept = deptName ? deptByName.get(key(deptName)) : undefined;
      out.ops.push({
        op: 'createWard',
        data: {
          id,
          tenantId: target.id,
          name: w.name,
          wardType: w.wardType,
          dailyCharge: w.dailyCharge,
          totalBeds: w.beds.length,
          floorId: w.floorId ? floorMap.get(w.floorId) ?? null : null,
          departmentId: dept?.id ?? null,
          isActive: true,
        },
      });
      push(rooms, {
        type: 'ward',
        action: 'add',
        name: w.name,
        detail: wardDetail(w),
        note: deptName && !dept ? `Department "${deptName}" is not set up in this hospital, so the ward is added without one.` : null,
      });
      if (w.beds.length) {
        out.ops.push({ op: 'createBeds', wardId: id, bumpTotal: false, rows: bedRows(id, w.beds) });
        push(rooms, { type: 'beds', action: 'add', name: w.name, detail: bedList(w.beds), count: w.beds.length });
      }
      continue;
    }

    if (!t.isActive) {
      push(rooms, {
        type: 'ward',
        action: 'skip',
        name: w.name,
        note: 'Switched off in this hospital, so it is left as it is, with its beds.',
      });
      continue;
    }

    const changes: FieldChange[] = [];
    const typeFrom = t.wardType ? WARD_TYPE_LABEL[t.wardType] ?? t.wardType : null;
    const typeTo = w.wardType ? WARD_TYPE_LABEL[w.wardType] ?? w.wardType : null;
    if (typeFrom !== typeTo) changes.push({ field: 'wardType', label: 'Ward type', from: typeFrom, to: typeTo });
    const chargeFrom = scalar(t.dailyCharge, 'money');
    const chargeTo = scalar(w.dailyCharge, 'money');
    if (chargeFrom !== chargeTo) changes.push({ field: 'dailyCharge', label: 'Daily charge', from: chargeFrom, to: chargeTo });
    if (changes.length) {
      const data: Prisma.WardUncheckedUpdateInput = {};
      if (changes.some((c) => c.field === 'wardType')) data.wardType = w.wardType;
      if (changes.some((c) => c.field === 'dailyCharge')) data.dailyCharge = w.dailyCharge;
      out.ops.push({ op: 'updateWard', id: t.id, data });
      push(rooms, { type: 'ward', action: 'overwrite', name: w.name, changes });
    } else {
      push(rooms, { type: 'ward', action: 'same', name: w.name });
    }

    // Beds are only added; a bed already there is never touched, as it may
    // have a patient in it.
    const have = new Set(t.beds.map((b) => key(b.bedNumber)));
    const missing = w.beds.filter((b) => !have.has(key(b.bedNumber)));
    rooms.counts.same += w.beds.length - missing.length;
    if (missing.length) {
      out.ops.push({ op: 'createBeds', wardId: t.id, bumpTotal: true, rows: bedRows(t.id, missing) });
      push(rooms, { type: 'beds', action: 'add', name: w.name, detail: bedList(missing), count: missing.length });
    }
  }

  return rooms;
}

// ─── roles ──────────────────────────────────────────────────────────────────

async function planRoles(db: Db, source: Hospital, target: Hospital, out: { ops: Op[] }) {
  // Standard roles are set up the same in every hospital and cannot be edited,
  // so only the roles a hospital made itself are copied.
  const [sRoles, tRoles] = await Promise.all([
    db.role.findMany({
      where: { tenantId: source.id, isSystemRole: false },
      orderBy: { name: 'asc' },
      include: {
        rolePermissions: { select: { permissionId: true, permission: { select: { module: true, action: true } } } },
      },
    }),
    db.role.findMany({
      where: { tenantId: target.id },
      orderBy: [{ isSystemRole: 'desc' }, { createdAt: 'asc' }],
      include: { rolePermissions: { select: { permissionId: true } } },
    }),
  ]);

  const roles = emptySection('roles');
  const roleByName = indexBy(tRoles, (r) => key(r.name));
  const permName = (p: { permission: { module: string; action: string } }) => `${p.permission.module}:${p.permission.action}`;

  for (const s of sRoles) {
    const perms = [...s.rolePermissions].sort((a, b) => permName(a).localeCompare(permName(b)));
    const t = roleByName.get(key(s.name));

    if (!t) {
      const id = randomUUID();
      out.ops.push({
        op: 'createRole',
        data: { id, tenantId: target.id, name: s.name, description: s.description, isSystemRole: false },
        permissionIds: perms.map((p) => p.permissionId),
      });
      push(roles, {
        type: 'role',
        action: 'add',
        name: s.name,
        detail: `${perms.length} permission${perms.length === 1 ? '' : 's'}`,
      });
      continue;
    }

    if (t.isSystemRole) {
      push(roles, {
        type: 'role',
        action: 'skip',
        name: s.name,
        note: 'A standard role with this name is already in this hospital; standard roles are not changed.',
      });
      continue;
    }

    const have = new Set(t.rolePermissions.map((p) => p.permissionId));
    const missing = perms.filter((p) => !have.has(p.permissionId));
    const changes: FieldChange[] = [];
    const descFrom = scalar(t.description, 'text');
    const descTo = scalar(s.description, 'text');
    if (descFrom !== descTo) changes.push({ field: 'description', label: 'Description', from: descFrom, to: descTo });
    if (missing.length) {
      changes.push({ field: 'permissions', label: 'Permissions added', from: null, to: missing.map(permName).join(', ') });
    }
    if (!changes.length) {
      push(roles, { type: 'role', action: 'same', name: s.name });
      continue;
    }
    out.ops.push({
      op: 'updateRole',
      id: t.id,
      ...(descFrom !== descTo && { description: s.description }),
      permissionIds: missing.map((p) => p.permissionId),
    });
    push(roles, {
      type: 'role',
      action: 'overwrite',
      name: s.name,
      changes,
      note: missing.length ? 'Permissions are only added; none are taken away from this role.' : null,
    });
  }

  return roles;
}

// ─── plan, preview, run ─────────────────────────────────────────────────────

async function buildPlan(db: Db, source: Hospital, target: Hospital, masters: MasterKind[]): Promise<Plan> {
  const ops: Op[] = [];
  const gstLog: GstLogEntry[] = [];
  const sections: MasterSection[] = [];

  // Apply order: rooms first (wards point at floors), then services, roles.
  if (masters.includes('rooms')) sections.push(await planRooms(db, source, target, { ops }));
  if (masters.includes('services') || masters.includes('tariffs')) {
    sections.push(
      ...(await planServices(
        db,
        source,
        target,
        { services: masters.includes('services'), tariffs: masters.includes('tariffs') },
        { ops, gstLog },
      )),
    );
  }
  if (masters.includes('roles')) sections.push(await planRoles(db, source, target, { ops }));

  sections.sort((a, b) => MASTER_KINDS.indexOf(a.master) - MASTER_KINDS.indexOf(b.master));
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ source: source.id, target: target.id, masters, sections }))
    .digest('hex');
  return { sections, ops, gstLog, fingerprint };
}

const hospitalRef = (h: Hospital) => ({ id: h.id, name: h.name, hospitalCode: h.hospitalCode });

export interface CopyRequest {
  sourceTenantId: string;
  targetTenantId: string;
  masters: string[];
}

/** What a copy would add and overwrite. Changes nothing. */
export async function previewCopy(userId: string, input: CopyRequest) {
  const masters = normalizeMasters(input.masters);
  const { source, target } = await resolvePair(userId, input.sourceTenantId, input.targetTenantId);
  const plan = await buildPlan(prisma as unknown as Db, source, target, masters);
  return {
    source: hospitalRef(source),
    target: hospitalRef(target),
    masters,
    sections: plan.sections,
    totals: totalsOf(plan.sections),
    fingerprint: plan.fingerprint,
  };
}

const SECTION_LABEL: Record<MasterKind, string> = {
  services: 'Services',
  tariffs: 'Tariffs',
  rooms: 'Rooms',
  roles: 'Roles',
};

const TYPE_NOUN: Record<PreviewItem['type'], [string, string]> = {
  service: ['service', 'services'],
  tariff: ['tariff', 'tariffs'],
  floor: ['floor', 'floors'],
  ward: ['ward', 'wards'],
  beds: ['bed', 'beds'],
  role: ['role', 'roles'],
};

/** "Rooms: 1 floor, 2 wards, 24 beds added; 1 ward overwritten". */
function summaryLine(sections: MasterSection[]) {
  const part = (s: MasterSection, action: 'add' | 'overwrite', verb: string) => {
    const byType = new Map<PreviewItem['type'], number>();
    for (const i of s.items) if (i.action === action) byType.set(i.type, (byType.get(i.type) ?? 0) + (i.count ?? 1));
    if (!byType.size) return null;
    const list = [...byType].map(([type, n]) => `${n} ${TYPE_NOUN[type][n === 1 ? 0 : 1]}`).join(', ');
    return `${list} ${verb}`;
  };
  return sections
    .map((s) => {
      const parts = [part(s, 'add', 'added'), part(s, 'overwrite', 'overwritten')].filter(Boolean);
      return `${SECTION_LABEL[s.master]}: ${parts.length ? parts.join('; ') : 'nothing to change'}.`;
    })
    .join(' ');
}

async function applyOps(tx: Db, ops: Op[]) {
  for (const op of ops) {
    switch (op.op) {
      case 'createFloor':
        await tx.floor.create({ data: op.data });
        break;
      case 'createWard':
        await tx.ward.create({ data: op.data });
        break;
      case 'updateWard':
        await tx.ward.update({ where: { id: op.id }, data: op.data });
        break;
      case 'createBeds':
        await tx.bed.createMany({ data: op.rows });
        if (op.bumpTotal) {
          await tx.ward.update({ where: { id: op.wardId }, data: { totalBeds: { increment: op.rows.length } } });
        }
        break;
      case 'createServices':
        for (let i = 0; i < op.rows.length; i += 500) {
          await tx.serviceTariff.createMany({ data: op.rows.slice(i, i + 500) });
        }
        break;
      case 'updateService':
        await tx.serviceTariff.update({ where: { id: op.id }, data: op.data });
        break;
      case 'createRole':
        await tx.role.create({ data: op.data });
        if (op.permissionIds.length) {
          await tx.rolePermission.createMany({
            data: op.permissionIds.map((permissionId) => ({ roleId: op.data.id as string, permissionId })),
            skipDuplicates: true,
          });
        }
        break;
      case 'updateRole':
        if (op.description !== undefined) {
          await tx.role.update({ where: { id: op.id }, data: { description: op.description } });
        }
        if (op.permissionIds.length) {
          await tx.rolePermission.createMany({
            data: op.permissionIds.map((permissionId) => ({ roleId: op.id, permissionId })),
            skipDuplicates: true,
          });
        }
        break;
    }
  }
}

/** Copy, exactly as previewed. */
export async function runCopy(userId: string, input: CopyRequest & { fingerprint: string }) {
  const masters = normalizeMasters(input.masters);
  const { source, target } = await resolvePair(userId, input.sourceTenantId, input.targetTenantId);
  const copyId = randomUUID();
  const ctx = getRequestContext();

  let plan: Plan;
  try {
    plan = await prisma.$transaction(
      async (tx) => {
        // One copy into a hospital at a time.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`copy-masters:${target.id}`}))`;
        const p = await buildPlan(tx, source, target, masters);
        if (p.fingerprint !== input.fingerprint) {
          throw AppError.conflict(
            'Something in these hospitals changed after the preview. Check the new preview, then copy again.',
            COPY_ERROR_CODES.stale,
          );
        }
        const totals = totalsOf(p.sections);
        if (totals.add + totals.overwrite === 0) {
          throw AppError.badRequest(
            `Nothing to copy: ${target.name} already has everything selected.`,
            COPY_ERROR_CODES.nothing,
          );
        }

        await applyOps(tx, p.ops);

        const changed = p.sections.map((s) => ({
          master: s.master,
          counts: s.counts,
          items: s.items.filter((i) => i.action === 'add' || i.action === 'overwrite'),
        }));
        const summary = summaryLine(p.sections);
        const common = { userId, ipAddress: ctx?.ipAddress, userAgent: ctx?.userAgent, entityType: 'master_copy', entityId: copyId };
        await tx.auditLog.create({
          data: {
            ...common,
            tenantId: target.id,
            action: 'update',
            description: `Masters copied from ${source.name}${source.hospitalCode ? ` (${source.hospitalCode})` : ''}. ${summary}`,
            newValues: { copyId, from: hospitalRef(source), masters, sections: changed } as unknown as Prisma.InputJsonValue,
          },
        });
        await tx.auditLog.create({
          data: {
            ...common,
            tenantId: source.id,
            action: 'read',
            description: `Masters copied to ${target.name}${target.hospitalCode ? ` (${target.hospitalCode})` : ''}. ${summary}`,
            newValues: {
              copyId,
              to: hospitalRef(target),
              masters,
              counts: Object.fromEntries(p.sections.map((s) => [s.master, s.counts])),
            } as unknown as Prisma.InputJsonValue,
          },
        });
        return p;
      },
      { timeout: 120_000, maxWait: 15_000 },
    );
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw AppError.conflict(
        'Someone changed these masters while the copy ran, so nothing was copied. Preview again, then copy.',
        COPY_ERROR_CODES.conflict,
      );
    }
    throw err;
  }

  logger.info({ copyId, userId, source: source.id, target: target.id, masters }, 'Masters copied');

  // Gap item 279: every GST rate / SAC / treatment set or changed leaves a row
  // in the rate-change log. Best effort, after the commit, as elsewhere.
  if (plan.gstLog.length) {
    void import('../gst/gst-rate-log')
      .then(async (m) => {
        for (const g of plan.gstLog) {
          await m.recordItemRateChange({
            tenantId: target.id,
            itemType: 'service',
            itemId: g.itemId,
            itemName: g.itemName,
            before: g.before,
            after: g.after,
            reason: `Copied from ${source.name}`,
            changedBy: userId,
          });
        }
      })
      .catch((err) => logger.warn({ err, copyId }, 'GST rate-change log for a master copy failed'));
  }

  return {
    copyId,
    source: hospitalRef(source),
    target: hospitalRef(target),
    masters,
    sections: plan.sections,
    totals: totalsOf(plan.sections),
  };
}
