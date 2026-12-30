// ADMIN-369: the Lab Admin's catalogue review. Each flag can be dealt with
// where it is shown: placeholder text cleared, a duplicate retired or marked
// as a different test, an odd price or range kept with a recorded reason.
// Nothing here changes a price or a reference range.
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import {
  CLEARABLE_FIELDS,
  FIELD_LABELS,
  findDuplicatePairs,
  findRangeFlags,
  pairKey,
  placeholderFields,
  type CatalogIssue,
  type CatalogRow,
  type PlaceholderField,
} from './lab-catalog-quality';
import { assertCanRetire, brief } from './lab-catalog-retire.service';
import { getPriceReview } from './lab-price-guard';
import { canEditFullCatalog } from './lab.service';

export type AckKind = 'duplicate_distinct' | 'range_review';

const SELECT = {
  id: true,
  testName: true,
  testCode: true,
  description: true,
  instructions: true,
  specimen: true,
  interpretation: true,
  normalRange: true,
  unit: true,
  sampleType: true,
  loincCode: true,
  aliases: true,
  tags: true,
  price: true,
  parameters: true,
  isActive: true,
  replacedByTestId: true,
} as const;

/** Every test, active or not: placeholder text shows on inactive rows too. */
const loadCatalogue = (tenantId: string) => prisma.labTestCatalog.findMany({ where: { tenantId }, select: SELECT });

const asRow = (r: Awaited<ReturnType<typeof loadCatalogue>>[number]): CatalogRow => r;

async function loadAcks(tenantId: string, kind: AckKind) {
  try {
    return await prisma.labCatalogReviewAck.findMany({ where: { tenantId, kind } });
  } catch (err) {
    // The table arrives with the next `prisma db push` (dev start / deploy).
    // Until then the flags still show; they just cannot be acknowledged yet.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2021') {
      logger.warn({ tenantId }, 'lab_catalog_review_acks table missing; run prisma db push');
      return [];
    }
    throw err;
  }
}

type Acks = Awaited<ReturnType<typeof loadAcks>>;

const reasonOf = (reason: string | null | undefined) => {
  const r = reason?.trim() ?? '';
  if (r.length < 5) throw AppError.badRequest('Give a reason of at least 5 characters');
  return r;
};

const ackView = (a: { id: string; reason: string; acknowledgedAt: Date; acknowledgedById: string | null } | undefined) =>
  a ? { id: a.id, reason: a.reason, at: a.acknowledgedAt, byId: a.acknowledgedById } : null;

// ─── Placeholder text ───

type Rows = Awaited<ReturnType<typeof loadCatalogue>>;

export async function getPlaceholderReview(tenantId: string) {
  return placeholderItems(await loadCatalogue(tenantId));
}

function placeholderItems(rows: Rows) {
  return rows.flatMap((r) =>
    placeholderFields(r).map((field) => ({
      testId: r.id,
      testName: r.testName,
      isActive: r.isActive,
      field,
      label: FIELD_LABELS[field],
      value: r[field] as string,
      clearable: CLEARABLE_FIELDS.includes(field),
    })),
  );
}

/**
 * Blanks the placeholder text on the given tests. Only fields that still hold
 * placeholder text are touched, and only if nobody changed them meanwhile.
 * Audited like an edit.
 */
export async function clearPlaceholderText(tenantId: string, userId: string, roles: string[], testIds: string[]) {
  if (!canEditFullCatalog(roles)) throw AppError.forbidden('Only a hospital admin can edit lab tests');
  const rows = await prisma.labTestCatalog.findMany({
    where: { tenantId, id: { in: testIds } },
    select: SELECT,
  });
  if (rows.length === 0) throw AppError.notFound('Lab test not found');
  const cleared: { testId: string; testName: string; fields: PlaceholderField[] }[] = [];
  let changedMeanwhile = 0;
  for (const row of rows) {
    const fields = placeholderFields(row).filter((f) => CLEARABLE_FIELDS.includes(f));
    if (fields.length === 0) continue;
    const before = Object.fromEntries(fields.map((f) => [f, row[f]]));
    const done = await prisma.labTestCatalog.updateMany({
      where: { id: row.id, tenantId, ...before },
      data: Object.fromEntries(fields.map((f) => [f, null])),
    });
    if (done.count !== 1) {
      changedMeanwhile++;
      continue;
    }
    cleared.push({ testId: row.id, testName: row.testName, fields });
    await writeAudit({
      tenantId,
      userId,
      action: 'update',
      entityType: 'lab_test_catalog',
      entityId: row.id,
      description: `Placeholder text cleared: ${row.testName} (${fields.map((f) => FIELD_LABELS[f]).join(', ')})`,
      oldValues: before,
      newValues: Object.fromEntries(fields.map((f) => [f, null])),
    });
  }
  return { cleared, changedMeanwhile };
}

// ─── Duplicates ───

export async function getDuplicatePairs(tenantId: string) {
  const [rows, acks] = await Promise.all([loadCatalogue(tenantId), loadAcks(tenantId, 'duplicate_distinct')]);
  return duplicateItems(rows, acks);
}

function duplicateItems(rows: Rows, ackRows: Acks) {
  const acks = new Map(ackRows.map((a) => [a.subjectKey, a]));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return findDuplicatePairs(rows.map(asRow)).map((p) => ({
    ...p,
    tests: p.testIds.map((id) => brief(byId.get(id)!)),
    distinct: ackView(acks.get(p.key)),
  }));
}

/** Two flagged tests are genuinely different: stop listing them as duplicates. */
export async function markDistinct(
  tenantId: string,
  userId: string,
  roles: string[],
  input: { testIds: string[]; reason: string },
) {
  assertCanRetire(roles);
  const [a, b] = input.testIds;
  if (!a || !b || a === b || input.testIds.length !== 2) throw AppError.badRequest('Choose two different tests');
  const reason = reasonOf(input.reason);
  const tests = await prisma.labTestCatalog.findMany({
    where: { tenantId, id: { in: [a, b] } },
    select: { id: true, testName: true },
  });
  if (tests.length !== 2) throw AppError.notFound('Lab test not found');
  const subjectKey = pairKey(a, b);
  const ack = await prisma.labCatalogReviewAck.upsert({
    where: { tenantId_kind_subjectKey: { tenantId, kind: 'duplicate_distinct', subjectKey } },
    create: { tenantId, kind: 'duplicate_distinct', subjectKey, testIds: subjectKey.split('|'), reason, acknowledgedById: userId },
    update: { reason, acknowledgedById: userId, acknowledgedAt: new Date() },
  });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'lab_test_catalog',
    entityId: a,
    description: `Lab tests marked as different tests, not duplicates: ${tests.map((t) => t.testName).join(' / ')}`,
    reason,
    newValues: { distinctFrom: b },
  });
  return ack;
}

// ─── Prices ───

/**
 * Keep a flagged price as it is, with a reason. Uses the same columns as the
 * confirmation asked for on save, so it lapses as soon as the price changes.
 */
export async function acknowledgePrice(
  tenantId: string,
  userId: string,
  roles: string[],
  input: { testId: string; panelId: string; reason: string },
) {
  assertCanRetire(roles);
  const reason = reasonOf(input.reason);
  const flagged = (await getPriceReview(tenantId)).find((c) => c.testId === input.testId && c.panelId === input.panelId);
  if (!flagged) throw AppError.conflict('This price is no longer flagged. Reload the review.', 'NOT_FLAGGED');
  // Conditional on the price still being the one reviewed.
  const done = await prisma.labTestCatalog.updateMany({
    where: { id: flagged.testId, tenantId, price: flagged.price },
    data: {
      priceOverridePrice: flagged.price,
      priceOverrideReason: reason,
      priceOverrideById: userId,
      priceOverrideAt: new Date(),
    },
  });
  if (done.count !== 1) throw AppError.conflict('This price changed while you were reviewing it. Reload the review.', 'PRICE_CHANGED');
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'lab_test_catalog',
    entityId: flagged.testId,
    description: `Price kept after review: ${flagged.message}`,
    reason,
    newValues: { priceKept: flagged.price, panelId: flagged.panelId, panelPrice: flagged.panelPrice },
  });
  return { testId: flagged.testId, panelId: flagged.panelId, reason };
}

// ─── Reference ranges ───

export async function getRangeReview(tenantId: string) {
  const [rows, acks, pending] = await Promise.all([
    loadCatalogue(tenantId),
    loadAcks(tenantId, 'range_review'),
    // ADMIN-369: a change already waiting for the pathologist is shown, not offered again.
    prisma.labRangeProposal.findMany({ where: { tenantId, status: 'pending' }, select: { testId: true, parameterKey: true } }),
  ]);
  const waiting = new Set((pending ?? []).map((p) => `${p.testId}|${p.parameterKey}`));
  return rangeItems(rows, acks).map((r) => ({ ...r, awaitingApproval: waiting.has(r.key) }));
}

function rangeItems(rows: Rows, ackRows: Acks) {
  const acks = new Map(ackRows.map((a) => [a.subjectKey, a]));
  return findRangeFlags(rows.map(asRow)).map((f) => {
    const ack = acks.get(f.key);
    // Only while the range is still the one that was looked at.
    return { ...f, acknowledged: ackView(ack && ack.fingerprint === f.hash ? ack : undefined) };
  });
}

/** Keep a flagged range as it is, with a reason. Never changes the range. */
export async function acknowledgeRange(
  tenantId: string,
  userId: string,
  roles: string[],
  input: { testId: string; parameterKey: string; reason: string },
) {
  assertCanRetire(roles);
  const reason = reasonOf(input.reason);
  const test = await prisma.labTestCatalog.findFirst({ where: { id: input.testId, tenantId }, select: SELECT });
  if (!test) throw AppError.notFound('Lab test not found');
  const flag = findRangeFlags([test]).find((f) => f.parameterKey === input.parameterKey);
  if (!flag) throw AppError.conflict('This range is no longer flagged. Reload the review.', 'NOT_FLAGGED');
  const ack = await prisma.labCatalogReviewAck.upsert({
    where: { tenantId_kind_subjectKey: { tenantId, kind: 'range_review', subjectKey: flag.key } },
    create: {
      tenantId,
      kind: 'range_review',
      subjectKey: flag.key,
      fingerprint: flag.hash,
      testIds: [test.id],
      reason,
      acknowledgedById: userId,
    },
    update: { fingerprint: flag.hash, reason, acknowledgedById: userId, acknowledgedAt: new Date() },
  });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'lab_test_catalog',
    entityId: test.id,
    description: `Reference range kept after review: ${test.testName}, ${flag.parameterName} (${flag.rangeText}${flag.unit ? ` ${flag.unit}` : ''})`,
    reason,
    newValues: { parameterKey: flag.parameterKey, problems: flag.problems },
  });
  return ack;
}

/** Undo a "different tests" or "range kept" answer; the flag shows again. */
export async function revokeAck(tenantId: string, userId: string, roles: string[], id: string) {
  assertCanRetire(roles);
  const ack = await prisma.labCatalogReviewAck.findFirst({ where: { id, tenantId } });
  if (!ack) throw AppError.notFound('Review answer not found');
  await prisma.labCatalogReviewAck.deleteMany({ where: { id, tenantId } });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'lab_test_catalog',
    entityId: ack.testIds[0] ?? ack.id,
    description: `Catalogue review answer withdrawn (${ack.kind === 'duplicate_distinct' ? 'tests marked as different' : 'range kept'})`,
    oldValues: { kind: ack.kind, subjectKey: ack.subjectKey, reason: ack.reason },
  });
  return { id };
}

// ─── The banner ───

/** Every flag still waiting for an answer, for the "N items need review" banner. */
export async function getCatalogQualityFlags(tenantId: string): Promise<CatalogIssue[]> {
  const [rows, distinctAcks, rangeAcks, prices] = await Promise.all([
    loadCatalogue(tenantId),
    loadAcks(tenantId, 'duplicate_distinct'),
    loadAcks(tenantId, 'range_review'),
    getPriceReview(tenantId),
  ]);
  const placeholders = placeholderItems(rows);
  const duplicates = duplicateItems(rows, distinctAcks);
  const ranges = rangeItems(rows, rangeAcks);
  return [
    ...placeholders.map<CatalogIssue>((p) => ({
      kind: 'placeholder_text',
      testIds: [p.testId],
      testNames: [p.testName],
      field: p.field,
      clearable: p.clearable,
      message: `${p.testName}: ${p.label} reads "${p.value}", which is placeholder text`,
    })),
    ...duplicates
      .filter((d) => !d.distinct)
      .map<CatalogIssue>((d) => ({
        kind: 'possible_duplicate',
        testIds: [...d.testIds],
        testNames: [...d.testNames],
        message: `Possible duplicates: ${d.testNames.join(' / ')} (${d.reasons.join('; ')})`,
      })),
    ...prices
      .filter((p) => !p.confirmed)
      .map<CatalogIssue>((p) => ({
        kind: 'price_above_panel',
        testIds: [p.testId, p.panelId],
        testNames: [p.testName, p.panelName],
        message: p.message,
      })),
    ...ranges
      .filter((r) => !r.acknowledged)
      .map<CatalogIssue>((r) => ({
        kind: 'range_review',
        testIds: [r.testId],
        testNames: [r.testName],
        field: r.parameterKey,
        message: `${r.testName}, ${r.parameterName} (${r.rangeText}${r.unit ? ` ${r.unit}` : ''}): ${r.problems.join('; ')}`,
      })),
  ];
}
