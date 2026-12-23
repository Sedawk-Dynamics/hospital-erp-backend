import { randomUUID } from 'crypto';
import type { InventoryCategoryValue } from '../../shared/inventory-category';
import { ACTIVE_ADMISSION_STATUS } from '../../shared/admission-status';
import { normalizeAdmissionType } from '../../shared/admission-type';
import { istDayStart, istDayEnd } from '../../shared/date.utils';
import { loadPaidSaleLines, summariseSaleLines } from './pharmacy.sales-figures';
import { formatQty, formatDrugQty, pluralUnit, qtyUnitsOf, snapshotQtyText, unitsFromSnapshot, UNIT_SELECT, type QtyUnits } from './pharmacy.units';
import {
  assertMasterRateLegal, assertResolvedRateLegal, illegalRateReason, purchaseRateWarning,
  retiredRateError, retiredRateMessage, ILLEGAL_RATE_CODE, type RetiredRateItem,
} from '../gst/gst-retired-rate';
import { assertMedicineRateAllowed, medicineRateRuleReason, MEDICINE_RATE_CODE } from '../gst/medicine-rate-rule';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { getPaginationParams } from '../../shared/pagination';
import { findOpenChargeBill } from '../../shared/charge-bill';
import { usersWithRoles } from '../../shared/notify';
import { createBillInSeries } from '../../shared/bill-number';
import { resolvePackSize, inferLooseUnitLabel } from '../drug-master/drug-master.dataset';
import { resolveHsnGst, getHsnGstRows, matchHsnGst } from '../drug-master/drug-master.service';
import { taxResolverFor, billItemTaxFields } from '../gst/gst-resolver.service';
import { normalizeBuyer, type BuyerInput } from '../billing/billing.gst-checks';
import { roundOffPharmacyTotal } from '../../shared/gst';
import { supplyKindForInventoryCategory, itemTaxContext } from '../../shared/gst-determination';
import { issueDocumentForBill } from '../gst/gst-document.service';
import { getGstProfile } from '../hospital-settings/hospital-settings.service';
import { issueCreditNoteBestEffort } from '../gst/credit-note.service';
import { buildGstBlock, treatmentLabelFor, type GstLine } from '../billing/billing.gst-layout';
import {
  classifyFormularyItem,
  classifyFormularyItems,
  classifyDrugMasterItem,
  inheritedScheduleFields,
  affectsClassification,
} from '../drug-master/drug-schedule.service';
import { getInventorySettingsSafe } from '../inventory/inventory.settings.service';
import { notifyInventoryRecipients, hasOpenInventoryAlert } from '../inventory/inventory.notify';
import {
  createItem as createInventoryItem,
  createStockTransaction as createInventoryStockTransaction,
} from '../inventory/inventory.service';
import {
  safePharmacyAudit,
  drugStockAuditValues,
  drugStockAuditLinesAfterCommit,
  drugStockAuditAfterCommit,
} from './pharmacy.audit';
import { checkControlledDispense, checkControlledReturn, QUARANTINE_PREFIX } from './controlled-dispense';
import { resolveControlRequirements } from '../../shared/controlled-drug';
import { getControlledDrugSettings } from '../hospital-settings/hospital-settings.service';
import {
  scoreMatch,
  normalizeDrugName,
  MATCH_SUGGEST_THRESHOLD,
  MATCH_BLOCK_THRESHOLD,
} from './pharmacy.matching';
import { parseGs1, makeInternalBarcode, isInternalBarcode, internalKeyFromScan, buildLabelPayload, gtinVariants, normalizeGtin } from './pharmacy.barcode';
import { Prisma, type DrugMaster as CatalogDrug } from '@prisma/client';
import { makeMedicineRankComparator, mergePrefixFirst } from '../../shared/medicine-search-rank';
import { fuzzyMatchIds } from '../../shared/medicine-fuzzy';
import { lookupNameMapping, saveNameMapping } from './pharmacy.name-mapping';
import { recordDrugStockMovement, buildStockLedger } from './pharmacy.stock-movement';
import {
  assertSupplierInvoice, drugRateWhenReceived, homeStateCode, inputTaxToReverse, purchaseLineTax,
  supplierStateOf, writeOffTypeFor,
} from './purchase-tax';
import type {
  CreateFormularyInput,
  UpdateFormularyInput,
  ImportFormularyInput,
  GetFormularyQuery,
  CreateBatchInput,
  UpdateBatchInput,
  GetBatchesQuery,
  GetExpiringBatchesQuery,
  CreateDispenseInput,
  CreatePharmacySaleInput,
  GetPharmacySalesQuery,
  CancelSaleInput,
  GetDispenseQuery,
  CreateReturnInput,
  CreateVendorReturnBatchInput,
  GetReturnsQuery,
  ProcessReturnInput,
  RecallBatchInput,
  GetRecalledItemsQuery,
  GetGstReportQuery,
  GetStockLedgerQuery,
  CommitInwardInput,
  StockTakeReconcileInput,
} from './pharmacy.validation';
import { fullName } from '../../shared/person-name';
import { DRUG_GST_CLASSIFIER_VERSION, inferCatalogDrugGst } from '../drug-master/drug-gst.classifier';

// ============================================================
// Role guard — master/stock management is pharmacy_admin only
// ============================================================
// pharmacist holds pharmacy:create/update so it can DISPENSE and take patient
// RETURNS, but those same perms must not let it manage the formulary, drug
// categories or stock batches. This service-level guard enforces the 2-role
// split (mirrors lab's assertCanCloneTemplates). admin/super_admin always pass.
// inventory_manager is included because the drug-stock pages (formulary,
// batches, catalog, GST) now live under the Inventory module and that role
// owns inventory management across drugs + consumables.
const PHARMACY_ADMIN_ROLES = new Set(['super_admin', 'admin', 'hospital_manager', 'pharmacy_admin', 'inventory_manager']);

export function assertPharmacyAdmin(roles: string[], action = 'manage pharmacy master data'): void {
  if (!roles.some((r) => PHARMACY_ADMIN_ROLES.has(r))) {
    throw AppError.forbidden(`Only a pharmacy admin can ${action}.`);
  }
}

// A batch counts as expired if explicitly flagged OR its expiry date has
// already passed. The live date check means a freshly-expired batch is blocked
// from dispensing/sale even before the maintenance sweep flips `isExpired`
// (matches flagExpiredBatches' "expiryDate < start-of-today" semantics).
function isBatchExpired(batch: { isExpired: boolean; expiryDate: Date | string }): boolean {
  if (batch.isExpired) return true;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return new Date(batch.expiryDate) < today;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * G2: derive the purchase economics for a batch from its stored fields so the
 * UI/reports show them consistently. Purchase rate is gross (per unit); net is
 * rate after the purchase discount; landing cost folds in GST; margin compares
 * the selling price against the per-unit landing cost. Free units count toward
 * stock but not toward the purchase value (they dilute the landing cost).
 */
export function batchPurchaseEconomics(b: {
  mrp?: unknown;
  purchasePrice?: unknown;
  purchaseDiscountPercent?: unknown;
  gstPercent?: unknown;
  sellingPrice?: unknown;
  quantityReceived?: number;
  freeQuantity?: number | null;
}) {
  const numOrNull = (v: unknown): number | null =>
    v == null || !Number.isFinite(Number(v)) ? null : Number(v);
  const rate = numOrNull(b.purchasePrice);
  const disc = numOrNull(b.purchaseDiscountPercent) ?? 0;
  const gst = numOrNull(b.gstPercent);
  const sell = numOrNull(b.sellingPrice);
  const totalQty = b.quantityReceived ?? 0;
  const paidQty = Math.max(0, totalQty - (b.freeQuantity ?? 0));

  const netRate = rate != null ? r2(rate * (1 - disc / 100)) : null;
  const netPurchaseValue = netRate != null ? r2(netRate * paidQty) : null;
  const taxAmount =
    netPurchaseValue != null && gst != null ? r2(netPurchaseValue * (gst / 100)) : null;
  const landingTotal =
    netPurchaseValue != null ? r2(netPurchaseValue + (taxAmount ?? 0)) : null;
  // Spread landing cost over ALL received units (incl. free) → true unit cost.
  const landingPerUnit = landingTotal != null && totalQty > 0 ? r2(landingTotal / totalQty) : null;
  const marginPerUnit = sell != null && landingPerUnit != null ? r2(sell - landingPerUnit) : null;
  const marginPercent =
    marginPerUnit != null && landingPerUnit ? r2((marginPerUnit / landingPerUnit) * 100) : null;

  return { netRate, netPurchaseValue, taxAmount, landingPerUnit, marginPerUnit, marginPercent };
}

// ============================================================
// Formulary
// ============================================================

/**
 * Find existing formulary rows that look like the same drug as `params` (G1 —
 * fuzzy inward matching). Pre-filters candidates in SQL by the first name token
 * / prefix / generic / manufacturer so we never score the whole formulary, then
 * blends a character + token similarity in JS (see pharmacy.matching). Returns
 * the top suggestions above MATCH_SUGGEST_THRESHOLD with a live stock rollup so
 * the UI can show a side-by-side "existing vs incoming" comparison.
 */
export async function findFormularyMatches(
  tenantId: string,
  params: {
    name: string;
    genericName?: string | null;
    /** Salt composition — scored separately from genericName. */
    composition?: string | null;
    manufacturer?: string | null;
    strength?: string | null;
    dosageForm?: string | null;
    category?: InventoryCategoryValue | null;
    excludeId?: string;
  },
) {
  const name = params.name?.trim();
  if (!name) return { matches: [] as any[] };

  const norm = normalizeDrugName(name);
  const firstToken = norm.split(' ').filter(Boolean)[0] || name.trim().toLowerCase();
  const prefix = firstToken.slice(0, 4);
  const genericFirst = params.genericName
    ? normalizeDrugName(params.genericName).split(' ').filter(Boolean)[0]
    : '';

  const or: any[] = [];
  if (firstToken) or.push({ drugName: { contains: firstToken, mode: 'insensitive' } });
  if (prefix && prefix !== firstToken) or.push({ drugName: { startsWith: prefix, mode: 'insensitive' } });
  if (genericFirst) or.push({ genericName: { contains: genericFirst, mode: 'insensitive' } });
  if (params.manufacturer) or.push({ manufacturer: { contains: params.manufacturer, mode: 'insensitive' } });

  const where: any = { tenantId, isActive: true };
  if (params.category) where.category = params.category;
  if (params.excludeId) where.id = { not: params.excludeId };
  if (or.length) where.OR = or;

  const candidates = await prisma.drugFormulary.findMany({
    where,
    take: 500,
    select: {
      id: true,
      drugName: true,
      category: true,
      genericName: true,
      // Salt composition is a separate column from genericName. It was never
      // selected, so the inward review could not adopt it onto a mapped line
      // and it counted for nothing in the score.
      composition: true,
      manufacturer: true,
      dosageForm: true,
      strength: true,
      unitOfMeasurement: true,
      packSize: true,
      looseUnitLabel: true,
      price: true,
      drugMasterId: true,
      // Identity fields the inward review adopts onto a mapped line (read-only,
      // DB-sourced): GTIN + HSN alongside strength/generic.
      gtin: true,
      hsnCode: true,
      drugBatches: {
        where: { isExpired: false, isRecalled: false, quantityInStock: { gt: 0 } },
        select: { quantityInStock: true },
      },
    },
  });

  const incoming = {
    drugName: name,
    genericName: params.genericName,
    composition: params.composition,
    manufacturer: params.manufacturer,
    strength: params.strength,
    dosageForm: params.dosageForm,
  };
  const matches = candidates
    .map((c) => {
      const { drugBatches, ...rest } = c;
      return {
        ...rest,
        totalStock: drugBatches.reduce((s, b) => s + b.quantityInStock, 0),
        score: scoreMatch(incoming, c as any),
      };
    })
    .filter((c) => c.score >= MATCH_SUGGEST_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  return { matches };
}

// Catalog suggestions are a fallback, so we surface "most similar" a bit more
// generously than formulary near-duplicates (which gate a hard block).
const CATALOG_SUGGEST_THRESHOLD = 45;

/**
 * When the hospital's own formulary has no confident match for an incoming line,
 * fall back to the platform-wide DrugMaster catalog (lakhs of Indian drugs) and
 * surface the MOST SIMILAR entries. Picking one seeds/import the formulary row
 * from the catalog and stocks it — so OCR / inward never dead-ends on "create
 * from blank" when a near-identical drug is one click away in the catalog.
 *
 * Pre-filters in SQL by the first name token (prefix index + denormalised
 * searchTokens) so we never scan the whole 254K-row catalog, then blends the
 * same character + token similarity used for the formulary.
 */
export async function findDrugMasterMatches(
  params: {
    name: string;
    genericName?: string | null;
    composition?: string | null;
    manufacturer?: string | null;
    strength?: string | null;
    dosageForm?: string | null;
  },
  limit = 5,
) {
  const name = params.name?.trim();
  if (!name) return [] as any[];

  const norm = normalizeDrugName(name);
  const firstToken = norm.split(' ').filter(Boolean)[0] || name.trim().toLowerCase();
  const prefix = firstToken.slice(0, 4);
  const genericFirst = params.genericName
    ? normalizeDrugName(params.genericName).split(' ').filter(Boolean)[0]
    : '';

  const or: any[] = [];
  if (prefix) or.push({ name: { startsWith: prefix, mode: 'insensitive' } }); // uses @@index([name])
  if (firstToken) or.push({ searchTokens: { contains: firstToken, mode: 'insensitive' } });
  if (genericFirst) or.push({ genericName: { contains: genericFirst, mode: 'insensitive' } });
  if (!or.length) return [];

  const rows = await prisma.drugMaster.findMany({
    where: { OR: or },
    take: 400,
    select: {
      id: true, name: true, genericName: true, manufacturer: true,
      dosageForm: true, strength: true, packSize: true, hsnCode: true, gtin: true,
      // The catalog's name for the same concept as DrugFormulary.composition.
      saltComposition: true,
    },
  });

  const incoming = {
    drugName: name,
    genericName: params.genericName,
    composition: params.composition,
    manufacturer: params.manufacturer,
    strength: params.strength,
    dosageForm: params.dosageForm,
  };
  return rows
    .map((m) => ({
      // No formulary row yet — drugMasterId + source tell the UI/commit to
      // create-from-catalog rather than map to an existing formulary id.
      id: '',
      drugMasterId: m.id,
      source: 'catalog' as const,
      drugName: m.name,
      genericName: m.genericName,
      // Surfaced under the same key the formulary matches use, so the review
      // UI reads one field whichever source the candidate came from.
      composition: m.saltComposition,
      manufacturer: m.manufacturer,
      dosageForm: m.dosageForm,
      strength: m.strength,
      packSize: m.packSize,
      hsnCode: m.hsnCode,
      gtin: m.gtin,
      price: null as number | null,
      totalStock: 0,
      score: scoreMatch(incoming, {
        drugName: m.name,
        genericName: m.genericName,
        composition: m.saltComposition,
        manufacturer: m.manufacturer,
        strength: m.strength,
        dosageForm: m.dosageForm,
      }),
    }))
    .filter((c) => c.score >= CATALOG_SUGGEST_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// The DosageForm enum only has 8 lowercase values. Inward sources (OCR / CSV /
// distributor text) hand us free-form strings like "Tablet", "INJ", "Suspension"
// — map them to a valid enum (case-insensitive + common synonyms), else 'other',
// so a create never blows up on an unrecognised form. undefined stays undefined.
const DOSAGE_FORM_SYNONYMS: Record<string, string> = {
  tab: 'tablet', tabs: 'tablet', tablets: 'tablet',
  cap: 'capsule', caps: 'capsule', capsules: 'capsule',
  syp: 'syrup', syr: 'syrup', suspension: 'syrup', susp: 'syrup',
  solution: 'syrup', soln: 'syrup', sol: 'syrup', elixir: 'syrup', liquid: 'syrup',
  inj: 'injection', injections: 'injection', vial: 'injection', amp: 'injection', ampoule: 'injection',
  ointment: 'cream', oint: 'cream', gel: 'cream', lotion: 'cream', paste: 'cream',
  drop: 'drops', eyedrops: 'drops', 'eye drops': 'drops',
  rotacap: 'inhaler', respules: 'inhaler', inhalation: 'inhaler', mdi: 'inhaler',
};
const DOSAGE_FORM_VALUES = new Set(['tablet', 'capsule', 'syrup', 'injection', 'cream', 'drops', 'inhaler', 'other']);

export function normalizeDosageForm(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  if (DOSAGE_FORM_VALUES.has(s)) return s;
  if (DOSAGE_FORM_SYNONYMS[s]) return DOSAGE_FORM_SYNONYMS[s];
  return 'other';
}

/**
 * A GTIN identifies exactly one product, so within a hospital's formulary it may
 * belong to at most one drug — otherwise a counter/inward scan is ambiguous.
 * This guards BOTH the consumer GTIN and the outer-case GTIN, and matches across
 * both columns (a code used as a consumer GTIN on one drug must not reappear as
 * anyone's case GTIN) and across 13-/14-digit forms of the same number.
 *
 * Throws a 409 naming the drug that already holds the code so the desk can see
 * exactly what clashes. `excludeId` skips the row being edited.
 */
/**
 * Non-throwing variant: returns the normalised GTIN if no other drug in the
 * tenant holds it (or any of its variants), else null. Used where a colliding
 * code should be dropped rather than error (e.g. carrying a catalog GTIN over
 * on import).
 */
async function gtinFreeForTenant(
  tenantId: string,
  gtin: string | null | undefined,
): Promise<string | null> {
  const value = normalizeGtin(gtin);
  if (!value) return null;
  const variants = gtinVariants(value);
  const owner = await prisma.drugFormulary.findFirst({
    where: {
      tenantId,
      OR: [{ gtin: { in: variants } }, { casePackGtin: { in: variants } }],
    },
    select: { id: true },
  });
  return owner ? null : value;
}

async function assertFormularyGtinUnique(
  tenantId: string,
  gtin: string | null | undefined,
  casePackGtin: string | null | undefined,
  excludeId?: string,
) {
  for (const [label, value] of [
    ['GTIN', normalizeGtin(gtin)],
    ['case-pack GTIN', normalizeGtin(casePackGtin)],
  ] as const) {
    if (!value) continue;
    const variants = gtinVariants(value);
    if (!variants.length) continue;
    const clash = await prisma.drugFormulary.findFirst({
      where: {
        tenantId,
        id: excludeId ? { not: excludeId } : undefined,
        OR: [{ gtin: { in: variants } }, { casePackGtin: { in: variants } }],
      },
      select: { drugName: true, strength: true },
    });
    if (clash) {
      const who = `${clash.drugName}${clash.strength ? ' ' + clash.strength : ''}`;
      throw AppError.conflict(
        `${label} ${value} is already assigned to "${who}". Each stock item must have a unique GTIN.`,
      );
    }
  }
}

export async function createFormularyItem(
  tenantId: string,
  roles: string[],
  data: CreateFormularyInput & { force?: boolean },
) {
  assertPharmacyAdmin(roles, 'add formulary drugs');
  // #262: a new item cannot start life on a rate the law no longer recognises.
  if (!data.gstTreatment || data.gstTreatment === 'taxable') {
    await assertMasterRateLegal(data.taxPercent, `"${data.drugName}"`);
  }
  // #262 rule A3: a 3004 medicine is 5%, or 0% only when named in Annexure I.
  assertMedicineRateAllowed({
    hsnCode: (data as any).hsnCode,
    taxPercent: data.taxPercent,
    gstTreatment: data.gstTreatment,
    drugName: data.drugName,
    genericName: data.genericName,
    composition: (data as any).composition,
  });
  await assertFormularyGtinUnique(tenantId, (data as any).gtin, (data as any).casePackGtin);
  // G1 duplicate guard: unless the user explicitly forced creation, refuse to
  // silently add a new row when a high-confidence near-duplicate already exists
  // (e.g. "Telmac 40 Tab" when "Telmac 40" is on file). The caller gets the
  // suggestions back and re-submits with force=true to create anyway, or maps
  // the inward stock onto the existing drug instead.
  if (!data.force) {
    const { matches } = await findFormularyMatches(tenantId, {
      name: data.drugName,
      genericName: data.genericName,
      manufacturer: data.manufacturer,
      strength: data.strength,
      dosageForm: data.dosageForm,
      category: ((data as any).category ?? 'drug') as InventoryCategoryValue,
    });
    if (matches.length && matches[0].score >= MATCH_BLOCK_THRESHOLD) {
      return { status: 'duplicate_suspected' as const, matches };
    }
  }

  const formularyItem = await prisma.drugFormulary.create({
    data: {
      tenantId,
      drugName: data.drugName,
      genericName: data.genericName,
      manufacturer: data.manufacturer,
      // What KIND of stock this is (medicine / consumable / surgical / …). All
      // types live here so they share one flow; defaults to medicine.
      category: ((data as any).category ?? 'drug') as any,
      productCategory: (data as any).productCategory?.trim() || undefined,
      // Coerce free-form inward/OCR forms ("Tablet", "INJ", …) to the enum.
      dosageForm: normalizeDosageForm(data.dosageForm) as any,
      strength: data.strength,
      unitOfMeasurement: data.unitOfMeasurement,
      price: data.price,
      packSize: data.packSize,
      looseUnitLabel: data.looseUnitLabel,
      taxPercent: data.gstTreatment && data.gstTreatment !== 'taxable' ? 0 : data.taxPercent,
      gstTreatment: data.gstTreatment ?? null,
      gstTreatmentSource: data.gstTreatment != null ? 'manual' : null,
      // G-2: the typed rate is kept as typed; the reason says why it differs from HSN.
      gstRateReason: (data as any).gstRateReason?.trim() || null,
      minStock: (data as any).minStock,
      // Product Resolution Engine identity (carried from the catalog or typed).
      // Normalised to digits-or-null so a blank never stores "" (which would
      // collide under the unique index).
      gtin: normalizeGtin((data as any).gtin),
      casePackGtin: normalizeGtin((data as any).casePackGtin),
      unitsPerCase: (data as any).unitsPerCase ?? undefined,
      hsnCode: (data as any).hsnCode ?? undefined,
      manufacturerCode: (data as any).manufacturerCode ?? undefined,
      // Link to the platform catalog drug when the row was seeded from it.
      drugMasterId: (data as any).drugMasterId ?? undefined,
      indications: data.indications,
      contraindications: data.contraindications,
      isLifeSaving: (data as any).isLifeSaving ?? false,
      isNarcotic: (data as any).isNarcotic ?? false,
      isReimbursable: (data as any).isReimbursable ?? true,
      isActive: data.isActive ?? true,
    },
  });

  logger.info({ tenantId, formularyId: formularyItem.id }, 'Formulary item created');
  void safePharmacyAudit({
    tenantId,
    action: 'create',
    entityType: 'drug_formulary',
    entityId: formularyItem.id,
    description: `Master drug mapped/created: ${formularyItem.drugName}${formularyItem.strength ? ' ' + formularyItem.strength : ''}`,
    newValues: {
      drugName: formularyItem.drugName,
      genericName: formularyItem.genericName,
      manufacturer: formularyItem.manufacturer,
      strength: formularyItem.strength,
      gtin: formularyItem.gtin,
      hsnCode: formularyItem.hsnCode,
      taxPercent: formularyItem.taxPercent,
      gstRateReason: (formularyItem as any).gstRateReason ?? null,
      price: formularyItem.price,
    },
  });

  // Composition is a raw-SQL column (migration-free) — write it after the typed
  // create and merge it onto the returned object.
  const composition = (data as any).composition?.trim() || null;
  if (composition !== null) {
    await prisma.$executeRaw`UPDATE drug_formulary SET composition = ${composition} WHERE id = ${formularyItem.id}`;
  }

  // Resolve the drug's schedule (H/H1/X/G/H2) from its composition. Advisory
  // labelling only — nothing reads it to gate a sale yet — and it can never fail
  // the create: classifyFormularyItem swallows and logs its own errors.
  // Retail products share batches and POS with medicines, but must never enter
  // the salts/schedule/controlled-drug pipeline.
  const schedulePatch = formularyItem.category === 'drug'
    ? await classifyFormularyItem(formularyItem.id)
    : null;

  let gstPatch: Record<string, unknown> | null = null;
  if (formularyItem.category === 'drug') {
    const inferred = inferCatalogDrugGst({
      type: 'drug', name: formularyItem.drugName,
      genericName: formularyItem.genericName, saltComposition: composition,
    });
    if (inferred) {
      gstPatch = {
        ...(!formularyItem.hsnCode ? { hsnCode: inferred.hsnCode } : {}),
        ...(formularyItem.taxPercent == null ? { taxPercent: inferred.gstRate } : {}),
        ...(!formularyItem.gstTreatment && inferred.gstTreatment
          ? { gstTreatment: inferred.gstTreatment, gstTreatmentSource: 'notification' }
          : {}),
        gstClassifierVersion: DRUG_GST_CLASSIFIER_VERSION,
      };
      await prisma.drugFormulary.update({ where: { id: formularyItem.id }, data: gstPatch });
    }
  }

  // Gap 279: a drug's first rate is a rate change too (service tariffs already
  // log their create). Covers the drug form, the unified item dialog and drugs
  // born at inward, which all come through here.
  const createdGst = { ...formularyItem, ...(gstPatch ?? {}) } as any;
  void import('../gst/gst-rate-log').then((m) => m.recordItemRateChange({
    tenantId, itemType: 'drug', itemId: formularyItem.id, itemName: formularyItem.drugName, before: null,
    after: { rate: createdGst.taxPercent == null ? null : Number(createdGst.taxPercent), code: createdGst.hsnCode ?? null, treatment: createdGst.gstTreatment ?? null },
    reason: m.pickRateChangeReason(data, 'Formulary drug created'),
  })).catch(() => undefined);

  return {
    status: 'created' as const,
    item: { ...formularyItem, composition, ...(schedulePatch ?? {}), ...(gstPatch ?? {}) },
  };
}

/**
 * Merge a duplicate formulary row (`sourceId`) into the canonical one
 * (`targetId`): repoint all batches, prescription items and returns onto the
 * target, then delete the now-empty source. This is the cure for stock that has
 * already split across two near-duplicate entries ("Telmac 40" + "Telmac 40
 * Tab" each showing 100 → one entry showing 200). DrugBatch has no DB-level
 * (drugId, batchNumber) unique, so repointing never collides.
 */
export async function mergeFormularyItems(
  tenantId: string,
  userId: string,
  roles: string[],
  targetId: string,
  sourceId: string,
) {
  assertPharmacyAdmin(roles, 'merge formulary drugs');
  if (targetId === sourceId) {
    throw AppError.badRequest('Cannot merge a drug into itself');
  }

  const [target, source] = await Promise.all([
    prisma.drugFormulary.findFirst({ where: { id: targetId, tenantId } }),
    prisma.drugFormulary.findFirst({ where: { id: sourceId, tenantId } }),
  ]);
  if (!target) throw AppError.notFound('Target formulary item not found');
  if (!source) throw AppError.notFound('Source formulary item not found');

  const result = await prisma.$transaction(async (tx) => {
    const batches = await tx.drugBatch.updateMany({
      where: { drugId: sourceId, tenantId },
      data: { drugId: targetId },
    });
    const rxItems = await tx.prescriptionItem.updateMany({
      where: { drugId: sourceId },
      data: { drugId: targetId },
    });
    const returns = await tx.drugReturn.updateMany({
      where: { drugId: sourceId, tenantId },
      data: { drugId: targetId },
    });
    await tx.drugFormulary.delete({ where: { id: sourceId } });
    return {
      batchesMoved: batches.count,
      prescriptionItemsMoved: rxItems.count,
      returnsMoved: returns.count,
    };
  });

  await safePharmacyAudit({
    tenantId,
    userId,
    action: 'merge',
    entityType: 'drug_formulary',
    entityId: targetId,
    description: `Merged duplicate drug "${source.drugName}" into "${target.drugName}"`,
    oldValues: { sourceId, sourceName: source.drugName },
    newValues: { targetId, targetName: target.drugName, ...result },
  });

  logger.info({ tenantId, targetId, sourceId, ...result }, 'Formulary items merged');
  return { target, ...result };
}

// ============================================================
// G1 — Bulk stock inward (CSV / OCR / manual multi-row)
// ============================================================
// The single-drug add path (createFormularyItem) already blocks a near-duplicate
// when one drug is typed at a time. But the field pain is at BULK inward: a
// distributor invoice — keyed in by hand, photographed for OCR, or imported as a
// CSV — carries 20-40 lines whose names drift from the formulary ("Telmac 40 Tab"
// vs the on-file "Telmac 40"), and every mismatch silently creates a new row that
// splits the stock. These two functions drive a review-then-commit flow:
//   1. matchInwardLines scores every incoming line against the formulary and
//      recommends map-vs-create (so the UI can show a side-by-side comparison).
//   2. commitInward applies the user's per-line decision — reuse an existing drug
//      (no split) or create a new one — and posts the received stock as batches.
// Both reuse the same matching engine and batch path as the single-add flow, so
// behaviour is identical; only the fan-out is new.

export interface InwardLineInput {
  drugName: string;
  genericName?: string | null;
  /** Salt composition — distinct from genericName; scored on its own. */
  composition?: string | null;
  manufacturer?: string | null;
  strength?: string | null;
  dosageForm?: string | null;
  // Product Resolution Engine inputs: the GTIN scanned/parsed off the invoice and
  // the supplier the goods came from (drives the learned distributor mapping).
  gtin?: string | null;
  supplierId?: string | null;
  // A line can be a medicine (default) or any other stock item; items are matched
  // against inventory_items rather than the formulary.
  kind?: 'drug' | 'item' | null;
  category?: string | null;
}

export type InwardRecommendation = 'map' | 'review' | 'create';

/** How an inward line was resolved to a formulary drug, highest-confidence first. */
export type ResolveVia = 'gtin' | 'mapping' | 'similarity' | 'none';

/**
 * Product Resolution Engine (design-doc Section 2). Resolve a single incoming
 * inward line to a formulary drug using the documented confidence hierarchy:
 *   1. GTIN match (consumer GTIN-13 or outer-case GTIN-14) — highest confidence.
 *   2. Multi-factor similarity — the existing fuzzy engine (name/strength/form/…).
 *   3. None — nothing close; a new drug is expected (goes to the review queue).
 * A GTIN-14 case hit also returns caseMultiplier = unitsPerCase so a scanned outer
 * box can be translated into N consumer units upstream.
 */
export async function resolveInwardLine(
  tenantId: string,
  line: InwardLineInput,
) {
  // Tier 1 — GTIN (consumer unit or outer case), matched in either 13/14-digit form.
  const gtin = line.gtin?.trim();
  if (gtin) {
    const variants = gtinVariants(gtin);
    const byGtin = await prisma.drugFormulary.findFirst({
      where: { tenantId, isActive: true, OR: [{ gtin: { in: variants } }, { casePackGtin: { in: variants } }] },
      select: {
        id: true, drugName: true, category: true, genericName: true, composition: true,
        manufacturer: true, dosageForm: true, strength: true, unitOfMeasurement: true,
        packSize: true, looseUnitLabel: true, price: true,
        gtin: true, casePackGtin: true, unitsPerCase: true,
      },
    });
    if (byGtin) {
      const isCase = byGtin.casePackGtin != null && variants.includes(byGtin.casePackGtin)
        && !(byGtin.gtin != null && variants.includes(byGtin.gtin));
      return {
        resolvedVia: 'gtin' as ResolveVia,
        recommendation: 'map' as InwardRecommendation,
        confidence: 100,
        suggestedFormularyId: byGtin.id,
        caseMultiplier: isCase ? Math.max(1, byGtin.unitsPerCase ?? 1) : 1,
        matches: [{ ...byGtin, totalStock: 0, score: 100 }],
      };
    }
  }

  // Tier 1.5 — learned name mapping. Looked up now, but applied as the DEFAULT
  // target only after the similarity/catalog matches are gathered below, so a
  // "Remembered" line still shows the other suggestions to pick from.
  const mappedId = await lookupNameMapping(tenantId, line.drugName);

  // Tier 2 — multi-factor similarity against THIS hospital's formulary.
  const { matches: formularyMatches } = await findFormularyMatches(tenantId, {
    name: line.drugName,
    genericName: line.genericName,
    composition: line.composition,
    manufacturer: line.manufacturer,
    strength: line.strength,
    dosageForm: line.dosageForm,
    category: (line.category as InventoryCategoryValue | null | undefined) ?? undefined,
  });
  const top = formularyMatches[0];
  let recommendation: InwardRecommendation;
  if (top && top.score >= MATCH_BLOCK_THRESHOLD) recommendation = 'map';
  else if (top && top.score >= MATCH_SUGGEST_THRESHOLD) recommendation = 'review';
  else recommendation = 'create';

  // Tag formulary matches so the UI can tell them apart from catalog suggestions.
  let matches: any[] = formularyMatches.map((m) => ({ ...m, source: 'formulary' as const }));

  // Tier 3 — catalog fallback. When the formulary has no confident map (nothing,
  // or only a weak suggestion), search the platform DrugMaster catalog for the
  // most similar drugs so the user can pick one (→ import + stock) instead of
  // typing a brand-new drug from scratch. Skip catalog drugs already represented
  // by a formulary match.
  if (!top || top.score < MATCH_BLOCK_THRESHOLD) {
    const catalog = await findDrugMasterMatches({
      name: line.drugName,
      genericName: line.genericName,
      composition: line.composition,
      manufacturer: line.manufacturer,
      strength: line.strength,
      dosageForm: line.dosageForm,
    });
    const haveMaster = new Set(matches.map((m) => m.drugMasterId).filter(Boolean));
    matches = [...matches, ...catalog.filter((c) => !haveMaster.has(c.drugMasterId))];
  }

  // Apply the learned mapping (if any) as the default map target, floating the
  // remembered drug to the top of the matches while KEEPING the other
  // suggestions visible so the pharmacist can still choose a different one.
  if (mappedId) {
    const mapped = await prisma.drugFormulary.findFirst({
      where: { id: mappedId, tenantId, isActive: true },
      select: {
        id: true, drugName: true, category: true, genericName: true, composition: true,
        manufacturer: true, dosageForm: true, strength: true, unitOfMeasurement: true,
        packSize: true, looseUnitLabel: true, price: true,
        gtin: true, casePackGtin: true, unitsPerCase: true,
      },
    });
    if (mapped) {
      const others = matches.filter((m) => m.id !== mapped.id);
      // Real available stock for the remembered drug (Σ non-expired, non-recalled
      // batch quantities) — reuse the similarity row's figure if we already have
      // it, else aggregate. Otherwise the chip always read "stock 0".
      const existing = matches.find((m) => m.id === mapped.id) as { totalStock?: number } | undefined;
      let mappedStock = existing?.totalStock;
      if (mappedStock == null) {
        const agg = await prisma.drugBatch.aggregate({
          where: { tenantId, drugId: mapped.id, isExpired: false, isRecalled: false },
          _sum: { quantityInStock: true },
        });
        mappedStock = agg._sum.quantityInStock ?? 0;
      }
      matches = [
        { ...mapped, totalStock: mappedStock, score: 100, source: 'formulary' as const, remembered: true },
        ...others,
      ];
      return {
        resolvedVia: 'mapping' as ResolveVia,
        recommendation: 'map' as InwardRecommendation,
        confidence: 100,
        suggestedFormularyId: mapped.id,
        caseMultiplier: 1,
        matches,
      };
    }
  }

  return {
    resolvedVia: (top ? 'similarity' : 'none') as ResolveVia,
    recommendation,
    confidence: top?.score ?? 0,
    suggestedFormularyId: recommendation === 'create' ? null : top?.id ?? null,
    caseMultiplier: 1,
    matches,
  };
}

/**
 * Backfill GTIN / HSN / manufacturer-code onto a formulary drug only where the
 * field is currently empty (the invoice is the source of truth for identity the
 * drug doesn't yet have, but never overwrites a curated value). Best-effort.
 */
async function backfillFormularyIdentity(
  tenantId: string,
  formularyId: string,
  ids: { gtin?: string | null; hsnCode?: string | null; manufacturerCode?: string | null },
) {
  try {
    const f = await prisma.drugFormulary.findFirst({
      where: { id: formularyId, tenantId },
      select: { gtin: true, hsnCode: true, manufacturerCode: true, drugName: true, taxPercent: true, gstTreatment: true },
    });
    if (!f) return;
    const data: any = {};
    const incomingGtin = normalizeGtin(ids.gtin);
    if (incomingGtin && !f.gtin) {
      // Never backfill a code that already belongs to a different drug — that
      // would make a scan ambiguous. Silently skip (best-effort path); the
      // operator can map it deliberately via the formulary edit, which reports
      // the clash.
      const variants = gtinVariants(incomingGtin);
      const owner = await prisma.drugFormulary.findFirst({
        where: {
          tenantId,
          id: { not: formularyId },
          OR: [{ gtin: { in: variants } }, { casePackGtin: { in: variants } }],
        },
        select: { id: true },
      });
      if (!owner) data.gtin = incomingGtin;
      else logger.warn({ tenantId, formularyId, gtin: incomingGtin }, 'GTIN backfill skipped — already assigned to another drug');
    }
    if (ids.hsnCode?.trim() && !f.hsnCode) data.hsnCode = ids.hsnCode.trim();
    if (ids.manufacturerCode?.trim() && !f.manufacturerCode) data.manufacturerCode = ids.manufacturerCode.trim();
    if (Object.keys(data).length) {
      await prisma.drugFormulary.update({ where: { id: formularyId }, data });
      // Gap item 279: an HSN filled in from the receipt is a code change.
      if (data.hsnCode) {
        const { recordItemRateChange } = await import('../gst/gst-rate-log');
        const state = (code: string | null) => ({
          rate: f.taxPercent == null ? null : Number(f.taxPercent), code, treatment: f.gstTreatment ?? null,
        });
        await recordItemRateChange({
          tenantId, itemType: 'drug', itemId: formularyId, itemName: f.drugName,
          before: state(null), after: state(data.hsnCode), reason: 'HSN filled in from a stock receipt',
        });
      }
    }
  } catch (err) {
    logger.warn({ tenantId, formularyId, err: err instanceof Error ? err.message : err }, 'backfillFormularyIdentity skipped');
  }
}

/**
 * Score each incoming inward line against the existing formulary and recommend an
 * action. 'map' — confidence high enough (≥ BLOCK) that it is almost certainly the
 * same SKU, so default to linking the stock onto the existing drug; 'review' — a
 * plausible match exists (≥ SUGGEST) but a human should confirm the side-by-side;
 * 'create' — nothing looks close, so a new formulary row is expected. The full
 * candidate list (with live stock + score) rides along so the UI can render the
 * "existing vs incoming" comparison without a second round-trip per line.
 */
// Match a non-drug inward line against existing inventory items by name, returned
// in the SAME shape as the formulary matcher so the review UI is uniform.
async function matchInventoryItemLine(tenantId: string, name: string) {
  const q = name.trim();
  const items = q
    ? await prisma.inventoryItem.findMany({
        where: { tenantId, isActive: true, itemName: { contains: q, mode: 'insensitive' } },
        take: 6,
        select: { id: true, itemName: true, category: true, unitOfMeasurement: true, currentStock: true },
      })
    : [];
  const lower = q.toLowerCase();
  const matches = items
    .map((it) => {
      const n = it.itemName.toLowerCase();
      const score = n === lower ? 100 : n.startsWith(lower) ? 90 : 75;
      return {
        id: it.id,
        drugName: it.itemName,
        genericName: null as string | null,
        manufacturer: null as string | null,
        strength: null as string | null,
        totalStock: it.currentStock,
        score,
      };
    })
    .sort((a, b) => b.score - a.score);
  const top = matches[0];
  const recommendation: InwardRecommendation =
    top && top.score >= MATCH_BLOCK_THRESHOLD
      ? 'map'
      : top && top.score >= MATCH_SUGGEST_THRESHOLD
        ? 'review'
        : 'create';
  return {
    matches,
    recommendation,
    confidence: top?.score ?? 0,
    suggestedId: recommendation === 'create' ? null : top?.id ?? null,
  };
}

export async function matchInwardLines(
  tenantId: string,
  lines: InwardLineInput[],
  headerSupplierId?: string | null,
) {
  const results = await Promise.all(
    lines.map(async (line, index) => {
      // EVERY type (medicine, consumable, surgical, equipment, other) resolves
      // against the formulary — they all share one flow now, distinguished by
      // `category` rather than by living in a separate table.
      // Header supplier falls through to every line (for the distributor mapping
      // lookup) unless the line overrides it.
      const resolved = await resolveInwardLine(tenantId, {
        ...line,
        supplierId: line.supplierId ?? headerSupplierId ?? null,
      });
      return {
        index,
        incoming: line,
        matches: resolved.matches,
        recommendation: resolved.recommendation,
        // How the line resolved (gtin / similarity / none) + the confidence, so
        // the UI can label "GTIN match", "96% — confirm" or "New — review", and a
        // GTIN-14 case multiplier.
        resolvedVia: resolved.resolvedVia,
        confidence: resolved.confidence,
        caseMultiplier: resolved.caseMultiplier,
        // Pre-select the resolved match as the map target unless a brand-new row
        // is expected. The UI can still override (pick a different drug / create).
        suggestedFormularyId: resolved.suggestedFormularyId,
      };
    }),
  );
  return { lines: results };
}

/** How an inward scan was resolved, highest-confidence first. */
export type InwardScanVia = 'formulary_gtin' | 'drugmaster_gtin' | 'gs1' | 'none';

/**
 * Resolve a scan taken at STOCK ENTRY (goods inward) — distinct from the POS
 * resolveScan because here the batch does not exist yet and the drug may not be
 * in the formulary at all. We:
 *   1. parse the GS1 DataMatrix for GTIN + batch + expiry + mfg date;
 *   2. resolve the GTIN against the tenant formulary (→ suggest 'map' onto it);
 *   3. else against the platform DrugMaster catalog (→ pre-fill a 'create');
 *   4. and always hand back the batch/expiry parsed off the pack so the inward
 *      line is filled in with one scan.
 * A GTIN-14 outer-case hit also returns caseMultiplier = unitsPerCase so the
 * scanned case can be expanded to consumer units upstream.
 */
export async function resolveInwardScan(tenantId: string, code: string) {
  const raw = (code ?? '').trim();
  if (!raw) throw AppError.badRequest('No barcode provided');

  const gs1 = parseGs1(raw);
  let gtin = gs1?.gtin;
  // A bare 8–14 digit string with no GS1 AIs is a plain GTIN/EAN.
  if (!gtin && !gs1 && /^\d{8,14}$/.test(raw)) gtin = raw;

  const parsed = {
    gtin: gtin ?? null,
    batchNumber: gs1?.batchNumber ?? null,
    expiryDate: gs1?.expiryDate ?? null,
    manufacturingDate: gs1?.manufactureDate ?? null,
    serial: gs1?.serial ?? null,
  };

  let via: InwardScanVia = gs1 ? 'gs1' : 'none';
  let caseMultiplier = 1;
  let suggestedFormularyId: string | null = null;

  // The DraftLine seed the UI merges into the inward grid.
  const line: Record<string, unknown> = {
    drugName: '',
    genericName: null,
    manufacturer: null,
    strength: null,
    dosageForm: null,
    gtin: gtin ?? null,
    hsnCode: null,
    packSize: null,
    batchNumber: parsed.batchNumber,
    expiryDate: parsed.expiryDate,
    manufacturingDate: parsed.manufacturingDate,
  };

  if (gtin) {
    // Match the GTIN in either its 13- or 14-digit form (a GS1 code is 14-digit,
    // a typed/EAN one usually 13 — the same product).
    const variants = gtinVariants(gtin);
    // Tier 1 — already in this hospital's formulary.
    const f = await prisma.drugFormulary.findFirst({
      where: { tenantId, OR: [{ gtin: { in: variants } }, { casePackGtin: { in: variants } }] },
      select: {
        id: true, drugName: true, category: true, genericName: true, manufacturer: true,
        strength: true, dosageForm: true, packSize: true, hsnCode: true,
        gtin: true, casePackGtin: true, unitsPerCase: true,
      },
    });
    if (f) {
      via = 'formulary_gtin';
      suggestedFormularyId = f.id;
      const isCase = f.casePackGtin != null && variants.includes(f.casePackGtin);
      const isConsumer = f.gtin != null && variants.includes(f.gtin);
      caseMultiplier = isCase && !isConsumer ? Math.max(1, f.unitsPerCase ?? 1) : 1;
      Object.assign(line, {
        drugName: f.drugName,
        genericName: f.genericName,
        manufacturer: f.manufacturer,
        strength: f.strength,
        dosageForm: f.dosageForm,
        packSize: f.packSize,
        hsnCode: f.hsnCode,
      });
    } else {
      // Tier 2 — known in the platform catalog; pre-fill so the user can create
      // (or import) the formulary row with correct identity in one step.
      const m = await prisma.drugMaster.findFirst({
        where: { OR: [{ gtin: { in: variants } }, { casePackGtin: { in: variants } }] },
        select: {
          name: true, genericName: true, manufacturer: true, strength: true,
          dosageForm: true, packSize: true, hsnCode: true,
          gtin: true, casePackGtin: true, unitsPerCase: true,
        },
      });
      if (m) {
        via = 'drugmaster_gtin';
        const isCase = m.casePackGtin != null && variants.includes(m.casePackGtin);
        const isConsumer = m.gtin != null && variants.includes(m.gtin);
        caseMultiplier = isCase && !isConsumer ? Math.max(1, m.unitsPerCase ?? 1) : 1;
        Object.assign(line, {
          drugName: m.name,
          genericName: m.genericName,
          manufacturer: m.manufacturer,
          strength: m.strength,
          dosageForm: m.dosageForm,
          packSize: m.packSize,
          hsnCode: m.hsnCode,
        });
      }
    }
  }

  return { resolvedVia: via, gtin: gtin ?? null, caseMultiplier, parsed, suggestedFormularyId, line };
}

/**
 * Remember a barcode → drug mapping. Used by the stock-entry fallback: when a
 * scanned 1D/2D barcode resolves to nothing, the admin picks the medicine and we
 * persist the GTIN so future scans auto-resolve. The consumer GTIN is backfilled
 * onto the formulary drug when empty (so the POS scan also benefits).
 */
export async function attachBarcodeToDrug(
  tenantId: string,
  userId: string,
  data: { gtin: string; drugId: string },
) {
  const gtin = (data.gtin ?? '').trim();
  if (!gtin) throw AppError.badRequest('No barcode provided');
  const drug = await prisma.drugFormulary.findFirst({
    where: { id: data.drugId, tenantId },
    select: { id: true, drugName: true },
  });
  if (!drug) throw AppError.notFound('Drug not found in formulary');

  await backfillFormularyIdentity(tenantId, drug.id, { gtin });
  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'drug_formulary',
    entityId: drug.id,
    description: `Barcode ${gtin} mapped to ${drug.drugName}`,
    newValues: { gtin },
  });
  return { ok: true, gtin, drugId: drug.id };
}

/**
 * Apply a reviewed bulk inward. Each line is processed independently so a single
 * bad row (e.g. a clashing batch number) does not void a 40-line invoice — the
 * row is recorded as an error and the rest still post. For a 'map' line the stock
 * is added against the chosen existing drug (the cure for split stock); for a
 * 'create' line a new formulary row is minted (force=true — the user already saw
 * and dismissed the duplicate suggestions) before its batch is received. Header
 * supplier/invoice values fall through to every line unless the line overrides.
 */
async function normaliseInwardPricing(
  tenantId: string,
  lines: CommitInwardInput['lines'],
): Promise<CommitInwardInput['lines']> {
  // A mapped/catalog line may rely on the pack size already held in master data
  // instead of repeating it on every supplier invoice. Resolve only those rows;
  // manually supplied pack sizes remain authoritative.
  const needsResolvedPack = lines.filter(
    (line) => line.priceBasis === 'package' && !(line.packSize && line.packSize > 0),
  );
  const targetIds = Array.from(
    new Set(
      needsResolvedPack
        .map((line) => line.targetFormularyId ?? line.targetInventoryItemId)
        .filter((id): id is string => !!id),
    ),
  );
  const masterIds = Array.from(
    new Set(needsResolvedPack.map((line) => line.drugMasterId).filter((id): id is string => !!id)),
  );

  const [formularyRows, masterRows] = await Promise.all([
    targetIds.length
      ? prisma.drugFormulary.findMany({
          where: { tenantId, id: { in: targetIds } },
          select: { id: true, packSize: true },
        })
      : Promise.resolve([]),
    masterIds.length
      ? prisma.drugMaster.findMany({
          where: { id: { in: masterIds } },
          select: { id: true, packSize: true },
        })
      : Promise.resolve([]),
  ]);
  const formularyPack = new Map(formularyRows.map((row) => [row.id, row.packSize]));
  const masterPack = new Map(masterRows.map((row) => [row.id, row.packSize]));

  return lines.map((line) => {
    if (line.priceBasis !== 'package') return line;
    const targetId = line.targetFormularyId ?? line.targetInventoryItemId;
    const resolvedPackSize =
      line.packSize ??
      (targetId ? formularyPack.get(targetId) : null) ??
      (line.drugMasterId ? masterPack.get(line.drugMasterId) : null) ??
      1;
    const price = (value: number | undefined) =>
      value == null ? undefined : perBaseUnitPrice(value, resolvedPackSize);
    return {
      ...line,
      // Carry a master-resolved size forward when a new catalog product is made.
      packSize: line.packSize ?? resolvedPackSize,
      mrp: price(line.mrp),
      purchasePrice: price(line.purchasePrice),
      sellingPrice: price(line.sellingPrice),
      priceBasis: 'smallest_unit' as const,
    };
  });
}

export async function commitInward(
  tenantId: string,
  userId: string,
  roles: string[],
  data: CommitInwardInput,
) {
  assertPharmacyAdmin(roles, 'receive stock inward');

  // Convert once at the API boundary. Everything below this point — invoice
  // economics, formulary defaults, stored batches, reports and POS billing — is
  // consistently per smallest sellable unit.
  const inwardLines = await normaliseInwardPricing(tenantId, data.lines);

  // G2 purchase-side TOTAL-BILL discount. The distributor may discount the whole
  // invoice on top of per-line discounts. We resolve it to ONE effective percent
  // (a flat ₹ amount is converted against the post-line-discount net) and fold it
  // into each line's purchaseDiscountPercent — so net purchase value, landing
  // cost, GST and the purchase reports all reflect both discounts, while MRP and
  // the gross purchase rate stay exactly as printed on the invoice. Apportioning
  // a flat discount by net value yields the SAME percent for every line, so a
  // single uniform bill percent is mathematically exact, not an approximation.
  const paidUnits = (l: CommitInwardInput['lines'][number]) =>
    Math.max(0, (l.quantityReceived ?? 0) - (l.freeQuantity ?? 0));
  const lineNetValue = (l: CommitInwardInput['lines'][number]) =>
    (l.purchasePrice ?? 0) * (1 - (l.purchaseDiscountPercent ?? 0) / 100) * paidUnits(l);
  const grossValue = r2(
    inwardLines.reduce((s, l) => s + (l.purchasePrice ?? 0) * paidUnits(l), 0),
  );
  const invoiceNet = r2(inwardLines.reduce((s, l) => s + lineNetValue(l), 0));
  const billPct = Math.min(
    100,
    Math.max(
      0,
      (data.invoiceDiscountPercent ?? 0) +
        (invoiceNet > 0 ? ((data.invoiceDiscountAmount ?? 0) / invoiceNet) * 100 : 0),
    ),
  );
  // Combine the line discount and the bill discount multiplicatively (a 10% line
  // + 5% bill ⇒ 14.5% off, not 15%) — i.e. the bill discount applies to the
  // already-line-discounted price, which is how distributor invoices total up.
  const effectiveDiscount = (lineDisc: number | undefined) =>
    billPct > 0
      ? r2((1 - (1 - (lineDisc ?? 0) / 100) * (1 - billPct / 100)) * 100)
      : lineDisc;
  const invoiceDiscountValue = r2(invoiceNet * (billPct / 100));

  let createdDrugs = 0;
  let mappedDrugs = 0;
  let batchesIn = 0;
  let failed = 0;
  const results: Array<{
    index: number;
    drugName: string;
    action: 'map' | 'create';
    status: 'ok' | 'error';
    formularyId?: string;
    batchId?: string;
    message?: string;
    /** #262: received, but the supplier's GST rate was not legal on the invoice date. */
    warning?: string;
  }> = [];

  // G-9: a registered supplier's goods receipt must carry their invoice number
  // and date. Checked once, up front, so the whole invoice is refused with one
  // readable message rather than every line failing with the same error.
  {
    const receiving = inwardLines.filter((l) => (l.quantityReceived ?? 0) > 0);
    const supplierIds = Array.from(
      new Set(receiving.map((l) => l.supplierId ?? data.supplierId).filter((id): id is string => !!id)),
    );
    if (supplierIds.length) {
      const suppliers = await prisma.supplier.findMany({
        where: { tenantId, id: { in: supplierIds } },
        select: { id: true, name: true, gstNumber: true, stateCode: true },
      });
      const byId = new Map(suppliers.map((s) => [s.id, s]));
      for (const l of receiving) {
        const sid = l.supplierId ?? data.supplierId;
        if (!sid) continue;
        assertSupplierInvoice(
          byId.get(sid),
          l.invoiceNumber ?? data.invoiceNumber,
          l.invoiceDate ?? data.invoiceDate,
        );
      }
    }
  }

  // Preload the HSN → GST tax master once so each medicine line can auto-fill a
  // blank GST from its HSN code (longest-prefix match) with no query per line.
  const hsnRows = await getHsnGstRows();

  for (let i = 0; i < inwardLines.length; i++) {
    const line = inwardLines[i];
    try {
      // ── Stock line (any type) ─────────────────────────────────────────────
      // EVERY type — medicine, consumable, surgical supply, equipment, other —
      // is stocked the same way: a formulary row plus batches. The type is kept
      // as `category`, so they all share one flow (search, prescribing, counter
      // billing, expiry, GST) instead of consumables sitting in a side table
      // that the pharmacy could never bill from.
      const lineCategory = (line.kind === 'item'
        ? (line.category || 'other')
        : 'drug') as InventoryCategoryValue;

      const drugQty = line.quantityReceived ?? 0;
      let drugId: string;
      let drugName: string;

      // In India GST is decided by the HSN code, so a line that carries an HSN
      // but no explicit GST auto-fills its rate from the HSN → GST tax master.
      // Feeds both the drug-level tax (formulary) and the batch's GST.
      let lineGst = line.gstPercent ?? matchHsnGst(line.hsnCode, hsnRows)?.gstRate;

      if (line.action === 'map') {
        // Reuse an existing formulary row — this is what keeps the 200 tablets
        // under ONE entry instead of splitting into two 100s. (targetInventoryItemId
        // is accepted for older clients that still split by kind.)
        const mapTargetId = line.targetFormularyId ?? line.targetInventoryItemId;
        if (!mapTargetId) {
          throw AppError.badRequest('A mapped line needs a target product');
        }
        const existing = await prisma.drugFormulary.findFirst({
          where: { id: mapTargetId, tenantId },
          select: { id: true, drugName: true, gstTreatment: true },
        });
        if (!existing) throw AppError.notFound('Mapped drug not found in formulary');
        drugId = existing.id;
        drugName = existing.drugName;
        if (existing.gstTreatment && existing.gstTreatment !== 'taxable') lineGst = 0;
        mappedDrugs++;
        // Persist any GTIN / HSN / manufacturer code this receiving line carries
        // onto the existing drug (fills only empty fields), so a barcode entered
        // while restocking a known drug makes future scans + GST auto-fill resolve
        // it instantly. Best-effort — never blocks the inward.
        await backfillFormularyIdentity(tenantId, existing.id, {
          gtin: line.gtin,
          hsnCode: line.hsnCode,
          manufacturerCode: line.manufacturerCode,
        });
        // Packaging belongs to the product, not only this receipt. Persist the
        // reviewed Primary Unit → Per Pack → Smallest Unit definition so future
        // receipts and counter sales use the same conversion.
        if (line.unitOfMeasurement || line.packSize || line.looseUnitLabel) {
          await prisma.drugFormulary.update({
            where: { id: existing.id },
            data: {
              ...(line.unitOfMeasurement ? { unitOfMeasurement: line.unitOfMeasurement } : {}),
              ...(line.packSize ? { packSize: line.packSize } : {}),
              ...(line.looseUnitLabel ? { looseUnitLabel: line.looseUnitLabel } : {}),
            },
          });
        }
      } else {
        // Genuinely new drug — create it (force past the duplicate guard since the
        // user reviewed the suggestions and chose "create new").
        //
        // When the line is LINKED to a catalog drug (drugMasterId), the pharmacist
        // did NOT fill the identity boxes — they just picked the catalog item — so
        // build the new formulary row from the CATALOG MASTER's identity, letting
        // any box the user did type override it.
        const master = line.drugMasterId
          ? await prisma.drugMaster.findUnique({
              where: { id: line.drugMasterId },
              select: {
                name: true, genericName: true, manufacturer: true, dosageForm: true,
                strength: true, packSize: true, hsnCode: true, gtin: true,
                // The catalog's name for the same concept as
                // DrugFormulary.composition — without it, a product created
                // from the catalog started life with no salt on record.
                saltComposition: true,
              },
            })
          : null;
        // GST from the effective HSN (master's when the box is blank).
        const effHsn = line.hsnCode || master?.hsnCode || null;
        const createGst = line.gstPercent ?? matchHsnGst(effHsn, hsnRows)?.gstRate;
        // #262: the supplier's rate belongs on the batch. It cannot become a NEW
        // medicine's selling rate when that rate has been retired since.
        {
          const reason = await illegalRateReason(createGst, `"${master?.name ?? line.drugName}"`);
          if (reason) {
            throw AppError.badRequest(
              `${reason} Add the medicine with its current rate first, then map this line to it — ` +
                "the batch will keep the rate on the supplier's document.",
              ILLEGAL_RATE_CODE,
            );
          }
          // #262 rule A3: the same for a legal rate that a medicine may not carry.
          const a3 = medicineRateRuleReason({
            hsnCode: effHsn,
            taxPercent: createGst,
            drugName: master?.name ?? line.drugName,
            genericName: line.genericName ?? master?.genericName,
            composition: line.composition ?? master?.saltComposition,
          });
          if (a3) {
            throw AppError.badRequest(
              `${a3} Add the medicine at 5% first, then map this line to it — ` +
                "the batch will keep the rate on the supplier's document.",
              MEDICINE_RATE_CODE,
            );
          }
        }
        const created = await createFormularyItem(tenantId, roles, {
          drugName: master?.name ?? line.drugName,
          // Carries the "Type" chosen at stock entry (medicine / consumable / …).
          category: lineCategory,
          genericName: line.genericName ?? master?.genericName ?? undefined,
          // The salt. `createFormularyItem` has always accepted it, but this
          // call never passed it, so a product born at inward had a permanently
          // empty composition — and composition is what the matcher scores a
          // future invoice line against, so the next delivery of the same drug
          // could not recognise it either.
          composition: line.composition ?? master?.saltComposition ?? undefined,
          manufacturer: line.manufacturer ?? master?.manufacturer ?? undefined,
          dosageForm: (line.dosageForm ?? master?.dosageForm) as CreateFormularyInput['dosageForm'],
          strength: line.strength ?? master?.strength ?? undefined,
          unitOfMeasurement: line.unitOfMeasurement,
          packSize: line.packSize ?? master?.packSize ?? undefined,
          looseUnitLabel: line.looseUnitLabel,
          minStock: line.minStock,
          taxPercent: createGst,
          // Carry the invoice's / master's GTIN / HSN / manufacturer code onto the
          // new drug so subsequent imports resolve it via GTIN.
          gtin: line.gtin ?? master?.gtin ?? undefined,
          hsnCode: effHsn ?? undefined,
          manufacturerCode: line.manufacturerCode ?? undefined,
          // Link the new formulary row back to the catalog drug.
          drugMasterId: line.drugMasterId ?? undefined,
          // Default selling price per base unit; package prices were normalised at
          // the API boundary before this product/batch is created.
          price: line.sellingPrice,
          isActive: true,
          force: true,
        } as CreateFormularyInput & { force: boolean });
        const item = (created as {
          item: { id: string; drugName: string; gstTreatment?: string | null };
        }).item;
        drugId = item.id;
        drugName = item.drugName;
        if (item.gstTreatment && item.gstTreatment !== 'taxable') lineGst = 0;
        createdDrugs++;
      }

      // Remember this incoming-name → drug decision as soon as the drug is
      // resolved — BEFORE the batch step, so the mapping still sticks even if
      // receiving the batch later fails (e.g. missing batch/expiry). Keyed on the
      // ORIGINAL typed text (externalName), not a name adopted from a match.
      // Best-effort — never blocks the line.
      void saveNameMapping(tenantId, line.externalName || line.drugName, drugId);

      // Only receive a batch when a quantity is given — qty 0/absent just
      // registers the medicine in the formulary (the old "New Item" behaviour).
      let batchId: string | undefined;
      let gstRateWarning: string | undefined;
      if (drugQty > 0) {
        if (!line.batchNumber || !line.expiryDate) {
          throw AppError.badRequest('Batch number and expiry date are required when receiving stock');
        }
        // #262: a blank rate is never filled from an HSN default that was not
        // legal on the invoice's own date.
        const inwardInvoiceDate = line.invoiceDate ?? data.invoiceDate;
        if (
          line.gstPercent == null && lineGst != null &&
          (await illegalRateReason(lineGst, 'This line', inwardInvoiceDate ? new Date(inwardInvoiceDate) : new Date()))
        ) {
          lineGst = undefined;
        }
        const batch = await createBatch(tenantId, userId, roles, {
          drugId,
          batchNumber: line.batchNumber,
          expiryDate: line.expiryDate,
          manufacturingDate: line.manufacturingDate,
          quantityReceived: drugQty,
          freeQuantity: line.freeQuantity,
          mrp: line.mrp,
          purchasePrice: line.purchasePrice,
          // Per-line discount combined with the apportioned total-bill discount.
          purchaseDiscountPercent: effectiveDiscount(line.purchaseDiscountPercent),
          gstPercent: lineGst,
          sellingPrice: line.sellingPrice,
          supplierId: line.supplierId ?? data.supplierId,
          invoiceNumber: line.invoiceNumber ?? data.invoiceNumber,
          invoiceDate: line.invoiceDate ?? data.invoiceDate,
          // Scanned pack barcode carries through; absent barcode is minted
          // internally by createBatch.
          barcode: line.barcode,
          storageLocation: line.storageLocation,
          addToExisting: line.addToExisting ?? data.addToExisting,
        } as CreateBatchInput);
        batchId = batch.id;
        gstRateWarning = (batch as { gstRateWarning?: string | null }).gstRateWarning ?? undefined;
        batchesIn++;
      }

      // Backfill GTIN/HSN/manufacturer-code onto the drug if the invoice carried
      // them — so future scans/imports resolve. Best-effort; never voids a line.
      if (line.gtin || line.hsnCode || line.manufacturerCode) {
        await backfillFormularyIdentity(tenantId, drugId, {
          gtin: line.gtin,
          hsnCode: line.hsnCode,
          manufacturerCode: line.manufacturerCode,
        });
      }

      results.push({
        index: i,
        drugName,
        action: line.action,
        status: 'ok',
        formularyId: drugId,
        batchId,
        ...(gstRateWarning ? { warning: gstRateWarning } : {}),
      });
    } catch (err) {
      failed++;
      results.push({
        index: i,
        drugName: line.drugName,
        action: line.action,
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to post this line',
      });
    }
  }

  logger.info(
    { tenantId, total: data.lines.length, createdDrugs, mappedDrugs, batchesIn, failed, billPct },
    'Bulk stock inward committed',
  );
  // Top-level invoice audit (the "Invoice Import / Inventory Creation" event) —
  // the per-drug mapping + per-batch receipts are already audited individually.
  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'inward_invoice',
    entityId: data.invoiceNumber || `inward-${data.lines.length}-lines`,
    description: `Stock inwarded${data.invoiceNumber ? ` · invoice ${data.invoiceNumber}` : ''}: ${data.lines.length} line(s) — ${createdDrugs} created, ${mappedDrugs} mapped, ${batchesIn} batch(es)${failed ? `, ${failed} failed` : ''}`,
    newValues: {
      invoiceNumber: data.invoiceNumber ?? null,
      invoiceDate: data.invoiceDate ?? null,
      supplierId: data.supplierId ?? null,
      totalLines: data.lines.length,
      createdDrugs,
      mappedDrugs,
      batchesIn,
      failed,
      grossValue,
      netValue: r2(invoiceNet - invoiceDiscountValue),
    },
  });
  return {
    total: data.lines.length,
    createdDrugs,
    mappedDrugs,
    batchesIn,
    failed,
    results,
    // G2: purchase economics for the whole invoice (gross → −line disc → −bill
    // disc → net) so the UI can confirm both discounts were applied.
    purchaseSummary: {
      grossValue,
      lineDiscount: r2(grossValue - invoiceNet),
      invoiceDiscountPercent: r2(billPct),
      invoiceDiscount: invoiceDiscountValue,
      netValue: r2(invoiceNet - invoiceDiscountValue),
    },
  };
}

/**
 * Convert a catalog MRP into the tenant's per-BASE-UNIT price. Catalog MRP is
 * the price of the whole pack/strip (e.g. ₹30 for a strip of 10), but stock and
 * billing are tracked per base unit, so a strip of 10 @ ₹30 is ₹3.00 / tablet.
 * packSize ≤ 1 (or null) → the MRP already is the unit price. Hoisted function
 * declaration so it's usable by the import paths above the `round2` const.
 */
function perBaseUnitPrice(
  mrp: number | string | { toString(): string } | null | undefined,
  packSize?: number | null,
): number | undefined {
  if (mrp == null) return undefined;
  const m = Number(mrp);
  if (!Number.isFinite(m)) return undefined;
  const ps = packSize && packSize > 1 ? packSize : 1;
  return Math.round((m / ps + Number.EPSILON) * 100) / 100;
}

async function ensureCatalogDrugGst(master: CatalogDrug): Promise<CatalogDrug> {
  if (master.gstClassifierVersion === DRUG_GST_CLASSIFIER_VERSION) return master;
  const inferred = inferCatalogDrugGst(master);
  const patch = {
    ...(!master.hsnCode && inferred ? { hsnCode: inferred.hsnCode } : {}),
    ...(master.gstRate == null && inferred ? { gstRate: inferred.gstRate } : {}),
    ...(!master.gstTreatment && inferred?.gstTreatment
      ? { gstTreatment: inferred.gstTreatment, gstTreatmentSource: 'notification' }
      : {}),
    gstClassifierVersion: DRUG_GST_CLASSIFIER_VERSION,
  } as const;
  const updated = await prisma.drugMaster.update({
    where: { id: master.id },
    data: patch,
  });
  // Unit-test mocks predating this classifier do not return the updated row;
  // the merged value is also exactly what a real update returns for these fields.
  return updated ?? ({ ...master, ...patch } as CatalogDrug);
}

/**
 * Import a drug from the platform-wide DrugMaster catalog into this tenant's
 * formulary (the "clone" step — mirrors lab template -> catalog cloning). If
 * the tenant already imported the same catalog entry, the existing formulary
 * row is returned instead of creating a duplicate.
 */
export async function importFormularyItem(
  tenantId: string,
  roles: string[],
  data: ImportFormularyInput,
) {
  assertPharmacyAdmin(roles, 'import drugs into the formulary');
  let master = await prisma.drugMaster.findUnique({ where: { id: data.drugMasterId } });
  if (!master) throw AppError.notFound('Drug not found in catalog');
  if (!master.isPublished) throw AppError.badRequest('Drug is not published in the catalog');

  // Dedupe: a tenant should only have one formulary row per catalog entry.
  const existing = await prisma.drugFormulary.findFirst({
    where: { tenantId, drugMasterId: master.id },
  });
  if (existing) return { item: existing, status: 'already_imported' as const };

  // A catalogue row nobody has classified yet — every product of a new release
  // is, until the deploy's classification pass reaches it — is labelled now, so
  // the drug never enters a formulary without the schedule the counter's gate
  // reads. classifyDrugMasterItem never throws.
  if (master.type !== 'otc' && !master.scheduleResolved) {
    await classifyDrugMasterItem(master.id);
    master = (await prisma.drugMaster.findUnique({ where: { id: master.id } })) ?? master;
  }

  // Catalogue refreshes do not contain GST columns. Classify the selected row
  // synchronously as well as in the deploy backfill so an early import can
  // never race ahead of its HSN/tax classification.
  master = await ensureCatalogDrugGst(master);
  // #262: the catalogue may still carry a retired rate. Copying it would make a
  // drug nobody can bill; dropping it would switch the rate silently.
  if (!master.gstTreatment || master.gstTreatment === 'taxable') {
    await assertMasterRateLegal(master.gstRate, `"${master.name}" in the drug catalogue`);
  }
  // #262 rule A3, on the rate the import copies across.
  assertMedicineRateAllowed({
    hsnCode: master.hsnCode,
    taxPercent: master.gstRate,
    gstTreatment: master.gstTreatment,
    drugName: master.name,
    genericName: master.genericName,
    composition: master.saltComposition,
  });

  // Prefer the catalog's stored numeric pack size; fall back to resolving it
  // from the free-text label (with a sensible strip default for solids) so the
  // drug is sellable as loose sub-units (e.g. 3 tablets out of a strip of 10)
  // right after import.
  const packSize = master.packSize ?? resolvePackSize(master.dosageForm, master.packSizeLabel);
  const looseUnitLabel =
    packSize && packSize > 1 ? inferLooseUnitLabel(master.dosageForm, master.name) : null;

  // The catalog GTIN is normally free to carry over, but this tenant may already
  // hold that code on a manually-added drug. Rather than fail the import, drop
  // the colliding code(s) — the drug still imports, and the operator can resolve
  // the clash from the formulary edit if they want the GTIN on this row instead.
  const carryGtin = await gtinFreeForTenant(tenantId, master.gtin);
  const carryCaseGtin = await gtinFreeForTenant(tenantId, master.casePackGtin);

  const item = await prisma.drugFormulary.create({
    data: {
      tenantId,
      drugMasterId: master.id,
      drugName: master.name,
      // Rows from the OTC workbook are retail products. They remain batch-
      // tracked and sellable, but are not medicines and must not participate in
      // salt, schedule, alternatives, prescribing, or controlled-drug flows.
      category: master.type === 'otc' ? 'product' : 'drug',
      productCategory: master.productCategory?.slice(0, 120) ?? undefined,
      // Catalog columns are wider than the formulary's — clamp to the formulary
      // column widths (genericName 255, unitOfMeasurement 20) to avoid overflow.
      genericName: master.genericName?.slice(0, 255) ?? null,
      manufacturer: master.manufacturer,
      dosageForm: master.dosageForm,
      strength: master.strength,
      unitOfMeasurement: master.packSizeLabel?.slice(0, 20) ?? null,
      packSize: packSize ?? undefined,
      looseUnitLabel: looseUnitLabel ?? undefined,
      // Carry the catalog's GTIN / case-pack / HSN / GST / manufacturer code so
      // the imported drug resolves by GTIN at inward and bills with the right HSN
      // + GST out of the box (Product Resolution Engine + compliance fields).
      gtin: carryGtin,
      casePackGtin: carryCaseGtin,
      unitsPerCase: master.unitsPerCase ?? undefined,
      hsnCode: master.hsnCode ?? undefined,
      manufacturerCode: master.manufacturerCode ?? undefined,
      taxPercent: master.gstRate ?? undefined,
      gstTreatment: master.gstTreatment ?? undefined,
      gstTreatmentSource: master.gstTreatmentSource ?? undefined,
      gstClassifierVersion: master.gstClassifierVersion ?? undefined,
      // Default selling price from the catalog MRP, converted to PER BASE UNIT
      // (MRP ÷ packSize) so a strip-of-10 @ ₹30 stores ₹3/tablet. An explicit
      // import price is taken as-is (already per unit). Hospital can edit later.
      price: data.price ?? perBaseUnitPrice(master.mrp, packSize),
      isActive: true,
      // Carry the catalog's resolved schedule straight into the insert, so an
      // imported drug is labelled from the moment it exists. Empty object when
      // the catalog row has not been classified yet.
      ...(master.type === 'otc' ? {} : inheritedScheduleFields(master)),
    },
  });

  // The classifier could not label the catalogue row either: the hospital's
  // copy is labelled from its own composition, exactly as a hand-added drug is.
  let saved = item;
  if (item.category === 'drug' && !item.schedule) {
    const patch = await classifyFormularyItem(item.id);
    if (patch) saved = { ...item, ...patch } as typeof item;
  }

  logger.info(
    { tenantId, formularyId: item.id, drugMasterId: master.id },
    'Formulary item imported from catalog',
  );
  void logImportedGst(tenantId, async () => [item]);
  return { item: saved, status: 'created' as const };
}

/**
 * Gap 263: an imported drug's first GST rate goes in the rate-change log, as a
 * hand-added drug's does. Best effort — a failed log never blocks the import.
 */
async function logImportedGst(
  tenantId: string,
  loadRows: () => Promise<
    Array<{ id: string; drugName: string; taxPercent: unknown; hsnCode: string | null; gstTreatment: string | null }>
  >,
): Promise<void> {
  try {
    const { recordItemRateChange } = await import('../gst/gst-rate-log');
    for (const r of await loadRows()) {
      // eslint-disable-next-line no-await-in-loop
      await recordItemRateChange({
        tenantId,
        itemType: 'drug',
        itemId: r.id,
        itemName: r.drugName,
        before: null,
        after: {
          rate: r.taxPercent == null ? null : Number(r.taxPercent),
          code: r.hsnCode ?? null,
          treatment: r.gstTreatment ?? null,
        },
        reason: 'Imported from the drug catalogue',
      });
    }
  } catch (err) {
    logger.warn({ err, tenantId }, 'GST rate-change log for a catalogue import failed');
  }
}

/**
 * Bulk import — copy many catalog drugs into the tenant formulary in one call.
 * Dedupes against already-imported entries (by drugMasterId) so re-running is
 * safe. MRP becomes the default selling price; the hospital edits prices after.
 */
export async function importFormularyItemsBulk(
  tenantId: string,
  roles: string[],
  data: { drugMasterIds: string[] },
) {
  assertPharmacyAdmin(roles, 'import drugs into the formulary');
  const ids = Array.from(new Set(data.drugMasterIds));

  const [masters, already] = await Promise.all([
    prisma.drugMaster.findMany({ where: { id: { in: ids }, isPublished: true } }),
    prisma.drugFormulary.findMany({
      where: { tenantId, drugMasterId: { in: ids } },
      select: { drugMasterId: true },
    }),
  ]);

  const importedSet = new Set(already.map((a) => a.drugMasterId));
  let toCreate = masters.filter((m) => !importedSet.has(m.id));

  // Label any catalogue row not classified yet before copying it, so the copy
  // inherits a schedule in its first insert — see importFormularyItem. One at a
  // time; a bulk pick is tens of rows, not thousands.
  const unlabelled = toCreate
    .filter((m) => m.type !== 'otc' && !m.scheduleResolved)
    .map((m) => m.id);
  if (unlabelled.length) {
    for (const id of unlabelled) {
      // eslint-disable-next-line no-await-in-loop
      await classifyDrugMasterItem(id);
    }
    const relabelled = new Map(
      (await prisma.drugMaster.findMany({ where: { id: { in: unlabelled } } })).map((m) => [m.id, m]),
    );
    toCreate = toCreate.map((m) => relabelled.get(m.id) ?? m);
  }

  // The background pass normally classified these rows at startup, but an
  // import can race a large new release. Finish the selected subset now.
  for (let i = 0; i < toCreate.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    toCreate[i] = await ensureCatalogDrugGst(toCreate[i]!);
  }

  // #262: catalogue rows on a retired rate are left out and listed with the
  // reason, rather than copied (unsellable) or silently re-rated.
  const rejected: Array<{ drugMasterId: string; drugName: string; reason: string }> = [];
  {
    const accepted: typeof toCreate = [];
    for (const m of toCreate) {
      const taxable = !m.gstTreatment || m.gstTreatment === 'taxable';
      // eslint-disable-next-line no-await-in-loop
      const reason = taxable ? await illegalRateReason(m.gstRate, `"${m.name}" in the drug catalogue`) : null;
      if (reason) rejected.push({ drugMasterId: m.id, drugName: m.name, reason });
      else accepted.push(m);
    }
    toCreate = accepted;
  }

  if (toCreate.length) {
    // Bulk import must carry the same identity/tax fields as one-click import.
    // Claim GTIN variants in memory first so one colliding catalogue row cannot
    // abort the entire createMany operation under the tenant-scoped uniques.
    const occupiedRows = await prisma.drugFormulary.findMany({
      where: {
        tenantId,
        OR: [{ gtin: { not: null } }, { casePackGtin: { not: null } }],
      },
      select: { gtin: true, casePackGtin: true },
    });
    const claimedGtins = new Set(
      occupiedRows.flatMap((row) => [row.gtin, row.casePackGtin]).flatMap((value) => gtinVariants(value)),
    );
    const claimGtin = (value: string | null | undefined): string | null => {
      const normalized = normalizeGtin(value);
      if (!normalized) return null;
      const variants = gtinVariants(normalized);
      if (variants.some((variant) => claimedGtins.has(variant))) return null;
      variants.forEach((variant) => claimedGtins.add(variant));
      return normalized;
    };

    await prisma.drugFormulary.createMany({
      data: toCreate.map((m) => {
        // Numeric pack size + loose-unit label so imported strips are sellable
        // as loose sub-units straight away (see importFormularyItem). Prefer the
        // stored numeric size; fall back to resolving from the label.
        const packSize = m.packSize ?? resolvePackSize(m.dosageForm, m.packSizeLabel);
        const looseUnitLabel =
          packSize && packSize > 1 ? inferLooseUnitLabel(m.dosageForm, m.name) : null;
        const carryGtin = claimGtin(m.gtin);
        const carryCaseGtin = claimGtin(m.casePackGtin);
        return {
          tenantId,
          drugMasterId: m.id,
          drugName: m.name,
          category: m.type === 'otc' ? 'product' : 'drug',
          productCategory: m.productCategory?.slice(0, 120) ?? undefined,
          // Clamp to the formulary column widths (catalog columns are wider):
          // genericName 255 (catalog 500), unitOfMeasurement 20 (packSizeLabel 255).
          genericName: m.genericName?.slice(0, 255) ?? null,
          manufacturer: m.manufacturer,
          dosageForm: m.dosageForm,
          strength: m.strength,
          unitOfMeasurement: m.packSizeLabel?.slice(0, 20) ?? null,
          packSize: packSize ?? undefined,
          looseUnitLabel: looseUnitLabel ?? undefined,
          gtin: carryGtin,
          casePackGtin: carryCaseGtin,
          unitsPerCase: m.unitsPerCase ?? undefined,
          hsnCode: m.hsnCode ?? undefined,
          manufacturerCode: m.manufacturerCode ?? undefined,
          taxPercent: m.gstRate ?? undefined,
          gstTreatment: m.gstTreatment ?? undefined,
          gstTreatmentSource: m.gstTreatmentSource ?? undefined,
          gstClassifierVersion: m.gstClassifierVersion ?? undefined,
          // Per BASE UNIT (MRP ÷ packSize) — see importFormularyItem.
          price: perBaseUnitPrice(m.mrp, packSize),
          isActive: true,
          // Carried in the same insert rather than a second pass, so a bulk
          // import of hundreds of drugs costs no extra queries.
          ...(m.type === 'otc' ? {} : inheritedScheduleFields(m)),
        };
      }),
    });

    // A copy whose catalogue drug the classifier still could not label is
    // labelled from its own composition, as a hand-added drug is.
    const stillBare = toCreate
      .filter((m) => m.type !== 'otc' && !m.scheduleResolved)
      .map((m) => m.id);
    if (stillBare.length) {
      const rows = await prisma.drugFormulary.findMany({
        where: { tenantId, drugMasterId: { in: stillBare }, schedule: null },
        select: { id: true },
      });
      await classifyFormularyItems(rows.map((r) => r.id));
    }

    // createMany returns no ids, so the new rows are read back for the log.
    const importedIds = toCreate.map((m) => m.id);
    void logImportedGst(tenantId, () =>
      prisma.drugFormulary.findMany({
        where: { tenantId, drugMasterId: { in: importedIds } },
        select: { id: true, drugName: true, taxPercent: true, hsnCode: true, gstTreatment: true },
      }),
    );
  }

  logger.info(
    { tenantId, requested: ids.length, created: toCreate.length },
    'Bulk formulary import from catalog',
  );
  return {
    requested: ids.length,
    created: toCreate.length,
    skipped: ids.length - toCreate.length - rejected.length,
    rejected,
  };
}

/**
 * Tenant-facing catalog browse — paginated view of the platform DrugMaster with
 * an `imported` flag per row (and the tenant formularyId when already copied), so
 * a hospital can browse the full catalog and see what it has / hasn't imported.
 * Supports text search, dosage-form / schedule filters, and an imported filter.
 */
export async function getTenantCatalog(tenantId: string, query: any) {
  const { skip, take, page, limit } = getPaginationParams(query);

  // The tenant's already-imported catalog ids → drives the flag + filter.
  const importedRows = await prisma.drugFormulary.findMany({
    where: { tenantId, drugMasterId: { not: null } },
    select: { id: true, drugMasterId: true },
  });
  const importedMap = new Map<string, string>(); // drugMasterId → formularyId
  for (const r of importedRows) if (r.drugMasterId) importedMap.set(r.drugMasterId, r.id);
  const importedIds = [...importedMap.keys()];

  const where: any = { isPublished: true, isDiscontinued: false };
  if (query.search) {
    const terms = String(query.search)
      .toLowerCase()
      .split(/\s+/)
      .map((t: string) => t.trim())
      .filter(Boolean);
    where.AND = terms.map((term: string) => ({
      searchTokens: { contains: term, mode: 'insensitive' as const },
    }));
  }
  if (query.dosageForm) where.dosageForm = query.dosageForm;
  if (query.schedule) where.schedule = query.schedule;
  if (query.imported === 'yes') {
    where.id = { in: importedIds }; // empty → no rows, which is correct
  } else if (query.imported === 'no' && importedIds.length) {
    where.id = { notIn: importedIds };
  }

  // On a search, pull a wider window and re-rank by relevance in JS (exact/prefix/
  // word-start before substring); on a plain browse keep SQL pagination.
  const isSearch = !!query.search;
  const CATALOG_SEARCH_WINDOW = 100;
  const catalogSelect = {
    id: true,
    name: true,
    genericName: true,
    manufacturer: true,
    dosageForm: true,
    strength: true,
    packSizeLabel: true,
    packSize: true,
    mrp: true,
    schedule: true,
    type: true,
    rxRequired: true,
    productCategory: true,
    hsnCode: true,
    gstRate: true,
    gstTreatment: true,
  } as const;
  const q = isSearch ? String(query.search).trim() : '';
  // On search, also fetch name and generic PREFIX windows (same filters, kept
  // SEPARATE so generic-prefix "A…" rows don't clip real name-prefix rows) so a
  // drug named like the query survives the window before JS ranking.
  const emptyCatalog = Promise.resolve(
    [] as Prisma.DrugMasterGetPayload<{ select: typeof catalogSelect }>[],
  );
  const [namePrefixRows, genericPrefixRows, mainRows, total] = await Promise.all([
    isSearch && q
      ? prisma.drugMaster.findMany({
          where: { ...where, AND: undefined, name: { startsWith: q, mode: 'insensitive' as const } },
          take: CATALOG_SEARCH_WINDOW,
          orderBy: { name: 'asc' },
          select: catalogSelect,
        })
      : emptyCatalog,
    isSearch && q
      ? prisma.drugMaster.findMany({
          where: { ...where, AND: undefined, genericName: { startsWith: q, mode: 'insensitive' as const } },
          take: CATALOG_SEARCH_WINDOW,
          orderBy: { name: 'asc' },
          select: catalogSelect,
        })
      : emptyCatalog,
    prisma.drugMaster.findMany({
      where,
      skip: isSearch ? 0 : skip,
      take: isSearch ? CATALOG_SEARCH_WINDOW : take,
      orderBy: { name: 'asc' },
      select: catalogSelect,
    }),
    prisma.drugMaster.count({ where }),
  ]);
  // Fuzzy (typo-tolerant) fill — catalog rows trigram-similar to the query but
  // with no substring hit. Honours the same catalog filters EXCEPT the text-token
  // filter (fuzzy rows deliberately don't token-match). Additive: merged after
  // the strict pool, ranked below every substring match.
  let fuzzyRows: typeof mainRows = [];
  if (isSearch && q) {
    const fuzzyIds = await fuzzyMatchIds({
      table: 'drug_master',
      query: q,
      where: Prisma.sql`is_published = true AND is_discontinued = false`,
      limit: CATALOG_SEARCH_WINDOW,
    });
    const known = new Set([...namePrefixRows, ...genericPrefixRows, ...mainRows].map((r) => r.id));
    const fuzzyNewIds = fuzzyIds.filter((id) => !known.has(id));
    if (fuzzyNewIds.length) {
      const { AND: _tokenFilter, id: existingIdFilter, ...catalogFilters } = where as any;
      fuzzyRows = await prisma.drugMaster.findMany({
        where: {
          ...catalogFilters,
          AND: [
            ...(existingIdFilter ? [{ id: existingIdFilter }] : []),
            { id: { in: fuzzyNewIds } },
          ],
        },
        take: CATALOG_SEARCH_WINDOW,
        orderBy: { name: 'asc' },
        select: catalogSelect,
      });
    }
  }

  const rows = isSearch
    ? mergePrefixFirst([...namePrefixRows, ...genericPrefixRows], [...mainRows, ...fuzzyRows], (r) => r.id)
    : mainRows;

  let ranked = rows;
  if (isSearch) {
    const cmp = makeMedicineRankComparator<(typeof rows)[number]>(String(query.search), (r) => ({
      name: r.name,
      generic: r.genericName,
    }));
    ranked = [...rows].sort(cmp).slice(skip, skip + take);
  }

  const items = ranked.map((r) => ({
    ...r,
    imported: importedMap.has(r.id),
    formularyId: importedMap.get(r.id) ?? null,
  }));

  return { items, total, page, limit };
}

export async function getFormulary(tenantId: string, query: GetFormularyQuery, _userId?: string) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.dosageForm) where.dosageForm = query.dosageForm;
  if (query.isActive !== undefined) where.isActive = query.isActive;
  // NDPS narcotic-only filter (feeds the narcotic drug pickers server-side).
  if ((query as any).isNarcotic !== undefined) where.isNarcotic = (query as any).isNarcotic;
  // Schedule filters. `schedule` takes one code (H1, X, …); `controlled` narrows
  // to drugs the NDPS list names, whatever their schedule — the two are separate
  // axes, so a Schedule H1 tramadol answers to both.
  if ((query as any).schedule) where.schedule = (query as any).schedule;
  if ((query as any).controlled !== undefined) {
    where.controlledClass = (query as any).controlled ? { not: null } : null;
  }

  // Stock filter — derived from available (non-expired, non-recalled, qty>0)
  // batches via a relation filter so the pharmacy can see what is / isn't stocked.
  const availableBatchFilter = {
    isExpired: false,
    isRecalled: false,
    quantityInStock: { gt: 0 },
  };
  if ((query as any).stockStatus === 'in') {
    where.drugBatches = { some: availableBatchFilter };
  } else if ((query as any).stockStatus === 'out') {
    where.drugBatches = { none: availableBatchFilter };
  }

  const isSearch = !!query.search;
  if (query.search) {
    where.OR = [
      { drugName: { contains: query.search, mode: 'insensitive' } },
      { genericName: { contains: query.search, mode: 'insensitive' } },
      { manufacturer: { contains: query.search, mode: 'insensitive' } },
    ];
  }

  // On a search we pull a wider candidate window and re-rank by relevance
  // (exact/prefix/word-start before substring) in JS, since Postgres can't
  // express that ordering. On a plain list we keep normal SQL pagination.
  const SEARCH_WINDOW = 100;
  const formularyInclude = {
    // Only the in-stock batches — drives the per-row stock summary.
    drugBatches: {
      where: availableBatchFilter,
      select: { quantityInStock: true, expiryDate: true },
    },
  };
  const q = query.search ? query.search.trim() : '';
  const mainItemsP = prisma.drugFormulary.findMany({
    where,
    skip: isSearch ? 0 : skip,
    take: isSearch ? SEARCH_WINDOW : take,
    include: formularyInclude,
    orderBy: { drugName: 'asc' },
  });
  const emptyItemsP = mainItemsP.then(() => [] as Awaited<typeof mainItemsP>);
  // On search, fetch name and generic PREFIX windows separately (same filters)
  // so generic-prefix "A…" rows don't clip real name-prefix rows before ranking.
  const namePrefixP =
    isSearch && q
      ? prisma.drugFormulary.findMany({
          where: { ...where, drugName: { startsWith: q, mode: 'insensitive' as const } },
          take: SEARCH_WINDOW,
          include: formularyInclude,
          orderBy: { drugName: 'asc' },
        })
      : emptyItemsP;
  const genericPrefixP =
    isSearch && q
      ? prisma.drugFormulary.findMany({
          where: { ...where, genericName: { startsWith: q, mode: 'insensitive' as const } },
          take: SEARCH_WINDOW,
          include: formularyInclude,
          orderBy: { drugName: 'asc' },
        })
      : emptyItemsP;
  const [namePrefixItems, genericPrefixItems, mainItems, total] = await Promise.all([
    namePrefixP,
    genericPrefixP,
    mainItemsP,
    prisma.drugFormulary.count({ where }),
  ]);

  // Fuzzy (typo-tolerant) fill — formulary drugs trigram-similar to the query
  // with no substring hit. Re-fetched with the same non-text filters so stock
  // status / dosage form still apply; merged after the strict pool.
  let fuzzyItems: typeof mainItems = [];
  if (isSearch && q) {
    const fuzzyIds = await fuzzyMatchIds({
      table: 'drug_formulary',
      query: q,
      where:
        query.isActive !== undefined
          ? Prisma.sql`tenant_id = ${tenantId} AND is_active = ${query.isActive}`
          : Prisma.sql`tenant_id = ${tenantId}`,
      limit: SEARCH_WINDOW,
    });
    const known = new Set(
      [...namePrefixItems, ...genericPrefixItems, ...mainItems].map((i) => i.id),
    );
    const fuzzyNewIds = fuzzyIds.filter((id) => !known.has(id));
    if (fuzzyNewIds.length) {
      const { OR: _search, ...restWhere } = where as any;
      fuzzyItems = await prisma.drugFormulary.findMany({
        where: { ...restWhere, id: { in: fuzzyNewIds } },
        take: SEARCH_WINDOW,
        include: formularyInclude,
        orderBy: { drugName: 'asc' },
      });
    }
  }

  const items = isSearch
    ? mergePrefixFirst(
        [...namePrefixItems, ...genericPrefixItems],
        [...mainItems, ...fuzzyItems],
        (i) => i.id,
      )
    : mainItems;

  // Roll batch rows up into a stock summary so the formulary list can show
  // In Stock (qty) / Out of Stock without a second round-trip.
  let shaped = items.map((it) => {
    const { drugBatches, ...rest } = it;
    const totalStock = drugBatches.reduce((s, b) => s + b.quantityInStock, 0);
    const nearestExpiry = drugBatches.length
      ? drugBatches
          .map((b) => b.expiryDate)
          .reduce((min, d) => (d < min ? d : min))
      : null;
    return {
      ...rest,
      totalStock,
      batchCount: drugBatches.length,
      inStock: totalStock > 0,
      nearestExpiry,
    };
  });

  if (isSearch) {
    const cmp = makeMedicineRankComparator<(typeof shaped)[number]>(query.search!, (r) => ({
      name: r.drugName,
      generic: r.genericName,
      inStock: r.inStock,
    }));
    shaped = shaped.sort(cmp).slice(skip, skip + take);
  }

  // Attach the raw-SQL `composition` column (the typed client may not be
  // regenerated for it yet) so the list + edit form can show/prefill it.
  const compIds = shaped.map((s) => s.id);
  if (compIds.length) {
    const compRows = await prisma.$queryRaw<Array<{ id: string; composition: string | null }>>`
      SELECT id, composition FROM drug_formulary WHERE id IN (${Prisma.join(compIds)})`;
    const compMap = new Map(compRows.map((r) => [r.id, r.composition]));
    shaped = shaped.map((s) => ({ ...s, composition: compMap.get(s.id) ?? null }));
  }

  return { items: shaped, total, page, limit };
}

export async function getFormularyItemById(tenantId: string, id: string) {
  const item = await prisma.drugFormulary.findFirst({
    where: { id, tenantId },
    include: {
      drugBatches: {
        where: { isExpired: false, isRecalled: false, quantityInStock: { gt: 0 } },
        select: {
          id: true,
          batchNumber: true,
          expiryDate: true,
          quantityInStock: true,
          sellingPrice: true,
        },
        orderBy: { expiryDate: 'asc' },
      },
    },
  });

  if (!item) {
    throw AppError.notFound('Formulary item not found');
  }

  return item;
}

/**
 * G8: alternative brands that share this drug's composition (generic name).
 * Lets the counter offer an in-stock substitute when the requested brand is out
 * of stock — e.g. searching "Crocin" surfaces other paracetamol brands on hand.
 * In-stock items are returned first.
 */
export async function getFormularyAlternatives(tenantId: string, id: string) {
  const item = await prisma.drugFormulary.findFirst({
    where: { id, tenantId },
    select: { id: true, genericName: true, strength: true, dosageForm: true },
  });
  if (!item) throw AppError.notFound('Formulary item not found');
  if (!item.genericName) {
    return { composition: null, alternatives: [] as any[] };
  }

  const rows = await prisma.drugFormulary.findMany({
    where: {
      tenantId,
      isActive: true,
      id: { not: id },
      genericName: { equals: item.genericName, mode: 'insensitive' },
    },
    select: {
      id: true,
      drugName: true,
      category: true,
      genericName: true,
      manufacturer: true,
      dosageForm: true,
      strength: true,
      price: true,
      packSize: true,
      looseUnitLabel: true,
      drugBatches: {
        where: { isExpired: false, isRecalled: false, quantityInStock: { gt: 0 } },
        select: { quantityInStock: true, expiryDate: true },
      },
    },
    orderBy: { drugName: 'asc' },
    take: 50,
  });

  const alternatives = rows
    .map((r) => {
      const { drugBatches, ...rest } = r;
      const totalStock = drugBatches.reduce((s, b) => s + b.quantityInStock, 0);
      const nearestExpiry = drugBatches.length
        ? drugBatches.map((b) => b.expiryDate).reduce((min, d) => (d < min ? d : min))
        : null;
      return { ...rest, totalStock, inStock: totalStock > 0, nearestExpiry };
    })
    // In-stock brands first, then by name.
    .sort((a, b) => Number(b.inStock) - Number(a.inStock) || a.drugName.localeCompare(b.drugName));

  return { composition: item.genericName, alternatives };
}

export async function updateFormularyItem(
  tenantId: string,
  roles: string[],
  id: string,
  data: UpdateFormularyInput,
) {
  assertPharmacyAdmin(roles, 'edit formulary drugs');
  const existing = await prisma.drugFormulary.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Formulary item not found');
  }

  const updateData: any = {};
  if (data.drugName !== undefined) updateData.drugName = data.drugName;
  if ((data as any).category !== undefined) updateData.category = (data as any).category;
  if ((data as any).productCategory !== undefined) {
    updateData.productCategory = (data as any).productCategory?.trim() || null;
  }
  if (data.genericName !== undefined) updateData.genericName = data.genericName;
  if (data.manufacturer !== undefined) updateData.manufacturer = data.manufacturer;
  if (data.dosageForm !== undefined) updateData.dosageForm = data.dosageForm;
  if (data.strength !== undefined) updateData.strength = data.strength;
  if (data.unitOfMeasurement !== undefined) updateData.unitOfMeasurement = data.unitOfMeasurement;
  if (data.price !== undefined) updateData.price = data.price;
  if (data.packSize !== undefined) updateData.packSize = data.packSize;
  if (data.looseUnitLabel !== undefined) updateData.looseUnitLabel = data.looseUnitLabel;
  if (data.taxPercent !== undefined) updateData.taxPercent = data.taxPercent;
  if ((data as any).gstRateReason !== undefined) {
    updateData.gstRateReason = (data as any).gstRateReason?.trim() || null;
  }
  if (data.gstTreatment !== undefined) {
    updateData.gstTreatment = data.gstTreatment;
    updateData.gstTreatmentSource = data.gstTreatment ? 'manual' : null;
    if (data.gstTreatment && data.gstTreatment !== 'taxable') updateData.taxPercent = 0;
  }
  // #262: an edit cannot GIVE an item a retired rate. A drug that still carries
  // one can have its name, price or reorder level corrected without first
  // settling its tax — it stays unsellable until somebody sets a legal rate.
  {
    const nextRate = updateData.taxPercent !== undefined ? updateData.taxPercent : existing.taxPercent;
    const nextTreatment = data.gstTreatment !== undefined ? data.gstTreatment : existing.gstTreatment;
    const moved =
      Number(nextRate ?? 0) !== Number(existing.taxPercent ?? 0) ||
      (nextTreatment ?? null) !== (existing.gstTreatment ?? null);
    if (moved && (!nextTreatment || nextTreatment === 'taxable')) {
      await assertMasterRateLegal(nextRate, `"${data.drugName ?? existing.drugName}"`);
    }
    // #262 rule A3, judged whenever the rate, the treatment or the HSN moves:
    // moving an 18% item under 3004 breaks the rule as surely as typing 18%.
    const nextHsn = (data as any).hsnCode !== undefined ? (data as any).hsnCode : existing.hsnCode;
    if (moved || (nextHsn ?? null) !== (existing.hsnCode ?? null)) {
      assertMedicineRateAllowed({
        hsnCode: nextHsn,
        taxPercent: nextRate,
        gstTreatment: nextTreatment,
        drugName: data.drugName ?? existing.drugName,
        genericName: data.genericName !== undefined ? data.genericName : existing.genericName,
        composition: (data as any).composition !== undefined ? (data as any).composition : existing.composition,
      });
    }
  }
  if ((data as any).minStock !== undefined) updateData.minStock = (data as any).minStock;
  if ((data as any).gtin !== undefined) updateData.gtin = normalizeGtin((data as any).gtin);
  if ((data as any).casePackGtin !== undefined) updateData.casePackGtin = normalizeGtin((data as any).casePackGtin);

  // Reject a GTIN that already belongs to another drug before writing. Uses the
  // incoming value where provided, otherwise the drug's current one, so editing
  // an unrelated field never trips over the drug's own code.
  if (updateData.gtin !== undefined || updateData.casePackGtin !== undefined) {
    await assertFormularyGtinUnique(
      tenantId,
      updateData.gtin !== undefined ? updateData.gtin : existing.gtin,
      updateData.casePackGtin !== undefined ? updateData.casePackGtin : existing.casePackGtin,
      id,
    );
  }
  if ((data as any).unitsPerCase !== undefined) updateData.unitsPerCase = (data as any).unitsPerCase;
  if ((data as any).hsnCode !== undefined) updateData.hsnCode = (data as any).hsnCode;
  if ((data as any).manufacturerCode !== undefined) updateData.manufacturerCode = (data as any).manufacturerCode;
  if (data.indications !== undefined) updateData.indications = data.indications;
  if (data.contraindications !== undefined) updateData.contraindications = data.contraindications;
  if ((data as any).isLifeSaving !== undefined) updateData.isLifeSaving = (data as any).isLifeSaving;
  if ((data as any).isNarcotic !== undefined) updateData.isNarcotic = (data as any).isNarcotic;
  if ((data as any).isReimbursable !== undefined) updateData.isReimbursable = (data as any).isReimbursable;
  if (data.isActive !== undefined) updateData.isActive = data.isActive;
  if (
    data.drugName !== undefined || data.genericName !== undefined ||
    data.composition !== undefined || data.category !== undefined
  ) updateData.gstClassifierVersion = null;

  const item = await prisma.drugFormulary.update({
    where: { id },
    data: updateData,
  });

  // Composition is a raw-SQL column (migration-free). undefined = leave as-is;
  // null/'' = clear; string = set.
  let composition = (existing as any).composition ?? null;
  if ((data as any).composition !== undefined) {
    composition = (data as any).composition?.trim() || null;
    await prisma.$executeRaw`UPDATE drug_formulary SET composition = ${composition} WHERE id = ${id}`;
  }

  logger.info({ tenantId, formularyId: id }, 'Formulary item updated');
  void safePharmacyAudit({
    tenantId,
    action: 'update',
    entityType: 'drug_formulary',
    entityId: id,
    description: `Master drug edited: ${item.drugName}`,
    // Only the fields that actually changed, old → new.
    oldValues: Object.fromEntries(Object.keys(updateData).map((k) => [k, (existing as any)[k]])),
    newValues: updateData,
  });

  // Re-label when the composition or name changed. Without this an edit leaves
  // the OLD schedule standing for good: the row is already at the current
  // classifier version, so neither the deploy backfill nor any later run would
  // ever revisit it — a drug edited from paracetamol to tramadol would keep
  // reading "OTC" forever. A manual override is still respected inside
  // classifyFormularyItem, and a failure there leaves the drug saved.
  let schedulePatch: Record<string, unknown> | null = null;
  const resultingCategory = updateData.category ?? existing.category;
  if (resultingCategory === 'drug' && affectsClassification({ ...(data as Record<string, unknown>) })) {
    schedulePatch = await classifyFormularyItem(id);
  }
  let gstPatch: Record<string, unknown> | null = null;
  if (resultingCategory === 'drug' && updateData.gstClassifierVersion === null) {
    const inferred = inferCatalogDrugGst({
      type: 'drug', name: item.drugName,
      genericName: item.genericName, saltComposition: composition,
    });
    if (inferred) {
      gstPatch = {
        ...(!item.hsnCode ? { hsnCode: inferred.hsnCode } : {}),
        ...(item.taxPercent == null ? { taxPercent: inferred.gstRate } : {}),
        ...(!item.gstTreatment && inferred.gstTreatment
          ? { gstTreatment: inferred.gstTreatment, gstTreatmentSource: 'notification' }
          : {}),
        gstClassifierVersion: DRUG_GST_CLASSIFIER_VERSION,
      };
      await prisma.drugFormulary.update({ where: { id }, data: gstPatch });
    }
  }
  // Gap item 279: every GST rate / HSN / treatment change leaves an audit row.
  const finalGst = { ...item, ...(gstPatch ?? {}) } as any;
  void import('../gst/gst-rate-log').then((m) => m.recordItemRateChange({
    tenantId, itemType: 'drug', itemId: id, itemName: item.drugName,
    before: { rate: existing.taxPercent == null ? null : Number(existing.taxPercent), code: existing.hsnCode, treatment: existing.gstTreatment },
    after: { rate: finalGst.taxPercent == null ? null : Number(finalGst.taxPercent), code: finalGst.hsnCode ?? null, treatment: finalGst.gstTreatment ?? null },
    // Gap 279: the forms send gstRateReason — read both names, not just gstChangeReason.
    reason: m.pickRateChangeReason(data, gstPatch ? 'Formulary drug edited (GST re-inferred)' : 'Formulary drug edited'),
  })).catch(() => undefined);
  return { ...item, composition, ...(schedulePatch ?? {}), ...(gstPatch ?? {}) };
}

export async function deleteFormularyItem(tenantId: string, id: string) {
  const existing = await prisma.drugFormulary.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Formulary item not found');
  }

  // Check if any batches reference this drug
  const batchCount = await prisma.drugBatch.count({
    where: { drugId: id },
  });

  if (batchCount > 0) {
    throw AppError.badRequest(
      `Cannot delete formulary item. ${batchCount} batch(es) are linked to this drug.`,
    );
  }

  await prisma.drugFormulary.delete({ where: { id } });

  logger.info({ tenantId, formularyId: id }, 'Formulary item deleted');
  void safePharmacyAudit({
    tenantId,
    action: 'delete',
    entityType: 'drug_formulary',
    entityId: id,
    description: `Master drug deleted: ${existing.drugName}`,
    oldValues: {
      drugName: existing.drugName,
      genericName: existing.genericName,
      manufacturer: existing.manufacturer,
      strength: existing.strength,
    },
  });
}

// ============================================================
// Batches
// ============================================================

// Opening stock for a newly-created product → one no-expiry batch. Formulary
// stock lives in batches (the sale engine always picks a batch, never a bare
// product), so a quantity typed at creation has to land somewhere real or it
// would show in the stock column while being impossible to dispense or bill.
// Mirrors the OPENING batch the legacy-inventory migration creates.
const NO_EXPIRY = new Date('2099-12-31');

/**
 * Everything a printed shelf label needs, for one or many batches.
 *
 * Mints a barcode for any batch still missing one (older rows, and the two
 * creation paths that used to skip it) so "Print label" always yields a
 * scannable code rather than a blank — a label with no barcode is worse than no
 * label, because it looks done.
 */
export async function getBatchLabels(tenantId: string, batchIds: string[]) {
  const batches = await prisma.drugBatch.findMany({
    where: { tenantId, id: { in: batchIds } },
    select: {
      id: true, batchNumber: true, expiryDate: true, mrp: true, sellingPrice: true,
      barcode: true, storageLocation: true,
      drug: {
        select: {
          id: true, drugName: true, genericName: true, strength: true,
          dosageForm: true, manufacturer: true, gtin: true, category: true,
        },
      },
    },
  });
  if (!batches.length) throw AppError.notFound('No batches found');

  const missing = batches.filter((b) => !b.barcode);
  if (missing.length) {
    await Promise.all(
      missing.map((b) =>
        prisma.drugBatch.update({
          where: { id: b.id },
          data: { barcode: makeInternalBarcode(b.id) },
        }),
      ),
    );
  }

  return batches.map((b) => {
    const barcode = b.barcode ?? makeInternalBarcode(b.id);
    const payload = buildLabelPayload({
      barcode,
      batchNumber: b.batchNumber,
      expiryDate: b.expiryDate,
      gtin: b.drug.gtin,
    });
    return {
      batchId: b.id,
      drugName: b.drug.drugName,
      genericName: b.drug.genericName,
      strength: b.drug.strength,
      dosageForm: b.drug.dosageForm,
      manufacturer: b.drug.manufacturer,
      category: b.drug.category,
      batchNumber: b.batchNumber,
      expiryDate: b.expiryDate,
      mrp: b.mrp != null ? Number(b.mrp) : null,
      sellingPrice: b.sellingPrice != null ? Number(b.sellingPrice) : null,
      storageLocation: b.storageLocation,
      ...payload,
    };
  });
}

export async function createOpeningBatch(
  tenantId: string,
  drugId: string,
  opts: {
    quantity: number;
    purchasePrice?: number | null;
    sellingPrice?: number | null;
    storageLocation?: string | null;
  },
) {
  const batchId = randomUUID();
  const opening = await prisma.drugBatch.create({
    data: {
      id: batchId,
      tenantId,
      drugId,
      batchNumber: 'OPENING',
      expiryDate: NO_EXPIRY,
      quantityReceived: opts.quantity,
      quantityInStock: opts.quantity,
      purchasePrice: opts.purchasePrice ?? undefined,
      sellingPrice: opts.sellingPrice ?? undefined,
      storageLocation: opts.storageLocation ?? undefined,
      // Opening stock is stock — it needs a scannable label like any other batch.
      barcode: makeInternalBarcode(batchId),
      // G-9: not a purchase — kept out of the purchase register.
      isOpeningStock: true,
    },
  });
  // 349: opening stock enters the ledger as a receipt row marked as opening.
  await recordDrugStockMovement(prisma, {
    tenantId, drugId, drugBatchId: batchId, movementType: 'receipt', quantity: opts.quantity,
    referenceType: 'opening_stock', referenceId: batchId, unitCost: opts.purchasePrice ?? null,
    notes: 'Opening stock',
  });
  return opening;
}

export async function createBatch(tenantId: string, userId: string, roles: string[], data: CreateBatchInput) {
  assertPharmacyAdmin(roles, 'add stock batches');
  // Validate drug exists
  const drug = await prisma.drugFormulary.findFirst({
    where: { id: data.drugId, tenantId },
  });

  if (!drug) {
    throw AppError.notFound('Drug not found in formulary');
  }

  // Auto-apply GST from the drug's HSN code when the caller didn't specify one.
  // In India the rate is decided by the HSN, so a blank GST at stock-in resolves
  // from the HSN → GST tax master (longest-prefix match).
  let gstPercent = data.gstPercent;
  if (drug.gstTreatment && drug.gstTreatment !== 'taxable') {
    gstPercent = 0;
  } else if (gstPercent == null && drug.hsnCode) {
    const hit = await resolveHsnGst(drug.hsnCode);
    // #262: an HSN default that was not legal on the invoice's date is not
    // filled in; a rate the user typed off the supplier's document always is kept.
    const on = (data as any).invoiceDate ? new Date((data as any).invoiceDate) : new Date();
    if (hit && !(await illegalRateReason(hit.gstRate, drug.drugName, on))) gstPercent = hit.gstRate;
  }
  const gstRateWarning = await purchaseRateWarning(gstPercent, (data as any).invoiceDate);

  // Validate supplier if provided
  let batchSupplier: { name: string; gstNumber: string | null; stateCode: string | null } | null = null;
  if (data.supplierId) {
    const supplier = await prisma.supplier.findFirst({
      where: { id: data.supplierId, tenantId },
    });
    if (!supplier) {
      throw AppError.notFound('Supplier not found');
    }
    batchSupplier = supplier;
    // G-9: a registered supplier's receipt must name their tax invoice.
    assertSupplierInvoice(supplier, (data as any).invoiceNumber, (data as any).invoiceDate);
  }

  // G-10: the input tax on THIS receipt, split CGST+SGST or IGST by comparing
  // the supplier's GSTIN state with the hospital's.
  const receiptPaidQty = Math.max(0, data.quantityReceived - (data.freeQuantity ?? 0));
  const receiptNetRate =
    data.purchasePrice != null
      ? Number(data.purchasePrice) * (1 - Number(data.purchaseDiscountPercent ?? 0) / 100)
      : null;
  const receiptTax =
    receiptNetRate != null && gstPercent != null
      ? purchaseLineTax({
          taxableValue: receiptNetRate * receiptPaidQty,
          ratePercent: gstPercent,
          supplierState: supplierStateOf(batchSupplier),
          homeState: await homeStateCode(tenantId),
        })
      : null;

  // Pricing sanity (manual GRN Step 8 — flag abnormal pricing). A purchase rate
  // above the printed MRP is almost always a data-entry error; block it.
  if (data.mrp != null && data.purchasePrice != null && Number(data.purchasePrice) > Number(data.mrp)) {
    throw AppError.badRequest('Purchase rate cannot exceed MRP — please re-check the pricing.');
  }
  if (data.mrp != null && data.sellingPrice != null && Number(data.sellingPrice) > Number(data.mrp)) {
    throw AppError.badRequest('Selling price cannot exceed MRP — please re-check the pricing.');
  }

  // Free units count toward stock but not toward purchase value. quantityReceived
  // is the TOTAL received (paid + free); freeQuantity records the free portion.
  const freeQty = data.freeQuantity ?? 0;

  // Check for duplicate batch number within the same drug (manual GRN Step 6).
  const existingBatch = await prisma.drugBatch.findFirst({
    where: { tenantId, drugId: data.drugId, batchNumber: data.batchNumber },
  });

  if (existingBatch) {
    // "Increase Quantity": fold the received qty into the existing batch instead
    // of erroring (prevents duplicate-batch fragmentation). Only when the caller
    // explicitly opted in after reviewing the existing batch.
    if (!(data as any).addToExisting) {
      throw AppError.conflict('A batch with this number already exists for this drug');
    }
    const merged = await prisma.drugBatch.update({
      where: { id: existingBatch.id },
      data: {
        quantityInStock: { increment: data.quantityReceived },
        quantityReceived: { increment: data.quantityReceived },
        freeQuantity: { increment: freeQty },
        // Refresh pricing / invoice metadata from the latest receipt when given.
        mrp: data.mrp ?? existingBatch.mrp,
        purchasePrice: data.purchasePrice ?? existingBatch.purchasePrice,
        purchaseDiscountPercent: data.purchaseDiscountPercent ?? existingBatch.purchaseDiscountPercent,
        gstPercent: gstPercent ?? existingBatch.gstPercent,
        sellingPrice: data.sellingPrice ?? existingBatch.sellingPrice,
        invoiceNumber: (data as any).invoiceNumber ?? existingBatch.invoiceNumber,
        invoiceDate: (data as any).invoiceDate ? new Date((data as any).invoiceDate) : existingBatch.invoiceDate,
        supplierId: data.supplierId ?? existingBatch.supplierId,
        // G-10: the batch's input tax is the sum over its receipts. A legacy
        // batch with no stored split stays unsplit (the register derives it
        // across the whole quantity); adding one receipt to NULL would understate it.
        ...(receiptTax &&
        (existingBatch.inputCgst != null || existingBatch.inputSgst != null || existingBatch.inputIgst != null ||
          existingBatch.quantityReceived === 0)
          ? {
              inputCgst: r2(Number(existingBatch.inputCgst ?? 0) + receiptTax.cgst),
              inputSgst: r2(Number(existingBatch.inputSgst ?? 0) + receiptTax.sgst),
              inputIgst: r2(Number(existingBatch.inputIgst ?? 0) + receiptTax.igst),
            }
          : {}),
      },
      include: {
        drug: { select: { id: true, drugName: true, category: true, genericName: true } },
        supplier: { select: { id: true, name: true } },
      },
    });
    // 349: a receipt folded into an existing batch is still a receipt.
    await recordDrugStockMovement(prisma, {
      tenantId, drugId: data.drugId, drugBatchId: merged.id, movementType: 'receipt',
      quantity: data.quantityReceived, referenceType: 'drug_batch', referenceId: merged.id,
      party: merged.supplier?.name ?? null,
      unitCost: data.purchasePrice ?? null, performedBy: userId,
      notes: (data as any).invoiceNumber ? `Invoice ${(data as any).invoiceNumber}` : null,
    });
    void safePharmacyAudit({
      tenantId,
      userId,
      action: 'update',
      entityType: 'drug_batch',
      entityId: merged.id,
      description: `Stock in (merged): +${data.quantityReceived} base unit(s) of ${drug.drugName} into existing batch ${data.batchNumber}`,
      // Gap 303: before/after quantity and value, and the supplier invoice.
      ...(() => {
        const snap = drugStockAuditValues(
          [{
            drugBatchId: merged.id, batchNumber: merged.batchNumber, drugName: drug.drugName,
            before: existingBatch.quantityInStock, after: merged.quantityInStock,
            unitCostBefore: existingBatch.purchasePrice, unitCost: merged.purchasePrice,
          }],
          { movementType: 'receipt', documentNumber: (data as any).invoiceNumber ?? null, referenceType: 'drug_batch', referenceId: merged.id },
        );
        return {
          oldValues: { quantityInStock: existingBatch.quantityInStock, ...snap.oldValues },
          newValues: { quantityInStock: merged.quantityInStock, addedQuantity: data.quantityReceived, ...snap.newValues },
        };
      })(),
    });
    logger.info({ tenantId, batchId: merged.id, drugId: data.drugId }, 'Drug batch quantity increased');
    return gstRateWarning ? { ...merged, gstRateWarning } : merged;
  }

  // Pre-mint the batch id so the internal barcode (spec Section 2) can be derived
  // from it in a single insert — packs without a GS1 DataMatrix still get a stable
  // scannable Code-128; a scanned/known pack barcode is stored as-is.
  const batchId = randomUUID();
  const batch = await prisma.drugBatch.create({
    data: {
      id: batchId,
      tenantId,
      drugId: data.drugId,
      batchNumber: data.batchNumber,
      manufacturingDate: data.manufacturingDate ? new Date(data.manufacturingDate) : undefined,
      expiryDate: new Date(data.expiryDate),
      supplierId: data.supplierId,
      mrp: data.mrp,
      purchasePrice: data.purchasePrice,
      purchaseDiscountPercent: data.purchaseDiscountPercent,
      gstPercent,
      freeQuantity: freeQty,
      sellingPrice: data.sellingPrice,
      invoiceNumber: (data as any).invoiceNumber ?? null,
      invoiceDate: (data as any).invoiceDate ? new Date((data as any).invoiceDate) : null,
      // G-10: stored per head, not re-derived later on a local-supplier guess.
      ...(receiptTax
        ? { inputCgst: receiptTax.cgst, inputSgst: receiptTax.sgst, inputIgst: receiptTax.igst }
        : {}),
      quantityReceived: data.quantityReceived,
      quantityInStock: data.quantityReceived,
      serialNumber: (data as any).serialNumber ?? null,
      storageLocation: ((data as any).storageLocation as string | undefined)?.trim() || null,
      barcode: ((data as any).barcode as string | undefined)?.trim() || makeInternalBarcode(batchId),
    },
    include: {
      drug: { select: { id: true, drugName: true, category: true, genericName: true } },
      supplier: { select: { id: true, name: true } },
    },
  });
  const finalBatch = batch;
  // 349: the receipt's stock movement.
  await recordDrugStockMovement(prisma, {
    tenantId, drugId: data.drugId, drugBatchId: batch.id, movementType: 'receipt',
    quantity: data.quantityReceived, referenceType: 'drug_batch', referenceId: batch.id,
    party: batch.supplier?.name ?? null,
    unitCost: data.purchasePrice ?? null, performedBy: userId,
    notes: (data as any).invoiceNumber ? `Invoice ${(data as any).invoiceNumber}` : null,
  });

  // Gap 303: a new batch starts from 0 — before/after quantity and value.
  const receiptSnap = drugStockAuditValues(
    [{ drugBatchId: batch.id, batchNumber: batch.batchNumber, drugName: drug.drugName, before: 0, after: batch.quantityInStock, unitCost: batch.purchasePrice }],
    { movementType: 'receipt', documentNumber: (data as any).invoiceNumber ?? null, referenceType: 'drug_batch', referenceId: batch.id },
  );
  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'drug_batch',
    entityId: batch.id,
    description: `Stock in: ${data.quantityReceived} base unit(s) of ${drug.drugName} (batch ${data.batchNumber})`,
    oldValues: receiptSnap.oldValues,
    newValues: {
      ...receiptSnap.newValues,
      batchNumber: data.batchNumber,
      quantityReceived: data.quantityReceived,
      expiryDate: data.expiryDate,
      // Vendor linkage captured on the audit trail per batch so a stock movement
      // can always be traced back to its supplier.
      supplierId: data.supplierId ?? null,
      supplierName: finalBatch.supplier?.name ?? null,
      invoiceNumber: (data as any).invoiceNumber ?? null,
    },
  });

  logger.info({ tenantId, batchId: batch.id, drugId: data.drugId }, 'Drug batch created');
  return gstRateWarning ? { ...finalBatch, gstRateWarning } : finalBatch;
}

export async function getBatches(tenantId: string, query: GetBatchesQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.drugId) where.drugId = query.drugId;
  if ((query as any).availableOnly) {
    where.isExpired = false;
    where.isRecalled = false;
    where.quantityInStock = { gt: 0 };
  } else if (query.isExpired !== undefined) {
    where.isExpired = query.isExpired;
  }
  // Recall filter (independent of expiry) — drives the "Recalled" view.
  if (!(query as any).availableOnly && (query as any).isRecalled !== undefined) {
    where.isRecalled = (query as any).isRecalled;
  }

  // Everything expiring on or before N days from now. Already-expired batches
  // are included on purpose: a vendor return is raised for both, and asking the
  // pharmacist to run two filters to assemble one crate helps nobody.
  const expiringInDays = (query as any).expiringInDays as number | undefined;
  if (expiringInDays !== undefined) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() + expiringInDays);
    where.expiryDate = { ...(where.expiryDate ?? {}), lte: cutoff };
  }

  if (query.search) {
    where.OR = [
      { batchNumber: { contains: query.search, mode: 'insensitive' } },
      { drug: { drugName: { contains: query.search, mode: 'insensitive' } } },
    ];
  }

  const [batches, total] = await Promise.all([
    prisma.drugBatch.findMany({
      where,
      skip,
      take,
      include: {
        drug: {
          select: {
            id: true,
            drugName: true,
            genericName: true,
            dosageForm: true,
            strength: true,
            packSize: true,
            looseUnitLabel: true,
            // 345: the pack noun ("Strip", "Bottle") the POS labels a pack sale with.
            unitOfMeasurement: true,
            taxPercent: true,
            // Carried so a picker knows BEFORE the move is submitted that this
            // is a custody hand-over needing a second person — rather than the
            // server refusing it with a requirement the form never asked for.
            controlledClass: true,
            vaultControlled: true,
            schedule: true,
          },
        },
        supplier: { select: { id: true, name: true } },
      },
      // G6: the POS / dispensing picker requests availableOnly batches — those
      // MUST come back FEFO (earliest expiry first, oldest receipt as tie-break)
      // so the default selection is the soonest-to-expire batch and a `take`
      // limit never truncates the earliest-expiry batch out of the list. The
      // management view keeps newest-received-first.
      // FEFO for the POS/dispensing picker so the soonest-to-expire batch is the
      // default selection and a `take` limit never truncates it out of the list.
      // The same holds when the caller is filtering BY expiry (the vendor-return
      // picker): what needs sending back first belongs at the top. Otherwise the
      // management view keeps newest-received-first.
      orderBy:
        (query as any).availableOnly || expiringInDays !== undefined
          ? [{ expiryDate: 'asc' as const }, { createdAt: 'asc' as const }]
          : { createdAt: 'desc' as const },
    }),
    prisma.drugBatch.count({ where }),
  ]);

  // Decorate each row with derived purchase economics (G2).
  const shaped = batches.map((b) => ({ ...b, economics: batchPurchaseEconomics(b as any) }));
  return { batches: shaped, total, page, limit };
}

export async function getBatchById(tenantId: string, id: string) {
  const batch = await prisma.drugBatch.findFirst({
    where: { id, tenantId },
    include: {
      drug: { select: { id: true, drugName: true, category: true, genericName: true, strength: true, dosageForm: true } },
      supplier: { select: { id: true, name: true } },
    },
  });

  if (!batch) {
    throw AppError.notFound('Drug batch not found');
  }

  return { ...batch, economics: batchPurchaseEconomics(batch as any) };
}

export async function updateBatch(
  tenantId: string,
  roles: string[],
  id: string,
  data: UpdateBatchInput,
) {
  assertPharmacyAdmin(roles, 'edit stock batches');
  const existing = await prisma.drugBatch.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Drug batch not found');
  }

  // Validate supplier if being changed
  if (data.supplierId) {
    const supplier = await prisma.supplier.findFirst({
      where: { id: data.supplierId, tenantId },
    });
    if (!supplier) {
      throw AppError.notFound('Supplier not found');
    }
  }

  const updateData: any = {};
  if (data.batchNumber !== undefined) updateData.batchNumber = data.batchNumber;
  if ((data as any).storageLocation !== undefined) {
    updateData.storageLocation = (data as any).storageLocation || null;
  }
  if (data.manufacturingDate !== undefined) {
    updateData.manufacturingDate = data.manufacturingDate ? new Date(data.manufacturingDate) : null;
  }
  if (data.expiryDate !== undefined) updateData.expiryDate = new Date(data.expiryDate);
  if (data.supplierId !== undefined) updateData.supplierId = data.supplierId;
  if ((data as any).mrp !== undefined) updateData.mrp = (data as any).mrp;
  if (data.purchasePrice !== undefined) updateData.purchasePrice = data.purchasePrice;
  if ((data as any).purchaseDiscountPercent !== undefined) updateData.purchaseDiscountPercent = (data as any).purchaseDiscountPercent;
  if ((data as any).gstPercent !== undefined) updateData.gstPercent = (data as any).gstPercent;
  if (data.sellingPrice !== undefined) updateData.sellingPrice = data.sellingPrice;
  if ((data as any).invoiceNumber !== undefined) updateData.invoiceNumber = (data as any).invoiceNumber;
  if ((data as any).invoiceDate !== undefined) {
    updateData.invoiceDate = (data as any).invoiceDate ? new Date((data as any).invoiceDate) : null;
  }
  if (data.quantityInStock !== undefined) updateData.quantityInStock = data.quantityInStock;
  if (data.isExpired !== undefined) updateData.isExpired = data.isExpired;
  if (data.isRecalled !== undefined) updateData.isRecalled = data.isRecalled;
  if (data.recallReason !== undefined) updateData.recallReason = data.recallReason;

  const batch = await prisma.drugBatch.update({
    where: { id },
    data: updateData,
    include: {
      drug: { select: { id: true, drugName: true, category: true, genericName: true } },
      supplier: { select: { id: true, name: true } },
    },
  });

  // 349: a quantity typed onto the batch is an adjustment like any other.
  if (updateData.quantityInStock !== undefined) {
    await recordDrugStockMovement(prisma, {
      tenantId, drugId: existing.drugId, drugBatchId: id, movementType: 'adjustment',
      quantity: Number(updateData.quantityInStock) - existing.quantityInStock,
      referenceType: 'batch_edit', referenceId: id, notes: 'Quantity edited on the batch',
    });
  }
  logger.info({ tenantId, batchId: id }, 'Drug batch updated');
  // Gap 303: a quantity or cost edit changes stock value — record before/after.
  const batchSnap =
    updateData.quantityInStock !== undefined || updateData.purchasePrice !== undefined
      ? drugStockAuditValues(
          [{
            drugBatchId: id, batchNumber: batch.batchNumber, drugName: batch.drug?.drugName,
            before: existing.quantityInStock, after: batch.quantityInStock,
            unitCostBefore: existing.purchasePrice, unitCost: batch.purchasePrice,
          }],
          { movementType: 'adjustment', documentNumber: batch.invoiceNumber ?? null, referenceType: 'batch_edit', referenceId: id },
        )
      : null;
  void safePharmacyAudit({
    tenantId,
    action: 'update',
    entityType: 'drug_batch',
    entityId: id,
    description: `Batch modified: ${batch.drug?.drugName ?? 'drug'} (batch ${batch.batchNumber})`,
    // Only the fields that changed, old → new.
    oldValues: {
      ...Object.fromEntries(Object.keys(updateData).map((k) => [k, (existing as any)[k]])),
      ...(batchSnap?.oldValues ?? {}),
    },
    newValues: { ...updateData, ...(batchSnap?.newValues ?? {}) },
  });
  return batch;
}

/**
 * G4: deliberate manual stock-count correction on a batch, with a full audit
 * trail (who, from-value, to-value, reason, optional physical count). Distinct
 * from updateBatch so corrections are intentional and always reason-stamped —
 * the AuditLog entry is tagged type:'stock_adjustment' so the discrepancy report
 * can pull exactly these events.
 */
export async function adjustBatchStock(
  tenantId: string,
  userId: string,
  roles: string[],
  id: string,
  data: { newQuantity?: number; physicalCount?: number; reason: string; writeOffType?: string },
) {
  assertPharmacyAdmin(roles, 'adjust stock counts');
  const batch = await prisma.drugBatch.findFirst({
    where: { id, tenantId },
    include: { drug: { select: { id: true, drugName: true, category: true } } },
  });
  if (!batch) throw AppError.notFound('Drug batch not found');

  const target = data.newQuantity ?? data.physicalCount;
  if (target == null) throw AppError.badRequest('Provide the corrected quantity (newQuantity or physicalCount)');
  if (target < 0) throw AppError.badRequest('Corrected quantity cannot be negative');

  const from = batch.quantityInStock;
  const delta = target - from;

  const updated = await prisma.drugBatch.update({
    where: { id },
    data: { quantityInStock: target },
    include: {
      drug: { select: { id: true, drugName: true, category: true } },
      supplier: { select: { id: true, name: true } },
    },
  });
  // 349: the correction as a signed movement, so the ledger still closes at live stock.
  await recordDrugStockMovement(prisma, {
    tenantId, drugId: batch.drugId, drugBatchId: id, movementType: 'adjustment', quantity: delta,
    referenceType: 'stock_adjustment', referenceId: id,
    unitCost: batch.purchasePrice != null ? Number(batch.purchasePrice) : null,
    performedBy: userId, notes: data.reason,
  });

  // G-12: a reduction for damage / expiry / write-off is a write-off, and the
  // credit taken on those units must be reversed under section 17(5)(h). Best
  // effort — a failure here must never undo the count correction itself.
  let writeOff: { id: string; taxToReverse: number } | null = null;
  const writeOffType = delta < 0 ? writeOffTypeFor(data.writeOffType, data.reason) : null;
  if (writeOffType) {
    try {
      const fullBatch = await prisma.drugBatch.findFirst({
        where: { id, tenantId },
        include: {
          supplier: { select: { gstNumber: true, stateCode: true } },
          drug: { select: { taxPercent: true } },
        },
      });
      const tax = inputTaxToReverse(
        fullBatch ?? batch,
        -delta,
        await homeStateCode(tenantId),
        await drugRateWhenReceived(tenantId, fullBatch ?? batch, fullBatch?.drug?.taxPercent),
      );
      const row = await prisma.drugStockWriteOff.create({
        data: {
          tenantId,
          drugId: batch.drugId,
          drugBatchId: id,
          drugName: batch.drug?.drugName ?? null,
          batchNumber: batch.batchNumber,
          supplierId: batch.supplierId,
          writeOffType,
          quantity: -delta,
          reason: data.reason,
          taxableValue: tax.taxableValue,
          gstPercent: tax.gstPercent,
          inputCgst: tax.cgst,
          inputSgst: tax.sgst,
          inputIgst: tax.igst,
          purchaseInvoiceNo: batch.invoiceNumber,
          performedBy: userId,
        },
        select: { id: true },
      });
      writeOff = { id: row.id, taxToReverse: tax.taxAmount };
    } catch (err) {
      logger.error({ err, tenantId, batchId: id }, 'Could not record the stock write-off for GST reversal');
    }
  }

  const adjustSnap = drugStockAuditValues(
    [{ drugBatchId: id, batchNumber: batch.batchNumber, drugName: batch.drug?.drugName, before: from, after: target, unitCost: batch.purchasePrice }],
    {
      movementType: writeOffType ? 'write_off' : 'adjustment',
      // A write-off is its own record; a plain correction has no document.
      documentNumber: writeOff ? `Write-off ${writeOff.id.slice(0, 8).toUpperCase()}` : null,
      referenceType: writeOff ? 'drug_stock_write_off' : 'stock_adjustment',
      referenceId: writeOff?.id ?? id,
    },
  );
  await safePharmacyAudit({
    tenantId,
    userId,
    action: 'adjust',
    entityType: 'drug_batch',
    entityId: id,
    description: `Stock adjustment: ${batch.drug?.drugName ?? 'drug'} (batch ${batch.batchNumber}) ${from} → ${target} (${delta >= 0 ? '+' : ''}${delta})`,
    // Gap 303: before/after quantity AND value at purchase cost.
    oldValues: { quantityInStock: from, ...adjustSnap.oldValues },
    newValues: {
      ...adjustSnap.newValues,
      type: 'stock_adjustment',
      from,
      to: target,
      delta,
      reason: data.reason,
      physicalCount: data.physicalCount ?? null,
      drugName: batch.drug?.drugName ?? null,
      batchNumber: batch.batchNumber,
      writeOffType,
      writeOffId: writeOff?.id ?? null,
      inputTaxToReverse: writeOff?.taxToReverse ?? null,
    },
  });

  logger.info({ tenantId, batchId: id, from, to: target, delta }, 'Drug batch stock adjusted');
  return { batch: updated, from, to: target, delta, writeOff };
}

/**
 * G4: stock discrepancy report — every manual count correction in the window,
 * filterable by date range and drug. Reads the tagged AuditLog rows so it shows
 * who changed what, from/to and why.
 */
export async function getStockAdjustments(
  tenantId: string,
  query: { fromDate?: string; toDate?: string; drugId?: string; page?: number; limit?: number },
) {
  const page = query.page && query.page > 0 ? query.page : 1;
  const limit = query.limit && query.limit > 0 ? Math.min(query.limit, 200) : 50;
  const skip = (page - 1) * limit;

  const where: any = {
    tenantId,
    entityType: 'drug_batch',
    newValues: { path: ['type'], equals: 'stock_adjustment' },
  };
  if (query.fromDate || query.toDate) {
    where.createdAt = {};
    if (query.fromDate) where.createdAt.gte = new Date(query.fromDate);
    if (query.toDate) where.createdAt.lte = new Date(query.toDate);
  }

  // Optional drug filter: restrict to batches of that drug.
  if (query.drugId) {
    const batchIds = await prisma.drugBatch.findMany({
      where: { tenantId, drugId: query.drugId },
      select: { id: true },
    });
    where.entityId = { in: batchIds.map((b) => b.id) };
  }

  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { id: true, firstName: true, lastName: true } } },
    }),
    prisma.auditLog.count({ where }),
  ]);

  const items = rows.map((row) => {
    const nv = (row.newValues ?? {}) as Record<string, unknown>;
    return {
      id: row.id,
      batchId: row.entityId,
      drugName: (nv.drugName as string) ?? null,
      batchNumber: (nv.batchNumber as string) ?? null,
      from: (nv.from as number) ?? null,
      to: (nv.to as number) ?? null,
      delta: (nv.delta as number) ?? null,
      physicalCount: (nv.physicalCount as number | null) ?? null,
      reason: (nv.reason as string) ?? null,
      // G-12: set when the reduction was booked as a write-off.
      writeOffType: (nv.writeOffType as string | null) ?? null,
      inputTaxToReverse: (nv.inputTaxToReverse as number | null) ?? null,
      user: row.user ? `${row.user.firstName} ${row.user.lastName ?? ''}`.trim() : null,
      createdAt: row.createdAt,
    };
  });

  return { items, total, page, limit };
}

/**
 * G4: reconcile a physical stock-take. Staff submit the physically counted
 * quantity for a set of batches; for each batch where the count differs from the
 * system quantity the variance is applied as a normal audited stock adjustment
 * (so it appears in the same discrepancy report and carries who / from → to /
 * reason / timestamp). Batches whose count matches are left untouched. Processing
 * is per-line resilient — one bad batch never aborts the whole count sheet — and
 * the response summarises matched vs adjusted, the net unit delta and the value
 * impact (delta × selling price) so the shrinkage/surplus is visible at a glance.
 */
export async function reconcileStockTake(
  tenantId: string,
  userId: string,
  roles: string[],
  data: StockTakeReconcileInput,
) {
  assertPharmacyAdmin(roles, 'reconcile a physical stock-take');

  const batchIds = data.lines.map((l) => l.batchId);
  const batches = await prisma.drugBatch.findMany({
    where: { id: { in: batchIds }, tenantId },
    include: { drug: { select: { drugName: true, category: true } } },
  });
  const byId = new Map(batches.map((b) => [b.id, b]));

  let matched = 0;
  let adjusted = 0;
  let failed = 0;
  let netDelta = 0;
  let valueDelta = 0;
  const results: Array<{
    batchId: string;
    drugName: string | null;
    batchNumber: string | null;
    system: number;
    counted: number;
    delta: number;
    valueDelta: number;
    status: 'matched' | 'adjusted' | 'error';
    message?: string;
  }> = [];

  for (const line of data.lines) {
    const b = byId.get(line.batchId);
    if (!b) {
      failed++;
      results.push({
        batchId: line.batchId,
        drugName: null,
        batchNumber: null,
        system: 0,
        counted: line.countedQuantity,
        delta: 0,
        valueDelta: 0,
        status: 'error',
        message: 'Batch not found',
      });
      continue;
    }

    const system = b.quantityInStock;
    const counted = line.countedQuantity;
    const delta = counted - system;
    const lineValueDelta = r2(delta * Number(b.sellingPrice ?? 0));
    const base = {
      batchId: b.id,
      drugName: b.drug?.drugName ?? null,
      batchNumber: b.batchNumber,
      system,
      counted,
      delta,
      valueDelta: lineValueDelta,
    };

    // No variance → nothing to correct, but it counts as verified.
    if (delta === 0) {
      matched++;
      results.push({ ...base, status: 'matched' });
      continue;
    }

    try {
      // Reuse the single-batch path so every variance is audited identically and
      // shows up in the existing stock-adjustment / discrepancy report.
      await adjustBatchStock(tenantId, userId, roles, b.id, {
        physicalCount: counted,
        reason: line.reason?.trim() || `${data.reason.trim()} (stock-take)`,
      });
      adjusted++;
      netDelta += delta;
      valueDelta += lineValueDelta;
      results.push({ ...base, status: 'adjusted' });
    } catch (err) {
      failed++;
      results.push({
        ...base,
        status: 'error',
        message: err instanceof Error ? err.message : 'Failed to apply this correction',
      });
    }
  }

  logger.info(
    { tenantId, total: data.lines.length, matched, adjusted, failed, netDelta },
    'Physical stock-take reconciled',
  );
  return {
    total: data.lines.length,
    matched,
    adjusted,
    failed,
    netDelta,
    valueDelta: r2(valueDelta),
    results,
  };
}

/**
 * G12: advance an IP prescription through the ward→pharmacy fulfilment
 * lifecycle (ordered → preparing → ready → collected). Independent of the
 * clinical dispensing status so the ward can track "is my order ready yet".
 */
export async function setPrescriptionPharmacyStatus(
  tenantId: string,
  userId: string,
  prescriptionId: string,
  status: 'ordered' | 'preparing' | 'ready' | 'collected',
) {
  const rx = await prisma.prescription.findFirst({
    where: { id: prescriptionId, tenantId },
    select: { id: true, pharmacyStatus: true },
  });
  if (!rx) throw AppError.notFound('Prescription not found');

  const updated = await prisma.prescription.update({
    where: { id: prescriptionId },
    data: { pharmacyStatus: status },
    select: { id: true, pharmacyStatus: true },
  });

  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'dispensing_record',
    entityId: prescriptionId,
    description: `Pharmacy order status: ${rx.pharmacyStatus ?? 'ordered'} → ${status}`,
    oldValues: { pharmacyStatus: rx.pharmacyStatus },
    newValues: { pharmacyStatus: status },
  });

  return updated;
}

/**
 * All medicines dispensed to IP (admitted) patients — i.e. billed onto a
 * hospital IP bill (admission-scoped), NOT sold at the pharmacy counter. This is
 * the ward-wide "medicines sent to IP" list. Backed by DispensingRecord whose
 * billId points to an admission bill.
 */
export async function getIpDispensedMedicines(
  tenantId: string,
  query: {
    patientId?: string;
    wardId?: string;
    fromDate?: string;
    toDate?: string;
    limit?: number;
    admissionType?: string;
  },
) {
  const take = Math.min(query.limit ?? 200, 500);
  const dispensedAt: any = {};
  if (query.fromDate) dispensedAt.gte = new Date(query.fromDate);
  if (query.toDate) dispensedAt.lte = new Date(query.toDate);

  const records = await prisma.dispensingRecord.findMany({
    where: {
      tenantId,
      // A voided sale dispensed nothing — the row survives only for the
      // controlled-drug register.
      cancelledAt: null,
      billId: { not: null },
      ...(query.patientId ? { patientId: query.patientId } : {}),
      ...(query.fromDate || query.toDate ? { dispensedAt } : {}),
    },
    select: {
      id: true, quantityDispensed: true, saleUnit: true, unitPrice: true, lineTotal: true,
      isTto: true, dispensedAt: true, billId: true,
      patient: { select: { id: true, mrn: true, firstName: true, lastName: true } },
      drugBatch: { select: { batchNumber: true, drug: { select: { drugName: true, category: true, dosageForm: true, looseUnitLabel: true } } } },
      dispenser: { select: { firstName: true, lastName: true } },
    },
    orderBy: { dispensedAt: 'desc' },
    take: take * 2, // over-fetch; we filter to IP (admission) bills next
  });

  // Keep only records billed to an IP (admission-scoped) bill.
  const billIds = [...new Set(records.map((r) => r.billId).filter(Boolean) as string[])];
  const bills = billIds.length
    ? await prisma.bill.findMany({
        where: {
          id: { in: billIds },
          admissionId: { not: null },
          ...(query.wardId ? { admission: { wardId: query.wardId } } : {}),
        },
        select: {
          id: true, billNumber: true, status: true,
          admission: { select: { id: true, ward: { select: { name: true } }, bed: { select: { bedNumber: true } }, status: true } },
        },
      })
    : [];
  const billMap = new Map(bills.map((b) => [b.id, b]));

  // Emergency / Day Care are the SAME IP flow with a different tag, so they are
  // already in this list — but without the tag the pharmacy could not tell an
  // emergency case apart from a planned one, or filter to it.
  const admissionIds = [
    ...new Set(bills.map((b) => b.admission?.id).filter(Boolean) as string[]),
  ];
  const typeById = admissionIds.length
    ? new Map(
        (
          await prisma.$queryRaw<{ id: string; admission_type: string | null }[]>`
            SELECT id, admission_type FROM admissions WHERE id IN (${Prisma.join(admissionIds)})
          `
        ).map((r) => [r.id, normalizeAdmissionType(r.admission_type)]),
      )
    : new Map<string, string>();

  const rows = records
    .filter((r) => r.billId && billMap.has(r.billId))
    .slice(0, take)
    .map((r) => {
      const bill = billMap.get(r.billId!)!;
      return {
        id: r.id,
        dispensedAt: r.dispensedAt.toISOString(),
        drugName: r.drugBatch.drug?.drugName ?? 'Drug',
        dosageForm: r.drugBatch.drug?.dosageForm ?? null,
        looseUnitLabel: r.drugBatch.drug?.looseUnitLabel ?? null,
        batchNumber: r.drugBatch.batchNumber,
        quantity: r.quantityDispensed,
        saleUnit: r.saleUnit ?? 'loose',
        unitPrice: Number(r.unitPrice ?? 0),
        lineTotal: Number(r.lineTotal ?? 0),
        isTto: r.isTto,
        patient: r.patient,
        dispensedBy: r.dispenser ? `${r.dispenser.firstName} ${r.dispenser.lastName ?? ''}`.trim() : null,
        bill: { id: bill.id, billNumber: bill.billNumber, status: bill.status },
        ward: bill.admission?.ward?.name ?? null,
        bed: bill.admission?.bed?.bedNumber ?? null,
        admissionId: bill.admission?.id ?? null,
        admissionType: bill.admission?.id ? (typeById.get(bill.admission.id) ?? 'ip') : 'ip',
      };
    });

  const filtered = query.admissionType
    ? rows.filter((r) => r.admissionType === query.admissionType)
    : rows;
  const totalAmount = Math.round(filtered.reduce((s, r) => s + r.lineTotal, 0) * 100) / 100;
  return { rows: filtered, count: filtered.length, totalAmount };
}

export async function getExpiringBatches(tenantId: string, query: GetExpiringBatchesQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const days = query.days ?? 30;
  const thresholdDate = new Date();
  thresholdDate.setDate(thresholdDate.getDate() + days);

  const where: any = {
    tenantId,
    isExpired: false,
    isRecalled: false,
    quantityInStock: { gt: 0 },
    expiryDate: { lte: thresholdDate },
  };

  const [batches, total] = await Promise.all([
    prisma.drugBatch.findMany({
      where,
      skip,
      take,
      include: {
        drug: { select: { id: true, drugName: true, category: true, genericName: true, strength: true } },
        supplier: { select: { id: true, name: true } },
      },
      orderBy: { expiryDate: 'asc' },
    }),
    prisma.drugBatch.count({ where }),
  ]);

  return { batches, total, page, limit };
}

// ============================================================
// Dispensing
// ============================================================

// Best-effort notification helper (failures must not break dispense)
async function safePharmacyNotify(params: {
  tenantId: string;
  userId: string;
  title: string;
  message: string;
  referenceType?: string;
  referenceId?: string;
}) {
  try {
    await prisma.notification.create({
      data: {
        tenantId: params.tenantId,
        userId: params.userId,
        title: params.title,
        message: params.message,
        notificationType: 'general',
        channel: 'in_app',
        referenceType: params.referenceType,
        referenceId: params.referenceId,
      },
    });
  } catch (err) {
    logger.warn({ err, ...params }, 'Failed to dispatch pharmacy notification');
  }
}

// Recomputes a prescription's status based on its items' dispensed totals.
// Called from inside the dispense transaction so the queue is always coherent.
async function recomputePrescriptionStatus(
  tx: typeof prisma,
  prescriptionId: string,
) {
  const rx = await tx.prescription.findUnique({
    where: { id: prescriptionId },
    include: {
      prescriptionItems: {
        include: {
          // A voided sale dispensed nothing, so the prescription goes back
          // to needing it — the row is kept only for the register.
          dispensingRecords: { where: { cancelledAt: null }, select: { quantityDispensed: true } },
        },
      },
    },
  });
  if (!rx || rx.status === 'cancelled') return;

  let totalOrderedItems = 0;
  let fullyDispensedItems = 0;
  let anyDispensed = false;

  for (const it of rx.prescriptionItems) {
    totalOrderedItems += 1;
    const dispensed = it.dispensingRecords.reduce(
      (sum, r) => sum + r.quantityDispensed,
      0,
    );
    if (dispensed > 0) anyDispensed = true;
    // Only "fully" dispensed if the prescription item has an explicit quantity
    // and dispensed total >= ordered quantity.
    if (it.quantity != null && dispensed >= it.quantity) {
      fullyDispensedItems += 1;
    } else if (it.quantity == null && dispensed > 0) {
      // No explicit quantity means PRN / continuous — treat any dispense as
      // fulfilled for queue-clearing purposes.
      fullyDispensedItems += 1;
    } else if (dispensed > 0 && it.drugId) {
      // Short dispense: the pharmacist handed over everything on hand but stock
      // ran short of the ordered quantity. If NO sellable stock of this drug
      // remains, the line is as fulfilled as it can be — count it as done so it
      // leaves the pending queue instead of sticking at "partially dispensed"
      // forever. It reverts automatically if the drug is restocked (this
      // recompute runs again on the next dispense).
      const avail = await tx.drugBatch.aggregate({
        where: { tenantId: rx.tenantId, drugId: it.drugId, isExpired: false, isRecalled: false },
        _sum: { quantityInStock: true },
      });
      if ((avail._sum.quantityInStock ?? 0) <= 0) fullyDispensedItems += 1;
    }
  }

  let nextStatus: 'active' | 'partially_dispensed' | 'dispensed' = 'active';
  if (totalOrderedItems > 0 && fullyDispensedItems === totalOrderedItems) {
    nextStatus = 'dispensed';
  } else if (anyDispensed) {
    nextStatus = 'partially_dispensed';
  }

  if (nextStatus !== rx.status) {
    await tx.prescription.update({
      where: { id: prescriptionId },
      data: { status: nextStatus },
    });
  }

  return { nextStatus, prev: rx.status };
}

// Resolves the unit price to bill for a dispense. Strictly the HOSPITAL's own
// price — never the platform catalog MRP. Preference order, all tenant-owned:
//   1. the batch's selling price (the real price for the stock actually used),
//   2. the hospital's formulary default price,
//   3. the batch purchase price (cost) as a last resort.
// This keeps every hospital's pricing independent (1000+ tenants can each price
// the same drug differently) and unaffected by catalog refreshes.
function pickDispenseUnitPrice(batch: {
  sellingPrice: any;
  purchasePrice: any;
  drug?: { price?: any } | null;
}) {
  const formularyPrice = batch.drug?.price;
  return Number(batch.sellingPrice ?? formularyPrice ?? batch.purchasePrice ?? 0);
}

// Auto-link a dispense to the patient's draft bill on the same visit. Idempotent
// on (billId, referenceType, referenceId).
export async function autoLinkDispenseToBill(
  tx: typeof prisma,
  tenantId: string,
  dispensingId: string,
) {
  let settleAfter: string | null = null;
  try {
    // Resolved here rather than inside the write, so a settings read cannot
    // fail the dispense this is attached to.
    const linkTaxResolver = await taxResolverFor(tenantId);
    const record = await tx.dispensingRecord.findFirst({
      where: { id: dispensingId, tenantId },
      include: {
        prescription: { select: { visitId: true } },
        drugBatch: {
          select: {
            drug: {
              select: {
                drugName: true, category: true, price: true, isReimbursable: true,
                taxPercent: true, hsnCode: true, gstTreatment: true,
                ...UNIT_SELECT,
              },
            },
            sellingPrice: true,
            purchasePrice: true,
            batchNumber: true,
          },
        },
      },
    });
    if (!record || !record.prescription?.visitId) return;
    const visitId = record.prescription.visitId;
    // G2: scope the IP ledger to the admission (Visit 1:1 Admission). OP visits
    // have no admission → stays null.
    const adm = await tx.admission.findFirst({ where: { tenantId, visitId }, orderBy: { admissionDate: 'desc' }, select: { id: true } });

    let bill = await tx.bill.findFirst({
      where: { tenantId, visitId, status: 'draft' },
    });
    if (!bill) {
      const billNumber = `BILL-${Date.now()}`;
      bill = await tx.bill.create({
        data: {
          tenantId,
          billNumber,
          patientId: record.patientId,
          visitId,
          admissionId: adm?.id ?? null,
          billDate: new Date(),
          status: 'draft',
        },
      });
    } else if (!bill.admissionId && adm) {
      bill = await tx.bill.update({ where: { id: bill.id }, data: { admissionId: adm.id } });
    }

    const existing = await tx.billItem.findFirst({
      where: {
        billId: bill.id,
        referenceType: 'dispensing_record',
        referenceId: dispensingId,
      },
    });
    if (existing) return;

    const unit = pickDispenseUnitPrice(record.drugBatch as any);
    const drugName = (record.drugBatch as any)?.drug?.drugName ?? 'Medication';
    const batchTag = (record.drugBatch as any)?.batchNumber ? ` (Batch ${(record.drugBatch as any).batchNumber})` : '';

    // This line used to carry NO tax fields at all — both defaulted to zero —
    // so every OP prescription dispensed through createDispense produced a
    // pharmacy line with no recorded GST. Not exempt, not zero-rated: simply
    // unrecorded, and silently inconsistent with the five other paths that
    // billed the same medicine.
    //
    // Whether it is exempt depends on the patient. An admission was already
    // being resolved here to stamp admissionId onto the bill; that same fact
    // now decides the tax.
    const drugForTax = (record.drugBatch as any)?.drug ?? {};
    const linkPriced = linkTaxResolver.price(
      {
        kind: supplyKindForInventoryCategory(drugForTax.category),
        // G-1: one precedence everywhere — line override, item rate, HSN default.
        ...itemTaxContext(drugForTax),
        taxInclusive: true,
        patientAdmitted: !!adm,
        issuedForTreatment: !!adm,
        // TTO — the patient carries it out, so it is a supply TO them rather
        // than part of the treatment and does not join the composite. The
        // engine still lets `dischargeMedicinesTaxable` have the last word,
        // which is the hospital's answer to decision 2.
        isTakeHome: record.isTto === true,
      },
      { unitPrice: unit, quantity: record.quantityDispensed },
    );

    // 345: the bill names the same unit as the stock list and the ledger.
    const linkUnits = qtyUnitsOf((record.drugBatch as any)?.drug);
    await tx.billItem.create({
      data: {
        billId: bill.id,
        description: `${drugName}${batchTag} — ${formatQty(record.quantityDispensed, linkUnits)}`,
        qtyUnits: { ...linkUnits },
        category: 'pharmacy',
        quantity: record.quantityDispensed,
        unitPrice: unit,
        ...billItemTaxFields(linkPriced),
        referenceType: 'dispensing_record',
        referenceId: dispensingId,
        isAutoPulled: true,
        isReimbursable: (record.drugBatch as any)?.drug?.isReimbursable ?? null,
      },
    });

    // Header derived from the lines after this commits — see
    // settlePharmacyBillHeader. The in-place sum here ignored tax entirely,
    // which was consistent with a line that carried none and is not any more.
    settleAfter = bill.id;
  } catch (err) {
    logger.warn({ err, dispensingId }, 'Failed to auto-link dispense to bill');
  }
  await settlePharmacyBillHeader(settleAfter);
}

export async function createDispense(tenantId: string, userId: string, data: CreateDispenseInput) {
  // Validate the drug batch exists and has enough stock.
  const drugBatch = await prisma.drugBatch.findFirst({
    where: { id: data.drugBatchId, tenantId },
    include: {
      drug: {
        select: {
          drugName: true,
          price: true,
          isNarcotic: true,
          isLifeSaving: true,
          // Read by the controlled-drug gate.
          schedule: true,
          controlledClass: true,
          vaultControlled: true,
          // #262: the rate this dispense would be billed at.
          category: true,
          taxPercent: true,
          hsnCode: true,
          gstTreatment: true,
          // 345: how the quantity reads.
          ...UNIT_SELECT,
        },
      },
    },
  });

  if (!drugBatch) {
    throw AppError.notFound('Drug batch not found');
  }

  if (isBatchExpired(drugBatch)) {
    throw AppError.badRequest('Cannot dispense from an expired batch');
  }

  if (drugBatch.isRecalled) {
    throw AppError.badRequest('Cannot dispense from a recalled batch');
  }

  // Controlled-drug gate. In the hospital's default mode this reproduces the old
  // hard block exactly; in inline mode it checks the requirements are satisfied
  // and lets the dispense finish here instead of ejecting the user to the NDPS
  // module. See modules/pharmacy/controlled-dispense.ts.
  const control = await checkControlledDispense(
    tenantId,
    drugBatch.drug,
    {
      userId,
      prescriptionId: data.prescriptionId,
      requireWitness: false,
      fromBatchStock: true,
    },
    'consumption workflow',
  );

  // The hospital dispenses at its own price (operational truth).
  const dispenseUnits = qtyUnitsOf(drugBatch.drug);
  if (drugBatch.quantityInStock < data.quantityDispensed) {
    throw AppError.badRequest(
      `Insufficient stock. Available: ${formatQty(drugBatch.quantityInStock, dispenseUnits)}, ` +
        `Requested: ${formatQty(data.quantityDispensed, dispenseUnits)}`,
    );
  }

  // #262: this dispense posts a charge to the visit's bill. Refused here, before
  // any stock moves, when the rate it would carry has been retired. An inpatient
  // whose medicine is exempt resolves to 0% and passes.
  if (data.prescriptionId) {
    const rxVisit = await prisma.prescription.findFirst({
      where: { id: data.prescriptionId, tenantId },
      select: { visitId: true },
    });
    if (rxVisit?.visitId) {
      const rateResolver = await taxResolverFor(tenantId);
      const admitted = !!(await prisma.admission.findFirst({
        where: { tenantId, visitId: rxVisit.visitId },
        select: { id: true },
      }));
      assertResolvedRateLegal(
        rateResolver,
        drugBatch.drug?.drugName ?? 'This medicine',
        rateResolver.determine({
          kind: supplyKindForInventoryCategory(drugBatch.drug?.category),
          ...itemTaxContext(drugBatch.drug),
          taxInclusive: true,
          patientAdmitted: admitted,
          issuedForTreatment: admitted,
        }),
      );
    }
  }

  // Validate patient exists
  const patient = await prisma.patient.findFirst({
    where: { id: data.patientId, tenantId },
  });

  if (!patient) {
    throw AppError.notFound('Patient not found');
  }

  // G7/3.3: IP credit gate on the ordinary dispense path too — an admitted cash
  // patient over deposit is held unless the drug is life-saving or clearance was
  // given. No-ops for OP/non-admitted patients (requiresClearance is false).
  if (!(data as any).override && !drugBatch.drug?.isLifeSaving) {
    const credit = await getPatientCreditStatus(tenantId, data.patientId);
    if (credit.requiresClearance) {
      throw AppError.badRequest(
        `Credit Limit Exceeded — Clearance Required. Running bill ₹${credit.billed.toFixed(2)} exceeds deposit ₹${credit.deposit.toFixed(2)}. Collect a top-up deposit or dispense with clearance.`,
      );
    }
  }

  // Create dispensing record, decrement stock, recompute Rx status, and
  // auto-link to the patient bill — all in one transaction so the queue,
  // inventory, prescription, and billing surfaces stay consistent.
  const result = await prisma.$transaction(async (tx) => {
    const record = await tx.dispensingRecord.create({
      data: {
        tenantId,
        prescriptionId: data.prescriptionId,
        prescriptionItemId: data.prescriptionItemId,
        patientId: data.patientId,
        drugBatchId: data.drugBatchId,
        quantityDispensed: data.quantityDispensed,
        qtyUnits: { ...dispenseUnits },
        dispensedBy: userId,
        notes: data.notes,
        // Controlled-drug co-sign, when the gate required one.
        witnessedById: control.witnessedById,
        witnessedAt: control.witnessedAt,
      },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
        drugBatch: {
          select: {
            id: true,
            batchNumber: true,
            drug: { select: { id: true, drugName: true, category: true } },
          },
        },
      },
    });

    // Decrement stock
    await tx.drugBatch.update({
      where: { id: data.drugBatchId },
      data: {
        quantityInStock: { decrement: data.quantityDispensed },
      },
    });
    // 349: the dispense's stock movement.
    await recordDrugStockMovement(tx, {
      tenantId, drugId: drugBatch.drugId, drugBatchId: data.drugBatchId, movementType: 'dispense',
      quantity: -data.quantityDispensed, referenceType: 'dispensing_record', referenceId: record.id,
      party: record.patient ? fullName(record.patient) : null, performedBy: userId,
    });

    // Mark prescription as partially_dispensed / dispensed based on totals
    await recomputePrescriptionStatus(tx as any, data.prescriptionId);

    // Auto-add a line item to the patient's draft bill
    await autoLinkDispenseToBill(tx as any, tenantId, record.id);

    return record;
  });

  // Post-commit notifications — never inside the transaction
  try {
    const rx = await prisma.prescription.findUnique({
      where: { id: data.prescriptionId },
      include: {
        patient: { select: { firstName: true, lastName: true, userId: true } },
        doctor: { select: { userId: true } },
      },
    });
    if (rx?.doctor?.userId) {
      const patientName = rx.patient ? `${rx.patient.firstName} ${rx.patient.lastName ?? ''}`.trim() : 'Patient';
      void safePharmacyNotify({
        tenantId,
        userId: rx.doctor.userId,
        title: 'Medication dispensed',
        message: `${result.drugBatch.drug.drugName} (${result.quantityDispensed}) dispensed to ${patientName}.`,
        referenceType: 'dispensing_record',
        referenceId: result.id,
      });
    }
    if (rx?.patient?.userId) {
      void safePharmacyNotify({
        tenantId,
        userId: rx.patient.userId,
        title: 'Your medication is ready',
        message: `${result.drugBatch.drug.drugName} (${result.quantityDispensed}) has been dispensed at the pharmacy.`,
        referenceType: 'dispensing_record',
        referenceId: result.id,
      });
    }
  } catch (err) {
    logger.warn({ err, dispensingId: result.id }, 'Pharmacy post-dispense notify failed');
  }

  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'dispensing_record',
    entityId: result.id,
    description: `Dispensed ${data.quantityDispensed} × ${drugBatch.drug.drugName} (batch ${drugBatch.batchNumber})`,
    // Gap 303: before/after quantity and value.
    ...(await (async () => {
      const snap = await drugStockAuditAfterCommit(
        tenantId,
        [{ drugBatchId: data.drugBatchId, delta: -data.quantityDispensed }],
        { movementType: 'dispense', referenceType: 'dispensing_record', referenceId: result.id },
      );
      return {
        oldValues: snap.oldValues,
        newValues: { ...snap.newValues, quantityDispensed: data.quantityDispensed, drugBatchId: data.drugBatchId },
      };
    })()),
  });

  logger.info(
    { tenantId, dispensingId: result.id, drugBatchId: data.drugBatchId, quantity: data.quantityDispensed },
    'Drug dispensed',
  );
  return result;
}

// ============================================================
// Counter billing (POS sale) — the "proper" pharmacy bill
// ============================================================
// Bills an entire cart as ONE invoice (Bill + BillItems + Payment) inside a
// single transaction. Supports:
//   • partial-of-prescription (sell fewer units than ordered),
//   • loose / sub-unit sales (break a strip — saleUnit='loose'),
//   • walk-in / OTC (no prescriptionId),
//   • free-typed quantities,
//   • GST-inclusive pricing with a per-item tax breakup,
//   • payment capture (amount tendered → change/balance).
// Stock and price are tracked per BASE unit; packSize converts packs→base units.

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Human-friendly, collision-free pharmacy invoice number: PH-YYYYMMDD-#### per
// tenant per day. Counter throughput is low enough that a count+1 is safe.
async function nextPharmacyInvoiceNumber(tx: typeof prisma, tenantId: string, attempt = 0) {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const prefix = `PH-${y}${m}${d}-`;
  // Base the next suffix on the HIGHEST existing number (not count()): count()+1
  // silently repeats a number the moment there is any gap in the sequence, and
  // the zero-padded suffix sorts lexicographically so `desc` gives us the max.
  const latest = await tx.bill.findFirst({
    where: { tenantId, billNumber: { startsWith: prefix } },
    orderBy: { billNumber: 'desc' },
    select: { billNumber: true },
  });
  const lastSeq = latest?.billNumber
    ? parseInt(latest.billNumber.split('-').pop() || '0', 10)
    : 0;
  // `attempt` steps the candidate forward on each retry so a collision against
  // the GLOBAL bill_number unique constraint (another tenant, or a concurrent
  // counter sale) is resolved by moving to the next free slot — a plain re-read
  // would keep proposing the same number because the count is tenant-scoped.
  return `${prefix}${String(lastSeq + 1 + attempt).padStart(4, '0')}`;
}

// Reusable per-tenant "Walk-in" customer so OTC sales (no patient selected)
// still attach to a Bill. Idempotent on the (tenantId, mrn) unique key.
const WALK_IN_MRN = 'WALK-IN';
async function getOrCreateWalkInPatient(tenantId: string): Promise<string> {
  const existing = await prisma.patient.findFirst({
    where: { tenantId, mrn: WALK_IN_MRN },
    select: { id: true },
  });
  if (existing) return existing.id;
  try {
    const created = await prisma.patient.create({
      data: { tenantId, mrn: WALK_IN_MRN, firstName: 'Walk-in', lastName: 'Customer', isNew: false },
      select: { id: true },
    });
    return created.id;
  } catch {
    // Lost a race on the unique key — re-read the row the other request created.
    const again = await prisma.patient.findFirst({
      where: { tenantId, mrn: WALK_IN_MRN },
      select: { id: true },
    });
    if (again) return again.id;
    throw AppError.badRequest('Could not resolve a walk-in customer for this sale');
  }
}


/**
 * How a medicine line is classified, in ONE place.
 *
 * The counter sale and the cart preview both go through here, so what the
 * cashier is shown before they take the money and what the receipt says
 * afterwards cannot drift apart. Two call sites resolving the same line their
 * own way is how a screen ends up disagreeing with the bill it produced.
 *
 * Prices are MRP — tax-inclusive — so the GST is dug OUT of the price rather
 * than added to it. A patient handing over the printed price has handed over
 * the printed price.
 */
export function priceMedicineLine(
  resolver: Awaited<ReturnType<typeof taxResolverFor>>,
  drug: {
    hsnCode?: string | null;
    taxPercent?: unknown;
    gstTreatment?: string | null;
    category?: string | null;
  } | null | undefined,
  money: { unitPrice: number; quantity: number; discountAmount?: number },
  /**
   * The supply facts the drug cannot know: a rate typed on the line, and
   * whether the patient is admitted (G-6 — the composite exemption is applied
   * here, on the server, not trusted from the counter).
   */
  supply: {
    manualRatePercent?: number | null;
    patientAdmitted?: boolean;
    issuedForTreatment?: boolean;
    isTakeHome?: boolean;
  } = {},
) {
  return resolver.price(
    {
      kind: supplyKindForInventoryCategory(drug?.category ?? 'drug'),
      // G-1: line override, then the item's own rate, then the HSN default. A
      // bare 0 on the drug is still the absence of an answer, not a nil rating.
      ...itemTaxContext(drug, supply.manualRatePercent),
      taxInclusive: true,
      patientAdmitted: supply.patientAdmitted,
      issuedForTreatment: supply.issuedForTreatment,
      isTakeHome: supply.isTakeHome,
    },
    money,
  );
}

/**
 * Price a cart WITHOUT selling it.
 *
 * The POS used to work its own tax out in the browser, falling back to a bare
 * 12% for any drug with no rate — which is not a rate any medicine carries
 * after GST 2.0, and was the common case rather than the rare one. The cashier
 * was quoting one figure and the receipt printing another.
 *
 * This runs the SAME resolver the sale runs, so the quote is the bill. It reads
 * stock and prices; it writes nothing, and it deliberately does not enforce the
 * controlled-drug or stock gates — refusing to quote a line is the sale's job,
 * and a preview that threw would leave the cashier with a blank screen instead
 * of a cart.
 */
export async function previewPharmacySale(
  tenantId: string,
  data: {
    /** G-6: an admitted patient's quote must carry the same exemption as the sale. */
    patientId?: string | null;
    isTto?: boolean;
    items: Array<{
      drugBatchId: string;
      quantity: number;
      saleUnit?: 'pack' | 'loose';
      unitPrice?: number;
      discountPercent?: number;
    }>;
  },
) {
  const resolver = await taxResolverFor(tenantId);
  const previewAdmitted = data.patientId
    ? !!(await prisma.admission.findFirst({
        where: { tenantId, patientId: data.patientId, status: ACTIVE_ADMISSION_STATUS },
        select: { id: true },
      }))
    : false;
  const lines = [] as Array<
    Record<string, unknown> & {
      drugName: string;
      taxRatePercent: number;
      requiresTaxResolution: boolean;
      hsnSacCode: string | null;
      rateSource: string;
    }
  >;

  for (const item of data.items ?? []) {
    const batch = await prisma.drugBatch.findFirst({
      where: { id: item.drugBatchId, tenantId },
      include: {
        drug: {
          select: {
            drugName: true, price: true, taxPercent: true, hsnCode: true,
            gstTreatment: true, category: true,
            ...UNIT_SELECT,
          },
        },
      },
    });
    // A line the cart knows about and the database does not is the cashier's
    // problem at checkout, not the preview's. Skipped rather than thrown.
    if (!batch) continue;

    const packSize = batch.drug?.packSize && batch.drug.packSize > 0 ? batch.drug.packSize : 1;
    const saleUnit = item.saleUnit ?? 'pack';
    const baseQty =
      saleUnit === 'loose' ? Math.round(item.quantity) : Math.round(item.quantity) * packSize;
    if (baseQty <= 0) continue;

    const unitPrice = item.unitPrice != null ? item.unitPrice : pickDispenseUnitPrice(batch as any);
    const gross = round2(unitPrice * baseQty);
    const discAmt = round2(gross * ((item.discountPercent ?? 0) / 100));
    const priced = priceMedicineLine(
      resolver,
      batch.drug,
      { unitPrice, quantity: baseQty, discountAmount: discAmt },
      { patientAdmitted: previewAdmitted, issuedForTreatment: previewAdmitted, isTakeHome: data.isTto === true },
    );

    lines.push({
      drugBatchId: batch.id,
      drugName: batch.drug?.drugName ?? 'Medication',
      quantity: baseQty,
      // 345: the words the bill, the ledger and the stock list will print.
      quantityText: formatDrugQty(baseQty, batch.drug),
      availableText: formatDrugQty(batch.quantityInStock, batch.drug),
      unitPrice,
      discountAmount: discAmt,
      rateSource: priced.determination.source,
      hsnSacCode: priced.determination.hsnSacCode ?? null,
      gstTreatment: priced.determination.treatment,
      taxRatePercent: priced.determination.ratePercent,
      taxableValue: priced.money.taxableValue,
      taxAmount: priced.money.taxAmount,
      cgstAmount: priced.money.cgst,
      sgstAmount: priced.money.sgst,
      igstAmount: priced.money.igst,
      totalAmount: priced.money.totalAmount,
      // Plain words for why, so a cashier asked "why no GST on this?" has one.
      taxReason: priced.determination.reason,
      requiresTaxResolution: priced.determination.requiresResolution,
    });
  }

  const sum = (k: string) => round2(lines.reduce((t, l) => t + Number(l[k] ?? 0), 0));

  // The same two refusals the sale itself applies, reported rather than thrown.
  //
  // A preview that threw would empty the cart the cashier is still building.
  // But finding out at "Generate Bill" that a medicine cannot be billed, with
  // the patient standing at the counter, is worse — so the reason travels with
  // the preview and the screen can say so while there is still time to fix it.
  const blockers: string[] = [];
  const unclassified = lines.filter((l) => l.requiresTaxResolution);
  if (unclassified.length > 0) {
    blockers.push(
      `${unclassified.length} item(s) have no GST classification: ` +
        `${unclassified.slice(0, 3).map((l) => l.drugName).join(', ')}` +
        `${unclassified.length > 3 ? '…' : ''}. This sale cannot be billed until they are classified.`,
    );
  }
  // #262: the same words the sale refuses with, so the counter reads one message.
  const retiredRates: RetiredRateItem[] = lines
    .filter((l) => l.taxRatePercent > 0 && !resolver.isLegalRate(l.taxRatePercent))
    .map((l) => ({
      drugName: l.drugName, ratePercent: l.taxRatePercent, hsnCode: l.hsnSacCode, source: l.rateSource,
    }));
  const retiredBlock = retiredRateMessage(retiredRates, resolver.describeLegalRates());
  if (retiredBlock) blockers.push(retiredBlock);

  return {
    lines,
    /** Reasons this cart cannot be billed as it stands. Empty is the normal case. */
    blockers,
    /** #262: the items behind a retired-rate block, for the screen to mark. */
    retiredRates,
    totals: {
      taxableValue: sum('taxableValue'),
      cgstAmount: sum('cgstAmount'),
      sgstAmount: sum('sgstAmount'),
      igstAmount: sum('igstAmount'),
      taxAmount: sum('taxAmount'),
      totalAmount: sum('totalAmount'),
    },
  };
}

export async function createPharmacySale(
  tenantId: string,
  userId: string,
  data: CreatePharmacySaleInput,
) {
  // Resolve the patient. A Bill is always patient-scoped, so a walk-in / OTC
  // sale (no patientId) is billed against the tenant's reusable "Walk-in" patient.
  let patientId: string;
  if (data.patientId) {
    const patient = await prisma.patient.findFirst({
      where: { id: data.patientId, tenantId },
      select: { id: true },
    });
    if (!patient) throw AppError.notFound('Patient not found');
    patientId = patient.id;
  } else {
    patientId = await getOrCreateWalkInPatient(tenantId);
  }

  if (data.prescriptionId) {
    const rx = await prisma.prescription.findFirst({
      where: { id: data.prescriptionId, tenantId },
      select: { id: true, prescriptionType: true },
    });
    if (!rx) throw AppError.notFound('Prescription not found');
    // IP medicines are billed to the hospital (IP) bill via the ward indent —
    // never sold/settled at the pharmacy counter (that would double-bill the
    // patient, once on the IP bill and once on a PH- invoice).
    if (rx.prescriptionType === 'ip') {
      throw AppError.badRequest(
        'IP medicines are billed to the patient\'s hospital (IP) bill, not at the pharmacy counter. Dispense this order from the Ward Indents queue — the charge is added to the IP bill automatically.',
      );
    }
  }

  // Automated compliance validation (spec Section 2) — hard-block a sale that
  // violates a Schedule rule (e.g. Schedule X with no prescription) before any
  // stock or money moves. Soft warnings (HSN/GST/Schedule H/H1) are surfaced by
  // the dedicated pre-check endpoint the POS calls.
  // A paper prescription captured at the counter backs the sale just as an
  // in-system one does. Validate it belongs to this hospital before it counts.
  if ((data as any).externalPrescriptionId) {
    const ext = await prisma.externalPrescription.findFirst({
      where: { id: (data as any).externalPrescriptionId, tenantId },
      select: { id: true },
    });
    if (!ext) throw AppError.notFound('Outside prescription not found');
  }

  const compliance = await checkSaleCompliance(tenantId, {
    items: data.items.map((i) => ({ drugBatchId: i.drugBatchId })),
    prescriptionId: data.prescriptionId,
    externalPrescriptionId: (data as any).externalPrescriptionId,
  });
  if (!compliance.ok) {
    throw AppError.badRequest(compliance.blockers.join(' '));
  }

  // G-6: the encounter comes from the patient's ACTIVE admission, decided here
  // on the server — never from what the counter screen believed. A walk-in has
  // no admission. The client may send the admission it saw; a mismatch means
  // the screen is stale, and the server's answer wins.
  const saleCredit = data.patientId ? await getPatientCreditStatus(tenantId, data.patientId) : null;
  const saleAdmissionId = saleCredit?.hasAdmission ? saleCredit.admissionId : null;
  // 344: only a sale that leaves money owing is "on credit".
  const creditReason = (data as { creditReason?: string | null }).creditReason?.trim() || null;

  // G7/3.3: IP credit gate for a counter sale billed to a named, admitted cash
  // patient over deposit — held unless EVERY line is life-saving or clearance was
  // given. Walk-in / OTC sales (no patientId) are exempt (never admitted).
  // G-6: it guards CREDIT, so a sale paid at the counter is not held by it —
  // refusing cash from an admitted patient was one of the bare 400s at IP sales.
  if (saleCredit && creditReason && !(data as any).override) {
    const credit = saleCredit;
    if (credit.requiresClearance) {
      const batchDrugs = await prisma.drugBatch.findMany({
        where: { tenantId, id: { in: data.items.map((i) => i.drugBatchId) } },
        select: { drug: { select: { isLifeSaving: true } } },
      });
      const allLifeSaving = batchDrugs.length > 0 && batchDrugs.every((b) => b.drug?.isLifeSaving);
      if (!allLifeSaving) {
        throw AppError.badRequest(
          `Credit Limit Exceeded — Clearance Required. Running bill ₹${credit.billed.toFixed(2)} exceeds deposit ₹${credit.deposit.toFixed(2)}. Collect a top-up deposit or sell with clearance.`,
        );
      }
    }
  }

  // G7: advance-deduction tender (IP only). Validate the patient has an active
  // admission with enough prepaid advance BEFORE settling part of the bill
  // against it. The actual deposit decrement happens inside the transaction.
  let advanceAdmissionId: string | null = null;
  if ((data.payments ?? []).some((p) => p.method === 'advance')) {
    if (!data.patientId) {
      throw AppError.badRequest('Advance deduction is only available for an admitted IP patient.');
    }
    const credit = await getPatientCreditStatus(tenantId, data.patientId);
    if (!credit.hasAdmission) {
      throw AppError.badRequest('Advance deduction requires an active IP admission.');
    }
    const requestedAdvance = round2(
      (data.payments ?? [])
        .filter((p) => p.method === 'advance')
        .reduce((s, p) => s + p.amount, 0),
    );
    if (requestedAdvance > credit.available + 0.01) {
      throw AppError.badRequest(
        `Insufficient advance balance. Available ₹${credit.available.toFixed(2)}.`,
      );
    }
    advanceAdmissionId = credit.admissionId;
  }

  // Schedule H2 policy, read once per sale rather than per line. Advisory by
  // default; only 'require' refuses.
  const { qrScanMode } = await getControlledDrugSettings(tenantId);

  // Resolved once for the whole sale, and OUTSIDE the transaction: the sale is
  // retried wholesale on a bill-number clash, and the masters must not be
  // re-read on every attempt.
  const saleTaxResolver = await taxResolverFor(tenantId);
  // Whether this hospital issues numbered GST documents at all. Read here for
  // the same reason as the resolver: the sale is retried wholesale on a
  // bill-number clash, and neither must be re-read on every attempt.
  const saleGstProfile = await getGstProfile(tenantId);
  // G-4: validated before anything is written, so a bad GSTIN is a readable
  // 400 and not a half-made sale.
  const saleBuyer = normalizeBuyer((data as { buyer?: BuyerInput | null }).buyer);

  // Gap 303: per-batch before/after for the sale's audit row, filled in the
  // transaction (reset on every retry so a rolled-back attempt leaves nothing).
  let saleStockLines: Array<{ drugBatchId: string; batchNumber: string; drugName: string; before: number; after: number; unitCost: unknown }> = [];
  let saleBillNumber: string | null = null;
  const runSaleTx = (attempt: number) => prisma.$transaction(async (tx) => {
    saleStockLines = [];
    // 1. Validate every line and pre-compute its economics.
    const lines = [] as Array<{
      batchId: string;
      batchNumber: string;
      drugName: string;
      prescriptionItemId: string | null;
      saleUnit: 'pack' | 'loose';
      baseQty: number;
      /** 345: how this line's base quantity reads, and what is snapshotted with it. */
      units: QtyUnits;
      unitPrice: number;
      discPct: number;
      discAmt: number;
      net: number;
      taxPct: number;
      scannedCode: string | null;
      taxAmt: number;
      /** Nothing established a tax position for this line — the gate refuses it. */
      requiresTaxResolution: boolean;
      /** Every GST column for this line, resolved once and written verbatim. */
      taxFields: ReturnType<typeof billItemTaxFields>;
      nonReturnable: boolean;
      expiry: Date | null;
      // Controlled-drug co-sign resolved per line by the gate.
      witnessedById: string | null;
      witnessedAt: Date | null;
    }>;

    // 345: base units already claimed on this bill, per batch. Two lines of one
    // batch (a strip and some loose tablets) used to be checked separately
    // against the full stock, and together could take more than it held.
    const claimed = new Map<string, number>();
    for (const item of data.items) {
      const batch = await tx.drugBatch.findFirst({
        where: { id: item.drugBatchId, tenantId },
        include: {
          drug: {
            select: {
              drugName: true,
              price: true,
              packSize: true,
              looseUnitLabel: true,
              // 345: the pack noun printed on the bill line.
              unitOfMeasurement: true,
              dosageForm: true,
              taxPercent: true,
              hsnCode: true,
              gstTreatment: true,
              category: true,
              isNarcotic: true,
              // Read by the controlled-drug gate.
              schedule: true,
              controlledClass: true,
              vaultControlled: true,
              requiresQrScan: true,
            },
          },
        },
      });
      if (!batch) throw AppError.notFound(`Drug batch ${item.drugBatchId} not found`);
      if (isBatchExpired(batch)) throw AppError.badRequest('Cannot sell from an expired batch');
      if (batch.isRecalled) throw AppError.badRequest('Cannot sell from a recalled batch');
      // A pharmacy sale needs its prescription and controlled-register entry,
      // but not a second staff witness. Clinical administration and residual
      // handling keep their separate witness controls.
      const lineControl = await checkControlledDispense(
        tenantId,
        batch.drug,
        {
          userId,
          prescriptionId: data.prescriptionId,
          externalPrescriptionId: (data as any).externalPrescriptionId,
          requireWitness: false,
          fromBatchStock: true,
        },
        'consumption workflow, not the counter',
      );

      // Schedule H2 — the Rule 96(6)-(7) pack check. Enforced here as well as in
      // checkSaleCompliance on purpose: a pre-check that disagrees with the gate
      // teaches people to click through warnings.
      const lineScan = (item as { scannedCode?: string | null }).scannedCode?.trim() || null;
      if (batch.drug?.requiresQrScan && !lineScan && qrScanMode === 'require') {
        throw AppError.badRequest(
          `${batch.drug.drugName} is a Schedule H2 formulation — scan the QR/barcode on the ` +
            'pack before dispensing it.',
        );
      }

      const packSize = batch.drug?.packSize && batch.drug.packSize > 0 ? batch.drug.packSize : 1;
      const saleUnit = item.saleUnit ?? 'pack';
      const units = qtyUnitsOf(batch.drug);
      // 345: half a strip is not "1.5 strips" rounded to 2 — it is loose tablets.
      if (!Number.isInteger(item.quantity)) {
        throw AppError.badRequest(
          `Enter a whole number of ${pluralUnit(2, saleUnit === 'loose' ? units.looseNoun : units.packNoun)} for ` +
            `${batch.drug?.drugName ?? 'this item'}.` +
            (saleUnit === 'pack' && units.packSize > 1 ? ` To sell part of a ${units.packNoun}, sell it by the ${units.looseNoun}.` : ''),
        );
      }
      // Loose sales must be whole sub-units; pack sales convert packs→base units.
      const baseQty = saleUnit === 'loose' ? item.quantity : item.quantity * packSize;
      if (baseQty <= 0) throw AppError.badRequest('Quantity must be at least one unit');
      const onThisBill = claimed.get(batch.id) ?? 0;
      if (batch.quantityInStock < onThisBill + baseQty) {
        throw AppError.badRequest(
          // 345: the words the stock list shows for the same batch.
          `Insufficient stock for ${batch.drug?.drugName ?? 'drug'}. Available: ` +
            `${formatQty(batch.quantityInStock, units)}` +
            `${onThisBill > 0 ? ` (${formatQty(onThisBill, units)} already on this bill)` : ''}, ` +
            `requested: ${formatQty(baseQty, units)}`,
        );
      }
      claimed.set(batch.id, onThisBill + baseQty);

      const unitPrice = item.unitPrice != null
        ? item.unitPrice
        : pickDispenseUnitPrice(batch as any);
      const gross = round2(unitPrice * baseQty);
      const discPct = item.discountPercent ?? 0;
      const discAmt = round2(gross * (discPct / 100));
      const net = round2(gross - discAmt);
      // Prices are MRP (tax-inclusive) → the GST is dug out of the price rather
      // than added to it.
      //
      // The rate used to fall back to a bare 12% when a drug had none. That is
      // not a rate any medicine carries after GST 2.0 — it invented tax on a
      // patient's bill, and 394 of the 430 drugs in this formulary have no rate
      // set, so it was the common case rather than the rare one. The rules
      // resolve it now: the drug's own rate, else its HSN code, else exempt.
      const salePriced = priceMedicineLine(
        saleTaxResolver,
        batch.drug,
        { unitPrice, quantity: baseQty, discountAmount: discAmt },
        // G-6: an admitted patient's medicine joins the composite supply of
        // their treatment; the engine applies the hospital's exemption setting
        // (and its take-home rule for a TTO).
        {
          patientAdmitted: !!saleAdmissionId,
          issuedForTreatment: !!saleAdmissionId,
          isTakeHome: data.isTto === true,
        },
      );
      const taxPct = salePriced.determination.ratePercent;
      const taxAmt = salePriced.money.taxAmount;

      lines.push({
        batchId: batch.id,
        batchNumber: batch.batchNumber,
        drugName: batch.drug?.drugName ?? 'Medication',
        scannedCode: lineScan,
        prescriptionItemId: item.prescriptionItemId ?? null,
        saleUnit,
        baseQty,
        units,
        unitPrice,
        discPct,
        discAmt,
        net,
        taxPct,
        taxAmt,
        /** Nothing established a tax position for this line — see the gate below. */
        requiresTaxResolution: salePriced.determination.requiresResolution,
        taxFields: billItemTaxFields(salePriced),
        nonReturnable: item.nonReturnable ?? false,
        expiry: batch.expiryDate ?? null,
        witnessedById: lineControl.witnessedById,
        witnessedAt: lineControl.witnessedAt,
      });
    }

    // The two gates finalizeBill applies, applied here too.
    //
    // A counter sale writes a paid bill directly and mints a real, numbered Tax
    // Invoice — but it never calls `finalizeBill`, so neither of that function's
    // refusals ever ran on it. The counter is the ONE place this hospital
    // charges tax at all, which made it the only issuing path with no gate:
    //
    //   * a line nothing had classified went out on a numbered document, and
    //   * a rate that is not a legal slab went with it. Five sellable drugs in
    //     this formulary still price at 10% or 12%; neither is a slab today.
    //
    // Checked here, before any payment row is written, so the whole transaction
    // rolls back and no money is taken against a document that cannot be filed.
    {
      const unclassified = lines.filter((l) => l.requiresTaxResolution);
      if (unclassified.length > 0) {
        const names = unclassified.slice(0, 3).map((l) => l.drugName).join(', ');
        throw AppError.badRequest(
          `${unclassified.length} item(s) on this sale have no GST classification: ${names}` +
            `${unclassified.length > 3 ? '…' : ''}. Set an HSN code on the medicine, or have its ` +
            'rate approved, before billing.',
        );
      }
      // #262: never billed at a retired rate, never moved to another one.
      const retired: RetiredRateItem[] = lines
        .filter((l) => l.taxPct > 0 && !saleTaxResolver.isLegalRate(l.taxPct))
        .map((l) => ({
          drugName: l.drugName,
          ratePercent: l.taxPct,
          hsnCode: (l.taxFields.hsnSacCode as string | null) ?? null,
          source: l.taxFields.rateSource,
        }));
      if (retired.length) throw retiredRateError(retired, saleTaxResolver.describeLegalRates());
    }

    // 2. Roll up the invoice totals.
    const subtotal = round2(lines.reduce((s, l) => s + l.unitPrice * l.baseQty, 0));
    const itemDiscount = round2(lines.reduce((s, l) => s + l.discAmt, 0));
    const itemTotal = round2(lines.reduce((s, l) => s + l.net, 0));

    // G2 sale-side: apply a bill-level discount on top of per-item discounts.
    // Percent is taken on the post-item-discount total, plus any flat amount,
    // capped at the total. GST is tax-inclusive in MRP, so scale the embedded
    // tax proportionally once the bill is discounted.
    const billDiscPct = (data as any).billDiscountPercent ?? 0;
    const billDiscFlat = (data as any).billDiscountAmount ?? 0;
    const billDiscount = round2(
      Math.min(itemTotal, round2(itemTotal * (billDiscPct / 100)) + billDiscFlat),
    );
    const exactTotal = round2(itemTotal - billDiscount);
    // Section 6.9: the grand total rounds to the nearest rupee and the
    // difference is stored as a visible round-off line. The counter screen has
    // shown a rounded figure for some time while the bill charged the exact
    // one; this is the side that was wrong.
    //
    // The round-off never touches the tax figures — those are what get
    // reported — so `ratio` below is still taken on the exact total.
    //
    // #345: every hospital rounds (an unregistered one charged the paise), and a
    // bill with loose tablets rounds down so it never goes above the MRP.
    const hasLooseUnits = lines.some((l) => l.saleUnit === 'loose' && l.units.packSize > 1);
    const rounding = saleGstProfile.roundOffToRupee
      ? roundOffPharmacyTotal(exactTotal, hasLooseUnits)
      : { rounded: exactTotal, roundOff: 0 };
    const totalAmount = rounding.rounded;
    const roundOff = rounding.roundOff;
    const discountAmount = round2(itemDiscount + billDiscount);
    const ratio = itemTotal > 0 ? exactTotal / itemTotal : 1;
    const taxAmount = round2(lines.reduce((s, l) => s + l.taxAmt, 0) * ratio);

    // The same tax, broken out the way every return asks for it.
    //
    // This sale writes its bill row directly instead of going through
    // `recalculateBillTotals`, and so was the one issuing path that left the
    // header's split columns at zero while `tax_amount` carried a figure. The
    // lines had it right all along, so the returns (which fold lines) were
    // never wrong — but a receipt, a screen or a report reading the header saw
    // ₹0.00 CGST on every counter sale the hospital has ever made.
    //
    // Scaled by the same `ratio` as `taxAmount`, so a bill-level discount moves
    // the whole header together and `taxableValue + cgst + sgst + igst` still
    // comes to `totalAmount` on a tax-inclusive sale.
    const splitRaw = lines.reduce(
      (a, l) => ({
        taxableValue: a.taxableValue + Number(l.taxFields.taxableValue ?? 0),
        cgst: a.cgst + Number(l.taxFields.cgstAmount ?? 0),
        sgst: a.sgst + Number(l.taxFields.sgstAmount ?? 0),
        igst: a.igst + Number(l.taxFields.igstAmount ?? 0),
        cess: a.cess + Number(l.taxFields.cessAmount ?? 0),
      }),
      { taxableValue: 0, cgst: 0, sgst: 0, igst: 0, cess: 0 },
    );
    const gstSplit = {
      taxableValue: round2(splitRaw.taxableValue * ratio),
      cgstAmount: round2(splitRaw.cgst * ratio),
      sgstAmount: round2(splitRaw.sgst * ratio),
      igstAmount: round2(splitRaw.igst * ratio),
      cessAmount: round2(splitRaw.cess * ratio),
    };

    // Resolve the tender(s). G7 split payment: when `payments[]` is given each
    // entry becomes its own Payment row (cash + UPI + card…). Otherwise fall
    // back to the single-mode path — pay-in-full unless an explicit amount.
    let paymentLines: Array<{ method: string; amount: number; reference?: string | null }>;
    if (data.payments && data.payments.length) {
      paymentLines = data.payments
        .filter((p) => p.amount > 0)
        .map((p) => ({ method: p.method, amount: round2(p.amount), reference: p.reference || null }));
    } else {
      const single =
        data.amountPaid != null ? round2(Math.min(data.amountPaid, totalAmount)) : totalAmount;
      paymentLines = single > 0
        ? [{
            method: data.paymentMethod ?? 'cash',
            amount: single,
            // G-8: the card slip / UPI reference for a single-mode tender.
            reference: (data as { paymentReference?: string | null }).paymentReference || null,
          }]
        : [];
    }
    const rawPaid = round2(paymentLines.reduce((s, p) => s + p.amount, 0));
    // Cap the bill's settled amount at the total — extra cash tendered is change,
    // not a credit balance.
    const applied = round2(Math.min(rawPaid, totalAmount));
    let excess = round2(rawPaid - applied);
    for (let i = paymentLines.length - 1; i >= 0 && excess > 0; i--) {
      const cut = Math.min(paymentLines[i].amount, excess);
      paymentLines[i].amount = round2(paymentLines[i].amount - cut);
      excess = round2(excess - cut);
    }
    paymentLines = paymentLines.filter((p) => p.amount > 0);
    const balanceDue = round2(totalAmount - applied);
    const status: any = balanceDue <= 0 ? 'paid' : applied > 0 ? 'partially_paid' : 'pending';
    // 344: the medicine leaves the counter with this sale, so a balance left
    // owing is a decision somebody must own — "dispense on credit", with a
    // reason. Thrown inside the transaction, so nothing is written.
    if (balanceDue > 0 && !creditReason) {
      throw AppError.badRequest(
        `₹${balanceDue.toFixed(2)} of this ₹${totalAmount.toFixed(2)} bill is unpaid. Take the payment, ` +
          'or choose "Pay later" and give a reason to dispense on credit.',
      );
    }

    // G7: consume the IP advance for the advance tender actually applied (post
    // change-trim). Re-check the live deposit inside the transaction so a
    // concurrent spend can't push it negative.
    const appliedAdvance = round2(
      paymentLines.filter((p) => p.method === 'advance').reduce((s, p) => s + p.amount, 0),
    );
    if (appliedAdvance > 0 && advanceAdmissionId) {
      const adm = await tx.admission.findUnique({
        where: { id: advanceAdmissionId },
        select: { depositAmount: true },
      });
      if (!adm || Number(adm.depositAmount) < appliedAdvance) {
        throw AppError.badRequest('Insufficient advance balance to settle this bill.');
      }
      await tx.admission.update({
        where: { id: advanceAdmissionId },
        data: { depositAmount: { decrement: appliedAdvance } },
      });
    }

    let visitId: string | null = null;
    if (data.prescriptionId) {
      const rx = await tx.prescription.findUnique({
        where: { id: data.prescriptionId },
        select: { visitId: true },
      });
      visitId = rx?.visitId ?? null;
    }

    const billNumber = await nextPharmacyInvoiceNumber(tx as any, tenantId, attempt);
    saleBillNumber = billNumber;
    const bill = await tx.bill.create({
      data: {
        tenantId,
        billNumber,
        patientId,
        visitId,
        billDate: new Date(),
        subtotal,
        discountAmount,
        taxAmount,
        ...gstSplit,
        roundOff,
        totalAmount,
        patientPayableAmount: totalAmount,
        amountPaid: applied,
        balanceDue,
        status,
        generatedBy: userId,
        // 344: kept only when the sale actually went out on credit.
        creditReason: balanceDue > 0 ? creditReason : null,
        // G-6: IP/OP from the server-resolved admission. Not `admissionId` —
        // that would make this bill the admission's running IP bill.
        encounterType: saleAdmissionId ? 'ip' : 'op',
        saleAdmissionId,
        // G-4: the B2B buyer. Goods handed over at the counter are supplied
        // where they are delivered (IGST Act s.10(1)), so the place of
        // supply stays the hospital's state even for an out-of-state GSTIN.
        ...(saleBuyer.recipientGstin
          ? {
              recipientGstin: saleBuyer.recipientGstin,
              recipientLegalName: saleBuyer.recipientLegalName,
              recipientAddress: saleBuyer.recipientAddress,
              placeOfSupplyStateCode: saleGstProfile.stateCode ?? null,
              supplierGstin: saleGstProfile.gstin ?? null,
              supplierStateCode: saleGstProfile.stateCode ?? null,
            }
          : {}),
      },
    });

    // 3. One DispensingRecord + BillItem per line; decrement stock.
    for (const l of lines) {
      const rec = await tx.dispensingRecord.create({
        data: {
          tenantId,
          prescriptionId: data.prescriptionId ?? null,
          prescriptionItemId: l.prescriptionItemId,
          // The paper prescription this sale was made against, when there is
          // one. Linked per line so the statutory register can be built from
          // the dispense rows alone, with no join back through the bill.
          externalPrescriptionId: (data as any).externalPrescriptionId ?? null,
          patientId,
          drugBatchId: l.batchId,
          quantityDispensed: l.baseQty,
          qtyUnits: { ...l.units },
          dispensedBy: userId,
          notes: data.notes,
          saleUnit: l.saleUnit,
          unitPrice: l.unitPrice,
          discountPercent: l.discPct,
          taxPercent: l.taxPct,
          lineTotal: l.net,
          nonReturnable: l.nonReturnable,
          // TTO (To Take Out) — discharge medication dispensed in full packs.
          isTto: data.isTto ?? false,
          billId: bill.id,
          // Controlled-drug co-sign, when the gate required one for this line.
          witnessedById: l.witnessedById,
          witnessedAt: l.witnessedAt,
          // The Schedule H2 pack code, when one was read. Stored so the sale
          // can be evidenced later — a scan nobody keeps is theatre.
          scannedCode: l.scannedCode,
        },
      });

      const soldBatch = await tx.drugBatch.update({
        where: { id: l.batchId },
        data: { quantityInStock: { decrement: l.baseQty } },
      });
      // 349: the sale's stock movement, in the same transaction as the decrement.
      await recordDrugStockMovement(tx, {
        tenantId, drugId: (soldBatch as any)?.drugId, drugBatchId: l.batchId,
        movementType: 'sale', quantity: -l.baseQty,
        referenceType: 'pharmacy_sale', referenceId: bill.id,
        unitCost: (soldBatch as any)?.purchasePrice != null ? Number((soldBatch as any).purchasePrice) : null,
        performedBy: userId, notes: billNumber,
      });
      const soldAfter = Number((soldBatch as any)?.quantityInStock ?? 0);
      // Two lines of one batch: keep the first "before" and the last "after".
      const seen = saleStockLines.find((x) => x.drugBatchId === l.batchId);
      if (seen) seen.after = soldAfter;
      else saleStockLines.push({
        drugBatchId: l.batchId, batchNumber: l.batchNumber, drugName: l.drugName,
        before: soldAfter + l.baseQty, after: soldAfter, unitCost: (soldBatch as any)?.purchasePrice,
      });

      // Spell out what the count means on the invoice — packs AND the tablets
      // they hold. `quantity` itself is always base units.
      // 345: the same words the POS, the stock list and the ledger show.
      const unitDetail = formatQty(l.baseQty, l.units);
      // Print batch AND expiry on the receipt line (design doc OP Step 5 requires
      // "batch/expiry details" on the printed bill). dd/MM/yyyy per house style.
      const expTag = l.expiry
        ? `, Exp ${new Date(l.expiry).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })}`
        : '';
      await tx.billItem.create({
        data: {
          billId: bill.id,
          description: `${l.drugName} (Batch ${l.batchNumber}${expTag}) — ${unitDetail}`,
          qtyUnits: { ...l.units },
          category: 'pharmacy',
          quantity: l.baseQty,
          unitPrice: l.unitPrice,
          discountPercent: l.discPct,
          discountAmount: l.discAmt,
          ...l.taxFields,
          referenceType: 'dispensing_record',
          referenceId: rec.id,
          isAutoPulled: true,
        },
      });
    }

    // 4. Record the payment(s) taken at the counter — one row per tender so a
    // split bill (cash + UPI) shows each mode on the receipt and in reports.
    // Gap item 283: the part paid from the stay's advance is linked to the
    // deposit receipt(s) it uses, so the advances register shows it as adjusted
    // against this sale and its balance still equals the deposit ledger.
    const billing = advanceAdmissionId ? await import('../billing/billing.service') : null;
    for (const p of paymentLines) {
      const slices =
        p.method === 'advance' && billing && advanceAdmissionId && patientId
          ? billing.allocateAdvanceDrawdown(
              await billing.stayDepositReceiptsWithHeadroom(tx, tenantId, patientId, advanceAdmissionId),
              p.amount,
            )
          : [{ sourceId: null, amount: p.amount }];
      for (const slice of slices) {
        await tx.payment.create({
          data: {
            tenantId,
            billId: bill.id,
            patientId,
            paymentDate: new Date(),
            amount: slice.amount,
            paymentMethod: p.method as any,
            paymentSource: 'frontdesk',
            status: 'completed',
            processedBy: userId,
            transactionId: p.reference,
            notes: 'Pharmacy counter sale',
            ...(slice.sourceId ? { sourceAdvancePaymentId: slice.sourceId } : {}),
          },
        });
      }
    }

    // 5. Keep the prescription queue coherent for Rx-linked sales.
    if (data.prescriptionId) {
      await recomputePrescriptionStatus(tx as any, data.prescriptionId);
    }

    // 6. Name and number the document.
    //
    // A counter sale is a supply, and the paper handed across with the medicine
    // is a Tax Invoice or a Bill of Supply — which one follows from the lines.
    // It was neither: the sale created a paid bill directly, never went through
    // `finalizeBill`, and so was the only issuing path in the system that
    // produced no document type and no consecutive number. Eighty-six of this
    // hospital's bills were sitting unnamed and unnumbered.
    //
    // Best effort, and only for a registered hospital: taking the patient's
    // money must never fail because a series could not be read.
    try {
      const issueLines = lines.map((l) => ({
        taxAmount: l.taxFields.taxAmount ?? 0,
        gstTreatment: (l.taxFields.gstTreatment as string | undefined) ?? null,
      }));
      await issueDocumentForBill(
        tx,
        tenantId,
        {
          id: bill.id, billDate: bill.billDate, invoiceNumber: bill.invoiceNumber,
          // G-4: a registered buyer makes this a B2B document.
          recipientGstin: saleBuyer.recipientGstin,
        },
        issueLines,
        { registered: saleGstProfile.registered },
      );
    } catch (err) {
      logger.error(
        { err, tenantId, billId: bill.id },
        'Could not issue a GST document for a counter sale — the sale stands',
      );
    }

    return bill.id;
  });

  // The generated bill_number can still lose a race against the GLOBAL unique
  // constraint (a concurrent counter sale, or another tenant's first sale of the
  // day landing on the same PH-YYYYMMDD-#### slot). Retry the whole transaction —
  // it rolls back cleanly on failure — advancing the candidate number each time
  // via `attempt` until we claim a free number, so the POS never sees a 409.
  let billId: string;
  for (let attempt = 0; ; attempt++) {
    try {
      billId = await runSaleTx(attempt);
      break;
    } catch (err) {
      const billNumberClash =
        (err as any)?.code === 'P2002' &&
        String((err as any)?.meta?.target ?? '').includes('bill_number');
      if (billNumberClash && attempt < 5) continue;
      throw err;
    }
  }

  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'pharmacy_sale',
    entityId: billId,
    description: `Counter sale${saleBillNumber ? ` ${saleBillNumber}` : ''}: ${data.items.length} line item(s) billed`,
    // Gap 303: before/after quantity and value per batch, plus the bill number.
    ...(() => {
      const snap = drugStockAuditValues(saleStockLines, {
        movementType: 'sale', documentNumber: saleBillNumber, referenceType: 'pharmacy_sale', referenceId: billId,
      });
      return {
        oldValues: snap.oldValues,
        newValues: { ...snap.newValues, items: data.items.map((i) => ({ drugBatchId: i.drugBatchId, quantity: i.quantity })) },
      };
    })(),
  });

  logger.info({ tenantId, billId, items: data.items.length }, 'Pharmacy counter sale billed');
  return getPharmacySale(tenantId, billId);
}

// Full invoice payload for the POS receipt / reprint.
export async function getPharmacySale(tenantId: string, billId: string) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId },
    include: {
      patient: {
        select: {
          id: true,
          mrn: true,
          firstName: true,
          lastName: true,
          gender: true,
          dateOfBirth: true,
          phone: true,
        },
      },
      billItems: { orderBy: { createdAt: 'asc' } },
      payments: {
        select: { id: true, amount: true, paymentMethod: true, paymentDate: true },
        orderBy: { paymentDate: 'asc' },
      },
      generator: { select: { id: true, firstName: true, lastName: true } },
    },
  });
  if (!bill) throw AppError.notFound('Bill not found');

  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      name: true,
      logoUrl: true,
      address: true,
      city: true,
      state: true,
      phone: true,
      email: true,
    },
  });

  // What this paper IS, assembled by the same function the IP and OP bills use.
  //
  // The receipt was deriving its own tax: it halved the bill's `taxAmount` into
  // CGST and SGST and printed the words "PHARMACY TAX INVOICE" whatever the
  // sale contained. Three ways wrong — it disagreed with the stored split by a
  // paisa wherever an odd amount was rounded, it would have printed CGST/SGST
  // on an inter-State supply that carries IGST, and an all-exempt sale (which
  // is issued as a Bill of Supply) was going out calling itself a tax invoice.
  // A document that names itself wrongly is not a formatting problem.
  const profile = await getGstProfile(tenantId);
  const gstLines: GstLine[] = bill.billItems.map((i) => ({
    description: i.description,
    quantity: i.quantity,
    unitPrice: Number(i.unitPrice ?? 0),
    totalAmount: Number(i.totalAmount ?? 0),
    hsnSac: i.hsnSacCode ?? null,
    gstTreatment: i.gstTreatment ?? null,
    treatmentLabel: treatmentLabelFor(i.gstTreatment),
    taxRatePercent: Number(i.taxPercent ?? 0),
    // A sale made before any of this existed stored no taxable value; its own
    // amount stands in so the columns still add up.
    taxableValue: i.taxableValue == null ? Number(i.totalAmount ?? 0) : Number(i.taxableValue),
    taxAmount: Number(i.taxAmount ?? 0),
    cgstRate: Number(i.cgstRate ?? 0), cgstAmount: Number(i.cgstAmount ?? 0),
    sgstRate: Number(i.sgstRate ?? 0), sgstAmount: Number(i.sgstAmount ?? 0),
    igstRate: Number(i.igstRate ?? 0), igstAmount: Number(i.igstAmount ?? 0),
    cessAmount: Number(i.cessAmount ?? 0),
  }));
  const gst = buildGstBlock(profile, [bill as any], gstLines);

  // G-7: a cancelled or returned sale has a credit note, and the paper for it
  // is a Credit Note — its own number, the invoice it reverses, and the tax
  // split taken back. It used to exist only in the reports, so a voided sale
  // reprinted as the original Tax Invoice (with no lines left on it).
  const creditNotes = await prisma.creditNote.findMany({
    where: { billId, tenantId },
    orderBy: { issueDate: 'asc' },
    select: {
      id: true, creditNoteNumber: true, noteType: true, issueDate: true, reason: true, reasonNote: true,
      taxableValue: true, cgstAmount: true, sgstAmount: true, igstAmount: true, cessAmount: true,
      taxAmount: true, totalAmount: true, recipientGstin: true, placeOfSupplyStateCode: true,
      withinTimeLimit: true,
      // G-5 (gap #266): a B2B note registered on the IRP prints its IRN and QR.
      irn: true, irnAckNo: true, irnAckDate: true, irnQrPayload: true, irnStatus: true, irnCancelledAt: true,
      items: {
        select: {
          id: true, description: true, hsnSacCode: true, gstTreatment: true, quantity: true,
          unitPrice: true, taxableValue: true, taxPercent: true, taxAmount: true,
          cgstAmount: true, sgstAmount: true, igstAmount: true, cessAmount: true, totalAmount: true,
          // 345: the returned quantity in words.
          quantityText: true,
        },
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  // Gap 347: the receipt named nobody. The pharmacist on the dispensing
  // records of this bill is who handed the medicine over (the same name the
  // Dispensing Records tab shows); the bill's creator stands in for a sale
  // with no dispensing rows.
  const dispensers = await prisma.dispensingRecord.findMany({
    where: { tenantId, billId },
    select: { dispenser: { select: { firstName: true, lastName: true } } },
    orderBy: { dispensedAt: 'asc' },
  });
  const personName = (u: { firstName: string; lastName: string | null } | null | undefined) =>
    u ? `${u.firstName} ${u.lastName ?? ''}`.trim() : null;
  const dispenserNames = [
    ...new Set((dispensers ?? []).map((d) => personName(d.dispenser)).filter((n): n is string => !!n)),
  ];
  const dispensedBy = dispenserNames.length ? dispenserNames.join(', ') : personName(bill.generator);

  return {
    // 345: each line's quantity in words, from the units it was SOLD in. Null on
    // a bill raised before they were kept — it reprints as it always did.
    bill: {
      ...bill,
      billItems: bill.billItems.map((i) => {
        const snap = (i as { qtyUnits?: unknown }).qtyUnits;
        return {
          ...i,
          quantityText: snapshotQtyText(i.quantity, snap),
          rateUnit: unitsFromSnapshot(snap)?.looseNoun ?? null,
        };
      }),
    },
    hospital: tenant,
    gst,
    creditNotes,
    dispensedBy,
    // The invoice a credit note reverses, by the number it was filed under.
    originalInvoiceNumber: bill.invoiceNumber ?? bill.billNumber,
  };
}

// Paginated list of pharmacy counter-sale bills (PH- invoices) for the
// Transactions page, plus a period summary (sales total / paid / cancelled).
export async function getPharmacySales(tenantId: string, query: GetPharmacySalesQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  // Base filter: this tenant's pharmacy invoices in the date / search window.
  // Status is applied to the LIST only, so the summary cards stay stable as the
  // user flips between the Sales / Cancelled tabs.
  const baseWhere: any = { tenantId, billNumber: { startsWith: 'PH-' } };
  // 346: IST calendar days — `new Date('2026-11-19')` is UTC midnight, which
  // dropped the end date's sales and shifted the start by 5½ hours.
  if (query.fromDate) baseWhere.billDate = { ...baseWhere.billDate, gte: istDayStart(query.fromDate) };
  if (query.toDate) baseWhere.billDate = { ...baseWhere.billDate, lte: istDayEnd(query.toDate) };
  if (query.search) {
    baseWhere.OR = [
      { billNumber: { contains: query.search, mode: 'insensitive' } },
      { patient: { firstName: { contains: query.search, mode: 'insensitive' } } },
      { patient: { lastName: { contains: query.search, mode: 'insensitive' } } },
      { patient: { mrn: { contains: query.search, mode: 'insensitive' } } },
    ];
  }

  const listWhere: any = { ...baseWhere };
  if (query.status) listWhere.status = query.status;

  const [bills, total, salesAgg, cancelledCount, grandTotal] = await Promise.all([
    prisma.bill.findMany({
      where: listWhere,
      skip,
      take,
      include: {
        patient: { select: { id: true, mrn: true, firstName: true, lastName: true } },
        generator: { select: { id: true, firstName: true, lastName: true } },
        _count: { select: { billItems: true } },
      },
      orderBy: { billDate: query.sortOrder || 'desc' },
    }),
    prisma.bill.count({ where: listWhere }),
    prisma.bill.aggregate({
      where: { ...baseWhere, status: { not: 'cancelled' } },
      _sum: { totalAmount: true, amountPaid: true },
      _count: true,
    }),
    prisma.bill.count({ where: { ...baseWhere, status: 'cancelled' } }),
    prisma.bill.count({ where: baseWhere }),
  ]);

  const summary = {
    totalBills: grandTotal,
    salesCount: salesAgg._count,
    totalAmount: Number(salesAgg._sum.totalAmount ?? 0),
    totalPaid: Number(salesAgg._sum.amountPaid ?? 0),
    cancelledCount,
  };

  return { bills, total, page, limit, summary };
}

// Void a pharmacy counter sale: restore the dispensed stock, drop the dispense
// + bill-item lines (so reports / cash-counter totals exclude the void), reverse
// the counter payment, and revert the linked prescription's queue status. The
// Bill row is kept as the cancelled audit record.
export async function cancelPharmacySale(
  tenantId: string,
  userId: string,
  billId: string,
  data: CancelSaleInput,
) {
  const bill = await prisma.bill.findFirst({
    where: { id: billId, tenantId, billNumber: { startsWith: 'PH-' } },
    select: { id: true, status: true, billNumber: true },
  });
  if (!bill) throw AppError.notFound('Pharmacy bill not found');
  if (bill.status === 'cancelled') throw AppError.badRequest('Bill is already cancelled');

  // Returns recorded against this sale already adjusted stock / refunds — a void
  // on top would double-count, so block it.
  const returnCount = await prisma.drugReturn.count({ where: { billId } });
  if (returnCount > 0) {
    throw AppError.badRequest(
      'This bill has returns recorded against it. Reverse the returns before cancelling.',
    );
  }

  const records = await prisma.dispensingRecord.findMany({
    where: { billId, tenantId, cancelledAt: null },
    select: { id: true, drugBatchId: true, quantityDispensed: true, prescriptionId: true },
  });
  const rxIds = [...new Set(records.map((r) => r.prescriptionId).filter((v): v is string => !!v))];

  await prisma.$transaction(async (tx) => {
    // 1. Put the dispensed units back into their batches.
    for (const rec of records) {
      const restocked = await tx.drugBatch.update({
        where: { id: rec.drugBatchId },
        data: { quantityInStock: { increment: rec.quantityDispensed } },
      });
      // 349: the void puts stock back — record it so the ledger reverses the sale row.
      await recordDrugStockMovement(tx, {
        tenantId, drugId: (restocked as any)?.drugId, drugBatchId: rec.drugBatchId,
        movementType: 'sale_cancel', quantity: rec.quantityDispensed,
        referenceType: 'pharmacy_sale', referenceId: billId, performedBy: userId, notes: data.reason,
      });
    }
    // 2. Mark the dispensing lines voided — do NOT delete them.
    //
    // They are the controlled-drug register's record that this medicine left
    // the counter, and a statutory register is corrected by a further entry,
    // never by erasing one. Deleting them removed a Schedule X sale from every
    // window of the register, including ones an inspector had already been
    // shown; the register now carries the original line plus a reversal.
    //
    // Everything that counts what was dispensed filters on `cancelledAt: null`.
    await tx.dispensingRecord.updateMany({
      where: { billId, cancelledAt: null },
      data: { cancelledAt: new Date(), cancelledBy: userId },
    });
    // Reverse the tax BEFORE the lines go. This is where real GST lands — the
    // counter is the one place a hospital charges 5%, 12% and 18% — and a
    // voided sale used to delete every line while leaving the header's tax
    // figure untouched, so the bill went on claiming tax on lines that no
    // longer existed and could never be reconstructed.
    //
    // The credit note is self-contained: it copies each line's description,
    // code, rate and split before they are removed, so the reversal survives
    // the deletion.
    await issueCreditNoteBestEffort(tx, tenantId, {
      billId,
      reason: 'cancellation',
      reasonNote: data.reason,
      issuedBy: userId,
    });

    // The invoice lines go, since the invoice itself is void.
    await tx.billItem.deleteMany({ where: { billId } });
    // 3. Reverse the counter payment (cash handed back).
    await tx.payment.updateMany({
      where: { billId, status: 'completed' },
      data: { status: 'reversed' },
    });
    // 4. Mark the bill cancelled.
    await tx.bill.update({
      where: { id: billId },
      data: {
        status: 'cancelled',
        cancelledBy: userId,
        cancellationReason: data.reason,
        // Its own fact. C-9 reports on when a bill was CANCELLED, and
        // `updated_at` moves on any later touch of the row.
        cancelledAt: new Date(),
        amountPaid: 0,
        balanceDue: 0,
        // The lines are gone, so every figure summarising them goes to zero
        // with them. These were left at their pre-void values, which is how a
        // cancelled bill came to claim tax on nothing at all.
        subtotal: 0,
        discountAmount: 0,
        taxAmount: 0,
        totalAmount: 0,
        taxableValue: 0,
        cgstAmount: 0,
        sgstAmount: 0,
        igstAmount: 0,
        cessAmount: 0,
      },
    });
    // 5. Revert any Rx-linked prescription back toward active.
    for (const rxId of rxIds) {
      await recomputePrescriptionStatus(tx as any, rxId);
    }
  });

  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'delete',
    entityType: 'pharmacy_sale',
    entityId: billId,
    description: `Counter sale ${bill.billNumber} cancelled — ${data.reason}`,
    // Gap 303: stock put back, before/after quantity and value per batch.
    ...(await (async () => {
      const snap = drugStockAuditValues(
        await drugStockAuditLinesAfterCommit(
          tenantId,
          records.map((r) => ({ drugBatchId: r.drugBatchId, delta: r.quantityDispensed })),
        ),
        { movementType: 'sale_cancel', documentNumber: bill.billNumber, referenceType: 'pharmacy_sale', referenceId: billId },
      );
      return { oldValues: snap.oldValues, newValues: { ...snap.newValues, reason: data.reason, restoredLines: records.length } };
    })()),
  });

  logger.info({ tenantId, billId, lines: records.length }, 'Pharmacy counter sale cancelled');
  return getPharmacySale(tenantId, billId);
}

export async function getDispenseRecords(tenantId: string, query: GetDispenseQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  // A voided sale dispensed nothing.
  const where: any = { tenantId, cancelledAt: null };

  if (query.patientId) where.patientId = query.patientId;

  // 346: IST calendar days, as every other pharmacy figure is bucketed.
  if (query.fromDate) {
    where.dispensedAt = { ...where.dispensedAt, gte: istDayStart(query.fromDate) };
  }
  if (query.toDate) {
    where.dispensedAt = { ...where.dispensedAt, lte: istDayEnd(query.toDate) };
  }

  if (query.search) {
    where.OR = [
      { patient: { firstName: { contains: query.search, mode: 'insensitive' } } },
      { patient: { lastName: { contains: query.search, mode: 'insensitive' } } },
      { drugBatch: { drug: { drugName: { contains: query.search, mode: 'insensitive' } } } },
    ];
  }

  const [records, total] = await Promise.all([
    prisma.dispensingRecord.findMany({
      where,
      skip,
      take,
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
        drugBatch: {
          select: {
            id: true,
            batchNumber: true,
            drug: { select: { id: true, drugName: true, category: true, genericName: true, ...UNIT_SELECT } },
          },
        },
        dispenser: { select: { id: true, firstName: true, lastName: true } },
        verifier: { select: { id: true, firstName: true, lastName: true } },
      },
      orderBy: { dispensedAt: 'desc' },
    }),
    prisma.dispensingRecord.count({ where }),
  ]);

  // 344: a line handed over on an unpaid bill is "to collect", not simply
  // dispensed — the cash counter needs the bill's state to say so.
  const billIds = [...new Set(records.map((r) => r.billId).filter((id): id is string => !!id))];
  const bills = billIds.length
    ? await prisma.bill.findMany({
        where: { tenantId, id: { in: billIds } },
        select: { id: true, billNumber: true, status: true, balanceDue: true, creditReason: true },
      })
    : [];
  const billById = new Map(bills.map((b) => [b.id, b]));
  const withBill = records.map((r) => {
    const b = r.billId ? billById.get(r.billId) : undefined;
    return {
      ...r,
      quantityText:
        snapshotQtyText(r.quantityDispensed, (r as { qtyUnits?: unknown }).qtyUnits) ??
        formatDrugQty(r.quantityDispensed, r.drugBatch?.drug),
      billNumber: b?.billNumber ?? null,
      billStatus: b?.status ?? null,
      billBalanceDue: b ? Number(b.balanceDue) : null,
      creditReason: b?.creditReason ?? null,
    };
  });

  return { records: withBill, total, page, limit };
}

export async function getDispenseById(tenantId: string, id: string) {
  const record = await prisma.dispensingRecord.findFirst({
    where: { id, tenantId },
    include: {
      patient: { select: { id: true, firstName: true, lastName: true } },
      drugBatch: {
        select: {
          id: true,
          batchNumber: true,
          expiryDate: true,
          drug: { select: { id: true, drugName: true, category: true, genericName: true, strength: true, dosageForm: true } },
        },
      },
      dispenser: { select: { id: true, firstName: true, lastName: true } },
      verifier: { select: { id: true, firstName: true, lastName: true } },
    },
  });

  if (!record) {
    throw AppError.notFound('Dispensing record not found');
  }

  return record;
}

export async function verifyDispense(tenantId: string, id: string, verifiedBy: string) {
  const record = await prisma.dispensingRecord.findFirst({
    where: { id, tenantId },
  });

  if (!record) {
    throw AppError.notFound('Dispensing record not found');
  }

  if (record.verifiedBy) {
    throw AppError.badRequest('This dispensing record has already been verified');
  }

  if (record.dispensedBy === verifiedBy) {
    throw AppError.badRequest('The dispenser cannot verify their own dispensing record');
  }

  const updated = await prisma.dispensingRecord.update({
    where: { id },
    data: { verifiedBy },
    include: {
      patient: { select: { id: true, firstName: true, lastName: true } },
      drugBatch: {
        select: {
          id: true,
          batchNumber: true,
          drug: { select: { id: true, drugName: true, category: true } },
        },
      },
      dispenser: { select: { id: true, firstName: true, lastName: true } },
      verifier: { select: { id: true, firstName: true, lastName: true } },
    },
  });

  logger.info({ tenantId, dispensingId: id, verifiedBy }, 'Dispensing record verified');
  return updated;
}

// ============================================================
// Returns
// ============================================================

/**
 * 345: a return's quantity in base units. Stock, the return row, its tax and its
 * refund all count base units; a caller that says `pack` is counting strips. No
 * unit means base units already - that is what the return screens send.
 */
function returnBaseQty(quantity: number, saleUnit: string | null | undefined, packSize: number | null | undefined) {
  const size = Math.trunc(Number(packSize ?? 0));
  return saleUnit === 'pack' && size > 1 ? quantity * size : quantity;
}

export async function createReturn(tenantId: string, userId: string, roles: string[], data: CreateReturnInput) {
  // Patient returns are an everyday counter task (pharmacist). Vendor returns
  // (damaged/unsold stock back to the supplier) are a stock-management action,
  // so they're restricted to pharmacy_admin.
  if (data.returnType === 'vendor_return') {
    assertPharmacyAdmin(roles, 'record vendor returns');
  }

  // Counter (walk-in / over-the-counter) return — NOT tied to a patient record
  // or bill. The pharmacist just records the medicine, quantity and, optionally,
  // a batch number / expiry the customer brought back. No refund is computed;
  // stock is restored on approval (to a matching or created batch when known).
  if (data.returnType === 'counter_return') {
    if (!data.drugId) {
      throw AppError.badRequest('A medicine is required for a counter return');
    }
    const drug = await prisma.drugFormulary.findFirst({
      where: { id: data.drugId, tenantId },
      select: { id: true, drugName: true, ...UNIT_SELECT },
    });
    if (!drug) throw AppError.notFound('Medicine not found in the formulary');
    // 345: the form counts in the unit the staff picked; stock and the return
    // row count in base units. A return of "2 strips" used to restock 2 tablets.
    const counterUnits = qtyUnitsOf(drug);
    const counterBaseQty = returnBaseQty(data.quantity, data.saleUnit, counterUnits.packSize);

    // If a tracked batch was picked, it must belong to this tenant + medicine.
    let counterBatchId: string | null = null;
    if (data.drugBatchId) {
      const batch = await prisma.drugBatch.findFirst({
        where: { id: data.drugBatchId, tenantId, drugId: drug.id },
        select: { id: true },
      });
      if (!batch) throw AppError.notFound('Drug batch not found for this medicine');
      counterBatchId = batch.id;
    }

    const counterReturn = await prisma.drugReturn.create({
      data: {
        tenantId,
        returnType: 'counter_return',
        drugId: drug.id,
        drugBatchId: counterBatchId,
        batchNumber: data.batchNumber || null,
        expiryDate: data.expiryDate ?? null,
        saleUnit: data.saleUnit ?? 'pack',
        quantity: counterBaseQty,
        reason: data.reason,
        // Optional money given back to the walk-in customer. A counter return has
        // no original bill, so this is just recorded on the return + its receipt.
        refundAmount: (data as any).refundAmount != null ? round2(Number((data as any).refundAmount)) : null,
        status: 'pending',
      },
      include: {
        drug: { select: { id: true, drugName: true, category: true } },
        drugBatch: {
          select: { id: true, batchNumber: true, drug: { select: { id: true, drugName: true, category: true } } },
        },
      },
    });

    void safePharmacyAudit({
      tenantId,
      userId,
      action: 'create',
      entityType: 'drug_return',
      entityId: counterReturn.id,
      description: `Counter return recorded: ${formatQty(counterBaseQty, counterUnits)} of ${drug.drugName}${data.batchNumber ? ` (batch ${data.batchNumber})` : ''}`,
      newValues: { quantity: counterBaseQty, returnType: 'counter_return', drugId: drug.id },
    });

    logger.info(
      { tenantId, returnId: counterReturn.id, returnType: 'counter_return' },
      'Counter drug return created',
    );
    // Returns apply immediately — no separate approve step. Restock now.
    return processReturn(tenantId, counterReturn.id, userId, {
      status: 'processed',
      witnessedById: (data as any).witnessedById,
      witnessPassword: (data as any).witnessPassword,
    } as never);
  }

  // Patient returns can be anchored to the original sale line. When they are,
  // the batch + patient are taken from that record, the quantity is bounded by
  // what is still returnable, and a refund amount is computed from the billed
  // price so approving the return pays the patient back the right money.
  let batchId = data.drugBatchId;
  let patientId = data.patientId ?? null;
  let dispensingRecordId: string | null = null;
  let billId: string | null = null;
  let saleUnit: string | null = null;
  let unitPrice: number | null = null;
  let refundAmount: number | null = null;
  // Base units; converted below when the caller counted packs.
  let baseQty = data.quantity;

  if (data.returnType === 'patient_return' && data.dispensingRecordId) {
    const record = await prisma.dispensingRecord.findFirst({
      where: { id: data.dispensingRecordId, tenantId },
    });
    if (!record) throw AppError.notFound('Original dispensing record not found');
    // A voided sale has already given its stock back and reversed its payment.
    // Returning it on top would restock a second time and refund money that was
    // never kept.
    //
    // This used to be impossible by accident: the void DELETED the dispensing
    // record, so the lookup above found nothing. The record is kept now — the
    // controlled-drug register needs it — so the refusal has to be said out
    // loud rather than relied on.
    if (record.cancelledAt) {
      throw AppError.badRequest(
        'That sale was voided — the medicine already went back on the shelf and the payment was reversed. There is nothing to return.',
      );
    }
    // §4.4: an item marked non-returnable on the bill can never be taken back.
    if (record.nonReturnable) {
      throw AppError.badRequest('This item was marked non-returnable on the bill and cannot be returned.');
    }

    dispensingRecordId = record.id;
    batchId = record.drugBatchId;
    patientId = record.patientId;
    billId = record.billId ?? null;
    saleUnit = record.saleUnit ?? 'pack';

    // 345: "2 packs" of this sale line, by the pack it was sold in.
    if (data.saleUnit === 'pack') {
      const soldIn = unitsFromSnapshot((record as { qtyUnits?: unknown }).qtyUnits);
      const packSize =
        soldIn?.packSize ??
        (
          await prisma.drugBatch.findFirst({
            where: { id: record.drugBatchId, tenantId },
            select: { drug: { select: { packSize: true } } },
          })
        )?.drug?.packSize;
      baseQty = returnBaseQty(data.quantity, 'pack', packSize);
    }

    // Non-rejected returns already booked against this sale line cap the return.
    const prior = await prisma.drugReturn.aggregate({
      where: { dispensingRecordId: record.id, status: { not: 'rejected' } },
      _sum: { quantity: true },
    });
    const alreadyReturned = prior._sum.quantity ?? 0;
    const remaining = record.quantityDispensed - alreadyReturned;
    if (baseQty > remaining) {
      const u = unitsFromSnapshot((record as { qtyUnits?: unknown }).qtyUnits) ??
        { packSize: 1, packNoun: 'unit', looseNoun: 'unit' };
      throw AppError.badRequest(
        `Cannot return ${formatQty(baseQty, u)} — only ${formatQty(Math.max(0, remaining), u)} of ` +
          `${formatQty(record.quantityDispensed, u)} dispensed are still returnable`,
      );
    }

    // unitPrice on the record is per BASE unit and MRP (tax-inclusive); refund
    // the returned quantity net of the line discount that was applied at sale.
    unitPrice = record.unitPrice != null ? Number(record.unitPrice) : null;
    const discPct = record.discountPercent != null ? Number(record.discountPercent) : 0;
    if (unitPrice != null) {
      refundAmount = round2(unitPrice * baseQty * (1 - discPct / 100));
    }
    // The staff-entered "money given" wins over the auto-computed billed price.
    if ((data as any).refundAmount != null) {
      refundAmount = round2(Number((data as any).refundAmount));
    }
  }

  if (!batchId) {
    throw AppError.badRequest('A drug batch or dispensing record is required');
  }

  // Validate drug batch exists
  const drugBatch = await prisma.drugBatch.findFirst({
    where: { id: batchId, tenantId },
  });

  if (!drugBatch) {
    throw AppError.notFound('Drug batch not found');
  }

  // 345: a pack count on any return not already converted from its sale line.
  if (data.saleUnit && !dispensingRecordId) {
    const unitDrug = await prisma.drugFormulary.findFirst({
      where: { id: drugBatch.drugId, tenantId },
      select: { packSize: true },
    });
    baseQty = returnBaseQty(data.quantity, data.saleUnit, unitDrug?.packSize);
    saleUnit = data.saleUnit;
  }

  // Validate patient if patient return
  if (data.returnType === 'patient_return') {
    if (!patientId) {
      throw AppError.badRequest('Patient ID is required for patient returns');
    }
    const patient = await prisma.patient.findFirst({
      where: { id: patientId, tenantId },
    });
    if (!patient) {
      throw AppError.notFound('Patient not found');
    }
  }

  // Validate supplier if vendor return
  let creditNoteNumber: string | null = null;
  let creditAmount: number | null = null;
  let vendorReturnFields: Record<string, unknown> | null = null;
  if (data.returnType === 'vendor_return') {
    if (!data.supplierId) {
      throw AppError.badRequest(
        'Pick the supplier this stock is going back to — a vendor return has to name a vendor.',
      );
    }
    const supplier = await prisma.supplier.findFirst({
      where: { id: data.supplierId, tenantId },
    });
    if (!supplier) {
      throw AppError.notFound('Supplier not found');
    }
    // You cannot send back more than you hold. processReturn floors the stock
    // decrement at the batch quantity, so an over-sized return used to be
    // accepted, move only what was there, and still raise a credit note for the
    // full amount — claiming money back for units that never left the shelf.
    const returnedDrug = await prisma.drugFormulary.findFirst({
      where: { id: drugBatch.drugId, tenantId },
      select: { taxPercent: true, drugName: true, ...UNIT_SELECT },
    });
    if (baseQty > drugBatch.quantityInStock) {
      throw AppError.badRequest(
        `Cannot return ${formatDrugQty(baseQty, returnedDrug)} — batch ${drugBatch.batchNumber} only has ` +
          `${formatDrugQty(drugBatch.quantityInStock, returnedDrug)} in stock.`,
      );
    }
    // G-12: the input tax to reverse, copied from the purchase batch (its rate
    // and head split), with the medicine named on the return row itself.
    const tax = inputTaxToReverse(
      { ...drugBatch, supplier },
      baseQty,
      await homeStateCode(tenantId),
      // #262: a batch with no rate of its own reverses at the rate the drug had
      // when it came in — not at whatever the drug was re-rated to since.
      await drugRateWhenReceived(tenantId, drugBatch, returnedDrug?.taxPercent),
    );
    vendorReturnFields = {
      drugId: drugBatch.drugId,
      batchNumber: drugBatch.batchNumber,
      expiryDate: drugBatch.expiryDate,
      inputGstPercent: tax.gstPercent,
      inputTaxableValue: tax.taxableValue,
      inputCgst: tax.cgst,
      inputSgst: tax.sgst,
      inputIgst: tax.igst,
    };
    // G5: credited value = explicit amount, else what was PAID for the
    // returned stock — net purchase value plus its GST (G-12).
    creditNoteNumber = (data as any).creditNoteNumber ?? null;
    if ((data as any).creditAmount != null) {
      creditAmount = round2(Number((data as any).creditAmount));
    } else if (drugBatch.purchasePrice != null) {
      creditAmount = round2(tax.taxableValue + tax.taxAmount);
    }
  }

  const drugReturn = await prisma.drugReturn.create({
    data: {
      tenantId,
      returnType: data.returnType as any,
      drugBatchId: batchId,
      patientId,
      supplierId: data.supplierId,
      quantity: baseQty,
      reason: data.reason,
      status: 'pending',
      dispensingRecordId,
      billId,
      saleUnit,
      unitPrice,
      refundAmount,
      creditNoteNumber,
      creditAmount,
      ...(vendorReturnFields ?? {}),
    },
    include: {
      drugBatch: {
        select: {
          id: true,
          batchNumber: true,
          drug: { select: { id: true, drugName: true, category: true } },
        },
      },
      drug: { select: { id: true, drugName: true, category: true } },
      patient: { select: { id: true, firstName: true, lastName: true } },
      supplier: { select: { id: true, name: true } },
    },
  });

  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'drug_return',
    entityId: drugReturn.id,
    description: `${data.returnType === 'vendor_return' ? 'Vendor' : 'Patient'} return recorded: ${baseQty} × ${drugReturn.drugBatch?.drug?.drugName ?? 'drug'} (batch ${drugReturn.drugBatch?.batchNumber ?? '-'})`,
    newValues: { quantity: baseQty, returnType: data.returnType, refundAmount },
  });

  logger.info(
    { tenantId, returnId: drugReturn.id, returnType: data.returnType, refundAmount },
    'Drug return created',
  );
  // Returns apply immediately — no separate approve step. This restocks the
  // batch and, for a patient return, books the refund against the bill so it
  // shows there straight away.
  return processReturn(tenantId, drugReturn.id, userId, {
    status: 'processed',
    ...((data as any).refundMode ? { refundMode: (data as any).refundMode } : {}),
    // Carried from the return form — a controlled return is witnessed when it
    // is taken back, since there is no separate approve step to witness at.
    witnessedById: (data as any).witnessedById,
    witnessPassword: (data as any).witnessPassword,
  } as never);
}

// ============================================================
// G13 — Ward stock sub-module
// ============================================================

// Generator for ward-charge bill numbers (IP Ward) when a patient has no open
// bill to post the ward dispense onto.

/** G13: move stock from the central pharmacy into a ward's own stock. */
export async function transferToWard(
  tenantId: string,
  userId: string,
  roles: string[],
  data: { wardId: string; drugBatchId: string; quantity: number },
) {
  assertPharmacyAdmin(roles, 'transfer stock to wards');
  if (data.quantity <= 0) throw AppError.badRequest('Quantity must be positive');

  const ward = await prisma.ward.findFirst({ where: { id: data.wardId, tenantId }, select: { id: true } });
  if (!ward) throw AppError.notFound('Ward not found');

  const result = await prisma.$transaction(async (tx) => {
    const batch = await tx.drugBatch.findFirst({ where: { id: data.drugBatchId, tenantId } });
    if (!batch) throw AppError.notFound('Drug batch not found');
    if (isBatchExpired(batch)) throw AppError.badRequest('Cannot transfer an expired batch');
    if (batch.isRecalled) throw AppError.badRequest('Cannot transfer a recalled batch');
    if (batch.quantityInStock < data.quantity) {
      throw AppError.badRequest(`Insufficient central stock (have ${batch.quantityInStock}, need ${data.quantity})`);
    }

    await tx.drugBatch.update({
      where: { id: batch.id },
      data: { quantityInStock: { decrement: data.quantity } },
    });
    // 349: leaves central pharmacy stock for the ward shelf.
    await recordDrugStockMovement(tx, {
      tenantId, drugId: batch.drugId, drugBatchId: batch.id, movementType: 'ward_issue',
      quantity: -data.quantity, referenceType: 'ward', referenceId: data.wardId, performedBy: userId,
    });

    const existing = await tx.wardStock.findFirst({
      where: { tenantId, wardId: data.wardId, drugBatchId: data.drugBatchId },
    });
    const wardStock = existing
      ? await tx.wardStock.update({ where: { id: existing.id }, data: { quantityInStock: { increment: data.quantity } } })
      : await tx.wardStock.create({
          data: { tenantId, wardId: data.wardId, drugId: batch.drugId, drugBatchId: batch.id, quantityInStock: data.quantity },
        });

    await tx.wardStockLedger.create({
      data: {
        tenantId,
        wardId: data.wardId,
        drugId: batch.drugId,
        drugBatchId: batch.id,
        movementType: 'received',
        quantity: data.quantity,
        performedBy: userId,
      },
    });

    return wardStock;
  });

  logger.info({ tenantId, wardId: data.wardId, drugBatchId: data.drugBatchId, qty: data.quantity }, 'Stock transferred to ward');
  return result;
}

/** G13: current on-hand ward stock (qty > 0) with drug + batch detail. */
export async function getWardStock(tenantId: string, wardId: string) {
  const rows = await prisma.wardStock.findMany({
    where: { tenantId, wardId, quantityInStock: { gt: 0 } },
    orderBy: { updatedAt: 'desc' },
    take: 2000,
  });
  const batchIds = rows.map((r) => r.drugBatchId);
  const batches = batchIds.length
    ? await prisma.drugBatch.findMany({
        where: { id: { in: batchIds } },
        select: { id: true, batchNumber: true, expiryDate: true, sellingPrice: true, isExpired: true, isRecalled: true, recallReason: true, drug: { select: { id: true, drugName: true, category: true, looseUnitLabel: true } } },
      })
    : [];
  const byId = new Map(batches.map((b) => [b.id, b]));
  const items = rows.map((r) => {
    const b = byId.get(r.drugBatchId);
    return {
      id: r.id,
      drugId: r.drugId,
      drugBatchId: r.drugBatchId,
      drugName: b?.drug?.drugName ?? '-',
      looseUnitLabel: b?.drug?.looseUnitLabel ?? null,
      batchNumber: b?.batchNumber ?? null,
      expiryDate: b?.expiryDate ?? null,
      sellingPrice: b?.sellingPrice != null ? Number(b.sellingPrice) : null,
      quantityInStock: r.quantityInStock,
      // Stock can go bad while it sits here. The dispense call refuses it, but
      // finding that out at the trolley with a patient waiting is too late —
      // the shelf itself has to say which boxes to pull.
      isExpired: b ? b.isExpired || new Date(b.expiryDate) < new Date(new Date().toDateString()) : false,
      isRecalled: b?.isRecalled ?? false,
      recallReason: b?.recallReason ?? null,
    };
  });
  return { items, total: items.length };
}

/** G13: ward medicine ledger (received / dispensed / returned / adjusted). */
export async function getWardLedger(
  tenantId: string,
  query: { wardId: string; fromDate?: string; toDate?: string },
) {
  const where: any = { tenantId, wardId: query.wardId };
  if (query.fromDate || query.toDate) {
    where.createdAt = {};
    if (query.fromDate) where.createdAt.gte = new Date(query.fromDate);
    if (query.toDate) where.createdAt.lte = new Date(query.toDate);
  }
  const rows = await prisma.wardStockLedger.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 2000,
  });
  const batchIds = [...new Set(rows.map((r) => r.drugBatchId))];
  const patientIds = [...new Set(rows.map((r) => r.patientId).filter((x): x is string => !!x))];
  const [batches, patients] = await Promise.all([
    batchIds.length
      ? prisma.drugBatch.findMany({ where: { id: { in: batchIds } }, select: { id: true, batchNumber: true, drug: { select: { drugName: true, category: true } } } })
      : Promise.resolve([]),
    patientIds.length
      ? prisma.patient.findMany({ where: { id: { in: patientIds } }, select: { id: true, mrn: true, firstName: true, lastName: true } })
      : Promise.resolve([]),
  ]);
  const batchById = new Map(batches.map((b) => [b.id, b]));
  const patientById = new Map(patients.map((p) => [p.id, p]));
  const docNumber = await wardLedgerDocumentNumbers(tenantId, query.wardId, rows);
  const items = rows.map((r) => {
    const b = batchById.get(r.drugBatchId);
    const p = r.patientId ? patientById.get(r.patientId) : null;
    return {
      id: r.id,
      date: r.createdAt,
      movementType: r.movementType,
      drugName: b?.drug?.drugName ?? '-',
      batchNumber: b?.batchNumber ?? null,
      quantity: r.quantity,
      patient: p ? `${p.firstName} ${p.lastName ?? ''}`.trim() : null,
      patientMrn: p?.mrn ?? null,
      reason: r.reason,
      documentNumber: docNumber(r),
    };
  });
  return { items, total: items.length };
}

const TRANSFER_REASON = /^Stock transfer\s+(\S+)/i;
// How far a transfer's receive time may sit from its ward-ledger row.
const TRANSFER_MATCH_MS = 5 * 60 * 1000;

/**
 * ADMIN-349: the document behind each ward-ledger row. A received row names its
 * transfer (ST-…) — from the reason the transfer writes, or, for rows written
 * before it did, the received transfer of the same batch and quantity into this
 * ward at that moment. A dispensed row names its bill. A direct issue from the
 * central pharmacy has no document, and stays null.
 */
async function wardLedgerDocumentNumbers(
  tenantId: string,
  wardId: string,
  rows: Array<{ id: string; movementType: string; drugBatchId: string; quantity: number; billId: string | null; reason: string | null; createdAt: Date }>,
): Promise<(r: { id: string }) => string | null> {
  const out = new Map<string, string>();
  const billIds = [...new Set(rows.map((r) => r.billId).filter((v): v is string => !!v))];
  const unmatched = rows.filter((r) => r.movementType === 'received' && !TRANSFER_REASON.test(r.reason ?? ''));
  const [bills, transfers] = await Promise.all([
    billIds.length
      ? prisma.bill.findMany({ where: { tenantId, id: { in: billIds } }, select: { id: true, billNumber: true } })
      : Promise.resolve([]),
    unmatched.length
      ? prisma.stockTransfer.findMany({
          where: {
            tenantId, toWardId: wardId, status: 'received',
            drugBatchId: { in: [...new Set(unmatched.map((r) => r.drugBatchId))] },
          },
          select: { transferNumber: true, drugBatchId: true, quantityTransferred: true, receivedAt: true, dispatchedAt: true },
        })
      : Promise.resolve([]),
  ]);
  const billNo = new Map(((bills ?? []) as any[]).map((b) => [b.id as string, b.billNumber as string]));
  const pool = [...((transfers ?? []) as any[])];
  for (const r of rows) {
    const fromReason = TRANSFER_REASON.exec(r.reason ?? '')?.[1];
    if (fromReason) out.set(r.id, fromReason);
    else if (r.billId && billNo.get(r.billId)) out.set(r.id, billNo.get(r.billId)!);
    else if (r.movementType === 'received') {
      const at = r.createdAt.getTime();
      const i = pool.findIndex((t) => {
        const when = (t.receivedAt ?? t.dispatchedAt) as Date | null;
        return t.drugBatchId === r.drugBatchId && t.quantityTransferred === r.quantity && !!when &&
          Math.abs(when.getTime() - at) <= TRANSFER_MATCH_MS;
      });
      // Each transfer explains one row.
      if (i >= 0) out.set(r.id, pool.splice(i, 1)[0].transferNumber);
    }
  }
  return (r) => out.get(r.id) ?? null;
}

/**
 * IP design doc (Step 3 — Credit & Clearance Check). Before dispensing routine
 * drugs to a CASH IP patient, the system must confirm the running bill hasn't
 * outrun the deposit. Returns the patient's live credit picture so the UI can
 * show a "Credit Limit Exceeded — Clearance Required" warning. Package /
 * insurance / corporate patients settle against advance / TPA and are never
 * gated here; life-saving drugs bypass the gate entirely.
 */
export async function getPatientCreditStatus(tenantId: string, patientId: string) {
  const admission = await prisma.admission.findFirst({
    where: { tenantId, patientId, status: ACTIVE_ADMISSION_STATUS },
    orderBy: { admissionDate: 'desc' },
    select: { id: true, billingCategory: true, depositAmount: true },
  });
  // Emergency and Day Care are admissions like any other — the credit rules are
  // identical — but the counter should be able to SEE which it is dealing with.
  const admissionType = admission
    ? normalizeAdmissionType(
        (
          await prisma.$queryRaw<{ admission_type: string | null }[]>`
            SELECT admission_type FROM admissions WHERE id = ${admission.id}
          `
        )[0]?.admission_type,
      )
    : null;
  const category = (admission?.billingCategory ?? 'cash').toLowerCase();
  const deposit = admission ? Number(admission.depositAmount) : 0;

  // Running bill = the patient's currently-open (unsettled) bills.
  const agg = await prisma.bill.aggregate({
    where: { tenantId, patientId, status: { in: ['draft', 'pending', 'partially_paid'] } },
    _sum: { totalAmount: true, balanceDue: true },
  });
  const billed = round2(Number(agg._sum.totalAmount ?? 0));
  const balanceDue = round2(Number(agg._sum.balanceDue ?? 0));
  const available = round2(deposit - billed);
  const exceeded = billed > deposit;
  // Only cash IP patients are held; everyone else settles elsewhere.
  const requiresClearance = !!admission && category === 'cash' && exceeded;

  return {
    patientId,
    hasAdmission: !!admission,
    admissionId: admission?.id ?? null,
    admissionType,
    category,
    deposit,
    billed,
    balanceDue,
    available,
    exceeded,
    requiresClearance,
  };
}

/**
 * §4.1 Flow 2 — consolidated IP billing summary for a patient: every non-cancelled
 * bill, charges grouped by service category, deposit / paid / balance, and (for
 * insurance / corporate patients) the insurer + TPA + policy header. This is the
 * TPA-format summary the hospital submits for cashless settlement; for cash /
 * package patients it doubles as a plain running statement.
 */
export async function getIpBillingSummary(tenantId: string, patientId: string) {
  const patient = await prisma.patient.findFirst({
    where: { id: patientId, tenantId },
    select: { id: true, mrn: true, firstName: true, lastName: true, phone: true, gender: true, dateOfBirth: true },
  });
  if (!patient) throw AppError.notFound('Patient not found');

  const admission = await prisma.admission.findFirst({
    where: { tenantId, patientId, status: ACTIVE_ADMISSION_STATUS },
    orderBy: { admissionDate: 'desc' },
    select: { id: true, billingCategory: true, depositAmount: true, admissionDate: true },
  });
  const category = (admission?.billingCategory ?? 'cash').toLowerCase();
  const isTpa = category === 'insurance' || category === 'corporate';

  // Insurer / TPA header for a cashless submission.
  let insurance:
    | { insurer: string | null; tpa: string | null; policyNumber: string; planName: string | null }
    | null = null;
  if (isTpa) {
    const policy = await prisma.insurancePolicy.findFirst({
      where: { tenantId, patientId },
      orderBy: { createdAt: 'desc' },
      select: {
        policyNumber: true,
        planName: true,
        insurer: { select: { name: true } },
        tpa: { select: { name: true } },
      },
    });
    if (policy) {
      insurance = {
        insurer: policy.insurer?.name ?? null,
        tpa: policy.tpa?.name ?? null,
        policyNumber: policy.policyNumber,
        planName: policy.planName ?? null,
      };
    }
  }

  const bills = await prisma.bill.findMany({
    where: { tenantId, patientId, status: { not: 'cancelled' } },
    orderBy: { billDate: 'asc' },
    select: {
      id: true,
      billNumber: true,
      billDate: true,
      totalAmount: true,
      amountPaid: true,
      balanceDue: true,
      status: true,
      billItems: {
        orderBy: { createdAt: 'asc' },
        select: { description: true, category: true, quantity: true, unitPrice: true, totalAmount: true },
      },
    },
  });

  // Group charges by service category (pharmacy / lab / radiology / procedure / …)
  // for the TPA breakup line.
  const byCategory: Record<string, number> = {};
  for (const b of bills) {
    for (const it of b.billItems) {
      const c = String(it.category);
      byCategory[c] = round2((byCategory[c] ?? 0) + Number(it.totalAmount));
    }
  }
  const categoryTotals = Object.entries(byCategory)
    .map(([cat, amount]) => ({ category: cat, amount }))
    .sort((a, b) => b.amount - a.amount);

  const totalBilled = round2(bills.reduce((s, b) => s + Number(b.totalAmount), 0));
  const totalPaid = round2(bills.reduce((s, b) => s + Number(b.amountPaid), 0));
  const balanceDue = round2(bills.reduce((s, b) => s + Number(b.balanceDue), 0));
  const deposit = admission ? Number(admission.depositAmount) : 0;

  // TPA reimbursable split (spec — Cashless/TPA): a cashless insurer pays for the
  // reimbursable drugs but not certain disposables/consumables, which the patient
  // settles out-of-pocket. Plus the take-home (TTO) discharge meds total. Derived
  // from this patient's pharmacy dispenses via each drug's isReimbursable flag.
  const dispenses = (await prisma.dispensingRecord.findMany({
    where: { tenantId, patientId, cancelledAt: null },
    select: {
      lineTotal: true,
      isTto: true,
      drugBatch: { select: { drug: { select: { isReimbursable: true } } } },
    },
  })) ?? [];
  let reimbursable = 0;
  let nonReimbursable = 0;
  let takeHome = 0;
  for (const d of dispenses) {
    const amt = Number(d.lineTotal ?? 0);
    if (d.drugBatch?.drug?.isReimbursable === false) nonReimbursable += amt;
    else reimbursable += amt;
    if (d.isTto) takeHome += amt;
  }

  return {
    patient,
    admission: admission ? { ...admission, billingCategory: category } : null,
    category,
    isTpa,
    insurance,
    bills,
    categoryTotals,
    // Reimbursable = claim from TPA; non-reimbursable = collect from patient.
    pharmacySplit: {
      reimbursable: round2(reimbursable),
      nonReimbursable: round2(nonReimbursable),
      takeHome: round2(takeHome),
    },
    totals: { totalBilled, totalPaid, balanceDue, deposit, available: round2(deposit - balanceDue) },
  };
}

// ============================================================
// OP pre-packing — "Stock Hold" / "Pre-Packed" (spec OP Step 1)
// ============================================================

/**
 * Pre-pack a prescription before the patient arrives: reserve each line from its
 * chosen batch (deducting it from the Available-to-Sell pool) WITHOUT billing.
 * Quantities are in BASE (loose) units. The hold sits until it is collected
 * (converted to a paid sale) or released (returned to the pool).
 */
export async function prePackHold(
  tenantId: string,
  userId: string,
  data: {
    patientId?: string;
    prescriptionId?: string;
    notes?: string;
    items: Array<{ drugBatchId: string; quantity: number }>;
  },
) {
  if (!data.items?.length) throw AppError.badRequest('Add at least one item to pre-pack');
  if (data.patientId) {
    const p = await prisma.patient.findFirst({ where: { id: data.patientId, tenantId }, select: { id: true } });
    if (!p) throw AppError.notFound('Patient not found');
  }

  return prisma.$transaction(async (tx) => {
    const holdItems: any[] = [];
    for (const item of data.items) {
      if (item.quantity <= 0) throw AppError.badRequest('Quantity must be positive');
      const batch = await tx.drugBatch.findFirst({
        where: { id: item.drugBatchId, tenantId },
        include: { drug: { select: { drugName: true, category: true, price: true, taxPercent: true, ...UNIT_SELECT } } },
      });
      if (!batch) throw AppError.notFound(`Drug batch ${item.drugBatchId} not found`);
      if (isBatchExpired(batch)) throw AppError.badRequest('Cannot pre-pack from an expired batch');
      if (batch.isRecalled) throw AppError.badRequest('Cannot pre-pack from a recalled batch');
      if (batch.quantityInStock < item.quantity) {
        throw AppError.badRequest(
          `Insufficient stock for ${batch.drug?.drugName ?? 'drug'} (have ${formatDrugQty(batch.quantityInStock, batch.drug)}, ` +
            `need ${formatDrugQty(item.quantity, batch.drug)})`,
        );
      }
      await tx.drugBatch.update({ where: { id: batch.id }, data: { quantityInStock: { decrement: item.quantity } } });
      // 349: reserved stock leaves the shelf count, so the ledger records it.
      await recordDrugStockMovement(tx, {
        tenantId, drugId: batch.drugId, drugBatchId: batch.id, movementType: 'hold',
        quantity: -item.quantity, referenceType: 'stock_hold', performedBy: userId,
      });
      holdItems.push({
        drugFormularyId: batch.drugId,
        drugBatchId: batch.id,
        quantity: item.quantity,
        saleUnit: 'loose',
        unitPrice: pickDispenseUnitPrice(batch as any),
        taxPercent: batch.drug?.taxPercent != null ? Number(batch.drug.taxPercent) : 0,
      });
    }
    const hold = await tx.pharmacyStockHold.create({
      data: {
        tenantId,
        patientId: data.patientId ?? null,
        prescriptionId: data.prescriptionId ?? null,
        status: 'held',
        createdById: userId,
        notes: data.notes ?? null,
        items: { create: holdItems },
      },
      include: { items: { include: { drug: { select: { drugName: true, category: true, strength: true } }, drugBatch: { select: { batchNumber: true } } } } },
    });
    logger.info({ tenantId, holdId: hold.id, items: holdItems.length }, 'Pharmacy stock pre-packed (held)');
    return hold;
  });
}

/**
 * Collect a pre-packed hold when the patient arrives: convert it into a paid
 * sale. The held stock is restored and then billed through the normal sale path
 * (one invoice, dispensing records, payment) so the receipt/GST/returns all work
 * identically. On any sale failure the stock is re-held so the invariant holds.
 */
export async function collectHold(
  tenantId: string,
  userId: string,
  holdId: string,
  extras: {
    payments?: any[]; billDiscountPercent?: number; billDiscountAmount?: number;
    /** 344: required by the sale when the pick-up is not fully paid. */
    creditReason?: string | null;
  } = {},
) {
  const hold = await prisma.pharmacyStockHold.findFirst({ where: { id: holdId, tenantId }, include: { items: true } });
  if (!hold) throw AppError.notFound('Stock hold not found');
  if (hold.status !== 'held') throw AppError.badRequest(`This hold is already ${hold.status}.`);

  // Restore the reserved stock so the normal sale can deduct + bill it.
  await prisma.$transaction(async (tx) => {
    for (const it of hold.items) {
      await tx.drugBatch.update({ where: { id: it.drugBatchId }, data: { quantityInStock: { increment: it.quantity } } });
      // 349: released back to the shelf; the sale below records its own outflow.
      await recordDrugStockMovement(tx, {
        tenantId, drugId: it.drugFormularyId, drugBatchId: it.drugBatchId, movementType: 'hold_release',
        quantity: it.quantity, referenceType: 'stock_hold', referenceId: holdId, performedBy: userId,
      });
    }
  });

  try {
    const sale = await createPharmacySale(tenantId, userId, {
      patientId: hold.patientId ?? undefined,
      prescriptionId: hold.prescriptionId ?? undefined,
      items: hold.items.map((i) => ({ drugBatchId: i.drugBatchId, quantity: i.quantity, saleUnit: 'loose' as const })),
      payments: extras.payments,
      billDiscountPercent: extras.billDiscountPercent,
      billDiscountAmount: extras.billDiscountAmount,
      creditReason: extras.creditReason ?? undefined,
    } as CreatePharmacySaleInput);
    const updated = await prisma.pharmacyStockHold.update({
      where: { id: holdId },
      data: { status: 'collected', collectedAt: new Date(), billId: sale.bill.id },
    });
    return { hold: updated, sale };
  } catch (err) {
    // Sale failed — re-hold the stock so the reservation invariant is preserved.
    await prisma.$transaction(async (tx) => {
      for (const it of hold.items) {
        await tx.drugBatch.update({ where: { id: it.drugBatchId }, data: { quantityInStock: { decrement: it.quantity } } });
        await recordDrugStockMovement(tx, {
          tenantId, drugId: it.drugFormularyId, drugBatchId: it.drugBatchId, movementType: 'hold',
          quantity: -it.quantity, referenceType: 'stock_hold', referenceId: holdId, performedBy: userId,
        });
      }
    });
    throw err;
  }
}

/** Release a hold the patient never collected — return all reserved stock. */
export async function releaseHold(tenantId: string, userId: string, holdId: string) {
  const hold = await prisma.pharmacyStockHold.findFirst({ where: { id: holdId, tenantId }, include: { items: true } });
  if (!hold) throw AppError.notFound('Stock hold not found');
  if (hold.status !== 'held') throw AppError.badRequest(`This hold is already ${hold.status}.`);
  return prisma.$transaction(async (tx) => {
    for (const it of hold.items) {
      await tx.drugBatch.update({ where: { id: it.drugBatchId }, data: { quantityInStock: { increment: it.quantity } } });
      // 349: an uncollected hold goes back on the shelf.
      await recordDrugStockMovement(tx, {
        tenantId, drugId: it.drugFormularyId, drugBatchId: it.drugBatchId, movementType: 'hold_release',
        quantity: it.quantity, referenceType: 'stock_hold', referenceId: holdId, performedBy: userId,
      });
    }
    return tx.pharmacyStockHold.update({ where: { id: holdId }, data: { status: 'released', releasedAt: new Date() } });
  });
}

export async function listStockHolds(tenantId: string, query: { status?: string; patientId?: string } = {}) {
  const where: any = { tenantId };
  if (query.status) where.status = query.status;
  if (query.patientId) where.patientId = query.patientId;
  const rows = await prisma.pharmacyStockHold.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 1000,
    include: {
      patient: { select: { mrn: true, firstName: true, lastName: true } },
      items: { include: { drug: { select: { drugName: true, category: true, strength: true } }, drugBatch: { select: { batchNumber: true } } } },
    },
  });
  return {
    items: rows.map((r) => ({
      id: r.id,
      status: r.status,
      createdAt: r.createdAt,
      collectedAt: r.collectedAt,
      patient: r.patient ? { mrn: r.patient.mrn, name: `${r.patient.firstName} ${r.patient.lastName ?? ''}`.trim() } : null,
      notes: r.notes,
      items: r.items.map((i) => ({
        id: i.id,
        drugName: i.drug?.drugName ?? '-',
        strength: i.drug?.strength ?? null,
        batchNumber: i.drugBatch?.batchNumber ?? null,
        quantity: i.quantity,
        unitPrice: i.unitPrice != null ? Number(i.unitPrice) : null,
      })),
      total: round2(r.items.reduce((s, i) => s + Number(i.unitPrice ?? 0) * i.quantity, 0)),
    })),
    total: rows.length,
  };
}

/**
 * Settle a bill header from its lines, after the stock transaction has
 * committed.
 *
 * Outside the transaction on purpose — a header recalculation must not hold
 * stock locks open — and best effort, because the charge IS on the bill either
 * way. Only the header figures would be stale, and a failed recalculation must
 * never undo a dispense that has already moved stock.
 */
async function settlePharmacyBillHeader(billId: string | null | undefined): Promise<void> {
  if (!billId) return;
  try {
    const billing = await import('../billing/billing.service');
    await billing.recalculateBillTotalsPublic(billId);
  } catch (err) {
    logger.warn({ err, billId }, 'Could not settle the bill header after a pharmacy movement');
  }
}

/**
 * G13: a ward dispenses a drug from its own stock to a patient. Decrements ward
 * stock, logs the ward ledger, and posts the charge to the patient's open IP
 * bill (creating a draft IP-ward bill if none) so it's billed next cycle.
 *
 * IP credit gate: for a cash patient whose running bill has outrun the deposit,
 * the dispense is blocked unless `override` (clearance given) is set or the drug
 * is flagged life-saving.
 */
export async function dispenseFromWard(
  tenantId: string,
  userId: string,
  data: { wardId: string; drugBatchId: string; patientId: string; quantity: number; admissionId?: string; reason?: string; override?: boolean },
) {
  if (data.quantity <= 0) throw AppError.badRequest('Quantity must be positive');

  const patient = await prisma.patient.findFirst({ where: { id: data.patientId, tenantId }, select: { id: true } });
  if (!patient) throw AppError.notFound('Patient not found');

  // Read before the transaction opens: the profile and the rate masters must
  // not be fetched while stock locks are held.
  const wardTaxResolver = await taxResolverFor(tenantId);

  const result = await prisma.$transaction(async (tx) => {
    const ws = await tx.wardStock.findFirst({
      where: { tenantId, wardId: data.wardId, drugBatchId: data.drugBatchId },
    });
    if (!ws || ws.quantityInStock < data.quantity) {
      throw AppError.badRequest(`Insufficient ward stock (have ${ws?.quantityInStock ?? 0}, need ${data.quantity})`);
    }

    const batch = await tx.drugBatch.findUnique({
      where: { id: data.drugBatchId },
      include: {
        drug: {
          select: {
            drugName: true, category: true, price: true, taxPercent: true, hsnCode: true,
            gstTreatment: true,
            ...UNIT_SELECT,
            isLifeSaving: true, isNarcotic: true, isReimbursable: true,
            // Read by the controlled-drug gate.
            schedule: true, controlledClass: true, vaultControlled: true,
          },
        },
      },
    });
    if (!batch) throw AppError.notFound('Drug batch not found');

    // Stock that went bad AFTER it reached the ward.
    //
    // transferToWard refuses an expired or recalled batch, but that is the
    // pharmacy door: a batch passes through it good and then sits in the ward
    // cupboard for weeks. Nothing looked at it again, so an expired tablet
    // could be given to a patient and billed for, and a recall could be
    // declared while the stock it covers stayed quietly dispensable on every
    // ward that held it — the one place a recall most needs to reach.
    //
    // Checked here rather than only in the shelf listing because the listing is
    // a convenience and this is the decision.
    if (isBatchExpired(batch)) {
      throw AppError.badRequest(
        `This batch expired on ${new Date(batch.expiryDate).toLocaleDateString('en-IN')}. Do not give it. Send it back to the pharmacy for disposal.`,
      );
    }
    if (batch.isRecalled) {
      throw AppError.badRequest(
        `This batch has been recalled${batch.recallReason ? ` — ${batch.recallReason}` : ''}. Do not give it. Send it back to the pharmacy.`,
      );
    }

    // Controlled-drug gate — see createDispense above. This is the path a nurse
    // uses at the bedside, and the one the old hard block made unusable for her.
    const control = await checkControlledDispense(
      tenantId,
      batch.drug,
      {
        userId,
        witnessedById: (data as any).witnessedById,
        witnessPassword: (data as any).witnessPassword,
        fromBatchStock: true,
      },
      'consumption workflow, not ward stock',
    );

    // IP credit gate — block a cash patient who is over deposit unless clearance
    // was given (override) or the drug is life-saving (design doc IP Step 3).
    if (!data.override && !batch.drug?.isLifeSaving) {
      const credit = await getPatientCreditStatus(tenantId, data.patientId);
      if (credit.requiresClearance) {
        throw AppError.badRequest(
          `Credit Limit Exceeded — Clearance Required. Running bill ₹${credit.billed.toFixed(2)} exceeds deposit ₹${credit.deposit.toFixed(2)}. Collect a top-up deposit or dispense with clearance.`,
        );
      }
    }

    await tx.wardStock.update({ where: { id: ws.id }, data: { quantityInStock: { decrement: data.quantity } } });

    // Pricing — per base unit, MRP (tax-inclusive); derive embedded GST.
    const unitPrice = Number(batch.sellingPrice ?? batch.drug?.price ?? batch.purchasePrice ?? 0);
    const taxPct = batch.drug?.taxPercent != null ? Number(batch.drug.taxPercent) : 0;
    const gross = round2(unitPrice * data.quantity);
    const taxAmt = round2(gross - gross / (1 + taxPct / 100));

    // G2: scope the ward-issue bill to the admission (explicit hint or the
    // patient's active admission) so the running IP ledger is per-stay.
    const admId = data.admissionId
      ?? (await tx.admission.findFirst({ where: { tenantId, patientId: data.patientId, status: ACTIVE_ADMISSION_STATUS }, orderBy: { admissionDate: 'desc' }, select: { id: true } }))?.id
      ?? null;

    // Post the charge to the patient's open bill; else open a draft IP-ward bill.
    // Never the `ADV-` advance bucket, and — with a stay in progress — never
    // another visit's counter bill; see shared/charge-bill.
    let bill = await findOpenChargeBill(tx, { tenantId, patientId: data.patientId, admissionId: admId });
    if (!bill) {
      bill = await createBillInSeries(tx, 'IPW', {
        tenantId,
        patientId: data.patientId,
        admissionId: admId,
        billDate: new Date(),
        status: 'draft',
        generatedBy: userId,
      });
    } else if (!bill.admissionId && admId) {
      bill = await tx.bill.update({ where: { id: bill.id }, data: { admissionId: admId } });
    }

    // A dose off the ward shelf is the commonest thing a hospital gives an
    // inpatient, and it is part of the composite supply their treatment is —
    // so it is exempt. The rules decide; this supplies the facts.
    const priced = wardTaxResolver.price(
      {
        kind: supplyKindForInventoryCategory(batch.drug?.category),
        // G-1: the item's own rate beats its HSN heading.
        ...itemTaxContext({ hsnCode: batch.drug?.hsnCode, taxPercent: taxPct, gstTreatment: batch.drug?.gstTreatment }),
        taxInclusive: true,
        patientAdmitted: true,
        issuedForTreatment: true,
      },
      { unitPrice, quantity: data.quantity },
    );

    await tx.billItem.create({
      data: {
        billId: bill.id,
        description: `${batch.drug?.drugName ?? 'Medication'} (Batch ${batch.batchNumber}) — ward issue, ${formatDrugQty(data.quantity, batch.drug)}`,
        qtyUnits: { ...qtyUnitsOf(batch.drug) },
        category: 'pharmacy',
        quantity: data.quantity,
        unitPrice,
        ...billItemTaxFields(priced),
        referenceType: 'ward_dispense',
        referenceId: ws.id,
        isAutoPulled: true,
        isReimbursable: batch.drug?.isReimbursable ?? null,
      },
    });

    // The header is derived from the lines once the stock transaction commits —
    // see the settle call after this transaction. It was maintained by hand
    // here, which drifts from the lines and cannot carry the GST split.

    await tx.wardStockLedger.create({
      data: {
        tenantId,
        wardId: data.wardId,
        drugId: ws.drugId,
        drugBatchId: data.drugBatchId,
        movementType: 'dispensed',
        quantity: data.quantity,
        patientId: data.patientId,
        // The stay the charge was posted against, not just the one the caller
        // happened to name. The bill is scoped to `admId` — which falls back to
        // the patient's open admission — and the ledger has to agree with it,
        // or a per-stay medicine consumption report reads zero for every dose
        // given from a ward shelf, which is most of them.
        admissionId: admId,
        billId: bill.id,
        performedBy: userId,
        reason: data.reason ?? null,
      },
    });

    return { billId: bill.id, billNumber: bill.billNumber, charged: gross };
  });

  await settlePharmacyBillHeader((result as any)?.billId);
  logger.info({ tenantId, ...data, ...result }, 'Ward stock dispensed to patient');
  return result;
}

/**
 * G13: return ward stock to the central pharmacy (the reverse of transferToWard).
 * Used when a ward has excess or near-expiry medicine — it goes back to central
 * (restoring the batch's stock so it can be re-issued or returned to the vendor)
 * and the movement is logged as 'returned' in the ward ledger.
 */
export async function returnWardStock(
  tenantId: string,
  userId: string,
  roles: string[],
  data: { wardId: string; drugBatchId: string; quantity: number; reason?: string },
) {
  assertPharmacyAdmin(roles, 'return ward stock');
  if (data.quantity <= 0) throw AppError.badRequest('Quantity must be positive');

  const ward = await prisma.ward.findFirst({ where: { id: data.wardId, tenantId }, select: { id: true } });
  if (!ward) throw AppError.notFound('Ward not found');

  const result = await prisma.$transaction(async (tx) => {
    const ws = await tx.wardStock.findFirst({
      where: { tenantId, wardId: data.wardId, drugBatchId: data.drugBatchId },
    });
    if (!ws || ws.quantityInStock < data.quantity) {
      throw AppError.badRequest(`Insufficient ward stock (have ${ws?.quantityInStock ?? 0}, need ${data.quantity})`);
    }

    await tx.wardStock.update({ where: { id: ws.id }, data: { quantityInStock: { decrement: data.quantity } } });
    // Restore central stock for the batch.
    await tx.drugBatch.update({ where: { id: data.drugBatchId }, data: { quantityInStock: { increment: data.quantity } } });
    // 349: back into central pharmacy stock.
    await recordDrugStockMovement(tx, {
      tenantId, drugId: ws.drugId, drugBatchId: data.drugBatchId, movementType: 'ward_return',
      quantity: data.quantity, referenceType: 'ward', referenceId: data.wardId, performedBy: userId,
      notes: data.reason ?? null,
    });

    await tx.wardStockLedger.create({
      data: {
        tenantId,
        wardId: data.wardId,
        drugId: ws.drugId,
        drugBatchId: data.drugBatchId,
        movementType: 'returned',
        quantity: data.quantity,
        performedBy: userId,
        reason: data.reason ?? null,
      },
    });

    return { wardStockId: ws.id, returned: data.quantity };
  });

  logger.info({ tenantId, ...data }, 'Ward stock returned to central');
  return result;
}

/**
 * G13: correct a ward's on-hand count (breakage, spillage, miscount) to a
 * physically-verified quantity. Central stock is NOT touched — this only fixes
 * the ward figure — and the signed delta is logged as 'adjusted' with the reason.
 */
export async function adjustWardStock(
  tenantId: string,
  userId: string,
  roles: string[],
  data: { wardId: string; drugBatchId: string; newQuantity: number; reason: string },
) {
  assertPharmacyAdmin(roles, 'adjust ward stock');
  if (data.newQuantity < 0) throw AppError.badRequest('Corrected quantity cannot be negative');

  const result = await prisma.$transaction(async (tx) => {
    const ws = await tx.wardStock.findFirst({
      where: { tenantId, wardId: data.wardId, drugBatchId: data.drugBatchId },
    });
    if (!ws) throw AppError.notFound('Ward stock not found');

    const from = ws.quantityInStock;
    const delta = data.newQuantity - from;
    await tx.wardStock.update({ where: { id: ws.id }, data: { quantityInStock: data.newQuantity } });

    await tx.wardStockLedger.create({
      data: {
        tenantId,
        wardId: data.wardId,
        drugId: ws.drugId,
        drugBatchId: data.drugBatchId,
        movementType: 'adjusted',
        // Signed, deliberately. Finding five in a cupboard and breaking three
        // are opposite events, and Math.abs recorded them identically — which
        // left the direction of every correction recoverable only by reading
        // the English in `reason`. A stock report cannot add that up.
        //
        // The other three movement types are directional by their name
        // (received in, dispensed out) and stay positive; only an adjustment
        // can go either way.
        quantity: delta,
        performedBy: userId,
        reason: `${data.reason} (${from} → ${data.newQuantity})`,
      },
    });

    return { wardStockId: ws.id, from, to: data.newQuantity, delta };
  });

  logger.info({ tenantId, ...data, delta: result.delta }, 'Ward stock adjusted');
  return result;
}

// ============================================================
// G15 — Mandatory pharmacy reports
// ============================================================

/** Daily Transaction Report (EOD): counter sales for a day + payment-mode breakup. */
export async function getDailyTransactionReport(tenantId: string, dateStr?: string) {
  const day = dateStr ? new Date(dateStr) : new Date();
  const start = new Date(day);
  start.setHours(0, 0, 0, 0);
  const end = new Date(day);
  end.setHours(23, 59, 59, 999);

  const bills = await prisma.bill.findMany({
    where: { tenantId, billNumber: { startsWith: 'PH-' }, billDate: { gte: start, lte: end } },
    select: {
      id: true,
      billNumber: true,
      billDate: true,
      totalAmount: true,
      discountAmount: true,
      taxAmount: true,
      amountPaid: true,
      status: true,
      patient: { select: { firstName: true, lastName: true, mrn: true } },
      payments: { select: { amount: true, paymentMethod: true, status: true } },
    },
    orderBy: { billDate: 'asc' },
    take: 2000,
  });

  const byMode: Record<string, number> = {};
  let gross = 0;
  let discount = 0;
  let tax = 0;
  let collected = 0;
  let cancelled = 0;
  for (const b of bills) {
    if (b.status === 'cancelled') {
      cancelled += 1;
      continue;
    }
    gross += Number(b.totalAmount ?? 0);
    discount += Number(b.discountAmount ?? 0);
    tax += Number(b.taxAmount ?? 0);
    collected += Number(b.amountPaid ?? 0);
    for (const p of b.payments) {
      if (p.status !== 'completed') continue;
      byMode[p.paymentMethod] = round2((byMode[p.paymentMethod] ?? 0) + Number(p.amount));
    }
  }

  return {
    date: start,
    bills,
    summary: {
      billCount: bills.length - cancelled,
      cancelledCount: cancelled,
      gross: round2(gross),
      discount: round2(discount),
      tax: round2(tax),
      collected: round2(collected),
      byPaymentMode: byMode,
    },
  };
}

/** Purchase Report: stock inward (batches received) over a date range. */
export async function getPurchaseReport(
  tenantId: string,
  query: { fromDate?: string; toDate?: string; supplierId?: string },
) {
  // G-9: opening stock is not a purchase. Rows made before the flag existed are
  // recognised by their fixed OPENING batch number and the absence of a supplier.
  const where: any = {
    tenantId,
    isOpeningStock: false,
    NOT: { batchNumber: 'OPENING', supplierId: null },
  };
  if (query.supplierId) where.supplierId = query.supplierId;
  if (query.fromDate || query.toDate) {
    where.createdAt = {};
    if (query.fromDate) where.createdAt.gte = new Date(query.fromDate);
    if (query.toDate) where.createdAt.lte = new Date(query.toDate);
  }

  const batches = await prisma.drugBatch.findMany({
    where,
    select: {
      id: true,
      batchNumber: true,
      expiryDate: true,
      createdAt: true,
      mrp: true,
      purchasePrice: true,
      purchaseDiscountPercent: true,
      gstPercent: true,
      quantityReceived: true,
      freeQuantity: true,
      invoiceNumber: true,
      invoiceDate: true,
      inputCgst: true,
      inputSgst: true,
      inputIgst: true,
      drug: { select: { id: true, drugName: true, category: true } },
      supplier: { select: { id: true, name: true, gstNumber: true, stateCode: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 3000,
  });
  const purchaseHomeState = await homeStateCode(tenantId);

  let totalQty = 0;
  let totalValue = 0;
  let totalTax = 0;
  const items = batches.map((b) => {
    const econ = batchPurchaseEconomics(b as any);
    totalQty += b.quantityReceived;
    totalValue += econ.netPurchaseValue ?? 0;
    totalTax += econ.taxAmount ?? 0;
    return {
      batchId: b.id,
      drugName: b.drug?.drugName ?? '-',
      batchNumber: b.batchNumber,
      supplier: b.supplier?.name ?? null,
      invoiceNumber: b.invoiceNumber ?? null,
      invoiceDate: b.invoiceDate ?? null,
      receivedAt: b.createdAt,
      expiryDate: b.expiryDate,
      quantityReceived: b.quantityReceived,
      freeQuantity: b.freeQuantity ?? 0,
      mrp: b.mrp != null ? Number(b.mrp) : null,
      purchaseRate: b.purchasePrice != null ? Number(b.purchasePrice) : null,
      discountPercent: b.purchaseDiscountPercent != null ? Number(b.purchaseDiscountPercent) : null,
      gstPercent: b.gstPercent != null ? Number(b.gstPercent) : null,
      netPurchaseValue: econ.netPurchaseValue,
      taxAmount: econ.taxAmount,
      // G-10: the head split — stored on the receipt, else derived from the
      // supplier's GSTIN state against the hospital's.
      supplierGstin: b.supplier?.gstNumber ?? null,
      ...(() => {
        const stored = b.inputCgst != null || b.inputSgst != null || b.inputIgst != null;
        if (stored) {
          return {
            cgstAmount: Number(b.inputCgst ?? 0),
            sgstAmount: Number(b.inputSgst ?? 0),
            igstAmount: Number(b.inputIgst ?? 0),
          };
        }
        const t = purchaseLineTax({
          taxableValue: econ.netPurchaseValue ?? 0,
          ratePercent: b.gstPercent != null ? Number(b.gstPercent) : null,
          supplierState: supplierStateOf(b.supplier),
          homeState: purchaseHomeState,
        });
        return { cgstAmount: t.cgst, sgstAmount: t.sgst, igstAmount: t.igst };
      })(),
    };
  });

  return {
    items,
    totals: { lineCount: items.length, totalQty, totalValue: round2(totalValue), totalTax: round2(totalTax) },
  };
}

/** Stock Valuation Report: on-hand stock at purchase value and selling value. */
export async function getStockValuationReport(tenantId: string) {
  const batches = await prisma.drugBatch.findMany({
    where: { tenantId, isExpired: false, quantityInStock: { gt: 0 } },
    select: {
      id: true,
      batchNumber: true,
      quantityInStock: true,
      purchasePrice: true,
      sellingPrice: true,
      expiryDate: true,
      drug: { select: { id: true, drugName: true, category: true } },
    },
    orderBy: { drug: { drugName: 'asc' } },
    take: 5000,
  });

  let totalPurchaseValue = 0;
  let totalSellingValue = 0;
  const items = batches.map((b) => {
    const purchaseValue = round2(Number(b.purchasePrice ?? 0) * b.quantityInStock);
    const sellingValue = round2(Number(b.sellingPrice ?? 0) * b.quantityInStock);
    totalPurchaseValue += purchaseValue;
    totalSellingValue += sellingValue;
    return {
      batchId: b.id,
      drugName: b.drug?.drugName ?? '-',
      batchNumber: b.batchNumber,
      quantityInStock: b.quantityInStock,
      expiryDate: b.expiryDate,
      purchaseValue,
      sellingValue,
    };
  });

  return {
    items,
    totals: {
      batchCount: items.length,
      totalPurchaseValue: round2(totalPurchaseValue),
      totalSellingValue: round2(totalSellingValue),
      potentialMargin: round2(totalSellingValue - totalPurchaseValue),
    },
  };
}

/**
 * Vendor-wise Segregation (G15): per-vendor purchase value, stock qty, medicines.
 * Each row carries the vendor's metadata (GSTIN / drug-licence / contact) so the
 * report auto-populates vendor details on dropdown selection rather than only an
 * id. When a single vendor is selected, `vendor` returns that supplier's full
 * record even if it has no batches yet.
 */
export async function getVendorWiseReport(tenantId: string, supplierId?: string) {
  const where: any = { tenantId, supplierId: supplierId ?? { not: null } };
  const batches = await prisma.drugBatch.findMany({
    where,
    select: {
      drugId: true,
      supplierId: true,
      quantityReceived: true,
      quantityInStock: true,
      purchasePrice: true,
      purchaseDiscountPercent: true,
      supplier: {
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          address: true,
          gstNumber: true,
          licenseNumber: true,
          supplyType: true,
        },
      },
    },
    take: 8000,
  });

  type VendorMeta = {
    phone: string | null;
    email: string | null;
    address: string | null;
    gstNumber: string | null;
    licenseNumber: string | null;
    supplyType: string | null;
  };
  const map = new Map<
    string,
    {
      supplierId: string;
      supplierName: string;
      totalPaid: number;
      totalQty: number;
      inStockQty: number;
      drugIds: Set<string>;
      batchCount: number;
      meta: VendorMeta;
    }
  >();
  for (const b of batches) {
    if (!b.supplierId) continue;
    const net = Number(b.purchasePrice ?? 0) * (1 - Number(b.purchaseDiscountPercent ?? 0) / 100) * b.quantityReceived;
    const cur =
      map.get(b.supplierId) ??
      {
        supplierId: b.supplierId,
        supplierName: b.supplier?.name ?? '-',
        totalPaid: 0,
        totalQty: 0,
        inStockQty: 0,
        drugIds: new Set<string>(),
        batchCount: 0,
        meta: {
          phone: b.supplier?.phone ?? null,
          email: b.supplier?.email ?? null,
          address: b.supplier?.address ?? null,
          gstNumber: b.supplier?.gstNumber ?? null,
          licenseNumber: b.supplier?.licenseNumber ?? null,
          supplyType: (b.supplier?.supplyType as string | null) ?? null,
        },
      };
    cur.totalPaid += net;
    cur.totalQty += b.quantityReceived;
    cur.inStockQty += b.quantityInStock;
    cur.drugIds.add(b.drugId);
    cur.batchCount += 1;
    map.set(b.supplierId, cur);
  }

  const items = [...map.values()]
    .map((v) => ({
      supplierId: v.supplierId,
      supplierName: v.supplierName,
      totalPaid: round2(v.totalPaid),
      totalQty: v.totalQty,
      inStockQty: v.inStockQty,
      medicineCount: v.drugIds.size,
      batchCount: v.batchCount,
      ...v.meta,
    }))
    .sort((a, b) => b.totalPaid - a.totalPaid);

  // Auto-populate the selected vendor's metadata even when it has no purchases yet.
  let vendor: (VendorMeta & { id: string; name: string; isActive: boolean }) | null = null;
  if (supplierId) {
    const s = await prisma.supplier.findFirst({
      where: { id: supplierId, tenantId },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        address: true,
        gstNumber: true,
        licenseNumber: true,
        supplyType: true,
        isActive: true,
      },
    });
    if (s) {
      vendor = {
        id: s.id,
        name: s.name,
        isActive: s.isActive,
        phone: s.phone ?? null,
        email: s.email ?? null,
        address: s.address ?? null,
        gstNumber: s.gstNumber ?? null,
        licenseNumber: s.licenseNumber ?? null,
        supplyType: (s.supplyType as string | null) ?? null,
      };
    }
  }

  return {
    vendor,
    items,
    totals: {
      vendorCount: items.length,
      totalPaid: round2(items.reduce((s, i) => s + i.totalPaid, 0)),
      totalQty: items.reduce((s, i) => s + i.totalQty, 0),
    },
  };
}

/** Supplier Credit Notes: vendor returns with the supplier's credit note + value. */
export async function getCreditNotesReport(
  tenantId: string,
  query: { fromDate?: string; toDate?: string; supplierId?: string },
) {
  const where: any = { tenantId, returnType: 'vendor_return' };
  if (query.supplierId) where.supplierId = query.supplierId;
  if (query.fromDate || query.toDate) {
    where.createdAt = {};
    if (query.fromDate) where.createdAt.gte = new Date(query.fromDate);
    if (query.toDate) where.createdAt.lte = new Date(query.toDate);
  }

  const rows = await prisma.drugReturn.findMany({
    where,
    select: {
      id: true,
      createdAt: true,
      quantity: true,
      status: true,
      creditNoteNumber: true,
      creditAmount: true,
      reason: true,
      supplier: { select: { id: true, name: true } },
      drugBatch: { select: { batchNumber: true, drug: { select: { drugName: true, category: true } } } },
    },
    orderBy: { createdAt: 'desc' },
    take: 2000,
  });

  const items = rows.map((r) => ({
    id: r.id,
    date: r.createdAt,
    supplier: r.supplier?.name ?? null,
    drugName: r.drugBatch?.drug?.drugName ?? null,
    batchNumber: r.drugBatch?.batchNumber ?? null,
    quantity: r.quantity,
    status: r.status,
    creditNoteNumber: r.creditNoteNumber,
    creditAmount: r.creditAmount != null ? Number(r.creditAmount) : null,
    reason: r.reason,
  }));

  return {
    items,
    totals: {
      noteCount: items.length,
      totalCredit: round2(items.reduce((s, i) => s + (i.creditAmount ?? 0), 0)),
    },
  };
}

/**
 * G9: reorder list — formulary drugs whose live stock has fallen to/below their
 * reorder level (minStock). Drives a draft purchase order (not auto-sent). Each
 * row suggests an order quantity and the last supplier used.
 */
export async function getReorderList(tenantId: string) {
  const drugs = await prisma.drugFormulary.findMany({
    where: { tenantId, isActive: true, minStock: { not: null } },
    select: {
      id: true,
      drugName: true,
      strength: true,
      manufacturer: true,
      minStock: true,
      packSize: true,
      drugBatches: {
        where: { isExpired: false, isRecalled: false, quantityInStock: { gt: 0 } },
        select: { quantityInStock: true },
      },
      // Most recent batch → last supplier used (for the draft PO).
      // (separate ordered fetch below to keep this select lean)
    },
    take: 5000,
  });

  const lowIds: string[] = [];
  const base = drugs
    .map((d) => {
      const stock = d.drugBatches.reduce((s, b) => s + b.quantityInStock, 0);
      return { d, stock };
    })
    .filter(({ d, stock }) => d.minStock != null && stock <= d.minStock);

  base.forEach(({ d }) => lowIds.push(d.id));

  // Last supplier per low-stock drug (most recent batch with a supplier).
  const lastSupplierByDrug = new Map<string, string>();
  if (lowIds.length) {
    const recent = await prisma.drugBatch.findMany({
      where: { tenantId, drugId: { in: lowIds }, supplierId: { not: null } },
      select: { drugId: true, supplier: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    for (const r of recent) {
      if (!lastSupplierByDrug.has(r.drugId) && r.supplier) {
        lastSupplierByDrug.set(r.drugId, r.supplier.name);
      }
    }
  }

  const items = base.map(({ d, stock }) => {
    const minStock = d.minStock ?? 0;
    // Suggest topping up to ~2× the reorder level (at least the reorder level).
    const suggestedQty = Math.max(minStock * 2 - stock, minStock);
    return {
      drugId: d.id,
      drugName: d.drugName,
      strength: d.strength,
      manufacturer: d.manufacturer,
      stock,
      minStock,
      suggestedQty,
      lastSupplier: lastSupplierByDrug.get(d.id) ?? null,
    };
  });

  return { items, total: items.length };
}

// ============================================================
// G9 — Draft Purchase Orders for drugs
// ============================================================
// The reorder list above is a read-only report. These turn it into actual,
// persisted DRAFT purchase orders (grouped by the drug's last-used supplier) that
// the pharmacy reviews and marks "sent" — never auto-dispatched. Drugs already on
// an open (draft/sent) PO are skipped so repeated generation never duplicates.

const DRUG_PO_INCLUDE = {
  supplier: { select: { id: true, name: true, gstNumber: true, phone: true } },
  items: {
    include: { drug: { select: { id: true, drugName: true, category: true, strength: true, manufacturer: true } } },
  },
} as const;

const DRUG_PO_TRANSITIONS: Record<string, string[]> = {
  draft: ['sent', 'cancelled'],
  sent: ['received', 'cancelled'],
  received: [],
  cancelled: [],
};

export async function generateReorderDraftPOs(tenantId: string, userId: string, roles: string[]) {
  assertPharmacyAdmin(roles, 'generate purchase orders');
  const { items } = await getReorderList(tenantId);
  if (!items.length) return { created: 0, skipped: 0, purchaseOrders: [] as unknown[] };

  // Don't re-order drugs already on an open (draft/sent) PO — avoids duplicates.
  const openItems = await prisma.drugPurchaseOrderItem.findMany({
    where: { purchaseOrder: { tenantId, status: { in: ['draft', 'sent'] } } },
    select: { drugId: true },
  });
  const alreadyOpen = new Set(openItems.map((i) => i.drugId));
  const toOrder = items.filter((i) => !alreadyOpen.has(i.drugId));
  const skipped = items.length - toOrder.length;
  if (!toOrder.length) return { created: 0, skipped, purchaseOrders: [] as unknown[] };

  // Resolve the last-used supplier per drug to group the orders.
  const recent = await prisma.drugBatch.findMany({
    where: { tenantId, drugId: { in: toOrder.map((i) => i.drugId) }, supplierId: { not: null } },
    select: { drugId: true, supplierId: true },
    orderBy: { createdAt: 'desc' },
  });
  const supplierByDrug = new Map<string, string>();
  for (const r of recent) {
    if (r.supplierId && !supplierByDrug.has(r.drugId)) supplierByDrug.set(r.drugId, r.supplierId);
  }

  // Group items by supplier (null = unassigned → one "to be assigned" PO).
  const groups = new Map<string | null, typeof toOrder>();
  for (const it of toOrder) {
    const sid = supplierByDrug.get(it.drugId) ?? null;
    if (!groups.has(sid)) groups.set(sid, []);
    groups.get(sid)!.push(it);
  }

  const stamp = Date.now();
  let idx = 0;
  const purchaseOrders: unknown[] = [];
  for (const [supplierId, groupItems] of groups) {
    const po = await prisma.drugPurchaseOrder.create({
      data: {
        tenantId,
        supplierId: supplierId ?? null,
        orderNumber: `DPO-${stamp}-${idx++}`,
        status: 'draft',
        createdBy: userId,
        notes: 'Auto-generated from reorder — drugs at/below minimum stock.',
        items: {
          create: groupItems.map((g) => ({ drugId: g.drugId, quantityOrdered: g.suggestedQty })),
        },
      },
      include: DRUG_PO_INCLUDE,
    });
    purchaseOrders.push(po);
  }

  logger.info({ tenantId, created: purchaseOrders.length, skipped }, 'Reorder draft POs generated');
  return { created: purchaseOrders.length, skipped, purchaseOrders };
}

export async function getDrugPurchaseOrders(tenantId: string, query: { status?: string }) {
  const where: { tenantId: string; status?: string } = { tenantId };
  if (query.status) where.status = query.status;
  const orders = await prisma.drugPurchaseOrder.findMany({
    where: where as never,
    orderBy: { createdAt: 'desc' },
    include: DRUG_PO_INCLUDE,
    take: 200,
  });
  return { orders };
}

export async function getDrugPurchaseOrderById(tenantId: string, id: string) {
  const order = await prisma.drugPurchaseOrder.findFirst({
    where: { id, tenantId },
    include: DRUG_PO_INCLUDE,
  });
  if (!order) throw AppError.notFound('Purchase order not found');
  return order;
}

export async function updateDrugPurchaseOrder(
  tenantId: string,
  roles: string[],
  id: string,
  data: { supplierId?: string | null; notes?: string; items?: Array<{ drugId: string; quantityOrdered: number }> },
) {
  assertPharmacyAdmin(roles, 'edit purchase orders');
  const po = await prisma.drugPurchaseOrder.findFirst({ where: { id, tenantId } });
  if (!po) throw AppError.notFound('Purchase order not found');
  if (po.status !== 'draft') throw AppError.badRequest('Only a draft purchase order can be edited.');

  await prisma.$transaction(async (tx) => {
    if (data.items) {
      await tx.drugPurchaseOrderItem.deleteMany({ where: { purchaseOrderId: id } });
      if (data.items.length) {
        await tx.drugPurchaseOrderItem.createMany({
          data: data.items.map((i) => ({
            purchaseOrderId: id,
            drugId: i.drugId,
            quantityOrdered: i.quantityOrdered,
          })),
        });
      }
    }
    await tx.drugPurchaseOrder.update({
      where: { id },
      data: {
        supplierId: data.supplierId !== undefined ? data.supplierId || null : undefined,
        notes: data.notes !== undefined ? data.notes : undefined,
      },
    });
  });

  return getDrugPurchaseOrderById(tenantId, id);
}

export async function setDrugPurchaseOrderStatus(
  tenantId: string,
  roles: string[],
  id: string,
  status: string,
) {
  assertPharmacyAdmin(roles, 'update purchase orders');
  const po = await prisma.drugPurchaseOrder.findFirst({ where: { id, tenantId } });
  if (!po) throw AppError.notFound('Purchase order not found');
  if (!DRUG_PO_TRANSITIONS[po.status]?.includes(status)) {
    throw AppError.badRequest(`Cannot move a ${po.status} purchase order to ${status}.`);
  }
  if (status === 'sent' && !po.supplierId) {
    throw AppError.badRequest('Assign a supplier before sending this purchase order.');
  }
  await prisma.drugPurchaseOrder.update({ where: { id }, data: { status: status as never } });
  return getDrugPurchaseOrderById(tenantId, id);
}

export async function deleteDrugPurchaseOrder(tenantId: string, roles: string[], id: string) {
  assertPharmacyAdmin(roles, 'delete purchase orders');
  const po = await prisma.drugPurchaseOrder.findFirst({ where: { id, tenantId } });
  if (!po) throw AppError.notFound('Purchase order not found');
  if (po.status !== 'draft') throw AppError.badRequest('Only a draft purchase order can be deleted.');
  await prisma.drugPurchaseOrder.delete({ where: { id } });
  logger.info({ tenantId, id }, 'Drug purchase order deleted');
}

// Indian controlled / habit-forming schedules a drug inspector audits.
const CONTROLLED_SCHEDULES = ['X', 'H1', 'H'];

/**
 * G17: Narcotic / controlled-drug register for a Drug Inspector audit —
 * dispenses of scheduled drugs (Schedule X / H1 / H), filterable by the
 * dispensing user and date range.
 *
 * The schedule is the hospital's own formulary row — the classifier's decision
 * inherited from the catalogue, or a pharmacy admin's override. It used to be
 * the catalogue's legacy `schedule` column, which nothing fills, so the
 * register came back empty however many scheduled drugs were sold.
 */
export async function getNarcoticRegister(
  tenantId: string,
  query: { fromDate?: string; toDate?: string; dispensedBy?: string; schedule?: string },
) {
  const where: any = {
    tenantId,
    drugBatch: {
      drug: {
        schedule: query.schedule ? { equals: query.schedule } : { in: CONTROLLED_SCHEDULES },
      },
    },
  };
  if (query.dispensedBy) where.dispensedBy = query.dispensedBy;
  if (query.fromDate || query.toDate) {
    where.dispensedAt = {};
    if (query.fromDate) where.dispensedAt.gte = new Date(query.fromDate);
    if (query.toDate) where.dispensedAt.lte = new Date(query.toDate);
  }

  const rows = await prisma.dispensingRecord.findMany({
    where,
    select: {
      id: true,
      quantityDispensed: true,
      dispensedAt: true,
      billId: true,
      cancelledAt: true,
      patient: { select: { id: true, mrn: true, firstName: true, lastName: true } },
      dispenser: { select: { id: true, firstName: true, lastName: true } },
      drugBatch: {
        select: {
          batchNumber: true,
          drug: { select: { drugName: true, schedule: true } },
        },
      },
    },
    orderBy: { dispensedAt: 'desc' },
    take: 3000,
  });

  const items = rows.map((r) => ({
    id: r.id,
    date: r.dispensedAt,
    drugName: r.drugBatch?.drug?.drugName ?? '-',
    schedule: r.drugBatch?.drug?.schedule ?? null,
    batchNumber: r.drugBatch?.batchNumber ?? null,
    quantity: r.quantityDispensed,
    patient: r.patient ? `${r.patient.firstName} ${r.patient.lastName ?? ''}`.trim() : null,
    patientMrn: r.patient?.mrn ?? null,
    dispensedBy: r.dispenser ? `${r.dispenser.firstName} ${r.dispenser.lastName ?? ''}`.trim() : null,
    billId: r.billId,
    // Kept deliberately. This is a statutory view, so a voided sale is shown as
    // voided rather than vanishing — the same rule as the controlled-drug
    // register.
    cancelled: Boolean(r.cancelledAt),
  }));

  return { items, total: items.length };
}

// ============================================================
// Barcode-driven dispensing + compliance (spec Section 2)
// ============================================================

/**
 * Resolve a single counter scan to a product + batch. Accepts a GS1 DataMatrix
 * element string (GTIN + batch + expiry), a plain GTIN/EAN, one of our minted
 * internal batch barcodes, or a raw batch number. Returns the drug, the picked
 * batch (the GS1 batch if present, else the FEFO batch), expiry/mfg dates and
 * the live stock — everything the POS needs from one scan.
 */
export async function resolveScan(tenantId: string, code: string) {
  const raw = (code ?? '').trim();
  if (!raw) throw AppError.badRequest('No barcode provided');

  const gs1 = parseGs1(raw);
  let gtin = gs1?.gtin;
  const scannedBatchNumber = gs1?.batchNumber;
  // A bare 8–14 digit string with no GS1 AIs is a plain GTIN/EAN.
  if (!gtin && !gs1 && /^\d{8,14}$/.test(raw)) gtin = raw;

  const drugSelect = {
    id: true, drugName: true, genericName: true, strength: true, dosageForm: true,
    gtin: true, casePackGtin: true, unitsPerCase: true, packSize: true,
    looseUnitLabel: true, unitOfMeasurement: true, price: true, hsnCode: true, taxPercent: true,
  } as const;

  let drug: any = null;
  let batch: any = null;

  // 1. GTIN → drug. Match either the 13- or 14-digit form (GS1 codes are
  // 14-digit; typed/EAN ones usually 13 — the same product).
  if (gtin) {
    const variants = gtinVariants(gtin);
    drug = await prisma.drugFormulary.findFirst({
      where: { tenantId, OR: [{ gtin: { in: variants } }, { casePackGtin: { in: variants } }] },
      select: drugSelect,
    });
  }

  // 2. Internal/known batch barcode → batch directly (then its drug). Accepts
  //    both symbols on our own label: the Code-128 (the bare key) and the
  //    DataMatrix beside it (`KEY|batch|expiry`), which reduces to the same key.
  const internalKey = internalKeyFromScan(raw);
  if (!drug && (internalKey || !gs1)) {
    batch = await prisma.drugBatch.findFirst({
      where: { tenantId, barcode: internalKey ?? raw },
      include: { drug: { select: drugSelect } },
    });
    if (batch) drug = batch.drug;
  }

  // 3. Raw batch-number label fallback (no GS1, no internal barcode).
  if (!drug && !batch && !gtin) {
    batch = await prisma.drugBatch.findFirst({
      where: { tenantId, batchNumber: raw, quantityInStock: { gt: 0 } },
      orderBy: { expiryDate: 'asc' },
      include: { drug: { select: drugSelect } },
    });
    if (batch) drug = batch.drug;
  }

  if (!drug) throw AppError.notFound('No product matched this barcode');

  // Pick the batch: the GS1-scanned batch if named, else FEFO (earliest expiry).
  if (!batch) {
    batch = await prisma.drugBatch.findFirst({
      where: {
        tenantId,
        drugId: drug.id,
        isExpired: false,
        isRecalled: false,
        quantityInStock: { gt: 0 },
        ...(scannedBatchNumber ? { batchNumber: scannedBatchNumber } : {}),
      },
      orderBy: [{ expiryDate: 'asc' }, { createdAt: 'asc' }],
    });
  }

  const stock = await prisma.drugBatch.aggregate({
    where: { tenantId, drugId: drug.id, isExpired: false, isRecalled: false, quantityInStock: { gt: 0 } },
    _sum: { quantityInStock: true },
  });

  return {
    resolvedVia: gs1 ? 'gs1' : gtin ? 'gtin' : 'batch',
    gtin: gtin ?? null,
    scannedBatchNumber: scannedBatchNumber ?? null,
    drug: {
      id: drug.id,
      drugName: drug.drugName,
      genericName: drug.genericName,
      strength: drug.strength,
      dosageForm: drug.dosageForm,
      packSize: drug.packSize,
      looseUnitLabel: drug.looseUnitLabel,
      price: drug.price != null ? Number(drug.price) : null,
      hsnCode: drug.hsnCode ?? null,
    },
    batch: batch
      ? {
          id: batch.id,
          batchNumber: batch.batchNumber,
          expiryDate: batch.expiryDate,
          manufacturingDate: batch.manufacturingDate ?? null,
          sellingPrice: batch.sellingPrice != null ? Number(batch.sellingPrice) : null,
          mrp: batch.mrp != null ? Number(batch.mrp) : null,
          quantityInStock: batch.quantityInStock,
          barcode: batch.barcode ?? null,
          // Read live, never from the scanned code — so a picker is told where
          // the stock is NOW, even if the label was printed before it moved.
          storageLocation: batch.storageLocation ?? null,
        }
      : null,
    totalStock: stock._sum.quantityInStock ?? 0,
  };
}

/**
 * Automated compliance validation (spec Section 2) run BEFORE a sale completes.
 * For every cart line it checks: HSN code present, GST rate present, and the
 * Schedule H/H1/X / controlled-drug rule. Schedule X without a prescription is a
 * hard blocker (a prescription is mandatory by law); H/H1 without one is a
 * warning the counter must heed and record. Returns blockers + warnings; the
 * caller blocks the sale when `ok` is false.
 */
export async function checkSaleCompliance(
  tenantId: string,
  input: {
    // `scannedCode` is the code read off the pack for a Schedule H2
    // formulation. Optional everywhere — most drugs are not on that list.
    items: Array<{ drugBatchId: string; scannedCode?: string | null }>;
    prescriptionId?: string | null;
    externalPrescriptionId?: string | null;
  },
) {
  // A sale is prescription-backed either way: an Rx this hospital wrote, or a
  // paper Rx the customer presented and the counter captured. A walk-in holding
  // a valid outside prescription must count as having one.
  const hasRx = !!input.prescriptionId || !!input.externalPrescriptionId;
  const batchIds = [...new Set(input.items.map((i) => i.drugBatchId).filter(Boolean))];
  const blockers: string[] = [];
  const warnings: string[] = [];
  // Which batches still need a pack code read off them, returned structurally so
  // the counter can prompt for exactly those. Parsing the message text to work
  // that out would break the first time the wording changed.
  const needsScan: { drugBatchId: string; drugName: string }[] = [];

  if (!batchIds.length) return { ok: true, blockers, warnings };

  const batches = (await prisma.drugBatch.findMany({
    where: { id: { in: batchIds }, tenantId },
    select: {
      id: true,
      drug: {
        select: {
          drugName: true,
          hsnCode: true,
          taxPercent: true,
          // The classifier's answer, which is what the sale itself enforces.
          // This used to read drugMaster.schedule alone — deliberately left
          // NULL — so the pre-check was blind to schedules while the sale
          // refused them: the cashier confirmed a warnings dialog and only THEN
          // hit the refusal. A pre-check that disagrees with the gate is worse
          // than none, because it teaches people to click through.
          schedule: true,
          isNarcotic: true,
          controlledClass: true,
          vaultControlled: true,
          // Schedule H2 — the pack carries a QR/barcode to be checked as
          // genuine. A separate axis from the schedule: a drug can be
          // over-the-counter and still be on this list.
          requiresQrScan: true,
          // Kept as a fallback so a drug classified only at catalog level still
          // resolves, and so the original contract holds for either source.
          drugMaster: { select: { schedule: true } },
        },
      },
    },
  })) ?? [];

  // Only enforce what the sale will enforce. In the hospital's default mode
  // nothing is required, so this stays advisory and the dialog reads as it
  // always has.
  const { mode, qrScanMode } = await getControlledDrugSettings(tenantId);
  const enforcing = mode === 'inline';

  // Which batches the counter has already read a pack code for.
  const scanned = new Set(
    input.items.filter((i) => (i.scannedCode ?? '').trim()).map((i) => i.drugBatchId),
  );

  for (const b of batches) {
    const name = b.drug?.drugName ?? 'Drug';
    if (!b.drug?.hsnCode) warnings.push(`${name}: HSN code not set (required for a compliant GST invoice).`);
    if (b.drug?.taxPercent == null) warnings.push(`${name}: GST rate not set.`);

    const schedule = (b.drug?.schedule ?? b.drug?.drugMaster?.schedule ?? '').toUpperCase();
    const req = resolveControlRequirements(b.drug ? { ...b.drug, schedule, drugName: name } : null);

    // The original contract, unchanged: Schedule X is mandatory, anything else
    // controlled is advisory. That predates the enforcement setting and is not
    // conditional on it — a Schedule X sale without a prescription has always
    // been refused here.
    if (schedule === 'X' && !hasRx) {
      blockers.push(`${name} is a Schedule X drug — a prescription is mandatory to dispense it.`);
    } else if (enforcing && req.needsRx && !hasRx) {
      // Added on top, and only once the hospital switches enforcement on.
      blockers.push(
        `${name} needs a prescription — select the patient's, or record the outside ` +
          'prescription they presented.',
      );
    } else if (CONTROLLED_SCHEDULES.includes(schedule) && !hasRx) {
      warnings.push(`${name} is a Schedule ${schedule} drug — record the prescriber/Rx for this sale.`);
    }

    // Schedule H2. Deliberately not part of the schedule cascade above: it is
    // an anti-counterfeiting obligation on a named formulation, not a
    // prescription tier, so it applies on its own terms and to
    // over-the-counter packs too.
    if (b.drug?.requiresQrScan && !scanned.has(b.id) && qrScanMode !== 'off') {
      const msg =
        `${name} is a Schedule H2 formulation — scan the QR/barcode on the pack to ` +
        'confirm it is genuine.';
      if (qrScanMode === 'require') blockers.push(msg);
      else warnings.push(msg);
      needsScan.push({ drugBatchId: b.id, drugName: name });
    }
  }

  return { ok: blockers.length === 0, blockers, warnings, needsScan };
}

/**
 * Next human-readable vendor-return number for the day: `VR-YYYYMMDD-0001`.
 * Derived from the MAX existing number rather than a count, so a deleted row
 * cannot make the next number collide with a surviving higher one.
 */
async function nextVendorReturnNumber(tx: Prisma.TransactionClient, tenantId: string) {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const prefix = `VR-${ymd}-`;
  const last = await tx.drugReturn.findFirst({
    where: { tenantId, returnNumber: { startsWith: prefix } },
    orderBy: { returnNumber: 'desc' },
    select: { returnNumber: true },
  });
  const lastSeq = last?.returnNumber ? parseInt(last.returnNumber.slice(prefix.length), 10) || 0 : 0;
  return `${prefix}${String(lastSeq + 1).padStart(4, '0')}`;
}

/**
 * Vendor return covering several medicines at once.
 *
 * Sending expired stock back is a stock-take job, not a one-medicine-at-a-time
 * one: the pharmacist pulls a crate of short-dated packs off the shelf and the
 * distributor issues ONE credit note for the lot. Each medicine still becomes
 * its own `DrugReturn` row — that is what the stock ledger needs — but the rows
 * share a `returnGroupId` and a `returnNumber`, so the return reads as the
 * single transaction it was.
 *
 * Every line is validated BEFORE anything moves. A crate that includes one
 * over-quantity line must fail whole rather than send four medicines back and
 * report an error on the fifth.
 */
export async function createVendorReturnBatch(
  tenantId: string,
  userId: string,
  roles: string[],
  data: CreateVendorReturnBatchInput,
) {
  assertPharmacyAdmin(roles, 'record vendor returns');

  const supplier = await prisma.supplier.findFirst({
    where: { id: data.supplierId, tenantId },
    select: { id: true, name: true },
  });
  if (!supplier) throw AppError.notFound('Supplier not found');

  // One batch may only appear once — two lines against the same batch would
  // each be checked against the full stock and together send back more than
  // the shelf holds.
  const seen = new Set<string>();
  for (const line of data.lines) {
    if (seen.has(line.drugBatchId)) {
      throw AppError.badRequest('The same batch is listed twice — combine it into one line.');
    }
    seen.add(line.drugBatchId);
  }

  const batches = await prisma.drugBatch.findMany({
    where: { id: { in: data.lines.map((l) => l.drugBatchId) }, tenantId },
    include: {
      drug: { select: { id: true, drugName: true, taxPercent: true, ...UNIT_SELECT } },
      supplier: { select: { gstNumber: true, stateCode: true } },
    },
  });
  const byId = new Map(batches.map((b) => [b.id, b]));
  const returnHomeState = await homeStateCode(tenantId);

  // Validate the whole basket up front.
  // #262: rates for batches that recorded none of their own, as they stood when
  // the stock came in.
  const rateWhenReceived = new Map<string, number | null>();
  for (const b of batches) {
    rateWhenReceived.set(b.id, await drugRateWhenReceived(tenantId, b, b.drug?.taxPercent));
  }
  const prepared = data.lines.map((line) => {
    const batch = byId.get(line.drugBatchId);
    if (!batch) throw AppError.notFound('Drug batch not found');
    // 345: base units from here on.
    const qty = returnBaseQty(line.quantity, line.saleUnit, batch.drug?.packSize);
    if (qty > batch.quantityInStock) {
      throw AppError.badRequest(
        `Cannot return ${formatDrugQty(qty, batch.drug)} of ${batch.drug?.drugName ?? 'this medicine'} — ` +
          `batch ${batch.batchNumber} only has ${formatDrugQty(batch.quantityInStock, batch.drug)} in stock.`,
      );
    }
    // G-12: the input tax to reverse, at the rate and split PAID on the batch.
    const tax = inputTaxToReverse(
      batch,
      qty,
      returnHomeState,
      rateWhenReceived.get(batch.id) ?? null,
    );
    const credit =
      line.creditAmount != null
        ? round2(Number(line.creditAmount))
        : batch.purchasePrice != null
          ? round2(tax.taxableValue + tax.taxAmount)
          : null;
    return { line, qty, batch, credit, tax };
  });

  // An explicit header total wins; otherwise the lines add up to it.
  const lineCreditTotal = round2(prepared.reduce((sum, p) => sum + (p.credit ?? 0), 0));
  const headerCredit =
    data.creditAmount != null ? round2(Number(data.creditAmount)) : lineCreditTotal;

  const { groupId, returnNumber, ids } = await prisma.$transaction(async (tx) => {
    const returnNumber = await nextVendorReturnNumber(tx, tenantId);
    const groupId = randomUUID();
    const ids: string[] = [];
    for (const { line, qty, batch, credit, tax } of prepared) {
      const row = await tx.drugReturn.create({
        data: {
          tenantId,
          returnType: 'vendor_return',
          drugBatchId: line.drugBatchId,
          // G-12: name the medicine on the row itself, so registers that read
          // the return (not the batch) stop printing a blank item.
          drugId: batch.drugId,
          batchNumber: batch.batchNumber,
          expiryDate: batch.expiryDate,
          inputGstPercent: tax.gstPercent,
          inputTaxableValue: tax.taxableValue,
          inputCgst: tax.cgst,
          inputSgst: tax.sgst,
          inputIgst: tax.igst,
          supplierId: data.supplierId,
          quantity: qty,
          saleUnit: line.saleUnit ?? null,
          reason: line.reason ?? data.reason,
          status: 'pending',
          creditNoteNumber: data.creditNoteNumber ?? null,
          creditAmount: credit,
          returnGroupId: groupId,
          returnNumber,
        },
        select: { id: true },
      });
      ids.push(row.id);
    }
    return { groupId, returnNumber, ids };
  });

  // Restock/destock runs per line through the same path a single return uses,
  // so controlled-drug handling and the stock ledger behave identically.
  for (const id of ids) {
    await processReturn(tenantId, id, userId, { status: 'processed' } as never);
  }

  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'drug_return',
    entityId: groupId,
    description:
      `Vendor return ${returnNumber} to ${supplier.name}: ${prepared.length} medicine(s), ` +
      `${prepared.reduce((n, p) => n + p.qty, 0)} unit(s)` +
      (data.creditNoteNumber ? ` — credit note ${data.creditNoteNumber}` : ''),
    newValues: {
      returnNumber,
      returnGroupId: groupId,
      supplierId: data.supplierId,
      creditNoteNumber: data.creditNoteNumber ?? null,
      creditAmount: headerCredit,
      lines: prepared.map((p) => ({
        drugBatchId: p.line.drugBatchId,
        drugName: p.batch.drug?.drugName ?? null,
        batchNumber: p.batch.batchNumber,
        quantity: p.qty,
        creditAmount: p.credit,
      })),
    },
  });

  logger.info(
    { tenantId, returnNumber, groupId, lines: prepared.length, supplierId: data.supplierId },
    'Multi-line vendor return recorded',
  );

  const rows = await prisma.drugReturn.findMany({
    where: { returnGroupId: groupId },
    include: {
      drugBatch: {
        select: {
          id: true,
          batchNumber: true,
          expiryDate: true,
          drug: { select: { id: true, drugName: true, category: true } },
        },
      },
      supplier: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  return {
    returnGroupId: groupId,
    returnNumber,
    supplier,
    creditNoteNumber: data.creditNoteNumber ?? null,
    creditAmount: headerCredit,
    lineCount: rows.length,
    totalQuantity: rows.reduce((n, r) => n + r.quantity, 0),
    returns: rows,
  };
}

export async function getReturns(tenantId: string, query: GetReturnsQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.returnType) where.returnType = query.returnType;
  if (query.status) where.status = query.status;

  if (query.search) {
    where.OR = [
      { drugBatch: { batchNumber: { contains: query.search, mode: 'insensitive' } } },
      { drugBatch: { drug: { drugName: { contains: query.search, mode: 'insensitive' } } } },
      { drug: { drugName: { contains: query.search, mode: 'insensitive' } } },
      { batchNumber: { contains: query.search, mode: 'insensitive' } },
      { reason: { contains: query.search, mode: 'insensitive' } },
    ];
  }

  const [returns, total] = await Promise.all([
    prisma.drugReturn.findMany({
      where,
      skip,
      take,
      include: {
        drugBatch: {
          select: {
            id: true,
            batchNumber: true,
            drug: { select: { id: true, drugName: true, category: true, ...UNIT_SELECT } },
          },
        },
        drug: { select: { id: true, drugName: true, category: true, ...UNIT_SELECT } },
        patient: { select: { id: true, firstName: true, lastName: true } },
        supplier: { select: { id: true, name: true } },
        processor: { select: { id: true, firstName: true, lastName: true } },
        refund: { select: { id: true, amount: true, status: true } },
        dispensingRecord: { select: { qtyUnits: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.drugReturn.count({ where }),
  ]);

  return { returns: returns.map((r) => ({ ...r, quantityText: returnQtyText(r) })), total, page, limit };
}

/** 345: a return in words — the units it was sold in, else the drug's own. */
function returnQtyText(r: {
  quantity: number;
  dispensingRecord?: { qtyUnits?: unknown } | null;
  drugBatch?: { drug?: Parameters<typeof qtyUnitsOf>[0] } | null;
  drug?: Parameters<typeof qtyUnitsOf>[0];
}): string {
  return (
    snapshotQtyText(r.quantity, r.dispensingRecord?.qtyUnits) ??
    formatDrugQty(r.quantity, r.drug ?? r.drugBatch?.drug)
  );
}

/**
 * Full return record + hospital header for the return-acknowledgement receipt
 * (G3). Mirrors the sale receipt's payload so the print dialog has everything
 * it needs in one call (drug, batch, patient, refund, original bill number).
 */
export async function getReturnById(tenantId: string, id: string) {
  const drugReturn = await prisma.drugReturn.findFirst({
    where: { id, tenantId },
    include: {
      drugBatch: {
        select: { id: true, batchNumber: true, expiryDate: true, drug: { select: { id: true, drugName: true, category: true, ...UNIT_SELECT } } },
      },
      dispensingRecord: { select: { qtyUnits: true } },
      drug: { select: { id: true, drugName: true, category: true, ...UNIT_SELECT } },
      patient: { select: { id: true, mrn: true, firstName: true, lastName: true, phone: true } },
      supplier: { select: { id: true, name: true } },
      processor: { select: { id: true, firstName: true, lastName: true } },
      refund: { select: { id: true, amount: true, status: true } },
    },
  });
  if (!drugReturn) throw AppError.notFound('Drug return not found');

  // Resolve the original sale's invoice number (billId is a plain back-pointer).
  let billNumber: string | null = null;
  let invoiceNumber: string | null = null;
  if (drugReturn.billId) {
    const bill = await prisma.bill.findFirst({
      where: { id: drugReturn.billId, tenantId },
      select: { billNumber: true, invoiceNumber: true },
    });
    billNumber = bill?.billNumber ?? null;
    invoiceNumber = bill?.invoiceNumber ?? null;
  }
  // G-7: the credit note this return raised, so the slip can print it — its
  // number, the invoice it reverses and the tax taken back.
  const creditNote = await prisma.creditNote.findFirst({
    where: { tenantId, drugReturnId: id },
    select: {
      id: true, creditNoteNumber: true, issueDate: true, taxableValue: true, cgstAmount: true,
      sgstAmount: true, igstAmount: true, cessAmount: true, taxAmount: true, totalAmount: true,
      // G-5 (gap #266): a B2B note registered on the IRP prints its IRN and QR.
      irn: true, irnAckNo: true, irnAckDate: true, irnQrPayload: true, irnStatus: true, irnCancelledAt: true,
    },
  });

  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      name: true,
      logoUrl: true,
      address: true,
      city: true,
      state: true,
      phone: true,
      email: true,
    },
  });

  return {
    return: { ...drugReturn, quantityText: returnQtyText(drugReturn) },
    billNumber, invoiceNumber, creditNote, hospital: tenant,
  };
}

/**
 * Counter-sale lines for a patient that still have units eligible for return —
 * powers the "pick the original sale" step of a patient return. Only sales
 * billed at the counter (billId set) in the recent past are offered; each line's
 * remaining qty is the dispensed amount minus what has already been returned
 * (excluding rejected returns).
 */
export async function getReturnableDispenses(
  tenantId: string,
  params: { patientId?: string; billNumber?: string },
) {
  const since = new Date();
  since.setDate(since.getDate() - 120);

  // G3: when a bill number is presented, resolve it first so the picker can be
  // driven purely off the physical bill (and surface whose bill it is).
  let billPatient: { id: string; mrn: string | null; firstName: string; lastName: string | null } | null =
    null;
  // A voided sale cannot be returned — there is nothing to give back.
  const where: any = { tenantId, cancelledAt: null, billId: { not: null }, dispensedAt: { gte: since } };
  if (params.billNumber) {
    const bill = await prisma.bill.findFirst({
      where: { tenantId, billNumber: params.billNumber },
      select: {
        id: true,
        patient: { select: { id: true, mrn: true, firstName: true, lastName: true } },
      },
    });
    if (!bill) throw AppError.notFound('Bill not found');
    where.billId = bill.id;
    billPatient = bill.patient ?? null;
  } else if (params.patientId) {
    where.patientId = params.patientId;
  } else {
    throw AppError.badRequest('Provide a patientId or a billNumber');
  }

  const records = await prisma.dispensingRecord.findMany({
    where,
    include: {
      drugBatch: {
        select: {
          batchNumber: true,
          drug: { select: { drugName: true, category: true, ...UNIT_SELECT } },
        },
      },
      drugReturns: { where: { status: { not: 'rejected' } }, select: { quantity: true } },
    },
    orderBy: { dispensedAt: 'desc' },
  });

  // billId on DispensingRecord is a plain back-pointer (no relation) — resolve
  // the invoice numbers in one extra query.
  const billIds = Array.from(
    new Set(records.map((r) => r.billId).filter((b): b is string => !!b)),
  );
  const bills = billIds.length
    ? await prisma.bill.findMany({
        where: { id: { in: billIds }, tenantId },
        select: { id: true, billNumber: true },
      })
    : [];
  const billNumberById = new Map(bills.map((b) => [b.id, b.billNumber]));

  const items = records
    .map((r) => {
      const returned = r.drugReturns.reduce((s, x) => s + x.quantity, 0);
      const remaining = r.quantityDispensed - returned;
      const units =
        unitsFromSnapshot((r as { qtyUnits?: unknown }).qtyUnits) ?? qtyUnitsOf(r.drugBatch?.drug);
      return {
        id: r.id,
        // 345: the units this line was sold in, and the counts in words.
        units,
        remainingText: formatQty(remaining, units),
        quantityDispensedText: formatQty(r.quantityDispensed, units),
        drugName: r.drugBatch?.drug?.drugName ?? 'Medication',
        looseUnitLabel: r.drugBatch?.drug?.looseUnitLabel ?? null,
        batchNumber: r.drugBatch?.batchNumber ?? null,
        billId: r.billId,
        billNumber: r.billId ? billNumberById.get(r.billId) ?? null : null,
        saleUnit: r.saleUnit ?? 'pack',
        unitPrice: r.unitPrice != null ? Number(r.unitPrice) : null,
        quantityDispensed: r.quantityDispensed,
        remaining,
        // §4.4: surfaced so the picker shows non-returnable lines as such
        // (the createReturn guard also blocks them server-side).
        nonReturnable: r.nonReturnable,
        dispensedAt: r.dispensedAt,
      };
    })
    .filter((i) => i.remaining > 0);

  return { items, total: items.length, patient: billPatient };
}

/**
 * Reverse the tax on the line a patient handed back.
 *
 * Finds the bill line the dispense was billed on and credits the returned
 * SHARE of it — three of ten tablets reverses three tenths of that line's own
 * taxable value and its own tax, at the rate on the original invoice.
 *
 * Best effort, like every other credit note in this system: the medicine is
 * already back on the shelf and the money already back in the patient's hand by
 * the time this runs, so failing the return over a document would leave the
 * counter in a worse state than an unissued note. It logs loudly instead, and
 * A-6 shows what was raised.
 */
async function creditReturnedLine(
  tx: any,
  tenantId: string,
  input: {
    billId: string;
    dispensingRecordId: string | null;
    returnedQty: number;
    drugReturnId: string;
    refundId: string | null;
    reasonNote: string | null;
    issuedBy: string;
  },
): Promise<void> {
  if (!input.dispensingRecordId || input.returnedQty <= 0) return;

  // The bill line this dispense was billed on. The counter sale writes one
  // BillItem per DispensingRecord and keys it by reference, so this is exact
  // rather than a description match.
  const item = await tx.billItem.findFirst({
    where: {
      billId: input.billId,
      referenceType: 'dispensing_record',
      referenceId: input.dispensingRecordId,
    },
    select: { id: true, quantity: true },
  });
  if (!item) {
    // A dispense billed before the reference was recorded, or an IP pull. The
    // money still went back; the note cannot be keyed to a line, and saying so
    // is better than crediting the whole bill by mistake.
    logger.warn(
      { tenantId, billId: input.billId, dispensingRecordId: input.dispensingRecordId },
      'Returned medicine has no bill line to credit — the tax on it stays declared',
    );
    return;
  }

  const share = item.quantity > 0 ? Math.min(1, input.returnedQty / item.quantity) : 1;

  await issueCreditNoteBestEffort(tx, tenantId, {
    billId: input.billId,
    reason: 'sales_return',
    reasonNote: input.reasonNote,
    lines: [{ billItemId: item.id, share }],
    drugReturnId: input.drugReturnId,
    refundId: input.refundId,
    issuedBy: input.issuedBy,
  });
}

export async function processReturn(
  tenantId: string,
  id: string,
  userId: string,
  data: ProcessReturnInput,
) {
  const drugReturn = await prisma.drugReturn.findFirst({
    where: { id, tenantId },
  });

  if (!drugReturn) {
    throw AppError.notFound('Drug return not found');
  }

  // A returned Schedule X or narcotic item cannot go straight back on the
  // sellable shelf — it has to be held and accounted for. Resolved before the
  // transaction so an unmet requirement fails before any stock moves.
  const returnDrugId =
    drugReturn.drugId ??
    (drugReturn.drugBatchId
      ? (await prisma.drugBatch.findUnique({
          where: { id: drugReturn.drugBatchId },
          select: { drugId: true },
        }))?.drugId ?? null
      : null);
  const returnDrug = returnDrugId
    ? await prisma.drugFormulary.findFirst({
        where: { id: returnDrugId, tenantId },
        select: {
          drugName: true, isNarcotic: true, schedule: true,
          controlledClass: true, vaultControlled: true,
        },
      })
    : null;
  const controlledReturn =
    data.status === 'processed'
      ? await checkControlledReturn(tenantId, returnDrug, {
          userId,
          witnessedById: (data as any).witnessedById,
          witnessPassword: (data as any).witnessPassword,
          returnType: drugReturn.returnType,
        })
      : { quarantine: false, witnessedById: null, requirements: null as never };

  if (drugReturn.status !== 'pending') {
    throw AppError.badRequest('Only pending returns can be processed');
  }

  // If approving (processed): restock and, for billing-linked patient returns,
  // pay the patient back by creating a Refund against the original sale's
  // payment and reducing the bill — mirroring billing.approveRefund.
  if (data.status === 'processed') {
    // Gap 303: every stock move this return makes, for the audit's before/after.
    const returnStockDeltas: Array<{ drugBatchId: string; delta: number }> = [];
    const recordReturnMove = (client: unknown, input: Parameters<typeof recordDrugStockMovement>[1]) => {
      returnStockDeltas.push({ drugBatchId: input.drugBatchId, delta: input.quantity });
      return recordDrugStockMovement(client, input);
    };
    const result = await prisma.$transaction(async (tx) => {
      returnStockDeltas.length = 0;
      // Resolve which batch to restock. Patient/vendor returns always carry a
      // drugBatchId. A counter return may carry one too; if not, match its
      // free-text batch number against an existing batch for the same medicine,
      // or create one when an expiry was supplied. With no batch info at all we
      // log the return without a stock movement (an admin can add stock later).
      let restockBatchId = drugReturn.drugBatchId;
      if (!restockBatchId && drugReturn.returnType === 'counter_return' && drugReturn.drugId) {
        if (drugReturn.batchNumber) {
          const existing = await tx.drugBatch.findFirst({
            where: { tenantId, drugId: drugReturn.drugId, batchNumber: drugReturn.batchNumber },
            select: { id: true },
          });
          if (existing) {
            restockBatchId = existing.id;
          } else if (drugReturn.expiryDate) {
            const drug = await tx.drugFormulary.findUnique({
              where: { id: drugReturn.drugId },
              select: { price: true },
            });
            const restockId = randomUUID();
            const created = await tx.drugBatch.create({
              data: {
                id: restockId,
                tenantId,
                drugId: drugReturn.drugId,
                batchNumber: drugReturn.batchNumber,
                expiryDate: drugReturn.expiryDate,
                sellingPrice: drug?.price ?? null,
                quantityReceived: 0,
                quantityInStock: 0,
                // Returned stock goes back on the shelf, so it needs a label too.
                barcode: makeInternalBarcode(restockId),
              },
              select: { id: true },
            });
            restockBatchId = created.id;
          }
        }
      }

      await tx.drugReturn.update({
        where: { id },
        // Link the resolved batch back so the record shows where stock went.
        data: { status: 'processed', processedBy: userId, drugBatchId: restockBatchId },
      });

      // Move stock. Patient / counter returns come BACK into stock (increment).
      // A vendor return (expired/damaged stock sent back to the distributor)
      // LEAVES stock (decrement, floored at 0) — G5.
      if (restockBatchId) {
        if (drugReturn.returnType === 'vendor_return') {
          const batch = await tx.drugBatch.findUnique({
            where: { id: restockBatchId },
            select: { quantityInStock: true },
          });
          const dec = Math.min(drugReturn.quantity, batch?.quantityInStock ?? 0);
          if (dec > 0) {
            const sentBack = await tx.drugBatch.update({
              where: { id: restockBatchId },
              data: { quantityInStock: { decrement: dec } },
            });
            // 349: stock leaves for the supplier.
            await recordReturnMove(tx, {
                tenantId, drugId: (sentBack as any)?.drugId, drugBatchId: restockBatchId, movementType: 'vendor_return',
                quantity: -dec, referenceType: 'drug_return', referenceId: id, performedBy: userId,
                party: drugReturn.returnNumber ?? null,
              });
          }
        } else if (controlledReturn.quarantine) {
          // Held, not restocked. The quantity goes into its own batch flagged
          // isRecalled, which every dispensing path already refuses — so the
          // stock is accounted for and visible, but cannot be sold or issued.
          // It leaves properly through the NDPS disposal flow, under witness.
          const source = await tx.drugBatch.findUnique({
            where: { id: restockBatchId },
            select: { drugId: true, batchNumber: true, expiryDate: true, purchasePrice: true, sellingPrice: true },
          });
          if (source) {
            const quarantineNumber = `${QUARANTINE_PREFIX}${source.batchNumber}`;
            const existing = await tx.drugBatch.findFirst({
              where: { tenantId, drugId: source.drugId, batchNumber: quarantineNumber },
              select: { id: true },
            });
            if (existing) {
              await tx.drugBatch.update({
                where: { id: existing.id },
                data: { quantityInStock: { increment: drugReturn.quantity } },
              });
              // 349: quarantined stock is still on hand, so the ledger counts it in.
              await recordReturnMove(tx, {
                tenantId, drugId: source.drugId, drugBatchId: existing.id, movementType: 'patient_return',
                quantity: drugReturn.quantity, referenceType: 'drug_return', referenceId: id, performedBy: userId,
                party: drugReturn.returnNumber ?? null,
              });
              // Point the return at where the stock actually ended up, so the
              // register's row shows the QUAR- batch rather than the shelf one.
              await tx.drugReturn.update({ where: { id }, data: { drugBatchId: existing.id } });
            } else {
              const quarantined = await tx.drugBatch.create({
                data: {
                  tenantId,
                  drugId: source.drugId,
                  batchNumber: quarantineNumber,
                  expiryDate: source.expiryDate,
                  quantityInStock: drugReturn.quantity,
                  quantityReceived: drugReturn.quantity,
                  purchasePrice: source.purchasePrice,
                  sellingPrice: source.sellingPrice,
                  isRecalled: true,
                  recallReason:
                    'Controlled-drug return — quarantined pending destruction under the NDPS disposal flow.',
                },
              });
              await recordReturnMove(tx, {
                tenantId, drugId: source.drugId, drugBatchId: quarantined.id, movementType: 'patient_return',
                quantity: drugReturn.quantity, referenceType: 'drug_return', referenceId: id, performedBy: userId,
                party: drugReturn.returnNumber ?? null,
              });
              await tx.drugReturn.update({ where: { id }, data: { drugBatchId: quarantined.id } });
            }
          }
        } else {
          const restocked = await tx.drugBatch.update({
            where: { id: restockBatchId },
            data: { quantityInStock: { increment: drugReturn.quantity } },
          });
          // 349: a patient / counter return comes back into stock.
          await recordReturnMove(tx, {
                tenantId, drugId: (restocked as any)?.drugId, drugBatchId: restockBatchId, movementType: drugReturn.returnType === 'counter_return' ? 'counter_return' : 'patient_return',
                quantity: drugReturn.quantity, referenceType: 'drug_return', referenceId: id, performedBy: userId,
                party: drugReturn.returnNumber ?? null,
              });
        }
      }

      const refundDue =
        drugReturn.refundAmount != null ? Number(drugReturn.refundAmount) : 0;
      if (
        drugReturn.returnType === 'patient_return' &&
        drugReturn.billId &&
        drugReturn.patientId &&
        refundDue > 0
      ) {
        const payment = await tx.payment.findFirst({
          where: { billId: drugReturn.billId, tenantId, status: 'completed' },
          orderBy: { paymentDate: 'desc' },
          include: { bill: true },
        });
        if (payment?.bill) {
          // G14: decide whether to refund cash or credit the patient's advance.
          // Explicit refundMode wins; otherwise auto-detect from the patient's
          // active admission billing category (package/insurance → advance).
          let mode: 'cash' | 'advance' = (data as any).refundMode ?? 'cash';
          const admission = await tx.admission.findFirst({
            where: { tenantId, patientId: drugReturn.patientId, status: ACTIVE_ADMISSION_STATUS },
            orderBy: { admissionDate: 'desc' },
            select: { id: true, billingCategory: true, depositAmount: true },
          });
          if (!(data as any).refundMode && admission) {
            const cat = (admission.billingCategory ?? 'cash').toLowerCase();
            if (cat === 'package' || cat === 'insurance') mode = 'advance';
          }

          const refund = await tx.refund.create({
            data: {
              tenantId,
              billId: drugReturn.billId,
              paymentId: payment.id,
              patientId: drugReturn.patientId,
              amount: refundDue,
              reason:
                mode === 'advance'
                  ? `Drug return — credited to advance${drugReturn.reason ? `: ${drugReturn.reason}` : ''}`
                  : `Drug return${drugReturn.reason ? `: ${drugReturn.reason}` : ''}`,
              status: 'approved',
              requestedBy: userId,
              approvedBy: userId,
              processedAt: new Date(),
            },
          });

          // Reduce what the bill counts as collected (same maths as a billing
          // refund approval) so the cash counter / receipts stay accurate.
          const newPaid = Number(payment.bill.amountPaid) - refundDue;
          const newBalance = Number(payment.bill.totalAmount) - newPaid;
          const newStatus =
            newPaid <= 0 ? 'refunded' : newBalance > 0 ? 'partially_paid' : payment.bill.status;
          await tx.bill.update({
            where: { id: payment.bill.id },
            data: { amountPaid: newPaid, balanceDue: newBalance, status: newStatus as any },
          });

          // G14: advance mode parks the refunded value on the IP admission's
          // deposit (advance) pool instead of paying cash out.
          if (mode === 'advance' && admission) {
            await tx.admission.update({
              where: { id: admission.id },
              data: { depositAmount: Number(admission.depositAmount) + refundDue },
            });
            // Gap item 283: the credit is advance the hospital now holds, so it
            // gets a receipt and a voucher and appears in the advances register.
            // Without one the register balance fell short of the deposit ledger.
            const billing = await import('../billing/billing.service');
            await billing.recordAdmissionDepositReceipt(tx, tenantId, userId, {
              patientId: drugReturn.patientId,
              admissionId: admission.id,
              amount: refundDue,
              notes: `Drug return ${drugReturn.returnNumber ?? ''} credited to advance`.replace('  ', ' '),
              creditedNotCollected: true,
            });
          }

          await tx.drugReturn.update({ where: { id }, data: { refundId: refund.id } });

          // ── The tax goes back too ──────────────────────────────────────
          //
          // The money was refunded and the bill's collected figure reduced,
          // and the TAX on that line stayed declared. Section 4.9's first row
          // and acceptance scenario 16 both say what should happen: "a credit
          // note reversing that line's taxable value and its own tax, AT THE
          // RATE ON THE ORIGINAL INVOICE."
          //
          // Only `cancelPharmacySale` ever raised one, so a full void was
          // handled and an ordinary return — the everyday counter task — was
          // not. The hospital kept remitting tax on medicine it had taken back.
          //
          // Credited per LINE and pro-rata, never as a lump: a return of 3 of
          // 10 tablets reverses three tenths of that line's own tax at that
          // line's own rate. `issueCreditNote` mirrors the stored figures
          // rather than recomputing them, so the reversal matches what was
          // charged however the masters have moved since.
          await creditReturnedLine(tx, tenantId, {
            billId: drugReturn.billId!,
            dispensingRecordId: drugReturn.dispensingRecordId,
            returnedQty: drugReturn.quantity,
            drugReturnId: drugReturn.id,
            refundId: refund.id,
            reasonNote: drugReturn.reason,
            issuedBy: userId,
          });
        }
      }

      return tx.drugReturn.findUnique({
        where: { id },
        include: {
          drugBatch: {
            select: {
              id: true,
              batchNumber: true,
              drug: { select: { id: true, drugName: true, category: true } },
            },
          },
          drug: { select: { id: true, drugName: true, category: true } },
          patient: { select: { id: true, firstName: true, lastName: true } },
          supplier: { select: { id: true, name: true } },
          processor: { select: { id: true, firstName: true, lastName: true } },
          refund: { select: { id: true, amount: true, status: true } },
        },
      });
    });

    // Post-commit: tell the patient their refund is on the way.
    try {
      if (result?.patientId && result.refundId && result.patient) {
        const patient = await prisma.patient.findUnique({
          where: { id: result.patientId },
          select: { userId: true },
        });
        if (patient?.userId) {
          void safePharmacyNotify({
            tenantId,
            userId: patient.userId,
            title: 'Medicine return refund processed',
            message: `Your return of ${result.drugBatch?.drug?.drugName ?? 'medication'} has been accepted and ₹${Number(result.refund?.amount ?? 0).toFixed(2)} refunded.`,
            referenceType: 'drug_return',
            referenceId: result.id,
          });
        }
      }
    } catch (err) {
      logger.warn({ err, returnId: id }, 'Pharmacy return refund notify failed');
    }

    void safePharmacyAudit({
      tenantId,
      userId,
      action: 'update',
      entityType: 'drug_return',
      entityId: id,
      description: result?.drugBatchId
        ? `Return approved — restocked ${drugReturn.quantity} unit(s) to batch ${result?.drugBatch?.batchNumber ?? '-'}`
        : `Return approved — ${drugReturn.quantity} unit(s) logged (no batch to restock)`,
      // Gap 303: before/after quantity and value of the batch(es) it moved.
      ...(await (async () => {
        const snap = await drugStockAuditAfterCommit(tenantId, returnStockDeltas, {
          movementType: drugReturn.returnType,
          documentNumber: drugReturn.returnNumber ?? null,
          referenceType: 'drug_return',
          referenceId: id,
        });
        return {
          oldValues: { status: 'pending', ...snap.oldValues },
          newValues: {
            ...snap.newValues,
            status: 'processed',
            restockedQuantity: result?.drugBatchId ? drugReturn.quantity : 0,
          },
        };
      })()),
    });

    logger.info({ tenantId, returnId: id, status: 'processed', processedBy: userId }, 'Drug return processed');
    return result;
  }

  // Rejected -- no stock adjustment
  const updated = await prisma.drugReturn.update({
    where: { id },
    data: {
      status: 'rejected',
      processedBy: userId,
    },
    include: {
      drugBatch: {
        select: {
          id: true,
          batchNumber: true,
          drug: { select: { id: true, drugName: true, category: true } },
        },
      },
      drug: { select: { id: true, drugName: true, category: true } },
      patient: { select: { id: true, firstName: true, lastName: true } },
      supplier: { select: { id: true, name: true } },
      processor: { select: { id: true, firstName: true, lastName: true } },
    },
  });

  void safePharmacyAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'drug_return',
    entityId: id,
    description: 'Return rejected — no stock adjustment',
    oldValues: { status: 'pending' },
    newValues: { status: 'rejected' },
  });

  logger.info({ tenantId, returnId: id, status: 'rejected', processedBy: userId }, 'Drug return rejected');
  return updated;
}

// ============================================================
// Stock ledger — batch-wise movement register
// ============================================================
// The register Indian pharmacies keep for drug-license inspections: every
// inflow (batch receipt, approved return) and outflow (dispense / counter
// sale) in the window, batch-wise, newest first, with window totals and the
// live closing stock.

export type { StockLedgerEntry } from './pharmacy.stock-movement';

/**
 * 349: the ledger now reads the drug stock-movement log (every sale, transfer,
 * return, adjustment, issue and receipt), and its closing is anchored on live
 * stock so the two can no longer disagree. See `buildStockLedger`.
 */
export async function getStockLedger(tenantId: string, query: GetStockLedgerQuery) {
  return buildStockLedger(tenantId, query);
}

// ============================================================
// Analytics — drives the Pharmacy Reports page
// ============================================================
// One endpoint, four bundled reports (Sales / Expiry / Stock Usage / Batch-wise)
// so the frontend can render the whole dashboard from a single fetch and avoid
// flicker across sections.

export async function getPharmacyAnalytics(
  tenantId: string,
  range: { fromDate?: string; toDate?: string },
) {
  // 346: India-time day boundaries. The server's own midnight is UTC in
  // production, so "today" started at 05:30 IST and a morning sale fell
  // outside it.
  const today = istDayStart();
  const DAY = 24 * 60 * 60 * 1000;
  const weekAgo = new Date(today.getTime() - 7 * DAY);
  const monthAgo = new Date(today.getTime() - 30 * DAY);
  const ninetyDaysFromNow = new Date(today.getTime() + 90 * DAY);
  const now = new Date();

  // A voided sale is not a sale.
  const dispenseWhere: any = { tenantId, cancelledAt: null };
  if (range.fromDate) dispenseWhere.dispensedAt = { ...dispenseWhere.dispensedAt, gte: istDayStart(range.fromDate) };
  if (range.toDate) dispenseWhere.dispensedAt = { ...dispenseWhere.dispensedAt, lte: istDayEnd(range.toDate) };
  const rangeFrom: Date = dispenseWhere.dispensedAt?.gte ?? new Date(0);
  const rangeTo: Date = dispenseWhere.dispensedAt?.lte ?? now;

  const [
    allDispenses,
    rangeSales,
    monthSales,
    expiringBatches,
    expiredBatches,
    activeBatches,
  ] = await Promise.all([
    prisma.dispensingRecord.findMany({
      where: dispenseWhere,
      include: {
        drugBatch: {
          select: {
            sellingPrice: true,
            purchasePrice: true,
            drug: { select: { id: true, drugName: true, category: true } },
          },
        },
      },
    }),
    // 346/348: sales and margin are PAID bill lines, priced as billed — the
    // same query the Detailed Analysis report runs.
    loadPaidSaleLines(tenantId, rangeFrom, rangeTo),
    loadPaidSaleLines(tenantId, monthAgo, now),
    prisma.drugBatch.findMany({
      where: {
        tenantId,
        isExpired: false,
        isRecalled: false,
        expiryDate: { gte: today, lte: ninetyDaysFromNow },
        quantityInStock: { gt: 0 },
      },
      include: { drug: { select: { drugName: true, category: true } } },
      orderBy: { expiryDate: 'asc' },
    }),
    prisma.drugBatch.findMany({
      where: { tenantId, OR: [{ isExpired: true }, { expiryDate: { lt: today } }] },
      include: { drug: { select: { drugName: true, category: true } } },
      take: 50,
    }),
    prisma.drugBatch.findMany({
      where: { tenantId, isExpired: false, isRecalled: false, quantityInStock: { gt: 0 } },
      include: { drug: { select: { drugName: true, category: true } } },
    }),
  ]);

  const rangeSummary = summariseSaleLines(rangeSales);
  const totalRevenue = rangeSummary.revenue;
  const totalMargin = rangeSummary.profit;
  const revenueByLine = new Map(rangeSales.map((l) => [l.id, l.figures.revenue]));

  // Top-dispensed drugs (movement: every dispense counts; revenue only from paid lines)
  const drugTally = new Map<string, { drugId: string; drugName: string; qty: number; revenue: number }>();
  for (const r of allDispenses) {
    const drug = r.drugBatch?.drug;
    if (!drug) continue;
    const k = drug.id;
    const prev = drugTally.get(k);
    const inc = revenueByLine.get(r.id) ?? 0;
    if (prev) {
      prev.qty += r.quantityDispensed;
      prev.revenue += inc;
    } else {
      drugTally.set(k, { drugId: drug.id, drugName: drug.drugName, qty: r.quantityDispensed, revenue: inc });
    }
  }
  const topDrugs = Array.from(drugTally.values()).sort((a, b) => b.qty - a.qty).slice(0, 15);

  // Sum helpers for sale windows
  const sumRevenue = (since: Date) =>
    Math.round(
      monthSales.filter((l) => l.dispensedAt >= since).reduce((s, l) => s + l.figures.revenue, 0) * 100,
    ) / 100;

  // Batch-wise summary
  const totalStockValue = activeBatches.reduce(
    (s, b) => s + Number(b.purchasePrice ?? 0) * b.quantityInStock,
    0,
  );
  const totalRetailValue = activeBatches.reduce(
    (s, b) => s + Number(b.sellingPrice ?? 0) * b.quantityInStock,
    0,
  );

  // Expiry "value at risk" = retail value of soon-to-expire stock
  const valueAtRisk = expiringBatches.reduce(
    (s, b) => s + Number(b.sellingPrice ?? 0) * b.quantityInStock,
    0,
  );

  // Slow movers — active batches that haven't been dispensed at all in range
  const dispensedBatchIds = new Set(allDispenses.map((r) => (r as any).drugBatchId));
  const slowMovers = activeBatches
    .filter((b) => !dispensedBatchIds.has(b.id))
    .slice(0, 25)
    .map((b) => ({
      batchId: b.id,
      drugName: b.drug.drugName,
      batchNumber: b.batchNumber,
      quantityInStock: b.quantityInStock,
      expiryDate: b.expiryDate,
    }));

  return {
    sales: {
      today: sumRevenue(today),
      week: sumRevenue(weekAgo),
      month: sumRevenue(monthAgo),
      rangeRevenue: totalRevenue,
      // 348: profit over retail excl. tax, and margin on COST.
      rangeMargin: totalMargin,
      rangeMarginPct: rangeSummary.marginPct,
      rangeCostMissingLines: rangeSummary.costMissingLines,
      rangeTransactions: rangeSales.length,
    },
    topDrugs,
    expiry: {
      soonCount: expiringBatches.length,
      expiredCount: expiredBatches.length,
      valueAtRisk: Number(valueAtRisk.toFixed(2)),
      upcoming: expiringBatches.slice(0, 25).map((b) => ({
        batchId: b.id,
        drugName: b.drug.drugName,
        batchNumber: b.batchNumber,
        quantityInStock: b.quantityInStock,
        expiryDate: b.expiryDate,
        sellingPrice: Number(b.sellingPrice ?? 0),
      })),
    },
    stockUsage: {
      activeBatches: activeBatches.length,
      slowMovers,
    },
    batchSummary: {
      activeBatches: activeBatches.length,
      totalStockValue: Number(totalStockValue.toFixed(2)),
      totalRetailValue: Number(totalRetailValue.toFixed(2)),
      potentialMargin: Number((totalRetailValue - totalStockValue).toFixed(2)),
    },
  };
}

// ============================================================
// Recall Management
// ============================================================
// Marks a BATCH as recalled — a recall always names a specific batch, never a
// whole medicine. The dispense path already rejects recalled batches, so once
// flagged the stock is auto-blocked. Returns the list of patients who received
// doses of the batch so the clinic can contact them.

export async function recallBatch(
  tenantId: string,
  batchId: string,
  userId: string,
  data: RecallBatchInput,
) {
  const batch = await prisma.drugBatch.findFirst({
    where: { id: batchId, tenantId },
  });
  if (!batch) throw AppError.notFound('Drug batch not found');

  const updated = await prisma.drugBatch.update({
    where: { id: batchId },
    data: {
      isRecalled: true,
      recallReason: data.recallReason,
    },
    include: {
      drug: { select: { id: true, drugName: true, category: true, genericName: true } },
      supplier: { select: { id: true, name: true } },
    },
  });

  // Notify pharmacy admins
  try {
    // Through the shared resolver so `admin` also reaches the hospital's owner,
    // whose account lives on the platform tenant and so was invisible here.
    const pharmacyUserIds = await usersWithRoles(tenantId, [
      'pharmacy_admin',
      'pharmacist',
      'admin',
    ]);
    for (const u of pharmacyUserIds.slice(0, 25).map((id) => ({ id }))) {
      void safePharmacyNotify({
        tenantId,
        userId: u.id,
        title: 'Batch recalled',
        message: `${updated.drug.drugName} batch ${updated.batchNumber} has been recalled. Reason: ${data.recallReason}`,
        referenceType: 'drug_batch',
        referenceId: batchId,
      });
    }
  } catch (err) {
    logger.warn({ err, batchId }, 'Failed to notify recall');
  }

  logger.info({ tenantId, batchId, userId }, 'Batch recalled');
  return updated;
}

export async function unrecallBatch(tenantId: string, batchId: string) {
  const batch = await prisma.drugBatch.findFirst({ where: { id: batchId, tenantId } });
  if (!batch) throw AppError.notFound('Drug batch not found');
  if (!batch.isRecalled) throw AppError.badRequest('Batch is not recalled');

  return prisma.drugBatch.update({
    where: { id: batchId },
    data: { isRecalled: false, recallReason: null },
    include: {
      drug: { select: { id: true, drugName: true, category: true, genericName: true } },
    },
  });
}

// Whole-medicine recall was removed: a recall is always issued against a
// specific batch (that is what a manufacturer recall identifies). To pull a
// medicine entirely, recall each affected batch — every stock, FEFO and
// dispensing path already keys off DrugBatch.isRecalled.

/**
 * For a given recalled batch, return the patients (with dispense dates &
 * quantities) who actually received the drug. Used to print a contact list.
 */
export async function getRecallAffectedPatients(tenantId: string, batchId: string) {
  const batch = await prisma.drugBatch.findFirst({
    where: { id: batchId, tenantId },
    include: {
      drug: { select: { id: true, drugName: true, category: true, genericName: true } },
    },
  });
  if (!batch) throw AppError.notFound('Drug batch not found');

  const records = await prisma.dispensingRecord.findMany({
    where: { tenantId, drugBatchId: batchId, cancelledAt: null },
    include: {
      patient: {
        select: {
          id: true, mrn: true, firstName: true, lastName: true,
          phone: true, email: true, dateOfBirth: true,
        },
      },
      prescription: {
        select: {
          id: true,
          doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
        },
      },
      dispenser: { select: { id: true, firstName: true, lastName: true } },
    },
    orderBy: { dispensedAt: 'desc' },
  });

  // Group by patient for the call sheet, summing the quantity received.
  const grouped = new Map<string, {
    patientId: string;
    mrn: string;
    name: string;
    phone: string | null;
    email: string | null;
    totalQuantity: number;
    dispenses: { dispensedAt: Date; quantity: number; prescriptionId: string | null; doctorName: string | null }[];
  }>();

  for (const r of records) {
    const p = r.patient;
    const key = p.id;
    const existing = grouped.get(key);
    const doctorName = r.prescription?.doctor?.user
      ? fullName(r.prescription.doctor.user)
      : null;
    const dispense = {
      dispensedAt: r.dispensedAt,
      quantity: r.quantityDispensed,
      prescriptionId: r.prescriptionId,
      doctorName,
    };
    if (existing) {
      existing.totalQuantity += r.quantityDispensed;
      existing.dispenses.push(dispense);
    } else {
      grouped.set(key, {
        patientId: p.id,
        mrn: p.mrn,
        name: `${p.firstName} ${p.lastName ?? ''}`.trim(),
        phone: p.phone,
        email: p.email,
        totalQuantity: r.quantityDispensed,
        dispenses: [dispense],
      });
    }
  }

  return {
    batch: {
      id: batch.id,
      batchNumber: batch.batchNumber,
      expiryDate: batch.expiryDate,
      isRecalled: batch.isRecalled,
      recallReason: batch.recallReason,
      drug: batch.drug,
    },
    totalPatients: grouped.size,
    totalDispenses: records.length,
    patients: Array.from(grouped.values()).sort((a, b) => b.totalQuantity - a.totalQuantity),
  };
}

/**
 * Recalled batches with affected-patient counts. Recall is batch-level only —
 * there is no drug-wide recall to list.
 */
export async function getRecalledItems(tenantId: string, _query: GetRecalledItemsQuery) {
  const recalledBatches = await prisma.drugBatch.findMany({
    // Quarantined controlled-drug returns are flagged isRecalled so that every
    // dispensing path already refuses them — but a quarantine is not a recall,
    // and listing one here would misreport a manufacturer action.
    where: { tenantId, isRecalled: true, NOT: { batchNumber: { startsWith: QUARANTINE_PREFIX } } },
    include: {
      drug: { select: { id: true, drugName: true, category: true, genericName: true } },
      supplier: { select: { id: true, name: true } },
      _count: { select: { dispensingRecords: true } },
    },
    orderBy: { updatedAt: 'desc' },
    take: 100,
  });

  return { recalledBatches };
}

// ============================================================
// GST Report
// ============================================================
// We don't have HSN codes per drug yet — but we can derive GST liability
// from dispense × selling price × configured rate (default 12% if the
// caller doesn't pass one). Categorises by drug category so the
// finance/pharmacy team can file by HSN once that field is added.

/**
 * The pharmacy's GST position for a period — A-2, cut to this department.
 *
 * What this used to be: it took a `gstRate` off the query string, defaulted it
 * to 12, applied that ONE rate to every dispense in the period by dividing the
 * batch's selling price out of it, and split the answer fifty-fifty into CGST
 * and SGST. Every line already carried its own rate, its own taxable value and
 * its own split, decided by the determination engine at the moment of billing;
 * none of it was read. The figure it produced could not be filed, and a 12%
 * default is a slab that stopped existing on 22 September 2025.
 *
 * It now folds the same bill lines A-1 folds, filtered to the pharmacy
 * department, so this screen and the hospital's return cannot disagree. The
 * rate picker has nothing to pick: the rate is a property of the medicine.
 */
export async function getGstReport(tenantId: string, query: GetGstReportQuery) {
  const { getSalesRegister } = await import('../gst/gst-reports.sales');
  const { period, rows } = await getSalesRegister(tenantId, {
    from: query.fromDate,
    to: query.toDate,
    department: 'pharmacy',
  });

  const r2v = (n: number) => Math.round(n * 100) / 100;
  const fold = <K extends string>(key: (l: (typeof rows)[number]) => K) => {
    const m = new Map<K, { lines: typeof rows; taxableValue: number; taxAmount: number; cgstAmount: number; sgstAmount: number; igstAmount: number; totalAmount: number }>();
    for (const l of rows) {
      const k = key(l);
      const cur = m.get(k) ?? { lines: [] as typeof rows, taxableValue: 0, taxAmount: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, totalAmount: 0 };
      cur.lines.push(l);
      cur.taxableValue = r2v(cur.taxableValue + l.taxableValue);
      cur.taxAmount = r2v(cur.taxAmount + l.taxAmount);
      cur.cgstAmount = r2v(cur.cgstAmount + l.cgstAmount);
      cur.sgstAmount = r2v(cur.sgstAmount + l.sgstAmount);
      cur.igstAmount = r2v(cur.igstAmount + l.igstAmount);
      cur.totalAmount = r2v(cur.totalAmount + l.totalAmount);
      m.set(k, cur);
    }
    return m;
  };

  const total = (k: 'taxableValue' | 'taxAmount' | 'cgstAmount' | 'sgstAmount' | 'igstAmount') =>
    r2v(rows.reduce((t, l) => t + l[k], 0));

  return {
    period,
    summary: {
      totalSales: r2v(rows.reduce((t, l) => t + l.totalAmount, 0)),
      taxableValue: total('taxableValue'),
      totalGst: total('taxAmount'),
      cgst: total('cgstAmount'),
      sgst: total('sgstAmount'),
      igst: total('igstAmount'),
      transactions: new Set(rows.map((l) => l.billId)).size,
      lines: rows.length,
    },
    /** One row per treatment-and-rate. Exempt and taxable-at-0% stay apart. */
    byRate: [...fold((l) => `${l.gstTreatment ?? 'unclassified'}:${l.taxRatePercent}` as string)]
      .map(([, v]) => ({
        treatment: v.lines[0].gstTreatment ?? 'unclassified',
        label: v.lines[0].treatmentLabel ?? 'Unclassified',
        ratePercent: v.lines[0].taxRatePercent,
        taxableValue: v.taxableValue,
        cgstAmount: v.cgstAmount,
        sgstAmount: v.sgstAmount,
        igstAmount: v.igstAmount,
        taxAmount: v.taxAmount,
        totalAmount: v.totalAmount,
        lines: v.lines.length,
      }))
      .sort((a, b) => b.ratePercent - a.ratePercent || a.treatment.localeCompare(b.treatment)),
    /** The same lines by HSN, which is what Table 12 groups by. */
    byHsn: [...fold((l) => (l.hsnSac ?? '—') as string)]
      .map(([hsnSacCode, v]) => ({
        hsnSacCode: hsnSacCode === '—' ? null : hsnSacCode,
        ratePercent: v.lines[0].taxRatePercent,
        taxableValue: v.taxableValue,
        taxAmount: v.taxAmount,
        totalAmount: v.totalAmount,
        lines: v.lines.length,
      }))
      .sort((a, b) => b.totalAmount - a.totalAmount),
    /** Kept for the screen that lists what was sold. */
    byDrug: [...fold((l) => l.description as string)]
      .map(([drugName, v]) => ({
        drugId: drugName,
        drugName,
        hsnSacCode: v.lines[0].hsnSac,
        ratePercent: v.lines[0].taxRatePercent,
        treatment: v.lines[0].gstTreatment ?? 'unclassified',
        taxableValue: v.taxableValue,
        gstAmount: v.taxAmount,
        totalAmount: v.totalAmount,
        transactions: v.lines.length,
      }))
      .sort((a, b) => b.totalAmount - a.totalAmount),
  };
}

// ============================================================
// Auto-Expiry Job — called by scheduler (or manually) to flag any batch
// whose expiryDate has passed but isExpired = false. Idempotent.
// ============================================================

export async function flagExpiredBatches(tenantId?: string) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const where: any = {
    isExpired: false,
    expiryDate: { lt: today },
  };
  if (tenantId) where.tenantId = tenantId;

  const result = await prisma.drugBatch.updateMany({
    where,
    data: { isExpired: true },
  });

  if (result.count > 0) {
    logger.info({ tenantId, count: result.count }, 'Auto-flagged expired batches');
  }
  return { flagged: result.count };
}

/**
 * G5: end-to-end expiry handling for drug stock. Auto-flags fully-expired batches
 * (so they drop out of sellable stock while staying in the ledger for audit) and
 * raises near-expiry alerts to the configured recipients so the pharmacy can
 * start a return-to-distributor before the date hits. Honours the shared
 * inventory settings — expiryAlertMonths (the configurable threshold),
 * expiryAlertEnabled, autoFlagExpired and alertRecipientRoles — so the alert
 * window is configurable per pharmacy. Runs unattended from the daily alerts job;
 * `force` makes the manual "run now" action flag + alert regardless of the
 * toggles. Near-expiry alerts are de-duped against open notifications so repeated
 * runs never spam the same batch.
 */
export async function runPharmacyExpiryAlerts(
  tenantId: string,
  _userId: string,
  opts: { force?: boolean } = {},
) {
  const settings = await getInventorySettingsSafe(tenantId);

  // 1. Auto-tag fully-expired batches as expired (idempotent). They stay in the
  //    table for audit but are excluded from every sellable-stock rollup.
  let expiredFlagged = 0;
  if (opts.force || settings.autoFlagExpired) {
    const res = await flagExpiredBatches(tenantId);
    expiredFlagged = res.flagged;
  }

  // 2. Near-expiry alerts within the configured look-ahead window.
  let expiryAlerts = 0;
  if (opts.force || settings.expiryAlertEnabled) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const until = new Date(today);
    until.setMonth(until.getMonth() + (settings.expiryAlertMonths || 3));

    const batches = await prisma.drugBatch.findMany({
      where: {
        tenantId,
        isExpired: false,
        isRecalled: false,
        quantityInStock: { gt: 0 },
        expiryDate: { gte: today, lte: until },
      },
      take: 1000,
      orderBy: { expiryDate: 'asc' },
      include: { drug: { select: { drugName: true, category: true } } },
    });

    for (const b of batches) {
      // Skip if managers already have an unread alert for this batch.
      if (await hasOpenInventoryAlert(tenantId, 'pharmacy_expiry', b.id)) continue;
      const expiry = new Date(b.expiryDate).toISOString().slice(0, 10);
      const sent = await notifyInventoryRecipients({
        tenantId,
        recipientRoles: settings.alertRecipientRoles,
        title: 'Drug stock expiring soon',
        message: `${b.drug?.drugName ?? 'Drug'} batch ${b.batchNumber} — ${b.quantityInStock} unit(s) expiring on ${expiry}. Initiate a return-to-distributor before expiry.`,
        referenceType: 'pharmacy_expiry',
        referenceId: b.id,
      });
      if (sent > 0) expiryAlerts += 1;
    }
  }

  logger.info(
    { tenantId, expiredFlagged, expiryAlerts, force: !!opts.force },
    'Pharmacy expiry alerts run complete',
  );
  return { expiredFlagged, expiryAlerts };
}

// ============================================================
// Pharmacy & Inventory Audit Trail (read)
//
// A single, human-readable register of every pharmacy/inventory action —
// invoice import, product mapping, inventory creation, batch modification,
// stock adjustment/transfer, dispense, sale, return, GST exception, approvals.
// Reads the shared AuditLog filtered to the pharmacy + inventory entity types.
// ============================================================

const PHARMACY_AUDIT_ENTITY_TYPES = [
  'drug_formulary',
  'drug_batch',
  'dispensing_record',
  'pharmacy_sale',
  'drug_return',
  'inward_invoice',
  'gst_exception',
  'inventory_item',
  'inventory_setting',
  'purchase_order',
  'stock_transaction',
  'stock_transfer',
] as const;

export async function getPharmacyAuditTrail(
  tenantId: string,
  query: {
    page?: number;
    limit?: number;
    action?: string;
    entityType?: string;
    userId?: string;
    fromDate?: string;
    toDate?: string;
    search?: string;
  },
) {
  const { skip, take, page, limit } = getPaginationParams(query as any);

  const where: any = {
    tenantId,
    entityType:
      query.entityType && (PHARMACY_AUDIT_ENTITY_TYPES as readonly string[]).includes(query.entityType)
        ? query.entityType
        : { in: PHARMACY_AUDIT_ENTITY_TYPES as unknown as string[] },
  };
  if (query.action) where.action = query.action;
  if (query.userId) where.userId = query.userId;
  if (query.fromDate) where.createdAt = { ...where.createdAt, gte: new Date(query.fromDate) };
  if (query.toDate) where.createdAt = { ...where.createdAt, lte: new Date(query.toDate) };
  if (query.search) {
    where.OR = [
      { description: { contains: query.search, mode: 'insensitive' } },
      { entityType: { contains: query.search, mode: 'insensitive' } },
      { entityId: { contains: query.search, mode: 'insensitive' } },
    ];
  }

  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      skip,
      take,
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    }),
    prisma.auditLog.count({ where }),
  ]);

  const items = rows.map((r) => ({
    id: r.id,
    action: r.action,
    entityType: r.entityType,
    entityId: r.entityId,
    description: r.description,
    oldValues: r.oldValues,
    newValues: r.newValues,
    // The "Machine" of the action.
    ipAddress: r.ipAddress,
    userAgent: r.userAgent,
    createdAt: r.createdAt,
    user: r.user
      ? { id: r.user.id, name: `${r.user.firstName} ${r.user.lastName ?? ''}`.trim(), email: r.user.email }
      : null,
  }));

  return { items, total, page, limit };
}
