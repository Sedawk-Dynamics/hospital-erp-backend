import { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { getPaginationParams } from '../../shared/pagination';
import { randomUUID } from 'crypto';
import { safeInventoryAudit, stockSnapshot } from './inventory.audit';
import { getStockValuation } from './stock-valuation.service';
import { getInventorySettings, getInventorySettingsSafe } from './inventory.settings.service';
import { notifyInventoryRecipients, hasOpenInventoryAlert } from './inventory.notify';
import { makeInternalBarcode } from '../pharmacy/pharmacy.barcode';
import { safePharmacyAudit, drugStockAuditValues } from '../pharmacy/pharmacy.audit';
import { recordDrugStockMovement, drugOutflowAsStockTransactions, istDayBound } from '../pharmacy/pharmacy.stock-movement';
import { assertSupplierInvoice, homeStateCode, purchaseLineTax, supplierStateOf } from '../pharmacy/purchase-tax';
import { formatQty, qtyUnitsOf } from '../pharmacy/pharmacy.units';
import { checkGstin } from '../../shared/gst';
import { makeMedicineRankComparator, mergePrefixFirst } from '../../shared/medicine-search-rank';
import { fuzzyMatchIds, ensureTrgmReady, FUZZY_MIN_QUERY_LEN } from '../../shared/medicine-fuzzy';
import type {
  CreateSupplierInput,
  UpdateSupplierInput,
  GetSuppliersQuery,
  CreateItemInput,
  UpdateItemInput,
  GetItemsQuery,
  CreateStockTransactionInput,
  GetStockTransactionsQuery,
  CreatePurchaseOrderInput,
  UpdatePurchaseOrderInput,
  GetPurchaseOrdersQuery,
  ReceivePurchaseOrderInput,
  CreateSupplyRequestInput,
  GetSupplyRequestsQuery,
  ApproveSupplyRequestInput,
  FulfillSupplyRequestInput,
  GetExpiringQuery,
  CancelPurchaseOrderInput,
  RunInventoryAlertsInput,
} from './inventory.validation';

// ============================================================
// Helpers
// ============================================================

function toNumber(val: Decimal | number | null | undefined): number {
  if (val == null) return 0;
  if (typeof val === 'number') return val;
  return val.toNumber();
}

async function generateOrderNumber(tenantId: string): Promise<string> {
  const today = new Date();
  const dateStr =
    today.getFullYear().toString() +
    (today.getMonth() + 1).toString().padStart(2, '0') +
    today.getDate().toString().padStart(2, '0');

  const prefix = `PO-${dateStr}-`;

  const latest = await prisma.purchaseOrder.findFirst({
    where: { tenantId, orderNumber: { startsWith: prefix } },
    orderBy: { orderNumber: 'desc' },
    select: { orderNumber: true },
  });

  let nextNumber = 1;
  if (latest?.orderNumber) {
    const lastNumber = parseInt(latest.orderNumber.split('-').pop() || '0', 10);
    nextNumber = lastNumber + 1;
  }

  const orderNumber = `${prefix}${nextNumber.toString().padStart(4, '0')}`;

  const existing = await prisma.purchaseOrder.findFirst({
    where: { orderNumber },
  });

  if (existing) {
    return generateOrderNumber(tenantId);
  }

  return orderNumber;
}

// ============================================================
// Suppliers
// ============================================================

/**
 * G-10: the supplier's state decides CGST+SGST against IGST on every receipt,
 * so it is derived from a validated GSTIN (check digit included) rather than
 * left blank. A wrong GSTIN is refused: it would silently miss GSTR-2B.
 */
function supplierGstinFields(raw: string | null | undefined): { gstNumber: string | null; stateCode: string | null } {
  const t = String(raw ?? '').trim().toUpperCase();
  if (!t) return { gstNumber: null, stateCode: null };
  const check = checkGstin(t);
  if (!check.valid) throw AppError.badRequest(`Supplier GSTIN ${t} is not valid — ${check.reason}`);
  return { gstNumber: check.normalized, stateCode: check.stateCode };
}

export async function createSupplier(tenantId: string, data: CreateSupplierInput) {
  const gstin = supplierGstinFields(data.gstNumber);
  const supplier = await prisma.supplier.create({
    data: {
      tenantId,
      name: data.name,
      phone: data.phone,
      email: data.email,
      address: data.address,
      ...gstin,
      licenseNumber: data.licenseNumber,
      supplyType: data.supplyType as any,
      paymentTermDays: data.paymentTermDays,
      creditLimit: data.creditLimit,
      paymentMode: data.paymentMode,
      isActive: data.isActive ?? true,
    },
  });

  logger.info({ tenantId, supplierId: supplier.id }, 'Supplier created');
  // Gap 303: inventory master changes belong in the inventory audit trail.
  void safeInventoryAudit({
    tenantId, action: 'create', entityType: 'supplier', entityId: supplier.id,
    description: `Supplier created: ${supplier.name}`,
    newValues: { name: supplier.name, gstNumber: supplier.gstNumber ?? null },
  });
  return supplier;
}

export async function getSuppliers(tenantId: string, query: GetSuppliersQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.isActive !== undefined) where.isActive = query.isActive;
  if (query.supplyType) where.supplyType = query.supplyType;

  if (query.search) {
    where.OR = [
      { name: { contains: query.search, mode: 'insensitive' } },
      { email: { contains: query.search, mode: 'insensitive' } },
    ];
  }

  const [suppliers, total] = await Promise.all([
    prisma.supplier.findMany({
      where,
      skip,
      take,
      orderBy: { name: 'asc' },
    }),
    prisma.supplier.count({ where }),
  ]);

  return { suppliers, total, page, limit };
}

export async function getSupplierById(tenantId: string, id: string) {
  const supplier = await prisma.supplier.findFirst({
    where: { id, tenantId },
    include: {
      purchaseOrders: {
        take: 10,
        orderBy: { createdAt: 'desc' },
        select: { id: true, orderNumber: true, status: true, totalAmount: true, createdAt: true },
      },
    },
  });

  if (!supplier) {
    throw AppError.notFound('Supplier not found');
  }

  return supplier;
}

export async function updateSupplier(tenantId: string, id: string, data: UpdateSupplierInput) {
  const existing = await prisma.supplier.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Supplier not found');
  }

  const updateData: any = {};
  if (data.name !== undefined) updateData.name = data.name;
  if (data.phone !== undefined) updateData.phone = data.phone;
  if (data.email !== undefined) updateData.email = data.email;
  if (data.address !== undefined) updateData.address = data.address;
  if (data.gstNumber !== undefined) {
    // G-10: only a CHANGED GSTIN is validated, so an old record with a bad
    // number can still be edited for other fields.
    const changed = String(data.gstNumber ?? '').trim().toUpperCase() !== String(existing.gstNumber ?? '').trim().toUpperCase();
    if (changed) Object.assign(updateData, supplierGstinFields(data.gstNumber));
    else if (!existing.stateCode && existing.gstNumber && /^\d{2}/.test(existing.gstNumber.trim())) {
      updateData.stateCode = existing.gstNumber.trim().slice(0, 2);
    }
  }
  if (data.licenseNumber !== undefined) updateData.licenseNumber = data.licenseNumber;
  if (data.supplyType !== undefined) updateData.supplyType = data.supplyType;
  if (data.paymentTermDays !== undefined) updateData.paymentTermDays = data.paymentTermDays;
  if (data.creditLimit !== undefined) updateData.creditLimit = data.creditLimit;
  if (data.paymentMode !== undefined) updateData.paymentMode = data.paymentMode;
  if (data.isActive !== undefined) updateData.isActive = data.isActive;

  const supplier = await prisma.supplier.update({
    where: { id },
    data: updateData,
  });

  logger.info({ tenantId, supplierId: id }, 'Supplier updated');
  void safeInventoryAudit({
    tenantId, action: 'update', entityType: 'supplier', entityId: id,
    description: `Supplier updated: ${supplier.name}`,
    oldValues: Object.fromEntries(Object.keys(updateData).map((k) => [k, (existing as any)[k] ?? null])),
    newValues: updateData,
  });
  return supplier;
}

export async function deleteSupplier(tenantId: string, id: string) {
  const existing = await prisma.supplier.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Supplier not found');
  }

  // Soft delete by setting isActive to false
  await prisma.supplier.update({
    where: { id },
    data: { isActive: false },
  });

  logger.info({ tenantId, supplierId: id }, 'Supplier deactivated');
  void safeInventoryAudit({
    tenantId, action: 'delete', entityType: 'supplier', entityId: id,
    description: `Supplier deactivated: ${existing.name}`,
    oldValues: { isActive: existing.isActive }, newValues: { isActive: false },
  });
}

// ============================================================
// Inventory Items
// ============================================================

export async function createItem(tenantId: string, data: CreateItemInput) {
  // Check for duplicate item code within tenant
  if (data.itemCode) {
    const existing = await prisma.inventoryItem.findFirst({
      where: { tenantId, itemCode: data.itemCode },
    });

    if (existing) {
      throw AppError.conflict('An inventory item with this code already exists');
    }
  }

  // Fall back to the tenant's configured default threshold when none is given.
  const settings = await getInventorySettingsSafe(tenantId);
  const minimumStockThreshold = data.minimumStockThreshold ?? settings.defaultLowStockThreshold;

  const item = await prisma.inventoryItem.create({
    data: {
      tenantId,
      itemName: data.itemName,
      itemCode: data.itemCode,
      category: data.category as any,
      description: data.description,
      unitOfMeasurement: data.unitOfMeasurement,
      minimumStockThreshold,
      currentStock: data.currentStock ?? 0,
      costPerUnit: data.costPerUnit,
      sellingPricePerUnit: data.sellingPricePerUnit,
      isActive: data.isActive ?? true,
    },
  });

  logger.info({ tenantId, itemId: item.id }, 'Inventory item created');
  void safeInventoryAudit({
    tenantId, action: 'create', entityType: 'inventory_item', entityId: item.id,
    description: `Item created: ${item.itemName}${item.itemCode ? ` (${item.itemCode})` : ''}, opening stock ${item.currentStock}`,
    oldValues: stockSnapshot(0, item.costPerUnit),
    newValues: stockSnapshot(item.currentStock, item.costPerUnit),
  });
  return item;
}

export async function getItems(tenantId: string, query: GetItemsQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const baseWhere: any = { tenantId };
  if (query.category) baseWhere.category = query.category;
  if (query.isActive !== undefined) baseWhere.isActive = query.isActive;

  const q = query.search ? query.search.trim() : '';
  if (!q) {
    const [items, total] = await Promise.all([
      prisma.inventoryItem.findMany({ where: baseWhere, skip, take, orderBy: { itemName: 'asc' } }),
      prisma.inventoryItem.count({ where: baseWhere }),
    ]);
    return { items, total, page, limit };
  }

  // On search, rank by name relevance (name-prefix → word-start → substring),
  // same as the drug pickers, so typing "gl" surfaces "Gloves" before an item
  // that merely contains "gl". Prefix window guards against alphabetical clipping.
  const where: any = {
    ...baseWhere,
    OR: [
      { itemName: { contains: q, mode: 'insensitive' } },
      { itemCode: { contains: q, mode: 'insensitive' } },
      { description: { contains: q, mode: 'insensitive' } },
    ],
  };
  const WINDOW = 100;
  const [namePrefix, mainRows, total] = await Promise.all([
    prisma.inventoryItem.findMany({
      where: { ...baseWhere, itemName: { startsWith: q, mode: 'insensitive' } },
      take: WINDOW,
      orderBy: { itemName: 'asc' },
    }),
    prisma.inventoryItem.findMany({ where, take: WINDOW, orderBy: { itemName: 'asc' } }),
    prisma.inventoryItem.count({ where }),
  ]);

  // Fuzzy (typo-tolerant) fill — items trigram-similar to the query with no
  // substring hit ("bandge" → "Bandage"). Additive; ranked below substring hits.
  const fuzzyIds = await fuzzyMatchIds({
    table: 'inventory_items',
    query: q,
    where: Prisma.sql`tenant_id = ${tenantId}`,
    limit: WINDOW,
  });
  const known = new Set([...namePrefix, ...mainRows].map((i) => i.id));
  const fuzzyNewIds = fuzzyIds.filter((id) => !known.has(id));
  const fuzzyRows = fuzzyNewIds.length
    ? await prisma.inventoryItem.findMany({ where: { ...baseWhere, id: { in: fuzzyNewIds } } })
    : [];

  const cmp = makeMedicineRankComparator<(typeof mainRows)[number]>(q, (i) => ({ name: i.itemName }));
  const items = mergePrefixFirst(namePrefix, [...mainRows, ...fuzzyRows], (i) => i.id)
    .sort(cmp)
    .slice(skip, skip + take);

  return { items, total, page, limit };
}

export async function getItemById(tenantId: string, id: string) {
  const item = await prisma.inventoryItem.findFirst({
    where: { id, tenantId },
    include: {
      stockTransactions: {
        take: 20,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          transactionType: true,
          quantity: true,
          batchNumber: true,
          notes: true,
          createdAt: true,
        },
      },
    },
  });

  if (!item) {
    throw AppError.notFound('Inventory item not found');
  }

  return item;
}

export async function updateItem(tenantId: string, id: string, data: UpdateItemInput) {
  const existing = await prisma.inventoryItem.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Inventory item not found');
  }

  // Check for duplicate item code if code is being changed
  if (data.itemCode && data.itemCode !== existing.itemCode) {
    const duplicate = await prisma.inventoryItem.findFirst({
      where: { tenantId, itemCode: data.itemCode, id: { not: id } },
    });
    if (duplicate) {
      throw AppError.conflict('An inventory item with this code already exists');
    }
  }

  const updateData: any = {};
  if (data.itemName !== undefined) updateData.itemName = data.itemName;
  if (data.itemCode !== undefined) updateData.itemCode = data.itemCode;
  if (data.category !== undefined) updateData.category = data.category;
  if (data.description !== undefined) updateData.description = data.description;
  if (data.unitOfMeasurement !== undefined) updateData.unitOfMeasurement = data.unitOfMeasurement;
  if (data.minimumStockThreshold !== undefined) updateData.minimumStockThreshold = data.minimumStockThreshold;
  if (data.costPerUnit !== undefined) updateData.costPerUnit = data.costPerUnit;
  if (data.sellingPricePerUnit !== undefined) updateData.sellingPricePerUnit = data.sellingPricePerUnit;
  if (data.isActive !== undefined) updateData.isActive = data.isActive;

  const item = await prisma.inventoryItem.update({
    where: { id },
    data: updateData,
  });

  logger.info({ tenantId, itemId: id }, 'Inventory item updated');
  void safeInventoryAudit({
    tenantId, action: 'update', entityType: 'inventory_item', entityId: id,
    description: `Item updated: ${item.itemName} (${Object.keys(updateData).join(', ') || 'no changes'})`,
    oldValues: {
      ...Object.fromEntries(Object.keys(updateData).map((k) => [k, (existing as any)[k] ?? null])),
      ...stockSnapshot(existing.currentStock, existing.costPerUnit),
    },
    newValues: { ...updateData, ...stockSnapshot(item.currentStock, item.costPerUnit) },
  });
  return item;
}

export async function deleteItem(tenantId: string, id: string) {
  const existing = await prisma.inventoryItem.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Inventory item not found');
  }

  // Soft delete by setting isActive to false
  await prisma.inventoryItem.update({
    where: { id },
    data: { isActive: false },
  });

  logger.info({ tenantId, itemId: id }, 'Inventory item deactivated');
  void safeInventoryAudit({
    tenantId, action: 'delete', entityType: 'inventory_item', entityId: id,
    description: `Item deactivated: ${existing.itemName}`,
    oldValues: { isActive: existing.isActive, ...stockSnapshot(existing.currentStock, existing.costPerUnit) },
    newValues: { isActive: false },
  });
}

/**
 * Items that have stock-in batches expiring within `months`. We look at
 * stock_in transactions with an expiryDate set, and sum the remaining
 * quantity per (item, batchNumber) by subtracting later stock_outs from
 * the same batch. Equipment items with no expiry are excluded.
 */
export async function getExpiringInventory(tenantId: string, query: GetExpiringQuery) {
  const months = query.months ?? 3;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const threshold = new Date(today);
  threshold.setMonth(threshold.getMonth() + months);

  // Look at stock_in transactions with a non-null expiryDate within the window
  const stockIns = await prisma.stockTransaction.findMany({
    where: {
      tenantId,
      transactionType: 'stock_in',
      expiryDate: { gte: today, lte: threshold },
    },
    include: {
      inventoryItem: {
        select: { id: true, itemName: true, itemCode: true, unitOfMeasurement: true, category: true, currentStock: true },
      },
      supplier: { select: { id: true, name: true } },
    },
    orderBy: { expiryDate: 'asc' },
  });

  // For each stock-in, find later stock_out transactions referencing the same item + batchNumber
  const rows = await Promise.all(
    stockIns.map(async (tx) => {
      const used = await prisma.stockTransaction.aggregate({
        where: {
          tenantId,
          inventoryItemId: tx.inventoryItemId,
          batchNumber: tx.batchNumber ?? undefined,
          transactionType: { in: ['stock_out', 'expired_removal'] },
          createdAt: { gte: tx.createdAt },
        },
        _sum: { quantity: true },
      });
      const remaining = tx.quantity - (used._sum.quantity ?? 0);
      return {
        transactionId: tx.id,
        inventoryItemId: tx.inventoryItemId,
        item: tx.inventoryItem,
        batchNumber: tx.batchNumber,
        receivedAt: tx.createdAt,
        expiryDate: tx.expiryDate,
        receivedQuantity: tx.quantity,
        remainingQuantity: Math.max(0, remaining),
        unitCost: tx.unitCost ? Number(tx.unitCost) : 0,
        supplier: tx.supplier,
      };
    }),
  );

  // Drop fully consumed batches
  const expiring = rows.filter((r) => r.remainingQuantity > 0);

  return {
    months,
    total: expiring.length,
    items: expiring,
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Unified stock overview across BOTH stock systems that the combined Inventory
 * page surfaces as one picture:
 *   • generic inventory items (inventory_items / stock_transactions), and
 *   • pharmacy drug stock (drug_formulary / drug_batches).
 *
 * Returns a per-system breakdown plus a `combined` roll-up. Definitions match
 * the two panels exactly — drug out-of-stock uses the same "no available batch"
 * relation filter the formulary list uses; item expiry reuses getExpiringInventory.
 */
export async function getStockOverview(tenantId: string) {
  const settings = await getInventorySettingsSafe(tenantId);
  const expiryAlertMonths = settings?.expiryAlertMonths ?? 3;

  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const configuredThreshold = new Date(now);
  configuredThreshold.setMonth(configuredThreshold.getMonth() + expiryAlertMonths);
  const in90 = new Date(now);
  in90.setDate(in90.getDate() + 90);

  // ---- Generic inventory items ----
  const items = await prisma.inventoryItem.findMany({
    where: { tenantId, isActive: true },
    select: {
      currentStock: true,
      minimumStockThreshold: true,
      costPerUnit: true,
      sellingPricePerUnit: true,
    },
  });
  let itemLowStock = 0;
  let itemOutOfStock = 0;
  for (const it of items) {
    if (it.currentStock <= 0) itemOutOfStock += 1;
    else if (it.currentStock <= it.minimumStockThreshold) itemLowStock += 1;
  }
  const itemSkus = items.length;
  const itemExpiring = (await getExpiringInventory(tenantId, { months: expiryAlertMonths } as GetExpiringQuery)).total;

  // ---- Pharmacy drug stock ----
  const availableBatchFilter = { isExpired: false, isRecalled: false, quantityInStock: { gt: 0 } };
  const [drugSkus, drugOutOfStock, recalledBatches] = await Promise.all([
    prisma.drugFormulary.count({ where: { tenantId, isActive: true } }),
    prisma.drugFormulary.count({
      where: { tenantId, isActive: true, drugBatches: { none: availableBatchFilter } },
    }),
    prisma.drugBatch.count({ where: { tenantId, isRecalled: true, quantityInStock: { gt: 0 } } }),
  ]);

  // In-stock (non-recalled) batches drive the value + expiry roll-ups and the
  // per-drug live-stock total used for drug low-stock.
  const batches = await prisma.drugBatch.findMany({
    where: { tenantId, isRecalled: false, quantityInStock: { gt: 0 } },
    select: { drugId: true, quantityInStock: true, purchasePrice: true, expiryDate: true, isExpired: true },
  });
  let drugExpiringConfigured = 0;
  let drugValueAtRisk = 0;
  const liveByDrug = new Map<string, number>();
  for (const b of batches) {
    // Gap 301: value at risk on the same purchase-cost basis as stock value.
    const cost = toNumber(b.purchasePrice);
    liveByDrug.set(b.drugId, (liveByDrug.get(b.drugId) ?? 0) + b.quantityInStock);
    const exp = new Date(b.expiryDate);
    if (exp <= configuredThreshold) drugExpiringConfigured += 1;
    if (b.isExpired || exp <= in90) drugValueAtRisk += cost * b.quantityInStock;
  }
  // Drug low-stock: in-stock drugs whose live total has fallen to/below minStock.
  const minStockDrugs = await prisma.drugFormulary.findMany({
    where: { tenantId, isActive: true, minStock: { not: null } },
    select: { id: true, minStock: true },
  });
  let drugLowStock = 0;
  for (const d of minStockDrugs) {
    const live = liveByDrug.get(d.id) ?? 0;
    if (live > 0 && d.minStock != null && live <= d.minStock) drugLowStock += 1;
  }

  // Additive-unification de-dupe: drugs that are mapped to a generic inventory
  // item (drug_formulary.inventory_item_id) represent the SAME product in both
  // systems, so the combined SKU count must not double-count them. Read via raw
  // SQL so it works regardless of Prisma client regeneration. Default 0 (unmapped).
  const linkedRows = await prisma.$queryRaw<Array<{ count: number }>>`
    SELECT COUNT(*)::int AS count
    FROM drug_formulary df
    JOIN inventory_items ii ON ii.id = df.inventory_item_id
    WHERE df.tenant_id = ${tenantId} AND df.is_active = true AND ii.is_active = true
  `;
  const linkedSkus = Number(linkedRows[0]?.count ?? 0);

  // Gap 301: stock value comes from the shared valuation service so the
  // dashboard, stock list and both Detailed Analysis reports agree.
  const valuation = await getStockValuation(tenantId);
  const itemStockValue = valuation.items.costValue;
  const drugStockValue = valuation.drugs.costValue;

  return {
    expiryAlertMonths,
    linkedSkus,
    valuation: { basis: valuation.basis, basisLabel: valuation.basisLabel, asOf: valuation.asOf },
    items: {
      skus: itemSkus,
      lowStock: itemLowStock,
      outOfStock: itemOutOfStock,
      expiring: itemExpiring,
      stockValue: round2(itemStockValue),
    },
    drugs: {
      skus: drugSkus,
      lowStock: drugLowStock,
      outOfStock: drugOutOfStock,
      expiring: drugExpiringConfigured,
      recalledBatches,
      stockValue: round2(drugStockValue),
      valueAtRisk: round2(drugValueAtRisk),
    },
    combined: {
      skus: itemSkus + drugSkus - linkedSkus,
      lowStock: itemLowStock + drugLowStock,
      outOfStock: itemOutOfStock + drugOutOfStock,
      expiring: itemExpiring + drugExpiringConfigured,
      stockValue: valuation.costValue,
      valueAtRisk: round2(drugValueAtRisk),
    },
  };
}

export interface GetUnifiedStockQuery {
  page?: number;
  limit?: number;
  search?: string;
  type?: 'all' | 'item' | 'drug';
  category?: string;
  stockStatus?: 'all' | 'low' | 'out' | 'expiring' | 'in' | 'recalled';
}

export interface UnifiedStockRow {
  kind: 'item' | 'drug';
  refId: string;
  name: string;
  code: string | null;
  category: string;
  unit: string | null;
  currentStock: number;
  reorderLevel: number | null;
  costPerUnit: number | null;
  sellingPrice: number | null;
  tracksBatches: boolean;
  batchCount: number;
  nearestExpiry: Date | string | null;
  isRecalled: boolean;
  // Drug composition (generic/salt name) and learned vendor/invoice names that
  // resolve to this drug — both shown in the list and included in search.
  composition: string | null;
  productCategory: string | null;
  mappingNames: string | null;
  // Drug schedule (Drugs & Cosmetics Rules 1945) and the NDPS overlay. Null for
  // non-medicine stock. Advisory labelling — nothing gates a sale on it yet.
  schedule: string | null;
  controlledClass: string | null;
  vaultControlled: boolean;
  scheduleReason: string | null;
  /**
   * Gap 345: the stock and reorder level in words ("4 strips + 5 tablets (45
   * tablets)"), from the same formatter the bill and the ledger use.
   */
  currentStockText: string;
  reorderLevelText: string | null;
  /** Gap 301: on-hand value from the shared valuation service (purchase cost,
   * live batches only) so the rows sum to the dashboard's stock value.
   */
  stockValue: number;
}

/**
 * One unified storage feed: generic inventory items AND pharmacy drugs (with
 * their batch stock aggregated up) presented as ONE list of "things in storage".
 *
 * This is the read side of the merge — a hospital pharmacy keeps everything in
 * one store, so a "stock item" can be a medicine or any other supply. Drugs keep
 * their full batch engine underneath (FEFO / expiry / dispensing / NDPS); here we
 * just roll each drug's live batches into a single row so it sits next to the
 * generic items. Items mapped to a formulary drug (drug_formulary.inventory_item_id)
 * are shown once, as the richer drug row, so nothing is double-counted.
 *
 * Built as a raw UNION so pagination/filtering happen in one SQL pass (and so it
 * stays independent of Prisma client regeneration for the FK column).
 */
export async function getUnifiedStock(tenantId: string, query: GetUnifiedStockQuery) {
  const { skip, take, page, limit } = getPaginationParams(query as any);

  const settings = await getInventorySettingsSafe(tenantId);
  const expiryAlertMonths = settings?.expiryAlertMonths ?? 3;
  const expiryThreshold = new Date();
  expiryThreshold.setHours(0, 0, 0, 0);
  expiryThreshold.setMonth(expiryThreshold.getMonth() + expiryAlertMonths);

  // Inner UNION of both stock systems, normalised to one row shape.
  const base = Prisma.sql`
    WITH unified_stock AS (
      SELECT
        'item'::text AS kind,
        ii.id AS ref_id,
        ii.item_name AS name,
        ii.item_code AS code,
        ii.category::text AS category,
        ii.unit_of_measurement AS unit,
        NULL::int AS pack_size,
        ii.unit_of_measurement AS uom,
        NULL::text AS dosage_form,
        ii.current_stock AS current_stock,
        ii.minimum_stock_threshold AS reorder_level,
        ii.cost_per_unit AS cost_per_unit,
        ii.selling_price_per_unit AS selling_price,
        false AS tracks_batches,
        0 AS batch_count,
        NULL::date AS nearest_expiry,
        false AS is_recalled,
        -- Generic items have no drug composition / vendor-name mappings.
        NULL::text AS composition,
        NULL::text AS product_category,
        NULL::text AS mapping_names,
        -- Only medicines carry a drug schedule.
        NULL::text AS schedule,
        NULL::text AS controlled_class,
        false AS vault_controlled,
        NULL::text AS schedule_reason,
        ii.created_at AS created_at
      FROM inventory_items ii
      WHERE ii.tenant_id = ${tenantId}
        AND ii.is_active = true
        AND NOT EXISTS (
          SELECT 1 FROM drug_formulary df2
          WHERE df2.inventory_item_id = ii.id
            AND df2.tenant_id = ${tenantId}
            AND df2.is_active = true
        )
      UNION ALL
      SELECT
        'drug'::text AS kind,
        df.id AS ref_id,
        df.drug_name AS name,
        df.hsn_code AS code,
        df.category::text AS category,
        df.loose_unit_label AS unit,
        df.pack_size AS pack_size,
        df.unit_of_measurement AS uom,
        df.dosage_form::text AS dosage_form,
        COALESCE(b.qty, 0)::int AS current_stock,
        df.min_stock AS reorder_level,
        b.avg_purchase AS cost_per_unit,
        COALESCE(df.price, b.max_selling) AS selling_price,
        true AS tracks_batches,
        COALESCE(b.batch_count, 0)::int AS batch_count,
        b.nearest_expiry AS nearest_expiry,
        -- Recall is batch-level: a drug reads as recalled while it still holds
        -- stock in at least one recalled batch.
        COALESCE(b.recalled_count, 0) > 0 AS is_recalled,
        -- Composition = the drug's generic/salt name; mapping_names = the
        -- learned vendor/invoice names that resolve to this drug. Both are shown
        -- and searchable so staff can find a medicine by its salt or the name a
        -- supplier prints on the invoice.
        df.generic_name AS composition,
        df.product_category AS product_category,
        mn.mapping_names AS mapping_names,
        -- Drug schedule resolved by the classifier. Two separate axes: the
        -- schedule is what the counter must collect, controlled_class is which
        -- statutory register the drug belongs in. Advisory labelling only.
        df.schedule AS schedule,
        df.controlled_class AS controlled_class,
        df.vault_controlled AS vault_controlled,
        df.schedule_reason AS schedule_reason,
        df.created_at AS created_at
      FROM drug_formulary df
      LEFT JOIN (
        SELECT
          drug_id,
          SUM(quantity_in_stock) AS qty,
          COUNT(*) FILTER (WHERE quantity_in_stock > 0 AND is_expired = false AND is_recalled = false) AS batch_count,
          COUNT(*) FILTER (WHERE quantity_in_stock > 0 AND is_recalled = true) AS recalled_count,
          MIN(expiry_date) FILTER (WHERE quantity_in_stock > 0 AND is_expired = false) AS nearest_expiry,
          MAX(selling_price) AS max_selling,
          AVG(purchase_price) AS avg_purchase
        FROM drug_batches
        WHERE tenant_id = ${tenantId}
        GROUP BY drug_id
      ) b ON b.drug_id = df.id
      LEFT JOIN (
        SELECT drug_formulary_id, string_agg(DISTINCT incoming_name_raw, ', ') AS mapping_names
        FROM drug_name_mappings
        WHERE tenant_id = ${tenantId} AND incoming_name_raw IS NOT NULL
        GROUP BY drug_formulary_id
      ) mn ON mn.drug_formulary_id = df.id
      WHERE df.tenant_id = ${tenantId}
        AND df.is_active = true
    )
  `;

  // Enable fuzzy only for real-word searches, and only if pg_trgm is ready — the
  // `%` operator throws without the extension, so degrade to LIKE-only on failure.
  const fuzzyReady =
    query.search && query.search.trim().length >= FUZZY_MIN_QUERY_LEN
      ? await ensureTrgmReady().then(() => true).catch(() => false)
      : false;

  const filters: Prisma.Sql[] = [];
  if (query.type === 'item' || query.type === 'drug') {
    filters.push(Prisma.sql`kind = ${query.type}`);
  }
  if (query.category) {
    filters.push(Prisma.sql`category = ${query.category}`);
  }
  if (query.search) {
    const s = query.search.trim().toLowerCase();
    const like = `%${s}%`;
    const parts: Prisma.Sql[] = [
      Prisma.sql`lower(name) LIKE ${like}`,
      Prisma.sql`lower(COALESCE(code, '')) LIKE ${like}`,
      // Also match on the drug's composition (salt) and any learned vendor names.
      Prisma.sql`lower(COALESCE(composition, '')) LIKE ${like}`,
      Prisma.sql`lower(COALESCE(product_category, '')) LIKE ${like}`,
      Prisma.sql`lower(COALESCE(mapping_names, '')) LIKE ${like}`,
    ];
    // Typo-tolerant fill: trigram-similar names/composition ("parcetamol" →
    // "Paracetamol"). The JS ranker below scores these below every substring match.
    if (fuzzyReady) {
      parts.push(Prisma.sql`lower(name) % ${s}`);
      parts.push(Prisma.sql`lower(COALESCE(composition, '')) % ${s}`);
    }
    filters.push(Prisma.sql`(${Prisma.join(parts, ' OR ')})`);
  }
  if (query.stockStatus === 'out') {
    filters.push(Prisma.sql`current_stock <= 0`);
  } else if (query.stockStatus === 'low') {
    filters.push(
      Prisma.sql`reorder_level IS NOT NULL AND current_stock > 0 AND current_stock <= reorder_level`,
    );
  } else if (query.stockStatus === 'in') {
    filters.push(Prisma.sql`current_stock > 0`);
  } else if (query.stockStatus === 'expiring') {
    filters.push(Prisma.sql`nearest_expiry IS NOT NULL AND nearest_expiry <= ${expiryThreshold}`);
  } else if (query.stockStatus === 'recalled') {
    filters.push(Prisma.sql`is_recalled = true`);
  }
  const whereSql = filters.length
    ? Prisma.sql`WHERE ${Prisma.join(filters, ' AND ')}`
    : Prisma.empty;

  type UnifiedRaw = {
    kind: string;
    ref_id: string;
    name: string;
    code: string | null;
    category: string;
    unit: string | null;
    pack_size: number | null;
    uom: string | null;
    dosage_form: string | null;
    current_stock: number;
    reorder_level: number | null;
    cost_per_unit: string | number | null;
    selling_price: string | number | null;
    tracks_batches: boolean;
    batch_count: number;
    nearest_expiry: Date | null;
    is_recalled: boolean;
    composition: string | null;
    product_category: string | null;
    mapping_names: string | null;
    schedule: string | null;
    controlled_class: string | null;
    vault_controlled: boolean | null;
    schedule_reason: string | null;
  };
  // 345: a generic item has only its unit of measurement; a drug has the lot.
  const unitsOfRow = (r: UnifiedRaw) =>
    qtyUnitsOf(
      r.kind === 'drug'
        ? { packSize: r.pack_size, unitOfMeasurement: r.uom, looseUnitLabel: r.unit, dosageForm: r.dosage_form, drugName: r.name }
        : { unitOfMeasurement: r.unit },
    );
  const mapRow = (r: UnifiedRaw): UnifiedStockRow => ({
    kind: r.kind as 'item' | 'drug',
    refId: r.ref_id,
    name: r.name,
    code: r.code,
    category: r.category,
    unit: r.unit,
    currentStock: Number(r.current_stock),
    reorderLevel: r.reorder_level == null ? null : Number(r.reorder_level),
    costPerUnit: r.cost_per_unit == null ? null : Number(r.cost_per_unit),
    sellingPrice: r.selling_price == null ? null : Number(r.selling_price),
    tracksBatches: r.tracks_batches,
    batchCount: Number(r.batch_count),
    nearestExpiry: r.nearest_expiry,
    isRecalled: r.is_recalled,
    composition: r.composition,
    productCategory: r.product_category,
    mappingNames: r.mapping_names,
    schedule: r.schedule,
    controlledClass: r.controlled_class,
    vaultControlled: Boolean(r.vault_controlled),
    scheduleReason: r.schedule_reason,
    currentStockText: formatQty(Number(r.current_stock), unitsOfRow(r)),
    reorderLevelText: r.reorder_level == null ? null : formatQty(Number(r.reorder_level), unitsOfRow(r)),
    stockValue: 0,
  });
  const withValues = async (rows: UnifiedStockRow[]) => {
    if (rows.length === 0) return rows;
    const v = await getStockValuation(tenantId);
    const byKey = new Map(v.lines.map((l) => [`${l.kind}:${l.refId}`, l.costValue]));
    return rows.map((r) => ({ ...r, stockValue: byKey.get(`${r.kind}:${r.refId}`) ?? 0 }));
  };

  // On a search we fetch ALL matching rows (the hospital's own stock — a bounded
  // set) and rank them in JS with the shared ranker, so the ordering matches the
  // drug pickers exactly: name-prefix → word-start (form/unit words like
  // "Capsule"/"Tablet" excluded) → substring, then alphabetical. On a plain
  // browse we keep the original SQL pagination untouched.
  if (query.search) {
    const allRows = await prisma.$queryRaw<UnifiedRaw[]>(Prisma.sql`
      ${base}
      SELECT * FROM unified_stock
      ${whereSql}
      ORDER BY name ASC
    `);
    const ranked = allRows
      .map(mapRow)
      .sort(makeMedicineRankComparator(query.search, (r) => ({ name: r.name })));
    const data = await withValues(ranked.slice(skip, skip + take));
    return { data, total: ranked.length, page, limit, expiryAlertMonths };
  }

  const rows = await prisma.$queryRaw<UnifiedRaw[]>(Prisma.sql`
    ${base}
    SELECT * FROM unified_stock
    ${whereSql}
    ORDER BY name ASC
    LIMIT ${take} OFFSET ${skip}
  `);

  const countRows = await prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`
    ${base}
    SELECT COUNT(*)::int AS count FROM unified_stock
    ${whereSql}
  `);
  const total = Number(countRows[0]?.count ?? 0);

  const data: UnifiedStockRow[] = await withValues(rows.map(mapRow));

  return { data, total, page, limit, expiryAlertMonths };
}

/**
 * Mark expired batches: any stock-in with expiryDate < today and remaining
 * quantity > 0 gets an `expired_removal` transaction that zeroes it out.
 * Idempotent — if the expired_removal already exists for the batch, skip.
 */
export async function flagExpiredInventory(tenantId: string, userId: string) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const expiredIns = await prisma.stockTransaction.findMany({
    where: {
      tenantId,
      transactionType: 'stock_in',
      expiryDate: { lt: today },
    },
  });

  let flagged = 0;
  for (const tx of expiredIns) {
    if (!tx.batchNumber) continue;
    const used = await prisma.stockTransaction.aggregate({
      where: {
        tenantId,
        inventoryItemId: tx.inventoryItemId,
        batchNumber: tx.batchNumber,
        transactionType: { in: ['stock_out', 'expired_removal'] },
        createdAt: { gte: tx.createdAt },
      },
      _sum: { quantity: true },
    });
    const remaining = tx.quantity - (used._sum.quantity ?? 0);
    if (remaining <= 0) continue;

    const [removal, updatedItem] = await prisma.$transaction([
      prisma.stockTransaction.create({
        data: {
          tenantId,
          inventoryItemId: tx.inventoryItemId,
          transactionType: 'expired_removal',
          quantity: remaining,
          batchNumber: tx.batchNumber,
          expiryDate: tx.expiryDate,
          referenceType: 'auto_expiry',
          referenceId: tx.id,
          notes: `Auto-flagged expired batch ${tx.batchNumber}`,
          performedBy: userId,
        },
      }),
      prisma.inventoryItem.update({
        where: { id: tx.inventoryItemId },
        data: { currentStock: { decrement: remaining } },
      }),
    ]);
    flagged += 1;
    // Gap 303: expiry write-offs are stock actions and must show in the audit trail.
    const unitCost = tx.unitCost ?? updatedItem.costPerUnit;
    void safeInventoryAudit({
      tenantId, userId, action: 'create', entityType: 'stock_transaction', entityId: removal.id,
      description: `Write-off (expired) of ${remaining} × ${updatedItem.itemName}, batch ${tx.batchNumber}`,
      oldValues: stockSnapshot(updatedItem.currentStock + remaining, unitCost),
      newValues: {
        transactionType: 'expired_removal', quantity: remaining, ...stockSnapshot(updatedItem.currentStock, unitCost),
        movementType: 'write_off', documentNumber: tx.batchNumber ? `Batch ${tx.batchNumber}` : null,
        source: { type: 'stock_transaction', id: removal.id },
      },
    });
  }

  logger.info({ tenantId, count: flagged }, 'Auto-flagged expired inventory batches');
  return { flagged };
}

export async function getLowStockItems(tenantId: string, query: any) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = {
    tenantId,
    isActive: true,
  };

  // Items where currentStock <= minimumStockThreshold. Prisma can't compare two
  // columns in a where clause, so use a raw query to find the matching IDs
  // (ordered by how low the stock is), then re-fetch through Prisma so the rows
  // come back camelCased and correctly typed — `SELECT *` returns snake_case
  // columns the frontend/InventoryItem shape doesn't understand.
  const [idRows, total] = await Promise.all([
    prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM inventory_items
       WHERE tenant_id = $1
         AND is_active = true
         AND current_stock <= minimum_stock_threshold
       ORDER BY current_stock ASC
       LIMIT $2 OFFSET $3`,
      tenantId,
      take,
      skip,
    ),
    prisma.$queryRawUnsafe<[{ count: bigint }]>(
      `SELECT COUNT(*)::int as count FROM inventory_items
       WHERE tenant_id = $1
         AND is_active = true
         AND current_stock <= minimum_stock_threshold`,
      tenantId,
    ),
  ]);

  const ids = idRows.map((r) => r.id);
  const items = ids.length
    ? await prisma.inventoryItem.findMany({
        where: { id: { in: ids } },
        orderBy: { currentStock: 'asc' },
      })
    : [];

  const totalCount = Number(total[0]?.count ?? 0);

  return { items, total: totalCount, page, limit };
}

// ============================================================
// Stock Transactions
// ============================================================

export async function createStockTransaction(
  tenantId: string,
  userId: string,
  data: CreateStockTransactionInput,
) {
  // Verify inventory item exists
  const item = await prisma.inventoryItem.findFirst({
    where: { id: data.inventoryItemId, tenantId },
  });

  if (!item) {
    throw AppError.notFound('Inventory item not found');
  }

  // Verify supplier if provided
  if (data.supplierId) {
    const supplier = await prisma.supplier.findFirst({
      where: { id: data.supplierId, tenantId },
    });
    if (!supplier) {
      throw AppError.notFound('Supplier not found');
    }
  }

  const settings = await getInventorySettingsSafe(tenantId);

  // Prevent use of expired stock: a stock-out naming a batch whose latest
  // stock-in carries an expiry date in the past is blocked when the tenant
  // has the guard enabled. Equipment / batchless items are unaffected.
  if (settings.preventExpiredUse && data.transactionType === 'stock_out' && data.batchNumber) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const batchIn = await prisma.stockTransaction.findFirst({
      where: {
        tenantId,
        inventoryItemId: data.inventoryItemId,
        batchNumber: data.batchNumber,
        transactionType: 'stock_in',
        expiryDate: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      select: { expiryDate: true },
    });
    if (batchIn?.expiryDate && batchIn.expiryDate < today) {
      throw AppError.badRequest(
        `Batch ${data.batchNumber} expired on ${batchIn.expiryDate.toISOString().slice(0, 10)} and cannot be dispensed. Flag and remove it via expiry tracking.`,
      );
    }
  }

  // Calculate new stock level
  let stockDelta: number;
  switch (data.transactionType) {
    case 'stock_in':
    case 'return_stock':
      stockDelta = data.quantity;
      break;
    case 'stock_out':
    case 'expired_removal':
      stockDelta = -data.quantity;
      break;
    case 'adjustment':
      // For adjustments, the quantity represents the absolute new stock level
      stockDelta = data.quantity - item.currentStock;
      break;
    default:
      stockDelta = 0;
  }

  const newStock = item.currentStock + stockDelta;
  if (newStock < 0) {
    throw AppError.badRequest(
      `Insufficient stock. Current stock: ${item.currentStock}, attempted change: ${stockDelta}`,
    );
  }

  const totalCost = data.unitCost ? data.unitCost * data.quantity : undefined;

  const result = await prisma.$transaction(async (tx) => {
    const transaction = await tx.stockTransaction.create({
      data: {
        tenantId,
        inventoryItemId: data.inventoryItemId,
        transactionType: data.transactionType as any,
        quantity: data.quantity,
        batchNumber: data.batchNumber,
        expiryDate: data.expiryDate ? new Date(data.expiryDate) : undefined,
        supplierId: data.supplierId,
        referenceType: data.referenceType,
        referenceId: data.referenceId,
        unitCost: data.unitCost,
        totalCost,
        departmentId: data.departmentId,
        notes: data.notes,
        performedBy: userId,
      },
      include: {
        inventoryItem: {
          select: { id: true, itemName: true, itemCode: true },
        },
      },
    });

    await tx.inventoryItem.update({
      where: { id: data.inventoryItemId },
      data: { currentStock: newStock },
    });

    return transaction;
  });

  logger.info(
    { tenantId, transactionId: result.id, itemId: data.inventoryItemId, type: data.transactionType, quantity: data.quantity },
    'Stock transaction created',
  );

  void safeInventoryAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: 'stock_transaction',
    entityId: result.id,
    description: `${data.transactionType.replace('_', ' ')} of ${data.quantity} × ${item.itemName}${data.batchNumber ? ` (batch ${data.batchNumber})` : ''}`,
    // Gap 303: before/after quantity and value at the item's purchase cost.
    oldValues: stockSnapshot(item.currentStock, data.unitCost ?? item.costPerUnit),
    newValues: {
      transactionType: data.transactionType,
      quantity: data.quantity,
      inventoryItemId: data.inventoryItemId,
      departmentId: data.departmentId ?? null,
      ...stockSnapshot(newStock, data.unitCost ?? item.costPerUnit),
      movementType: data.transactionType,
      documentNumber: data.batchNumber ? `Batch ${data.batchNumber}` : null,
      source: { type: data.referenceType ?? 'stock_transaction', id: data.referenceId ?? result.id },
    },
  });

  // Reorder alert: fire once when a stock-reducing movement drops the item to
  // or below its threshold (i.e. it just crossed). Skip if it was already low.
  if (
    settings.lowStockAlertEnabled &&
    settings.reorderNotifyEnabled &&
    stockDelta < 0 &&
    newStock <= item.minimumStockThreshold &&
    item.currentStock > item.minimumStockThreshold
  ) {
    void notifyInventoryRecipients({
      tenantId,
      recipientRoles: settings.alertRecipientRoles,
      title: 'Low stock — reorder needed',
      message: `${item.itemName}${item.itemCode ? ` (${item.itemCode})` : ''} dropped to ${newStock} ${item.unitOfMeasurement ?? 'units'} (threshold ${item.minimumStockThreshold}). Raise a purchase order.`,
      referenceType: 'inventory_low_stock',
      referenceId: item.id,
    });
  }

  return result;
}

export async function getStockTransactions(tenantId: string, query: GetStockTransactionsQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.inventoryItemId) where.inventoryItemId = query.inventoryItemId;
  if (query.transactionType) where.transactionType = query.transactionType;

  // ADMIN-349: a bare date is a whole India-time day, inclusive — the same
  // days Detailed Analysis and the ledger use. As UTC midnight, from = to gave
  // an empty list and every range lost its last day.
  const fromDate = istDayBound(query.fromDate, false) ?? undefined;
  const toDate = istDayBound(query.toDate, true) ?? undefined;
  if (fromDate) {
    where.createdAt = { ...where.createdAt, gte: fromDate };
  }
  if (toDate) {
    where.createdAt = { ...where.createdAt, lte: toDate };
  }

  if (query.search) {
    where.OR = [
      { batchNumber: { contains: query.search, mode: 'insensitive' } },
      { notes: { contains: query.search, mode: 'insensitive' } },
      { inventoryItem: { itemName: { contains: query.search, mode: 'insensitive' } } },
    ];
  }

  // 349: pharmacy outflow (sales, issues, transfers) lives in the drug
  // stock-movement log, not here. Fold it into the unfiltered / stock_out
  // history: take the newest skip+take of both, merge, then page.
  const withPharmacy =
    !query.inventoryItemId && (!query.transactionType || query.transactionType === 'stock_out');
  const [transactions, total, pharmacy] = await Promise.all([
    prisma.stockTransaction.findMany({
      where,
      skip: withPharmacy ? 0 : skip,
      take: withPharmacy ? skip + take : take,
      include: {
        inventoryItem: {
          select: { id: true, itemName: true, itemCode: true, unitOfMeasurement: true },
        },
        supplier: {
          select: { id: true, name: true },
        },
        performer: {
          select: { id: true, firstName: true, lastName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.stockTransaction.count({ where }),
    withPharmacy
      ? drugOutflowAsStockTransactions(tenantId, {
          take: skip + take,
          fromDate,
          toDate,
          search: query.search,
        })
      : Promise.resolve({ rows: [], total: 0 }),
  ]);

  // ADMIN-349: an item moved by a stock transfer names its transfer number,
  // as the pharmacy rows name their bill / transfer.
  const withDocNumbers = async (rows: any[]) => {
    const ids = [
      ...new Set(rows.filter((t) => t.referenceType === 'stock_transfer' && t.referenceId && !t.documentNumber).map((t) => t.referenceId as string)),
    ];
    if (!ids.length) return rows;
    const found = await prisma.stockTransfer.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, transferNumber: true } });
    const no = new Map((found ?? []).map((t) => [t.id, t.transferNumber]));
    return rows.map((t) => (t.documentNumber || !no.has(t.referenceId) ? t : { ...t, documentNumber: no.get(t.referenceId) }));
  };

  if (!withPharmacy) return { transactions: await withDocNumbers(transactions), total, page, limit };
  const merged = [...transactions, ...pharmacy.rows]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(skip, skip + take);
  return { transactions: await withDocNumbers(merged), total: total + pharmacy.total, page, limit };
}

export async function getStockTransactionById(tenantId: string, id: string) {
  const transaction = await prisma.stockTransaction.findFirst({
    where: { id, tenantId },
    include: {
      inventoryItem: {
        select: { id: true, itemName: true, itemCode: true, unitOfMeasurement: true, currentStock: true },
      },
      supplier: {
        select: { id: true, name: true },
      },
      performer: {
        select: { id: true, firstName: true, lastName: true },
      },
      department: {
        select: { id: true, name: true },
      },
    },
  });

  if (!transaction) {
    throw AppError.notFound('Stock transaction not found');
  }

  return transaction;
}

// ============================================================
// Purchase Orders
// ============================================================

// Verify every PO line points at an existing inventory item or formulary drug.
async function assertPoLinesExist(
  tenantId: string,
  items: Array<{ inventoryItemId?: string; drugId?: string }>,
) {
  const itemIds = [...new Set(items.map((i) => i.inventoryItemId).filter((x): x is string => !!x))];
  const drugIds = [...new Set(items.map((i) => i.drugId).filter((x): x is string => !!x))];
  if (itemIds.length) {
    const found = await prisma.inventoryItem.findMany({
      where: { id: { in: itemIds }, tenantId },
      select: { id: true },
    });
    if (found.length !== itemIds.length) throw AppError.badRequest('One or more inventory items not found');
  }
  if (drugIds.length) {
    const found = await prisma.drugFormulary.findMany({
      where: { id: { in: drugIds }, tenantId },
      select: { id: true },
    });
    if (found.length !== drugIds.length) throw AppError.badRequest('One or more drugs not found in the formulary');
  }
}

export async function createPurchaseOrder(tenantId: string, data: CreatePurchaseOrderInput) {
  // Verify supplier exists
  const supplier = await prisma.supplier.findFirst({
    where: { id: data.supplierId, tenantId, isActive: true },
  });

  if (!supplier) {
    throw AppError.notFound('Supplier not found or inactive');
  }

  // A line references EITHER an inventory item OR a pharmacy drug — verify both.
  await assertPoLinesExist(tenantId, data.items);

  const orderNumber = await generateOrderNumber(tenantId);

  // Calculate total amount
  let totalAmount = 0;
  const orderItems = data.items.map((item) => {
    const unitPrice = item.unitPrice ?? 0;
    const totalPrice = unitPrice * item.quantityOrdered;
    totalAmount += totalPrice;
    return {
      inventoryItemId: item.inventoryItemId ?? null,
      drugId: item.drugId ?? null,
      quantityOrdered: item.quantityOrdered,
      unitPrice: unitPrice || undefined,
      totalPrice: totalPrice || undefined,
    };
  });

  const purchaseOrder = await prisma.purchaseOrder.create({
    data: {
      tenantId,
      supplierId: data.supplierId,
      orderNumber,
      orderDate: new Date(),
      expectedDeliveryDate: data.expectedDeliveryDate ? new Date(data.expectedDeliveryDate) : undefined,
      // No draft/approval step — a PO is created ready to receive (shown as
      // "Created" in the UI). Stored as 'approved' since that is the receivable
      // pre-delivery state the receive flow accepts.
      status: 'approved',
      totalAmount: totalAmount || undefined,
      notes: data.notes,
      items: {
        create: orderItems,
      },
    },
    include: {
      supplier: {
        select: { id: true, name: true },
      },
      items: {
        include: {
          inventoryItem: {
            select: { id: true, itemName: true, itemCode: true },
          },
        },
      },
    },
  });

  logger.info({ tenantId, purchaseOrderId: purchaseOrder.id, orderNumber }, 'Purchase order created');
  // Gap 303: PO creation was never audited (only approve/receive/cancel were).
  void safeInventoryAudit({
    tenantId, action: 'create', entityType: 'purchase_order', entityId: purchaseOrder.id,
    description: `PO ${orderNumber} created for ${purchaseOrder.supplier?.name ?? 'supplier'} (${purchaseOrder.items.length} line(s))`,
    newValues: {
      orderNumber, status: purchaseOrder.status, totalAmount: Number(purchaseOrder.totalAmount ?? 0),
      items: purchaseOrder.items.map((i) => ({
        item: i.inventoryItem?.itemName ?? i.inventoryItem?.itemCode ?? i.drugId ?? null,
        quantity: i.quantityOrdered,
      })),
    },
  });
  return purchaseOrder;
}

export async function getPurchaseOrders(tenantId: string, query: GetPurchaseOrdersQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.status) where.status = query.status;
  if (query.supplierId) where.supplierId = query.supplierId;

  if (query.fromDate) {
    where.createdAt = { ...where.createdAt, gte: new Date(query.fromDate) };
  }
  if (query.toDate) {
    where.createdAt = { ...where.createdAt, lte: new Date(query.toDate) };
  }

  if (query.search) {
    where.OR = [
      { orderNumber: { contains: query.search, mode: 'insensitive' } },
      { supplier: { name: { contains: query.search, mode: 'insensitive' } } },
    ];
  }

  const [orders, total] = await Promise.all([
    prisma.purchaseOrder.findMany({
      where,
      skip,
      take,
      include: {
        supplier: {
          select: { id: true, name: true },
        },
        _count: {
          select: { items: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.purchaseOrder.count({ where }),
  ]);

  return { orders, total, page, limit };
}

export async function getPurchaseOrderById(tenantId: string, id: string) {
  const order = await prisma.purchaseOrder.findFirst({
    where: { id, tenantId },
    include: {
      supplier: {
        // Full vendor context for the PO detail card (contact + tax + credit term).
        select: {
          id: true, name: true, phone: true, email: true, address: true,
          gstNumber: true, licenseNumber: true, supplyType: true, paymentTermDays: true,
          creditLimit: true, paymentMode: true,
        },
      },
      approver: {
        select: { id: true, firstName: true, lastName: true },
      },
      items: {
        include: {
          inventoryItem: {
            select: { id: true, itemName: true, itemCode: true, unitOfMeasurement: true, currentStock: true },
          },
          drug: {
            select: {
              id: true, drugName: true, genericName: true, manufacturer: true,
              strength: true, dosageForm: true, unitOfMeasurement: true, packSize: true,
            },
          },
        },
      },
    },
  });

  if (!order) {
    throw AppError.notFound('Purchase order not found');
  }

  return order;
}

export async function updatePurchaseOrder(
  tenantId: string,
  id: string,
  data: UpdatePurchaseOrderInput,
) {
  const existing = await prisma.purchaseOrder.findFirst({
    where: { id, tenantId },
  });

  if (!existing) {
    throw AppError.notFound('Purchase order not found');
  }

  if (existing.status !== 'draft') {
    throw AppError.badRequest('Only draft purchase orders can be updated');
  }

  const result = await prisma.$transaction(async (tx) => {
    // Update items if provided
    if (data.items) {
      // A line references an inventory item OR a drug — verify both.
      await assertPoLinesExist(tenantId, data.items);

      // Delete existing items and recreate
      await tx.purchaseOrderItem.deleteMany({
        where: { purchaseOrderId: id },
      });

      let totalAmount = 0;
      for (const item of data.items) {
        const unitPrice = item.unitPrice ?? 0;
        const totalPrice = unitPrice * item.quantityOrdered;
        totalAmount += totalPrice;

        await tx.purchaseOrderItem.create({
          data: {
            purchaseOrderId: id,
            inventoryItemId: item.inventoryItemId ?? null,
            drugId: item.drugId ?? null,
            quantityOrdered: item.quantityOrdered,
            unitPrice: unitPrice || undefined,
            totalPrice: totalPrice || undefined,
          },
        });
      }

      await tx.purchaseOrder.update({
        where: { id },
        data: { totalAmount: totalAmount || undefined },
      });
    }

    const updateData: any = {};
    if (data.expectedDeliveryDate !== undefined) {
      updateData.expectedDeliveryDate = data.expectedDeliveryDate
        ? new Date(data.expectedDeliveryDate)
        : null;
    }
    if (data.notes !== undefined) updateData.notes = data.notes;

    const order = await tx.purchaseOrder.update({
      where: { id },
      data: updateData,
      include: {
        supplier: {
          select: { id: true, name: true },
        },
        items: {
          include: {
            inventoryItem: {
              select: { id: true, itemName: true, itemCode: true },
            },
          },
        },
      },
    });

    return order;
  });

  logger.info({ tenantId, purchaseOrderId: id }, 'Purchase order updated');
  void safeInventoryAudit({
    tenantId, action: 'update', entityType: 'purchase_order', entityId: id,
    description: `PO ${result.orderNumber} updated`,
    newValues: { status: result.status, totalAmount: Number(result.totalAmount ?? 0), lines: result.items.length },
  });
  return result;
}

export async function approvePurchaseOrder(tenantId: string, id: string, approvedBy: string) {
  const order = await prisma.purchaseOrder.findFirst({
    where: { id, tenantId },
  });

  if (!order) {
    throw AppError.notFound('Purchase order not found');
  }

  if (order.status !== 'draft' && order.status !== 'submitted') {
    throw AppError.badRequest('Only draft or submitted purchase orders can be approved');
  }

  const updated = await prisma.purchaseOrder.update({
    where: { id },
    data: {
      status: 'approved',
      approvedBy,
    },
    include: {
      supplier: {
        select: { id: true, name: true },
      },
      items: {
        include: {
          inventoryItem: {
            select: { id: true, itemName: true, itemCode: true },
          },
        },
      },
    },
  });

  logger.info({ tenantId, purchaseOrderId: id, approvedBy }, 'Purchase order approved');

  void safeInventoryAudit({
    tenantId,
    userId: approvedBy,
    action: 'update',
    entityType: 'purchase_order',
    entityId: id,
    description: `Purchase order ${order.orderNumber} approved`,
    oldValues: { status: order.status },
    newValues: { status: 'approved' },
  });

  return updated;
}

export async function receivePurchaseOrder(
  tenantId: string,
  id: string,
  userId: string,
  data: ReceivePurchaseOrderInput,
) {
  const order = await prisma.purchaseOrder.findFirst({
    where: { id, tenantId },
    include: { items: true },
  });

  if (!order) {
    throw AppError.notFound('Purchase order not found');
  }

  if (order.status !== 'approved' && order.status !== 'partially_delivered') {
    throw AppError.badRequest('Only approved or partially delivered purchase orders can be received');
  }

  // Validate that all provided item IDs belong to this order
  const orderItemIds = new Set(order.items.map((item) => item.id));
  for (const receivedItem of data.items) {
    if (!orderItemIds.has(receivedItem.purchaseOrderItemId)) {
      throw AppError.badRequest(
        `Purchase order item ${receivedItem.purchaseOrderItemId} does not belong to this order`,
      );
    }
  }

  // G-9/G-10: a goods receipt names the SUPPLIER's invoice (the PO number used
  // to be stored as the invoice), required for a GST-registered supplier, and
  // splits the input tax by the supplier's GSTIN state against the hospital's.
  const receiptSupplier = await prisma.supplier.findFirst({
    where: { id: order.supplierId, tenantId },
    select: { name: true, gstNumber: true, stateCode: true },
  });
  if (data.items.some((i) => i.quantityReceived > 0)) {
    assertSupplierInvoice(receiptSupplier, data.invoiceNumber, data.invoiceDate);
  }
  const receiptHomeState = await homeStateCode(tenantId);
  const receiptInvoice = {
    invoiceNumber: data.invoiceNumber?.trim() || null,
    invoiceDate: data.invoiceDate ? new Date(data.invoiceDate) : null,
  };
  const receiptTaxFor = (unitCost: number, qty: number, gstPercent: number | null | undefined) =>
    gstPercent != null && unitCost
      ? purchaseLineTax({
          taxableValue: unitCost * qty,
          ratePercent: gstPercent,
          supplierState: supplierStateOf(receiptSupplier),
          homeState: receiptHomeState,
        })
      : null;

  // Gap 303: per-line stock audits, written after the transaction commits.
  const stockAudits: Array<{ txnId: string; itemName: string; qty: number; after: number; unitCost: number }> = [];

  const result = await prisma.$transaction(async (tx) => {
    let allFullyReceived = true;

    for (const receivedItem of data.items) {
      const poItem = order.items.find((i) => i.id === receivedItem.purchaseOrderItemId)!;
      const newReceivedQty = poItem.quantityReceived + receivedItem.quantityReceived;

      if (newReceivedQty > poItem.quantityOrdered) {
        throw AppError.badRequest(
          `Received quantity (${newReceivedQty}) exceeds ordered quantity (${poItem.quantityOrdered}) for item ${poItem.id}`,
        );
      }

      // Update the PO item received quantity + capture the price entered at
      // arrival (PO creation no longer takes a price).
      await tx.purchaseOrderItem.update({
        where: { id: poItem.id },
        data: {
          quantityReceived: newReceivedQty,
          ...(receivedItem.unitPrice != null
            ? { unitPrice: receivedItem.unitPrice, totalPrice: receivedItem.unitPrice * poItem.quantityOrdered }
            : {}),
        },
      });

      // Post the received stock. A DRUG line lands as a real DrugBatch in pharmacy
      // stock (so purchasing and pharmacy stay connected); an inventory-item line
      // increments InventoryItem stock via a stock_in transaction.
      if (receivedItem.quantityReceived > 0) {
        const unitCost = receivedItem.unitPrice ?? toNumber(poItem.unitPrice);

        if (poItem.drugId) {
          if (!receivedItem.batchNumber || !receivedItem.expiryDate) {
            throw AppError.badRequest('Batch number and expiry date are required to receive a drug line');
          }
          const batchId = randomUUID();
          const batch = await tx.drugBatch.create({
            data: {
              id: batchId,
              tenantId,
              drugId: poItem.drugId,
              batchNumber: receivedItem.batchNumber,
              expiryDate: new Date(receivedItem.expiryDate),
              manufacturingDate: receivedItem.manufacturingDate
                ? new Date(receivedItem.manufacturingDate)
                : undefined,
              supplierId: order.supplierId,
              purchasePrice: unitCost || undefined,
              mrp: receivedItem.mrp,
              sellingPrice: receivedItem.sellingPrice,
              quantityReceived: receivedItem.quantityReceived,
              quantityInStock: receivedItem.quantityReceived,
              // G-9: the supplier's invoice, not our PO number.
              ...receiptInvoice,
              gstPercent: receivedItem.gstPercent,
              ...(() => {
                const t = receiptTaxFor(unitCost, receivedItem.quantityReceived, receivedItem.gstPercent);
                return t ? { inputCgst: t.cgst, inputSgst: t.sgst, inputIgst: t.igst } : {};
              })(),
              barcode: makeInternalBarcode(batchId),
            },
          });
          // 349: the PO receipt as a pharmacy stock movement.
          await recordDrugStockMovement(tx, {
            tenantId, drugId: poItem.drugId, drugBatchId: batch.id, movementType: 'receipt',
            quantity: receivedItem.quantityReceived, referenceType: 'purchase_order', referenceId: order.id,
            unitCost: unitCost || null, performedBy: userId, notes: `PO ${order.orderNumber}`,
          });
          // Gap 303: a new batch from 0 — before/after quantity and value, and the PO.
          const poReceiptSnap = drugStockAuditValues(
            [{
              drugBatchId: batch.id, batchNumber: receivedItem.batchNumber,
              before: 0, after: receivedItem.quantityReceived, unitCost: unitCost || null,
            }],
            { movementType: 'receipt', documentNumber: order.orderNumber, referenceType: 'purchase_order', referenceId: order.id },
          );
          void safePharmacyAudit({
            tenantId,
            userId,
            action: 'create',
            entityType: 'drug_batch',
            entityId: batch.id,
            description: `Stock in (PO ${order.orderNumber}): ${receivedItem.quantityReceived} unit(s), batch ${receivedItem.batchNumber}`,
            oldValues: poReceiptSnap.oldValues,
            newValues: {
              ...poReceiptSnap.newValues,
              batchNumber: receivedItem.batchNumber,
              quantityReceived: receivedItem.quantityReceived,
              supplierId: order.supplierId,
              purchaseOrderId: order.id,
            },
          });
        } else if (poItem.inventoryItemId) {
          const stockIn = await tx.stockTransaction.create({
            data: {
              tenantId,
              inventoryItemId: poItem.inventoryItemId,
              transactionType: 'stock_in',
              quantity: receivedItem.quantityReceived,
              supplierId: order.supplierId,
              referenceType: 'purchase_order',
              referenceId: order.id,
              unitCost: unitCost || undefined,
              totalCost: unitCost ? unitCost * receivedItem.quantityReceived : undefined,
              performedBy: userId,
              notes: `Received from PO ${order.orderNumber}`,
              // G-9/G-10: supplier invoice and the input tax split on this receipt.
              ...receiptInvoice,
              gstPercent: receivedItem.gstPercent,
              ...(() => {
                const t = receiptTaxFor(unitCost, receivedItem.quantityReceived, receivedItem.gstPercent);
                return t ? { inputCgst: t.cgst, inputSgst: t.sgst, inputIgst: t.igst } : {};
              })(),
            },
          });
          const updatedItem = await tx.inventoryItem.update({
            where: { id: poItem.inventoryItemId },
            data: { currentStock: { increment: receivedItem.quantityReceived } },
          });
          stockAudits.push({
            txnId: stockIn?.id ?? poItem.id,
            itemName: updatedItem?.itemName ?? updatedItem?.itemCode ?? poItem.inventoryItemId,
            qty: receivedItem.quantityReceived,
            after: updatedItem?.currentStock ?? receivedItem.quantityReceived,
            unitCost: unitCost || toNumber(updatedItem?.costPerUnit),
          });
        }
      }

      if (newReceivedQty < poItem.quantityOrdered) {
        allFullyReceived = false;
      }
    }

    // Check if any non-updated items are also not fully received
    for (const poItem of order.items) {
      const wasUpdated = data.items.some((ri) => ri.purchaseOrderItemId === poItem.id);
      if (!wasUpdated && poItem.quantityReceived < poItem.quantityOrdered) {
        allFullyReceived = false;
      }
    }

    const newStatus = allFullyReceived ? 'delivered' : 'partially_delivered';

    // Recompute the PO value from the per-line prices captured at arrival.
    const freshItems = await tx.purchaseOrderItem.findMany({
      where: { purchaseOrderId: id },
      select: { totalPrice: true },
    });
    const totalAmount = freshItems.reduce((s, it) => s + toNumber(it.totalPrice), 0);

    const updated = await tx.purchaseOrder.update({
      where: { id },
      data: { status: newStatus as any, totalAmount: totalAmount || undefined },
      include: {
        supplier: { select: { id: true, name: true } },
        items: {
          include: {
            inventoryItem: {
              select: { id: true, itemName: true, itemCode: true, currentStock: true },
            },
            drug: {
              select: { id: true, drugName: true, genericName: true, manufacturer: true, strength: true, dosageForm: true },
            },
          },
        },
      },
    });

    return updated;
  });

  logger.info({ tenantId, purchaseOrderId: id, userId }, 'Purchase order items received');

  void safeInventoryAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'purchase_order',
    entityId: id,
    description: `Purchase order ${order.orderNumber} items received`,
    newValues: { status: result.status, items: data.items },
  });
  for (const a of stockAudits) {
    void safeInventoryAudit({
      tenantId, userId, action: 'create', entityType: 'stock_transaction', entityId: a.txnId,
      description: `Stock in (PO ${order.orderNumber}): ${a.qty} × ${a.itemName}`,
      oldValues: stockSnapshot(a.after - a.qty, a.unitCost),
      newValues: {
        transactionType: 'stock_in', quantity: a.qty, ...stockSnapshot(a.after, a.unitCost),
        movementType: 'receipt', documentNumber: order.orderNumber, source: { type: 'purchase_order', id: order.id },
      },
    });
  }

  return result;
}

/**
 * Reconcile a PO against stock that was ALREADY posted through the bulk-inward
 * flow (OCR / datasheet / manual). Unlike receivePurchaseOrder, this does NOT
 * post any stock — the inward already did — it only advances each PO line's
 * quantityReceived (capped at the ordered qty), captures the arrival price, and
 * recomputes the PO status (delivered / partially_delivered). This is the
 * closing step of: add invoice → match to PO → verify received vs remaining →
 * update PO.
 */
export async function reconcilePurchaseOrderReceipt(
  tenantId: string,
  id: string,
  userId: string,
  data: {
    items: { purchaseOrderItemId: string; quantityReceived: number; unitPrice?: number }[];
    // Close the PO as delivered at whatever was received (partial deliveries are
    // treated as final — the balance is not expected to arrive).
    markDelivered?: boolean;
  },
) {
  const order = await prisma.purchaseOrder.findFirst({ where: { id, tenantId }, include: { items: true } });
  if (!order) throw AppError.notFound('Purchase order not found');
  if (order.status !== 'submitted' && order.status !== 'approved' && order.status !== 'partially_delivered') {
    throw AppError.badRequest(`Purchase order cannot be reconciled — current status is ${order.status}`);
  }

  const orderItemIds = new Set(order.items.map((i) => i.id));
  for (const ri of data.items) {
    if (!orderItemIds.has(ri.purchaseOrderItemId)) {
      throw AppError.badRequest(`Purchase order item ${ri.purchaseOrderItemId} does not belong to this order`);
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    for (const ri of data.items) {
      if (ri.quantityReceived <= 0) continue;
      const poItem = order.items.find((i) => i.id === ri.purchaseOrderItemId)!;
      // Cap at ordered so an over-delivery never overshoots the PO ledger.
      const newReceived = Math.min(poItem.quantityOrdered, poItem.quantityReceived + ri.quantityReceived);
      await tx.purchaseOrderItem.update({
        where: { id: poItem.id },
        data: {
          quantityReceived: newReceived,
          ...(ri.unitPrice != null
            ? { unitPrice: ri.unitPrice, totalPrice: ri.unitPrice * poItem.quantityOrdered }
            : {}),
        },
      });
    }

    const fresh = await tx.purchaseOrderItem.findMany({
      where: { purchaseOrderId: id },
      select: { quantityOrdered: true, quantityReceived: true, totalPrice: true },
    });
    const allFull = fresh.every((it) => it.quantityReceived >= it.quantityOrdered);
    const anyReceived = fresh.some((it) => it.quantityReceived > 0);
    // markDelivered force-closes the PO at whatever arrived; otherwise the status
    // reflects the ledger (delivered only when every line is fully received).
    const newStatus = data.markDelivered
      ? 'delivered'
      : allFull ? 'delivered' : anyReceived ? 'partially_delivered' : order.status;
    const totalAmount = fresh.reduce((s, it) => s + toNumber(it.totalPrice), 0);

    return tx.purchaseOrder.update({
      where: { id },
      data: { status: newStatus as any, totalAmount: totalAmount || undefined },
      include: {
        supplier: { select: { id: true, name: true } },
        items: {
          include: {
            inventoryItem: { select: { id: true, itemName: true } },
            drug: { select: { id: true, drugName: true, strength: true } },
          },
        },
      },
    });
  });

  void safeInventoryAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'purchase_order',
    entityId: id,
    description: `PO ${order.orderNumber} reconciled from stock inward → ${updated.status} (${data.items.length} line[s])`,
    newValues: { status: updated.status, items: data.items },
  });
  logger.info({ tenantId, purchaseOrderId: id, userId, status: updated.status }, 'Purchase order reconciled from inward');
  return updated;
}

export async function cancelPurchaseOrder(
  tenantId: string,
  id: string,
  userId: string,
  data: CancelPurchaseOrderInput,
) {
  const order = await prisma.purchaseOrder.findFirst({
    where: { id, tenantId },
  });

  if (!order) {
    throw AppError.notFound('Purchase order not found');
  }

  // Once goods start flowing in, cancellation is no longer safe — stock has
  // already been received against the order.
  if (!['draft', 'submitted', 'approved'].includes(order.status)) {
    throw AppError.badRequest(`A ${order.status.replace('_', ' ')} purchase order cannot be cancelled`);
  }

  const reasonNote = data?.reason ? `Cancelled: ${data.reason}` : 'Cancelled';
  const updated = await prisma.purchaseOrder.update({
    where: { id },
    data: {
      status: 'cancelled',
      notes: order.notes ? `${order.notes}\n${reasonNote}` : reasonNote,
    },
    include: {
      supplier: { select: { id: true, name: true } },
      items: {
        include: {
          inventoryItem: { select: { id: true, itemName: true, itemCode: true } },
        },
      },
    },
  });

  logger.info({ tenantId, purchaseOrderId: id, userId }, 'Purchase order cancelled');

  void safeInventoryAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: 'purchase_order',
    entityId: id,
    description: `Purchase order ${order.orderNumber} cancelled${data?.reason ? ` — ${data.reason}` : ''}`,
    oldValues: { status: order.status },
    newValues: { status: 'cancelled' },
  });

  return updated;
}

// ============================================================
// Supply Requests
// ============================================================

export async function createSupplyRequest(
  tenantId: string,
  userId: string,
  data: CreateSupplyRequestInput,
) {
  // Verify inventory item exists
  const item = await prisma.inventoryItem.findFirst({
    where: { id: data.inventoryItemId, tenantId, isActive: true },
  });

  if (!item) {
    throw AppError.notFound('Inventory item not found or inactive');
  }

  // Verify department exists
  const department = await prisma.department.findFirst({
    where: { id: data.departmentId, tenantId },
  });

  if (!department) {
    throw AppError.notFound('Department not found');
  }

  const request = await prisma.supplyRequest.create({
    data: {
      tenantId,
      requestedBy: userId,
      departmentId: data.departmentId,
      wardId: data.wardId,
      inventoryItemId: data.inventoryItemId,
      quantityRequested: data.quantityRequested,
      urgency: (data.urgency as any) ?? 'routine',
      notes: data.notes,
      status: 'pending',
    },
    include: {
      inventoryItem: {
        select: { id: true, itemName: true, itemCode: true, currentStock: true },
      },
      department: {
        select: { id: true, name: true },
      },
      requester: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
  });

  logger.info(
    { tenantId, supplyRequestId: request.id, itemId: data.inventoryItemId },
    'Supply request created',
  );
  return request;
}

export async function getSupplyRequests(tenantId: string, query: GetSupplyRequestsQuery) {
  const { skip, take, page, limit } = getPaginationParams(query);

  const where: any = { tenantId };

  if (query.status) where.status = query.status;
  if (query.departmentId) where.departmentId = query.departmentId;
  if ((query as any).wardId) where.wardId = (query as any).wardId;
  if (query.urgency) where.urgency = query.urgency;

  if (query.search) {
    where.OR = [
      { inventoryItem: { itemName: { contains: query.search, mode: 'insensitive' } } },
      { department: { name: { contains: query.search, mode: 'insensitive' } } },
      { notes: { contains: query.search, mode: 'insensitive' } },
    ];
  }

  const [requests, total] = await Promise.all([
    prisma.supplyRequest.findMany({
      where,
      skip,
      take,
      include: {
        inventoryItem: {
          select: { id: true, itemName: true, itemCode: true, unitOfMeasurement: true },
        },
        department: {
          select: { id: true, name: true },
        },
        requester: {
          select: { id: true, firstName: true, lastName: true },
        },
        approver: {
          select: { id: true, firstName: true, lastName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.supplyRequest.count({ where }),
  ]);

  return { requests, total, page, limit };
}

export async function getSupplyRequestById(tenantId: string, id: string) {
  const request = await prisma.supplyRequest.findFirst({
    where: { id, tenantId },
    include: {
      inventoryItem: {
        select: { id: true, itemName: true, itemCode: true, unitOfMeasurement: true, currentStock: true },
      },
      department: {
        select: { id: true, name: true },
      },
      requester: {
        select: { id: true, firstName: true, lastName: true },
      },
      approver: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
  });

  if (!request) {
    throw AppError.notFound('Supply request not found');
  }

  return request;
}

export async function approveSupplyRequest(
  tenantId: string,
  id: string,
  approvedBy: string,
  data: ApproveSupplyRequestInput,
) {
  const request = await prisma.supplyRequest.findFirst({
    where: { id, tenantId },
  });

  if (!request) {
    throw AppError.notFound('Supply request not found');
  }

  if (request.status !== 'pending') {
    throw AppError.badRequest('Only pending supply requests can be approved or rejected');
  }

  const updateData: any = {
    status: data.status,
    approvedBy,
  };

  if (data.notes) {
    updateData.notes = data.notes;
  }

  const updated = await prisma.supplyRequest.update({
    where: { id },
    data: updateData,
    include: {
      inventoryItem: {
        select: { id: true, itemName: true, itemCode: true },
      },
      department: {
        select: { id: true, name: true },
      },
      requester: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
  });

  logger.info(
    { tenantId, supplyRequestId: id, approvedBy, status: data.status },
    `Supply request ${data.status}`,
  );
  void safeInventoryAudit({
    tenantId, userId: approvedBy, action: 'update', entityType: 'supply_request', entityId: id,
    description: `Supply request ${data.status}: ${updated.inventoryItem?.itemName ?? ''}`.trim(),
    newValues: { status: data.status },
  });
  return updated;
}

export async function fulfillSupplyRequest(
  tenantId: string,
  id: string,
  fulfilledBy: string,
  data: FulfillSupplyRequestInput,
) {
  const request = await prisma.supplyRequest.findFirst({
    where: { id, tenantId },
    include: {
      inventoryItem: true,
    },
  });

  if (!request) {
    throw AppError.notFound('Supply request not found');
  }

  if (request.status !== 'approved') {
    throw AppError.badRequest('Only approved supply requests can be fulfilled');
  }

  const newFulfilledQty = request.quantityFulfilled + data.quantityFulfilled;
  if (newFulfilledQty > request.quantityRequested) {
    throw AppError.badRequest(
      `Fulfilled quantity (${newFulfilledQty}) exceeds requested quantity (${request.quantityRequested})`,
    );
  }

  // Check stock availability
  if (request.inventoryItem.currentStock < data.quantityFulfilled) {
    throw AppError.badRequest(
      `Insufficient stock. Available: ${request.inventoryItem.currentStock}, Requested: ${data.quantityFulfilled}`,
    );
  }

  const isFully = newFulfilledQty >= request.quantityRequested;

  const result = await prisma.$transaction(async (tx) => {
    // Create stock out transaction
    await tx.stockTransaction.create({
      data: {
        tenantId,
        inventoryItemId: request.inventoryItemId,
        transactionType: 'stock_out',
        quantity: data.quantityFulfilled,
        departmentId: request.departmentId,
        referenceType: 'supply_request',
        referenceId: request.id,
        performedBy: fulfilledBy,
        notes: data.notes ?? `Fulfilled supply request ${request.id}`,
      },
    });

    // Update inventory stock
    await tx.inventoryItem.update({
      where: { id: request.inventoryItemId },
      data: {
        currentStock: { decrement: data.quantityFulfilled },
      },
    });

    // Update supply request
    const updated = await tx.supplyRequest.update({
      where: { id },
      data: {
        quantityFulfilled: newFulfilledQty,
        status: isFully ? 'fulfilled' : 'approved',
        notes: data.notes ?? request.notes,
      },
      include: {
        inventoryItem: {
          select: { id: true, itemName: true, itemCode: true, currentStock: true },
        },
        department: {
          select: { id: true, name: true },
        },
        requester: {
          select: { id: true, firstName: true, lastName: true },
        },
      },
    });

    return updated;
  });

  logger.info(
    { tenantId, supplyRequestId: id, fulfilledBy, quantity: data.quantityFulfilled },
    'Supply request fulfilled',
  );
  // Gap 303: a fulfilment is a stock-out — record before/after qty and value.
  const before = request.inventoryItem.currentStock;
  void safeInventoryAudit({
    tenantId, userId: fulfilledBy, action: 'update', entityType: 'supply_request', entityId: id,
    description: `Issued ${data.quantityFulfilled} × ${request.inventoryItem.itemName} against supply request`,
    oldValues: stockSnapshot(before, request.inventoryItem.costPerUnit),
    newValues: {
      quantityFulfilled: newFulfilledQty, status: result.status,
      ...stockSnapshot(before - data.quantityFulfilled, request.inventoryItem.costPerUnit),
      movementType: 'issue', documentNumber: null, source: { type: 'supply_request', id },
    },
  });
  return result;
}

// ============================================================
// Alert run — "alert inventory manager"
// ============================================================

/**
 * Scan low-stock items and soon-to-expire batches and notify the configured
 * recipient roles. Optionally auto-flags fully expired batches first. Used by
 * the on-demand "Run alerts now" action and the daily scheduled job.
 *
 * Alerts are de-duplicated against existing unread notifications so repeated
 * runs don't spam managers about the same item / batch.
 */
export async function runInventoryAlerts(
  tenantId: string,
  userId: string,
  opts: RunInventoryAlertsInput = {},
) {
  const settings = await getInventorySettings(tenantId);

  let expiredFlagged = 0;
  let lowStockAlerts = 0;
  let expiryAlerts = 0;

  // 1. Optionally remove fully-expired batches before alerting.
  if (opts?.autoFlagExpired ?? settings.autoFlagExpired) {
    const flaggedResult = await flagExpiredInventory(tenantId, userId);
    expiredFlagged = flaggedResult.flagged;
  }

  // 2. Low-stock / reorder alerts.
  if (settings.lowStockAlertEnabled) {
    const { items } = await getLowStockItems(tenantId, { page: 1, limit: 1000 });
    for (const it of items as Array<{ id: string; item_name?: string; itemName?: string; item_code?: string; itemCode?: string; current_stock?: number; currentStock?: number; minimum_stock_threshold?: number; minimumStockThreshold?: number; unit_of_measurement?: string; unitOfMeasurement?: string }>) {
      // getLowStockItems uses a raw query → snake_case columns; tolerate both.
      const itemId = it.id;
      const itemName = it.itemName ?? it.item_name ?? 'Item';
      const itemCode = it.itemCode ?? it.item_code ?? null;
      const current = it.currentStock ?? it.current_stock ?? 0;
      const threshold = it.minimumStockThreshold ?? it.minimum_stock_threshold ?? 0;
      const unit = it.unitOfMeasurement ?? it.unit_of_measurement ?? 'units';

      if (await hasOpenInventoryAlert(tenantId, 'inventory_low_stock', itemId)) continue;

      const sent = await notifyInventoryRecipients({
        tenantId,
        recipientRoles: settings.alertRecipientRoles,
        title: 'Low stock — reorder needed',
        message: `${itemName}${itemCode ? ` (${itemCode})` : ''} is at ${current} ${unit} (threshold ${threshold}). Raise a purchase order.`,
        referenceType: 'inventory_low_stock',
        referenceId: itemId,
      });
      if (sent > 0) lowStockAlerts += 1;
    }
  }

  // 3. Expiry alerts within the configured look-ahead window.
  if (settings.expiryAlertEnabled) {
    const { items } = await getExpiringInventory(tenantId, { months: settings.expiryAlertMonths } as GetExpiringQuery);
    for (const row of items) {
      if (await hasOpenInventoryAlert(tenantId, 'inventory_expiry', row.transactionId)) continue;

      const expiry = row.expiryDate ? new Date(row.expiryDate).toISOString().slice(0, 10) : 'soon';
      const sent = await notifyInventoryRecipients({
        tenantId,
        recipientRoles: settings.alertRecipientRoles,
        title: 'Stock expiring soon',
        message: `${row.item.itemName}${row.batchNumber ? ` batch ${row.batchNumber}` : ''} — ${row.remainingQuantity} ${row.item.unitOfMeasurement ?? 'units'} expiring on ${expiry}.`,
        referenceType: 'inventory_expiry',
        referenceId: row.transactionId,
      });
      if (sent > 0) expiryAlerts += 1;
    }
  }

  await prisma.inventorySetting.update({
    where: { tenantId },
    data: { lastAlertRunAt: new Date() },
  });

  logger.info(
    { tenantId, lowStockAlerts, expiryAlerts, expiredFlagged },
    'Inventory alert run complete',
  );

  return { lowStockAlerts, expiryAlerts, expiredFlagged, ranAt: new Date().toISOString() };
}
