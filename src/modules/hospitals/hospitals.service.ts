import jwt from 'jsonwebtoken';
import { prisma } from '../../config/database';
import { redis } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { REDIS_PREFIXES } from '../../shared/constants';
import { tenantsService } from '../tenants/tenants.service';
import type { CreateHospitalInput, UpdateHospitalInput } from './hospitals.validation';
import {
  assertCanAddHospital,
  countOwnedHospitals,
  getCallerAllowance,
  publicAllowance,
  type CallerAllowance,
} from './hospital-allowance';
import { writeNotificationOnce } from '../communication/notification-writer';
import { linkedStaffAccounts, ownerAccountIds } from '../../shared/linked-accounts';

interface TokenPayload {
  userId: string;
  tenantId: string;
  email: string;
  roles: string[];
}

function generateAccessToken(payload: TokenPayload): string {
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRY,
  } as jwt.SignOptions);
}

function generateRefreshToken(payload: TokenPayload): string {
  return jwt.sign(payload, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRY,
  } as jwt.SignOptions);
}

function getRefreshTokenTTL(): number {
  const match = env.JWT_REFRESH_EXPIRY.match(/^(\d+)([smhd])$/);
  if (!match) return 7 * 24 * 60 * 60;
  const value = parseInt(match[1], 10);
  const unit = match[2];
  switch (unit) {
    case 's': return value;
    case 'm': return value * 60;
    case 'h': return value * 60 * 60;
    case 'd': return value * 24 * 60 * 60;
    default: return 7 * 24 * 60 * 60;
  }
}

const DEFAULT_FEATURE_TOGGLES = [
  { featureKey: 'appointments', isEnabled: true, config: {} },
  { featureKey: 'lab', isEnabled: true, config: {} },
  { featureKey: 'pharmacy', isEnabled: true, config: {} },
  { featureKey: 'billing', isEnabled: true, config: {} },
  { featureKey: 'inventory', isEnabled: true, config: {} },
  { featureKey: 'blood_bank', isEnabled: false, config: {} },
  { featureKey: 'imaging', isEnabled: false, config: {} },
  { featureKey: 'insurance', isEnabled: false, config: {} },
  { featureKey: 'hr', isEnabled: false, config: {} },
  { featureKey: 'compliance', isEnabled: false, config: {} },
  // Same starting set as a hospital made by demo approval; the owner's plan
  // features are applied over these right after.
  { featureKey: 'ip_management', isEnabled: true, config: {} },
  { featureKey: 'reports', isEnabled: true, config: {} },
];

/**
 * After a hospital is added: an audit entry in the new hospital, and, when the
 * owner added it, a note to every super admin. There is no approval step, so
 * this is how the platform team hears of it. Best effort: the hospital stands
 * even if a note fails.
 */
async function recordHospitalAdded(
  tenant: { id: string; name: string; slug: string; hospitalCode: string | null; city: string | null; state: string | null },
  userId: string,
  caller: CallerAllowance,
) {
  try {
    await prisma.auditLog.create({
      data: {
        tenantId: tenant.id,
        userId,
        action: 'create',
        entityType: 'Hospital',
        entityId: tenant.id,
        newValues: {
          name: tenant.name, slug: tenant.slug, hospitalCode: tenant.hospitalCode,
          city: tenant.city, state: tenant.state, hospitalNumber: caller.current + 1, planLimit: caller.max,
        },
        description: caller.superAdmin
          ? `Hospital "${tenant.name}" created by a super admin`
          : `Hospital "${tenant.name}" added by its owner ${caller.email}`,
      },
    });
  } catch (err) {
    logger.warn({ err, tenantId: tenant.id }, 'Failed to write the hospital-added audit entry');
  }

  if (caller.superAdmin) return;

  try {
    const superAdmins = await prisma.user.findMany({
      where: { isActive: true, userRoles: { some: { role: { name: 'super_admin' } } } },
      select: { id: true, tenantId: true },
    });
    const code = tenant.hospitalCode ? ` (code ${tenant.hospitalCode})` : '';
    for (const admin of superAdmins) {
      await writeNotificationOnce({
        tenantId: admin.tenantId,
        userId: admin.id,
        title: 'New hospital added',
        message: `${caller.email} added "${tenant.name}"${code}. It is live; no approval was needed.`,
        notificationType: 'system',
        referenceType: 'tenant',
        referenceId: tenant.id,
      });
    }
  } catch (err) {
    logger.warn({ err, tenantId: tenant.id }, 'Failed to notify super admins of a new hospital');
  }
}

function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export const hospitalsService = {
  async createHospital(userId: string, data: CreateHospitalInput) {
    // An owner adds hospitals on their own, up to their plan's limit, with no
    // approval step (gap #002). The platform team sets up only the first one.
    const allowance = await getCallerAllowance(userId);
    assertCanAddHospital(allowance);
    const caller = allowance!;

    const baseSlug = data.slug || generateSlug(data.name);

    if (!baseSlug || baseSlug.length < 2) {
      throw AppError.badRequest('Could not generate a valid slug from the hospital name');
    }

    // Create tenant + owner + feature toggles in a transaction
    const tenant = await prisma.$transaction(async (tx) => {
      // One add at a time per owner: two clicks or two tabs queue here, so
      // they cannot both pass the count below and go over the plan's limit.
      const lockKey = `hospital-create:${caller.email.toLowerCase()}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

      if (!caller.superAdmin && caller.max !== null) {
        const owned = await countOwnedHospitals(tx, caller.userIds);
        if (owned >= caller.max) {
          assertCanAddHospital({ current: owned, max: caller.max, canCreate: false, reason: 'limit' });
        }
      }

      // A name another hospital already uses gets a short suffix; a slug the
      // caller typed must be free.
      let slug = baseSlug;
      if (await tx.tenant.findUnique({ where: { slug } })) {
        if (data.slug) throw AppError.conflict('A hospital with this slug already exists');
        slug = `${baseSlug}-${Date.now().toString(36)}`;
      }

      // 1. Create tenant
      // Generate unique 6-char hospital code
      let hospitalCode: string | undefined;
      const codeChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      for (let attempt = 0; attempt < 10; attempt++) {
        let code = '';
        for (let i = 0; i < 6; i++) code += codeChars[Math.floor(Math.random() * codeChars.length)];
        const exists = await tx.tenant.findUnique({ where: { hospitalCode: code } });
        if (!exists) { hospitalCode = code; break; }
      }

      const newTenant = await tx.tenant.create({
        data: {
          name: data.name,
          slug,
          hospitalCode,
          address: data.address,
          city: data.city,
          state: data.state,
          country: data.country,
          phone: data.phone,
          email: data.email,
          website: data.website,
          licenseNumber: data.licenseNumber,
          hfrId: data.hfrId,
          isActive: true,
          onboardedAt: new Date(),
          featureToggles: {
            create: DEFAULT_FEATURE_TOGGLES,
          },
        },
        include: {
          featureToggles: true,
        },
      });

      // 2. Create TenantOwner linking userId to new tenant
      await tx.tenantOwner.create({
        data: {
          userId,
          tenantId: newTenant.id,
        },
      });

      return newTenant;
    });

    // 3. Bootstrap 18 system roles for this tenant (outside transaction for performance)
    await tenantsService.bootstrapRolesAndPermissions(tenant.id);

    // 4. Sync plan features to the new hospital (subscription is user-owned)
    try {
      const { getEffectiveSubscription } = await import('../../shared/subscription-utils');
      const userSub = await getEffectiveSubscription(userId);

      if (userSub?.plan?.features && typeof userSub.plan.features === 'object') {
        const planFeatures = userSub.plan.features as Record<string, boolean>;
        for (const [featureKey, isEnabled] of Object.entries(planFeatures)) {
          await prisma.featureToggle.upsert({
            where: {
              tenantId_featureKey: { tenantId: tenant.id, featureKey },
            },
            update: { isEnabled },
            create: { tenantId: tenant.id, featureKey, isEnabled, config: {} },
          });
        }

        logger.info(
          { tenantId: tenant.id, planId: userSub.planId },
          'Synced plan features to new hospital from owner subscription',
        );
      }
    } catch (err) {
      logger.error({ err, tenantId: tenant.id, userId }, 'Failed to sync plan features to new hospital');
    }

    await recordHospitalAdded(tenant, userId, caller);

    logger.info(
      { tenantId: tenant.id, slug: tenant.slug, ownerId: userId, bySuperAdmin: caller.superAdmin },
      caller.superAdmin ? 'Hospital created by super admin' : 'Hospital added by its owner',
    );

    return tenant;
  },

  async listMyHospitals(userId: string) {
    // An owner's hospitals come from TenantOwner, claimed only by the owner's
    // own platform account: an account in some hospital that merely shares the
    // owner's email is not the owner (any hospital can create one).
    const ownerIds = await ownerAccountIds(userId);
    if (ownerIds.length === 0) return this.listLinkedHospitals(userId);

    // Find the owner's subscription (user-owned, shared across all hospitals)
    const { getEffectiveSubscription } = await import('../../shared/subscription-utils');
    const ownerSub = await getEffectiveSubscription(userId);

    const ownerships = await prisma.tenantOwner.findMany({
      where: { userId: { in: ownerIds } },
      include: {
        tenant: {
          include: {
            _count: {
              select: { users: true },
            },
          },
        },
      },
    });

    // Filter out __platform__ tenant and deduplicate by tenant ID
    const seen = new Set<string>();
    const hospitals = ownerships
      .filter((o) => {
        if (o.tenant.slug === '__platform__' || seen.has(o.tenant.id)) return false;
        seen.add(o.tenant.id);
        return true;
      })
      .map((o) => {
        const tenant = o.tenant as any;
        // Attach the owner's user subscription for frontend display
        tenant.userSubscription = ownerSub || null;
        return tenant;
      });

    return hospitals;
  },

  /**
   * Staff: the hospitals where this person has a linked account (gap #002):
   * the same email and the same password, so one sign-in opens them all. Each
   * card opens that hospital's own account; nothing else is listed.
   */
  async listLinkedHospitals(userId: string) {
    const accounts = await linkedStaffAccounts(userId);
    const seen = new Set<string>();
    return accounts
      .filter((a) => (seen.has(a.tenant.id) ? false : (seen.add(a.tenant.id), true)))
      .map((a) => ({
        ...a.tenant,
        _count: undefined,
        userSubscription: null,
        role: a.userRoles[0]?.role.name ?? null,
      }));
  },

  
  async getMyHospital(userId: string, tenantId: string) {
    // Only the owner's own platform account may claim the hospital.
    const ownerIds = await ownerAccountIds(userId);
    const ownership = ownerIds.length
      ? await prisma.tenantOwner.findFirst({ where: { userId: { in: ownerIds }, tenantId } })
      : null;

    if (!ownership) {
      throw AppError.forbidden('You do not own this hospital');
    }

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        featureToggles: true,
        _count: {
          select: { users: true },
        },
      },
    });

    if (!tenant) {
      throw AppError.notFound('Hospital not found');
    }

    // Attach the owner's user subscription
    const { getEffectiveSubscription } = await import('../../shared/subscription-utils');
    const ownerSub = await getEffectiveSubscription(userId);
    (tenant as any).userSubscription = ownerSub || null;

    return tenant;
  },

  async switchHospital(userId: string, tenantId: string) {
    // 1. Resolve the platform user (may be called with a hospital-scoped userId)
    const callerUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, firstName: true, lastName: true, phone: true, isActive: true },
    });

    if (!callerUser) {
      throw AppError.notFound('User not found');
    }

    // Verify the caller owns this hospital via TenantOwner, through their own
    // platform account only (never another account that shares the email).
    const ownerIds = await ownerAccountIds(userId);
    const ownership = ownerIds.length
      ? await prisma.tenantOwner.findFirst({ where: { userId: { in: ownerIds }, tenantId } })
      : null;

    if (!ownership) {
      // Staff: open their own linked account in that hospital, if they have one.
      if (ownerIds.length === 0) return this.switchLinkedAccount(userId, tenantId);
      throw AppError.forbidden('You do not own this hospital');
    }

    // Check active subscription before allowing hospital access
    const { getEffectiveSubscription } = await import('../../shared/subscription-utils');
    const sub = await getEffectiveSubscription(userId);
    if (!sub || sub.status !== 'active' || (sub.endDate && new Date(sub.endDate) < new Date())) {
      throw AppError.forbidden('SUBSCRIPTION_EXPIRED');
    }

    // 2. Load the target hospital tenant
    const targetTenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
    });

    if (!targetTenant) {
      throw AppError.notFound('Hospital not found');
    }

    if (!targetTenant.isActive) {
      throw AppError.unauthorized('Hospital is not active');
    }

    // 3. Resolve the platform user (the one in __platform__ tenant) — this is the single identity
    const platformUser = await prisma.user.findFirst({
      where: { email: callerUser.email, tenant: { slug: '__platform__' } },
      include: {
        userRoles: {
          include: { role: { select: { id: true, name: true } } },
        },
      },
    });

    const effectiveUser = platformUser || callerUser;

    // Collect roles from platform user + admin role for hospital context
    const platformRoles = platformUser?.userRoles.map((ur) => ur.role.name) ?? [];

    // Find the admin role in the target tenant to include it
    const adminRole = await prisma.role.findFirst({
      where: { tenantId, name: 'admin' },
      select: { id: true, name: true },
    });

    // Combine: platform roles + admin role for the hospital
    const roles = [...new Set([...platformRoles, ...(adminRole ? ['admin'] : [])])];

    // 4. Generate tokens with the platform user's ID but the hospital's tenantId
    const tokenPayload: TokenPayload = {
      userId: effectiveUser.id,
      tenantId,
      email: effectiveUser.email,
      roles,
    };

    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);

    // 5. Store refresh token in Redis (same key format as login so refresh works)
    const redisKey = `${REDIS_PREFIXES.REFRESH_TOKEN}${effectiveUser.id}`;
    const ttl = getRefreshTokenTTL();
    await redis.set(redisKey, refreshToken, 'EX', ttl);

    logger.info(
      { platformUserId: effectiveUser.id, tenantId },
      'Platform admin switched to hospital',
    );

    // 6. Return same shape as login response
    const primaryRole = adminRole || (platformUser?.userRoles[0]?.role ?? null);

    return {
      accessToken,
      refreshToken,
      user: {
        id: effectiveUser.id,
        email: effectiveUser.email,
        firstName: (effectiveUser as any).firstName ?? callerUser.firstName,
        lastName: (effectiveUser as any).lastName ?? callerUser.lastName,
        phone: (effectiveUser as any).phone ?? callerUser.phone,
        tenantId,
        isActive: true,
        roles,
        role: primaryRole
          ? { id: primaryRole.id, name: primaryRole.name, slug: primaryRole.name }
          : null,
        tenant: {
          id: targetTenant.id,
          name: targetTenant.name,
          slug: targetTenant.slug,
          isActive: targetTenant.isActive,
          createdAt: targetTenant.createdAt,
          updatedAt: targetTenant.updatedAt,
        },
      },
      tenant: {
        id: targetTenant.id,
        name: targetTenant.name,
        slug: targetTenant.slug,
        hospitalCode: targetTenant.hospitalCode,
        isActive: targetTenant.isActive,
        createdAt: targetTenant.createdAt,
        updatedAt: targetTenant.updatedAt,
      },
    };
  },

  /**
   * Staff: open this person's own linked account in another hospital (gap
   * #002). The new session is that account, with its role there and that
   * hospital only; nothing from the hospital they leave comes along.
   */
  async switchLinkedAccount(userId: string, tenantId: string) {
    const accounts = await linkedStaffAccounts(userId);
    const target = accounts.find((a) => a.tenantId === tenantId);
    if (!target) {
      throw new AppError('You do not have access to this hospital.', 403, 'NO_HOSPITAL_ACCESS');
    }
    // A second factor belongs to one account, so it is asked for at sign-in.
    if (target.is2faEnabled && target.id !== userId) {
      throw new AppError(
        'This hospital account uses two-step sign-in. Sign out, then sign in again with its code.',
        403,
        'TWO_FACTOR_SIGN_IN',
      );
    }

    const { authService } = await import('../auth/auth.service');
    const result = await authService.buildAuthResult(target);
    logger.info({ fromUserId: userId, toUserId: target.id, tenantId }, 'Staff switched to their account in another hospital');

    const t = target.tenant;
    return {
      ...result,
      user: { ...result.user, tenant: { ...result.user.tenant, isActive: t.isActive, createdAt: t.createdAt, updatedAt: t.updatedAt } },
      tenant: {
        id: t.id,
        name: t.name,
        slug: t.slug,
        hospitalCode: t.hospitalCode,
        isActive: t.isActive,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      },
    };
  },

  async updateMyHospital(userId: string, tenantId: string, data: UpdateHospitalInput) {
    // Only the owner's own platform account may claim the hospital.
    const ownerIds = await ownerAccountIds(userId);
    const ownership = ownerIds.length
      ? await prisma.tenantOwner.findFirst({ where: { userId: { in: ownerIds }, tenantId } })
      : null;

    if (!ownership) {
      throw AppError.forbidden('You do not own this hospital');
    }

    const existing = await prisma.tenant.findUnique({
      where: { id: tenantId },
    });

    if (!existing) {
      throw AppError.notFound('Hospital not found');
    }

    // slug is immutable — only update allowed fields
    const tenant = await prisma.tenant.update({
      where: { id: tenantId },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.address !== undefined && { address: data.address }),
        ...(data.city !== undefined && { city: data.city }),
        ...(data.state !== undefined && { state: data.state }),
        ...(data.country !== undefined && { country: data.country }),
        ...(data.phone !== undefined && { phone: data.phone }),
        ...(data.email !== undefined && { email: data.email }),
        ...(data.hfrId !== undefined && { hfrId: data.hfrId }),
      },
      include: {
        featureToggles: true,
      },
    });

    logger.info({ tenantId, ownerId: userId }, 'Hospital updated by owner');

    return tenant;
  },

  /** Hospitals owned, the plan's limit, and whether (and why not) one more can be added. */
  async getHospitalLimit(userId: string) {
    return publicAllowance(await getCallerAllowance(userId));
  },
};
