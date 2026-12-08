import { prisma } from '../config/database';

// One person, several hospitals (gap #002).
//
// A staff member who works in more than one hospital has one account in each,
// with the same email. Those accounts are LINKED when they also share the same
// password hash: the doctor signs in once, sees a card for each linked
// hospital, and switches between them. Each account keeps its own role, and
// inside a hospital only that hospital's data is visible, because every
// session carries exactly one account and its hospital.
//
// Why the hash and not just the email: any hospital can create an account
// with any email. Sharing an email proves nothing; knowing the password does.
// A hash is shared only when
//   - an admin adds the person to another hospital of the SAME owner, which
//     reuses their existing password (the admin never sees it), or
//   - the person signs in with a password that opens several accounts,
//     which proves they hold all of them.
// An admin resetting one account gives it a new hash, which unlinks it.
//
// Owners are not linked this way: an owner's hospitals come from TenantOwner,
// and only the owner's own platform account may claim them.

const PLATFORM_SLUG = '__platform__';

/** The account whose TenantOwner rows count for this caller: their own, and
 *  only when it is a platform (owner sign-in) account. An account in a
 *  hospital that merely shares the owner's email is never the owner. */
export async function ownerAccountIds(userId: string): Promise<string[]> {
  const me = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, tenant: { select: { slug: true } } },
  });
  return me?.tenant?.slug === PLATFORM_SLUG ? [me.id] : [];
}

export const isPatientOnlyRoles = (userRoles: Array<{ role: { name: string } }> | undefined) =>
  !!userRoles?.length && userRoles.every((ur) => ur.role.name === 'patient');

const LINK_INCLUDE = {
  tenant: true,
  userRoles: { include: { role: { select: { id: true, name: true } } } },
} as const;

/**
 * The caller's linked staff accounts, the caller's own included: same email,
 * same password hash, active, in an active hospital, and not a patient-only
 * account. Empty for an owner's platform account.
 */
export async function linkedStaffAccounts(userId: string) {
  const me = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, passwordHash: true, tenant: { select: { slug: true } } },
  });
  if (!me || me.tenant?.slug === PLATFORM_SLUG) return [];

  const rows = await prisma.user.findMany({
    where: {
      email: me.email,
      passwordHash: me.passwordHash,
      isActive: true,
      tenant: { isActive: true, slug: { not: PLATFORM_SLUG } },
    },
    include: LINK_INCLUDE,
    orderBy: { createdAt: 'asc' },
  });
  return rows.filter((r) => !isPatientOnlyRoles(r.userRoles));
}

/** Hospitals that belong to the same owner(s) as this one. */
export async function sameGroupTenantIds(tenantId: string): Promise<string[]> {
  const owners = await prisma.tenantOwner.findMany({ where: { tenantId }, select: { userId: true } });
  if (!owners.length) return [];
  const rows = await prisma.tenantOwner.findMany({
    where: { userId: { in: owners.map((o) => o.userId) }, tenantId: { not: tenantId } },
    select: { tenantId: true },
  });
  return [...new Set(rows.map((r) => r.tenantId))];
}

/**
 * The account in another hospital of the same owner that a new account with
 * this email should be linked to (sharing its password), if there is one.
 * Never an owner's email: owners sign in with their platform account only.
 */
export async function groupAccountForEmail(tenantId: string, email: string) {
  const platform = await prisma.user.findFirst({
    where: { email, tenant: { slug: PLATFORM_SLUG } },
    select: { id: true },
  });
  if (platform) return null;

  const groupTenantIds = await sameGroupTenantIds(tenantId);
  if (!groupTenantIds.length) return null;

  const rows = await prisma.user.findMany({
    where: {
      email,
      tenantId: { in: groupTenantIds },
      isActive: true,
      tenant: { isActive: true },
    },
    include: LINK_INCLUDE,
    orderBy: { updatedAt: 'desc' },
  });
  const staff = rows.filter((r) => !isPatientOnlyRoles(r.userRoles));
  if (!staff.length) return null;
  return {
    account: staff[0],
    hospitals: [...new Map(staff.map((r) => [r.tenant.id, r.tenant.name])).values()],
  };
}
