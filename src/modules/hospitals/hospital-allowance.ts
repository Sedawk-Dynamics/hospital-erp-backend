import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { ownerAccountIds } from '../../shared/linked-accounts';
import { getEffectiveSubscription } from '../../shared/subscription-utils';

// Who may add a hospital, and how many (gap #002). The platform team sets up
// an owner's first hospital (demo approval). From then on the owner adds more
// on their own, up to their plan's hospital limit, with no approval step.

/** Why a hospital cannot be added right now. */
export type AllowanceBlock = 'not_owner' | 'no_plan' | 'limit';

export interface HospitalAllowance {
  /** Hospitals the caller owns. */
  current: number;
  /** The plan's hospital limit; null means no limit. */
  max: number | null;
  canCreate: boolean;
  /** Why canCreate is false; null when it is true. */
  reason: AllowanceBlock | null;
}

/** The allowance plus what the create step needs to re-check it under a lock. */
export interface CallerAllowance extends HospitalAllowance {
  superAdmin: boolean;
  email: string;
  /** Every login with the caller's email: ownership hangs on the platform login. */
  userIds: string[];
}

type Db = Pick<typeof prisma, 'tenantOwner'>;

/** Hospitals owned by any of these logins; the platform tenant is not a hospital. */
export function countOwnedHospitals(db: Db, userIds: string[]) {
  return db.tenantOwner.count({
    where: { userId: { in: userIds }, tenant: { slug: { not: '__platform__' } } },
  });
}

/** Active and not past its end date. A plan can still read 'active' after it ends. */
export function planIsActive(
  sub: { status: string; endDate?: Date | string | null } | null | undefined,
  now: Date = new Date(),
): boolean {
  return !!sub && sub.status === 'active' && (!sub.endDate || new Date(sub.endDate) >= now);
}

export async function getCallerAllowance(userId: string): Promise<CallerAllowance | null> {
  const caller = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!caller) return null;

  // Ownership and the super admin role count only on the caller's own
  // platform account, never on another account that shares the email.
  const userIds = await ownerAccountIds(userId);
  const base = { email: caller.email, userIds };

  const superAdmin = !!(await prisma.userRole.findFirst({
    where: { userId: { in: userIds }, role: { name: 'super_admin' } },
  }));
  const current = await countOwnedHospitals(prisma, userIds);

  if (superAdmin) {
    return { ...base, superAdmin, current, max: null, canCreate: true, reason: null };
  }

  // The first hospital comes from the platform team; only an owner adds more.
  if (current === 0) {
    return { ...base, superAdmin, current, max: null, canCreate: false, reason: 'not_owner' };
  }

  // The same plan that lets the owner open a hospital (switchHospital).
  const sub = await getEffectiveSubscription(userId);
  const max = sub?.plan?.maxHospitals ?? null;
  if (!planIsActive(sub)) {
    return { ...base, superAdmin, current, max, canCreate: false, reason: 'no_plan' };
  }

  const canCreate = max === null || current < max;
  return { ...base, superAdmin, current, max, canCreate, reason: canCreate ? null : 'limit' };
}

/** What the website is told: the allowance without the caller's identity. */
export function publicAllowance(a: CallerAllowance | null): HospitalAllowance {
  if (!a) return { current: 0, max: null, canCreate: false, reason: 'not_owner' };
  return { current: a.current, max: a.max, canCreate: a.canCreate, reason: a.reason };
}

export const ALLOWANCE_ERROR_CODES: Record<AllowanceBlock, string> = {
  not_owner: 'NOT_HOSPITAL_OWNER',
  no_plan: 'PLAN_NOT_ACTIVE',
  limit: 'HOSPITAL_LIMIT_REACHED',
};

/** Throws the reason a hospital cannot be added, in words the owner can act on. */
export function assertCanAddHospital(a: HospitalAllowance | null): void {
  if (a?.canCreate) return;
  const reason: AllowanceBlock = a?.reason ?? 'not_owner';
  const message = {
    not_owner:
      'Only a hospital owner can add a hospital. Your first hospital is set up by the platform team.',
    no_plan: 'Your plan is not active. Renew it to add a hospital.',
    limit: `Hospital limit reached. Your plan allows up to ${a?.max} hospital${a?.max === 1 ? '' : 's'}. Upgrade your plan to add more.`,
  }[reason];
  throw new AppError(message, 403, ALLOWANCE_ERROR_CODES[reason]);
}
