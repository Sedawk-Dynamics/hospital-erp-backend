import bcrypt from 'bcryptjs';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { revokeTrustedDevices } from '../../shared/trusted-devices';
import { getPaginationParams, PaginationQuery } from '../../shared/pagination';
import type {
  CreateUserInput,
  UpdateUserInput,
  AssignRoleInput,
  CreateRoleInput,
  UpdateRoleInput,
  AssignPermissionsInput,
} from './users.validation';
import { fullName } from '../../shared/person-name';
import { groupAccountForEmail } from '../../shared/linked-accounts';
import { phoneMatchFilter } from '../../shared/account-holder';

export const usersService = {
  // ─── USER CRUD ───────────────────────────────────────────────────────

  async create(tenantId: string, data: CreateUserInput) {
    const { getEffectiveSubscription } = await import('../../shared/subscription-utils');
    const subscription = await getEffectiveSubscription(tenantId);

    if (subscription?.plan?.maxUsers) {
      const activeUserCount = await prisma.user.count({
        where: { tenantId, isActive: true },
      });

      if (activeUserCount >= subscription.plan.maxUsers) {
        throw AppError.forbidden(
          `User limit reached (${subscription.plan.maxUsers}). Please upgrade your subscription plan.`,
        );
      }
    }

    const existing = await prisma.user.findFirst({
      where: {
        email: data.email,
        tenantId,
      },
    });

    if (existing) {
      throw AppError.conflict('User with this email already exists in this tenant');
    }

    const roles = await prisma.role.findMany({
      where: {
        id: { in: data.roleIds },
        tenantId,
      },
    });

    if (roles.length !== data.roleIds.length) {
      throw AppError.badRequest('One or more role IDs are invalid for this tenant');
    }

    // Gap #002: the same person already works in another hospital of this
    // owner. With no password given, the new account reuses theirs (the admin
    // never sees it), so one sign-in opens both hospitals.
    let hashedPassword: string;
    let linkedHospitals: string[] = [];
    if (data.password) {
      hashedPassword = await bcrypt.hash(data.password, env.BCRYPT_SALT_ROUNDS);
    } else {
      const link = await groupAccountForEmail(tenantId, data.email);
      if (!link) throw AppError.badRequest('Enter a password for this user', 'PASSWORD_REQUIRED');
      hashedPassword = link.account.passwordHash;
      linkedHospitals = link.hospitals;
    }

    // Detect the doctor role + validate the department (required on DoctorProfile)
    // when any doctor profile detail is supplied.
    const isDoctor = roles.some((r) => r.name === 'doctor');
    const dp = data.doctorProfile;
    const hasDoctorDetails =
      isDoctor &&
      !!dp &&
      Object.values(dp).some((v) => v !== undefined && v !== '');

    if (hasDoctorDetails) {
      if (!dp?.departmentId) {
        throw AppError.badRequest('Department is required to save doctor profile details');
      }
      const department = await prisma.department.findFirst({
        where: { id: dp.departmentId, tenantId },
        select: { id: true },
      });
      if (!department) {
        throw AppError.badRequest('Invalid department for this tenant');
      }
    }

    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email: data.email,
          passwordHash: hashedPassword,
          firstName: data.firstName,
          lastName: data.lastName,
          phone: data.phone,
          hprId: data.hprId,
          tenantId,
          isActive: true,
          userRoles: {
            create: data.roleIds.map((roleId) => ({ roleId })),
          },
        },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          tenantId: true,
          isActive: true,
          createdAt: true,
          userRoles: {
            select: {
              role: {
                select: { id: true, name: true },
              },
            },
          },
        },
      });

      // Create the DoctorProfile only when doctor details were provided.
      if (hasDoctorDetails && dp) {
        await tx.doctorProfile.create({
          data: {
            userId: created.id,
            tenantId,
            departmentId: dp.departmentId!,
            specialization: dp.specialization,
            specialty: dp.specialty,
            qualifications: dp.qualifications,
            licenseNumber: dp.licenseNumber,
            experienceYears: dp.experienceYears,
            issuingCouncil: dp.issuingCouncil,
            licenseExpiry: dp.licenseExpiry,
            signatureUrl: dp.signatureUrl,
          },
        });
      }

      return created;
    });

    logger.info({ userId: user.id, tenantId, linked: linkedHospitals.length > 0 }, 'User created');

    return { ...user, linkedHospitals };
  },

  /** Gap #002: the hospitals of this owner where this email already works, so
   *  Add User can reuse that person's password instead of asking for one. */
  async findLinkedAccount(tenantId: string, email: string) {
    const link = await groupAccountForEmail(tenantId, email);
    return { hospitals: link?.hospitals ?? [] };
  },

  /**
   * Find users by phone or email, across ALL tenants. Used by front-desk to
   * link a new patient profile to an existing account-holder.
   *
   * The phone is matched on its last 10 digits (#025): the desk types the same
   * number as "+91 98…", "098…" or "98…", and an exact comparison told them a
   * number already on file was new, so they filled in a whole second record.
   */
  async findByContact(params: { phone?: string; email?: string }) {
    if (!params.phone && !params.email) return [];
    const or: any[] = [];
    if (params.phone) or.push({ phone: phoneMatchFilter(params.phone) });
    if (params.email) or.push({ email: { equals: params.email, mode: 'insensitive' as const } });

    return prisma.user.findMany({
      where: { OR: or, isActive: true },
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        tenantId: true,
        tenant: { select: { id: true, name: true, slug: true } },
        _count: { select: { patients: true } },
        patients: {
          select: {
            id: true,
            tenantId: true,     // to check "registered here?"
            mrn: true,
            dateOfBirth: true,
            gender: true,
            addressLine1: true,
            addressLine2:true
          },
        },
      },
      take: 10,
      orderBy: { createdAt: 'desc' },
    });
  },



  async findAll(
    tenantId: string,
    query: PaginationQuery & { roleId?: string; isActive?: string },
  ) {
    const { skip, take, page, limit } = getPaginationParams(query);
    const search = query.search;

    const where = {
      tenantId,
      // Gap 305: this is the hospital's STAFF list. A patient portal account
      // (only the `patient` role) never belongs here. Users with no role at all
      // stay visible so an admin can fix them.
      NOT: {
        AND: [
          { userRoles: { some: { role: { name: 'patient' } } } },
          { userRoles: { none: { role: { name: { not: 'patient' } } } } },
        ],
      },
      ...(search && {
        OR: [
          { firstName: { contains: search, mode: 'insensitive' as const } },
          { lastName: { contains: search, mode: 'insensitive' as const } },
          { email: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(query.roleId && {
        userRoles: { some: { roleId: query.roleId } },
      }),
      ...(query.isActive !== undefined && {
        isActive: query.isActive === 'true',
      }),
    };

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: query.sortOrder ?? 'desc' },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          hprId: true,
          isActive: true,
          is2faEnabled: true,
          createdAt: true,
          updatedAt: true,
          userRoles: {
            select: {
              role: {
                select: { id: true, name: true },
              },
            },
          },
          doctorProfile: {
            select: {
              departmentId: true,
              specialization: true,
              specialty: true,
              qualifications: true,
              licenseNumber: true,
              experienceYears: true,
              issuingCouncil: true,
              licenseExpiry: true,
              signatureUrl: true,
            },
          },
        },
      }),
      prisma.user.count({ where }),
    ]);

    return { users, total, page, limit };
  },

  /** List all users across all tenants (super_admin only) — excludes __platform__ tenant */
  async findAllGlobal(
    query: PaginationQuery & { roleId?: string; isActive?: string },
  ) {
    const { skip, take, page, limit } = getPaginationParams(query);
    const search = query.search;

    const where = {
      ...(search && {
        OR: [
          { firstName: { contains: search, mode: 'insensitive' as const } },
          { lastName: { contains: search, mode: 'insensitive' as const } },
          { email: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(query.roleId && {
        userRoles: { some: { roleId: query.roleId } },
      }),
      ...(query.isActive !== undefined && {
        isActive: query.isActive === 'true',
      }),
    };

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: query.sortOrder ?? 'desc' },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          tenantId: true,
          isActive: true,
          is2faEnabled: true,
          createdAt: true,
          updatedAt: true,
          tenant: {
            select: { id: true, name: true, slug: true },
          },
          userRoles: {
            select: {
              role: {
                select: { id: true, name: true },
              },
            },
          },
          tenantOwners: {
            select: {
              tenant: {
                select: { id: true, name: true, slug: true },
              },
            },
            where: { tenant: { slug: { not: '__platform__' } } },
          },
        },
      }),
      prisma.user.count({ where }),
    ]);

    // For platform users, resolve their owned hospitals via email
    const enrichedUsers = await Promise.all(
      users.map(async (user) => {
        let ownedHospitals = user.tenantOwners.map((to) => to.tenant);

        // If user is on platform and has no direct ownership, check by email
        if (user.tenant.slug === '__platform__' && ownedHospitals.length === 0) {
          const otherUsers = await prisma.user.findMany({
            where: { email: user.email, id: { not: user.id } },
            select: { id: true },
          });
          if (otherUsers.length > 0) {
            const ownerRecords = await prisma.tenantOwner.findMany({
              where: {
                userId: { in: [user.id, ...otherUsers.map((u) => u.id)] },
                tenant: { slug: { not: '__platform__' } },
              },
              select: { tenant: { select: { id: true, name: true, slug: true } } },
            });
            ownedHospitals = ownerRecords.map((o) => o.tenant);
          }
        }

        return {
          ...user,
          ownedHospitals,
        };
      }),
    );

    return { users: enrichedUsers, total, page, limit };
  },

  async findById(tenantId: string, userId: string) {
    const user = await prisma.user.findFirst({
      where: {
        id: userId,
        tenantId,
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        tenantId: true,
        isActive: true,
        is2faEnabled: true,
        createdAt: true,
        updatedAt: true,
        userRoles: {
          select: {
            role: {
              select: {
                id: true,
                name: true,
                rolePermissions: {
                  select: {
                    permission: {
                      select: {
                        id: true,
                        module: true,
                        action: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user) {
      throw AppError.notFound('User not found');
    }

    return user;
  },

  async update(tenantId: string, userId: string, data: UpdateUserInput) {
    const existing = await prisma.user.findFirst({
      where: { id: userId, tenantId },
    });

    if (!existing) {
      throw AppError.notFound('User not found');
    }

    // If email is being changed, check for uniqueness within tenant
    if (data.email && data.email !== existing.email) {
      const emailTaken = await prisma.user.findFirst({
        where: {
          email: data.email,
          tenantId,
          id: { not: userId },
        },
      });

      if (emailTaken) {
        throw AppError.conflict('Email is already in use by another user in this tenant');
      }
    }

    // If roleIds provided, validate and sync roles in a transaction
    if (data.roleIds && data.roleIds.length > 0) {
      const roles = await prisma.role.findMany({
        where: { id: { in: data.roleIds }, tenantId },
      });

      if (roles.length !== data.roleIds.length) {
        throw AppError.badRequest('One or more role IDs are invalid for this tenant');
      }

      await prisma.$transaction([
        prisma.userRole.deleteMany({ where: { userId } }),
        ...data.roleIds.map((roleId) =>
          prisma.userRole.create({ data: { userId, roleId } }),
        ),
      ]);
    }

    // A patient's device PINs end with the number or the access they were set under.
    if (data.isActive === false) {
      await revokeTrustedDevices([userId], 'deactivated');
    } else if (data.phone !== undefined && data.phone !== existing.phone) {
      await revokeTrustedDevices([userId], 'phone_changed');
    }

    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(data.firstName !== undefined && { firstName: data.firstName }),
        ...(data.lastName !== undefined && { lastName: data.lastName }),
        ...(data.phone !== undefined && { phone: data.phone }),
        ...(data.email !== undefined && { email: data.email }),
        ...(data.isActive !== undefined && { isActive: data.isActive }),
        ...(data.hprId !== undefined && { hprId: data.hprId }),
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        isActive: true,
        updatedAt: true,
        userRoles: {
          select: {
            role: {
              select: { id: true, name: true },
            },
          },
        },
      },
    });

    // Upsert doctor profile details when provided. Partial update if a profile
    // already exists; create requires a department.
    const dp = data.doctorProfile;
    const hasDoctorDetails =
      !!dp && Object.values(dp).some((v) => v !== undefined && v !== '');

    if (hasDoctorDetails && dp) {
      if (dp.departmentId) {
        const department = await prisma.department.findFirst({
          where: { id: dp.departmentId, tenantId },
          select: { id: true },
        });
        if (!department) {
          throw AppError.badRequest('Invalid department for this tenant');
        }
      }

      const existingProfile = await prisma.doctorProfile.findUnique({
        where: { userId },
        select: { id: true },
      });

      if (existingProfile) {
        await prisma.doctorProfile.update({
          where: { userId },
          data: {
            ...(dp.departmentId !== undefined && { departmentId: dp.departmentId }),
            ...(dp.specialization !== undefined && { specialization: dp.specialization }),
            ...(dp.specialty !== undefined && { specialty: dp.specialty }),
            ...(dp.qualifications !== undefined && { qualifications: dp.qualifications }),
            ...(dp.licenseNumber !== undefined && { licenseNumber: dp.licenseNumber }),
            ...(dp.experienceYears !== undefined && { experienceYears: dp.experienceYears }),
            ...(dp.issuingCouncil !== undefined && { issuingCouncil: dp.issuingCouncil }),
            ...(dp.licenseExpiry !== undefined && { licenseExpiry: dp.licenseExpiry }),
            ...(dp.signatureUrl !== undefined && { signatureUrl: dp.signatureUrl }),
          },
        });
      } else {
        if (!dp.departmentId) {
          throw AppError.badRequest('Department is required to create doctor profile details');
        }
        await prisma.doctorProfile.create({
          data: {
            userId,
            tenantId,
            departmentId: dp.departmentId,
            specialization: dp.specialization,
            specialty: dp.specialty,
            qualifications: dp.qualifications,
            licenseNumber: dp.licenseNumber,
            experienceYears: dp.experienceYears,
            issuingCouncil: dp.issuingCouncil,
            licenseExpiry: dp.licenseExpiry,
            signatureUrl: dp.signatureUrl,
          },
        });
      }
    }

    logger.info({ userId, tenantId }, 'User updated');

    return user;
  },

  /** Hard-delete a user across any tenant (super_admin only) */
  async hardDeleteGlobal(userId: string, requestUserId: string) {
    if (userId === requestUserId) {
      throw AppError.badRequest('Cannot delete yourself');
    }

    const existing = await prisma.user.findUnique({
      where: { id: userId },
      include: { tenant: { select: { slug: true } } },
    });

    if (!existing) {
      throw AppError.notFound('User not found');
    }

    if (existing.tenant.slug === '__platform__') {
      throw AppError.forbidden('Cannot delete platform tenant users through this endpoint');
    }

    await prisma.$transaction(async (tx) => {
      await tx.userRole.deleteMany({ where: { userId } });
      await tx.loginAuditLog.deleteMany({ where: { userId } });
      await tx.subscriptionPayment.deleteMany({ where: { userId } });
      await tx.auditLog.deleteMany({ where: { userId } });
      await tx.tenantOwner.deleteMany({ where: { userId } });
      // Nullable user references — set null instead of deleting
      await tx.doctorProfile.deleteMany({ where: { userId } });
      await tx.staffProfile.deleteMany({ where: { userId } });
      await tx.patient.updateMany({ where: { userId }, data: { userId: null } });
      await tx.user.delete({ where: { id: userId } });
    });

    logger.info({ userId, email: existing.email }, 'User hard-deleted (global)');

    return { message: `User "${fullName(existing)}" has been permanently deleted` };
  },

  /** Toggle active status for a user across any tenant (super_admin only) */
  async toggleActiveGlobal(userId: string, isActive: boolean) {
    const existing = await prisma.user.findUnique({
      where: { id: userId },
      include: { tenant: { select: { slug: true } } },
    });

    if (!existing) {
      throw AppError.notFound('User not found');
    }

    if (!isActive) await revokeTrustedDevices([userId], 'deactivated');

    const user = await prisma.user.update({
      where: { id: userId },
      data: { isActive },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        isActive: true,
      },
    });

    logger.info({ userId, isActive }, `User ${isActive ? 'activated' : 'deactivated'} (global)`);

    return user;
  },

  async deactivate(tenantId: string, userId: string) {
    const existing = await prisma.user.findFirst({
      where: { id: userId, tenantId },
    });

    if (!existing) {
      throw AppError.notFound('User not found');
    }

    await revokeTrustedDevices([userId], 'deactivated');

    const user = await prisma.user.update({
      where: { id: userId },
      data: { isActive: false },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        isActive: true,
      },
    });

    logger.info({ userId, tenantId }, 'User deactivated');

    return user;
  },

  // ─── ROLE ASSIGNMENT ────────────────────────────────────────────────

  async assignRole(userId: string, data: AssignRoleInput) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw AppError.notFound('User not found');
    }

    const role = await prisma.role.findFirst({
      where: {
        id: data.roleId,
        tenantId: user.tenantId,
      },
    });

    if (!role) {
      throw AppError.notFound('Role not found for this tenant');
    }

    const existingAssignment = await prisma.userRole.findFirst({
      where: {
        userId,
        roleId: data.roleId,
      },
    });

    if (existingAssignment) {
      throw AppError.conflict('User already has this role');
    }

    const userRole = await prisma.userRole.create({
      data: {
        userId,
        roleId: data.roleId,
      },
      include: {
        role: {
          select: { id: true, name: true },
        },
      },
    });

    logger.info({ userId, roleId: data.roleId }, 'Role assigned to user');

    return userRole;
  },

  async removeRole(userId: string, roleId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw AppError.notFound('User not found');
    }

    const userRole = await prisma.userRole.findFirst({
      where: { userId, roleId },
    });

    if (!userRole) {
      throw AppError.notFound('User does not have this role');
    }

    // Ensure user has at least one role remaining
    const roleCount = await prisma.userRole.count({
      where: { userId },
    });

    if (roleCount <= 1) {
      throw AppError.badRequest('Cannot remove the last role from a user');
    }

    await prisma.userRole.delete({
      where: { id: userRole.id },
    });

    logger.info({ userId, roleId }, 'Role removed from user');

    return { message: 'Role removed successfully' };
  },

  // ─── ROLES CRUD ─────────────────────────────────────────────────────

  async getRoles(tenantId: string) {
    const roles = await prisma.role.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: {
            userRoles: true,
            rolePermissions: true,
          },
        },
      },
    });

    return roles;
  },

  async createRole(tenantId: string, data: CreateRoleInput) {
    const existing = await prisma.role.findFirst({
      where: {
        name: data.name,
        tenantId,
      },
    });

    if (existing) {
      throw AppError.conflict('A role with this name already exists for this tenant');
    }

    const role = await prisma.role.create({
      data: {
        name: data.name,
        description: data.description,
        isSystemRole: data.isSystem ?? false,
        tenantId,
      },
    });

    logger.info({ roleId: role.id, tenantId }, 'Role created');

    return role;
  },

  async updateRole(tenantId: string, roleId: string, data: UpdateRoleInput) {
    const existing = await prisma.role.findFirst({
      where: { id: roleId, tenantId },
    });

    if (!existing) {
      throw AppError.notFound('Role not found');
    }

    if (existing.isSystemRole) {
      throw AppError.badRequest('System roles cannot be modified');
    }

    const role = await prisma.role.update({
      where: { id: roleId },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.description !== undefined && { description: data.description }),
      },
    });

    logger.info({ roleId, tenantId }, 'Role updated');

    return role;
  },

  // ─── PERMISSIONS ────────────────────────────────────────────────────

  async getPermissions() {
    const permissions = await prisma.permission.findMany({
      orderBy: [{ module: 'asc' }, { action: 'asc' }],
    });

    return permissions;
  },

  async getStats(tenantId: string) {
    const { getEffectiveSubscription } = await import('../../shared/subscription-utils');
    const [activeCount, totalCount, subscription] = await Promise.all([
      prisma.user.count({ where: { tenantId, isActive: true } }),
      prisma.user.count({ where: { tenantId } }),
      getEffectiveSubscription(tenantId),
    ]);

    return {
      activeCount,
      totalCount,
      maxUsers: subscription?.plan?.maxUsers ?? null,
    };
  },

  async assignPermissionsToRole(roleId: string, data: AssignPermissionsInput) {
    const role = await prisma.role.findUnique({ where: { id: roleId } });
    if (!role) {
      throw AppError.notFound('Role not found');
    }

    if (role.isSystemRole) {
      throw AppError.badRequest('Cannot modify permissions of system roles');
    }

    // Validate all permission IDs exist
    const permissions = await prisma.permission.findMany({
      where: { id: { in: data.permissionIds } },
    });

    if (permissions.length !== data.permissionIds.length) {
      throw AppError.badRequest('One or more permission IDs are invalid');
    }

    // Remove existing permissions and assign new ones in a transaction
    await prisma.$transaction([
      prisma.rolePermission.deleteMany({
        where: { roleId },
      }),
      ...data.permissionIds.map((permissionId) =>
        prisma.rolePermission.create({
          data: { roleId, permissionId },
        }),
      ),
    ]);

    // Return the updated role with permissions
    const updatedRole = await prisma.role.findUnique({
      where: { id: roleId },
      include: {
        rolePermissions: {
          include: {
            permission: {
              select: { id: true, module: true, action: true },
            },
          },
        },
      },
    });

    logger.info({ roleId, permissionCount: data.permissionIds.length }, 'Permissions assigned to role');

    return updatedRole;
  },
};
