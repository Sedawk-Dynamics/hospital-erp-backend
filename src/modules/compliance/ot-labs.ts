import { prisma } from '../../config/database';

/** Lab tests of the stay without a result yet. */
export async function pendingLabTests(patientId: string, visitId: string) {
  const items = await prisma.labOrderItem.findMany({
    where: {
      status: { in: ['pending', 'in_progress'] },
      labOrder: { patientId, visitId, status: { notIn: ['cancelled', 'completed'] } },
    },
    select: { test: { select: { testName: true } }, labOrder: { select: { status: true } } },
  });
  return (items ?? []).map((i) => ({ name: i.test.testName, sampleTaken: i.labOrder.status !== 'ordered' }));
}
