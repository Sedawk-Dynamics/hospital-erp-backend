import { prisma } from '../../config/database';
import { ownerAccountIds } from '../../shared/linked-accounts';
import { ACTIVE_ADMISSION_STATUS } from '../../shared/admission-status';
import { istDateStr, istDayRange } from '../../shared/date.utils';
import { ADVANCES_RECEIVED_WHERE, RECOGNISED_REVENUE_WHERE } from '../dashboard/dashboard.service';
import type { KpiPeriod } from './hospitals.validation';

export { KPI_PERIODS, type KpiPeriod } from './hospitals.validation';

// Combined KPIs for a hospital owner (gap #002, step 3): the same four numbers
// for every hospital the owner holds, and their totals. Each figure follows the
// rule the single-hospital dashboard already uses, so a hospital's row here
// matches its own dashboard to the rupee for the same day.

/**
 * The IST days a period covers, ending today: today; the last 7 days
 * including today; or this calendar month so far.
 */
export function kpiWindow(period: KpiPeriod, now: Date = new Date()) {
  const to = istDateStr(now);
  let from = to;
  if (period === 'week') {
    const d = new Date(`${to}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() - 6);
    from = d.toISOString().slice(0, 10);
  } else if (period === 'month') {
    from = `${to.slice(0, 8)}01`;
  }
  return { period, from, to, gte: istDayRange(from).start, lte: istDayRange(to).end };
}

interface BedFigures {
  total: number;
  occupied: number;
  /** Occupied beds as a percentage of all beds, one decimal; null with no beds. */
  occupancyPercent: number | null;
}

interface KpiFigures {
  /** Money received on real bills in the period (the dashboard's revenue). */
  collections: number;
  /** Advances and deposits received in the period: held money, not revenue. */
  advances: number;
  /** Outpatient visits opened in the period. */
  opdVisits: number;
  /** Patients in a bed right now (admitted, or cleared but not yet billed out). */
  admittedNow: number;
  /** Admissions that began in the period. */
  newAdmissions: number;
  beds: BedFigures;
}

export interface HospitalKpis extends KpiFigures {
  id: string;
  name: string;
  slug: string;
  hospitalCode: string | null;
  city: string | null;
  isActive: boolean;
}

export interface GroupKpis {
  period: KpiPeriod;
  from: string;
  to: string;
  totals: KpiFigures & { hospitals: number };
  hospitals: HospitalKpis[];
}

const money = (n: number) => Math.round(n * 100) / 100;

function beds(total: number, occupied: number): BedFigures {
  return {
    total,
    occupied,
    occupancyPercent: total > 0 ? Math.round((occupied / total) * 1000) / 10 : null,
  };
}

/**
 * The hospitals this user owns: the same rule as "My Hospitals". Ownership sits
 * on the platform user, and the caller may hold a hospital-scoped login after
 * switching, so every user record with the caller's email counts.
 */
export async function ownedHospitals(userId: string) {
  // Only the owner's own platform account claims hospitals: an account in some
  // hospital that merely shares the owner's email is not the owner.
  const userIds = await ownerAccountIds(userId);
  if (userIds.length === 0) return [];

  const ownerships = await prisma.tenantOwner.findMany({
    where: { userId: { in: userIds }, tenant: { slug: { not: '__platform__' } } },
    orderBy: { createdAt: 'asc' },
    select: {
      tenant: {
        select: { id: true, name: true, slug: true, hospitalCode: true, city: true, isActive: true },
      },
    },
  });

  const seen = new Set<string>();
  return ownerships
    .map((o) => o.tenant)
    .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
}

type Grouped = Array<{ tenantId: string; _sum?: { amount?: unknown }; _count?: { _all?: number } }>;

const sumBy = (rows: Grouped) =>
  new Map(rows.map((r) => [r.tenantId, Number(r._sum?.amount ?? 0)]));
const countBy = (rows: Grouped) =>
  new Map(rows.map((r) => [r.tenantId, r._count?._all ?? 0]));

export async function getGroupKpis(userId: string, period: KpiPeriod = 'today'): Promise<GroupKpis> {
  const window = kpiWindow(period);
  const hospitals = await ownedHospitals(userId);

  const empty: KpiFigures = {
    collections: 0, advances: 0, opdVisits: 0, admittedNow: 0, newAdmissions: 0, beds: beds(0, 0),
  };
  if (hospitals.length === 0) {
    return { period, from: window.from, to: window.to, totals: { ...empty, hospitals: 0 }, hospitals: [] };
  }

  const tenantId = { in: hospitals.map((h) => h.id) };
  const inWindow = { gte: window.gte, lte: window.lte };

  // One grouped query per figure, whatever the number of hospitals.
  const [revenue, advances, opd, admitted, admissions, allBeds, occupiedBeds] = (await Promise.all([
    prisma.payment.groupBy({
      by: ['tenantId'],
      where: { tenantId, ...RECOGNISED_REVENUE_WHERE, paymentDate: inWindow },
      _sum: { amount: true },
    }),
    prisma.payment.groupBy({
      by: ['tenantId'],
      where: { tenantId, ...ADVANCES_RECEIVED_WHERE, paymentDate: inWindow },
      _sum: { amount: true },
    }),
    prisma.visit.groupBy({
      by: ['tenantId'],
      where: { tenantId, visitType: 'op', visitDate: inWindow },
      _count: { _all: true },
    }),
    prisma.admission.groupBy({
      by: ['tenantId'],
      where: { tenantId, status: ACTIVE_ADMISSION_STATUS },
      _count: { _all: true },
    }),
    prisma.admission.groupBy({
      by: ['tenantId'],
      where: { tenantId, admissionDate: inWindow },
      _count: { _all: true },
    }),
    prisma.bed.groupBy({ by: ['tenantId'], where: { tenantId }, _count: { _all: true } }),
    prisma.bed.groupBy({
      by: ['tenantId'],
      where: { tenantId, status: 'occupied' },
      _count: { _all: true },
    }),
  ])) as unknown as Grouped[];

  const revenueOf = sumBy(revenue);
  const advancesOf = sumBy(advances);
  const opdOf = countBy(opd);
  const admittedOf = countBy(admitted);
  const admissionsOf = countBy(admissions);
  const bedsOf = countBy(allBeds);
  const occupiedOf = countBy(occupiedBeds);

  const rows: HospitalKpis[] = hospitals.map((h) => ({
    ...h,
    collections: money(revenueOf.get(h.id) ?? 0),
    advances: money(advancesOf.get(h.id) ?? 0),
    opdVisits: opdOf.get(h.id) ?? 0,
    admittedNow: admittedOf.get(h.id) ?? 0,
    newAdmissions: admissionsOf.get(h.id) ?? 0,
    beds: beds(bedsOf.get(h.id) ?? 0, occupiedOf.get(h.id) ?? 0),
  }));

  const add = (pick: (r: HospitalKpis) => number) => rows.reduce((s, r) => s + pick(r), 0);
  const totals = {
    hospitals: rows.length,
    collections: money(add((r) => r.collections)),
    advances: money(add((r) => r.advances)),
    opdVisits: add((r) => r.opdVisits),
    admittedNow: add((r) => r.admittedNow),
    newAdmissions: add((r) => r.newAdmissions),
    beds: beds(add((r) => r.beds.total), add((r) => r.beds.occupied)),
  };

  return { period, from: window.from, to: window.to, totals, hospitals: rows };
}
