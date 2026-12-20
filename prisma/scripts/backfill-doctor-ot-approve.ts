/**
 * Let doctors schedule OT in hospitals created before doctors had
 * `ot_requests:approve`. New hospitals get it from role-permissions.ts.
 *
 * Adds only this one permission to each hospital's `doctor` role. Idempotent.
 *
 * Run with:  npm run db:seed:doctor-ot-approve
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const permission = await prisma.permission.upsert({
    where: { module_action: { module: 'ot_requests', action: 'approve' } },
    update: {},
    create: { module: 'ot_requests', action: 'approve', description: 'approve access to ot requests' },
  });
  const roles = await prisma.role.findMany({ where: { name: 'doctor' }, select: { id: true } });
  const result = await prisma.rolePermission.createMany({
    data: roles.map((r) => ({ roleId: r.id, permissionId: permission.id })),
    skipDuplicates: true,
  });
  console.log(`doctor roles: ${roles.length}, newly granted: ${result.count}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
