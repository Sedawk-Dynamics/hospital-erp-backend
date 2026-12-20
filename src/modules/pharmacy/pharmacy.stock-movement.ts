// ---------------------------------------------------------------------------
// 349: the pharmacy stock trail.
//
// Every change to a DrugBatch's `quantityInStock` writes one signed row here,
// inside the same transaction as the stock change. The Pharmacy Stock Ledger
// and the inventory outflow screens read these rows; before this, counter sales
// and received transfers moved stock without leaving any movement behind, so
// the ledger's closing (derived from receipts + dispenses + returns) drifted
// away from live stock.
//
// The table is created by `prisma db push` on the next server start. Until it
// exists a write is skipped rather than attempted: a failing INSERT inside an
// interactive transaction aborts the whole transaction, and a ledger row must
// never be the reason a sale fails. Readiness is probed once on the root client
// (outside any transaction) and cached.
// ---------------------------------------------------------------------------

import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { fullName } from '../../shared/person-name';
import { formatDrugQty, formatQty, qtyUnitsOf, UNIT_SELECT, type QtyUnits } from './pharmacy.units';

export type DrugMovementType =
  | 'receipt'
  | 'sale'
  | 'sale_cancel'
  | 'dispense'
  | 'patient_return'
  | 'counter_return'
  | 'vendor_return'
  | 'adjustment'
  | 'transfer_out'
  | 'transfer_in'
  | 'ward_issue'
  | 'ward_return'
  | 'indent_issue'
  | 'indent_return'
  | 'ot_issue'
  | 'ot_return'
  | 'hold'
  | 'hold_release'
  | 'ndps';

export interface DrugMovementInput {
  tenantId: string;
  drugId: string;
  drugBatchId: string;
  movementType: DrugMovementType;
  /** Signed base units: positive INTO pharmacy stock, negative OUT of it. */
  quantity: number;
  referenceType?: string | null;
  referenceId?: string | null;
  party?: string | null;
  unitCost?: number | null;
  performedBy?: string | null;
  notes?: string | null;
}

/** Movement types that take stock OUT of the pharmacy (used by outflow screens). */
export const OUTFLOW_MOVEMENTS: readonly DrugMovementType[] = [
  'sale', 'dispense', 'vendor_return', 'transfer_out', 'ward_issue',
  'indent_issue', 'ot_issue', 'hold', 'ndps',
];

const RETRY_MS = 60_000;
let ready: boolean | null = null;
let checkedAt = 0;

/** For tests. */
export function resetDrugStockMovementProbe(state: boolean | null = null): void {
  ready = state;
  checkedAt = state === null ? 0 : Date.now();
}

/** Whether the movement table exists yet. Never throws. */
export async function drugStockMovementsReady(): Promise<boolean> {
  if (ready === true) return true;
  if (ready === false && Date.now() - checkedAt < RETRY_MS) return false;
  try {
    await prisma.drugStockMovement.findFirst({ select: { id: true } });
    ready = true;
  } catch (err) {
    ready = false;
    logger.warn({ err }, '349: drug_stock_movements is not available yet — movements are not recorded until `prisma db push` runs');
  }
  checkedAt = Date.now();
  return ready;
}

type MovementClient = { drugStockMovement: { create: (args: any) => Promise<unknown> } };

/**
 * Record one stock movement on the caller's transaction client. A zero
 * quantity is not a movement and is skipped.
 */
export async function recordDrugStockMovement(
  tx: MovementClient | unknown,
  input: DrugMovementInput,
): Promise<void> {
  const qty = Math.trunc(Number(input.quantity) || 0);
  if (qty === 0 || !input.drugId || !input.drugBatchId) return;
  // A real Prisma client always has the delegate; a hand-rolled transaction
  // stub (tests) may not, and a ledger row is never worth throwing for.
  const delegate = (tx as Partial<MovementClient> | null)?.drugStockMovement;
  if (!delegate) return;
  if (!(await drugStockMovementsReady())) return;
  await delegate.create({
    data: {
      tenantId: input.tenantId,
      drugId: input.drugId,
      drugBatchId: input.drugBatchId,
      movementType: input.movementType,
      quantity: qty,
      referenceType: input.referenceType ?? null,
      referenceId: input.referenceId ?? null,
      party: input.party ? String(input.party).slice(0, 255) : null,
      unitCost: input.unitCost != null && Number.isFinite(Number(input.unitCost)) ? Number(input.unitCost) : null,
      performedBy: input.performedBy ?? null,
      notes: input.notes ?? null,
    },
  });
}

// ── Inventory screens (349) ─────────────────────────────────────────────────
//
// The inventory module's screens are built on StockTransaction, which needs an
// InventoryItem — and pharmacy drugs mostly have none. These adapters present
// drug movements in StockTransaction's shape so those screens can fold them in
// with a one-line change instead of a second code path.

type InventoryTxnType = 'stock_in' | 'stock_out' | 'return_stock' | 'adjustment';

/** How a pharmacy movement reads on the inventory side. */
export function inventoryTypeForMovement(movementType: string, quantity: number): InventoryTxnType {
  if (movementType === 'receipt') return 'stock_in';
  if (movementType === 'adjustment') return 'adjustment';
  return quantity < 0 ? 'stock_out' : 'return_stock';
}

const INVENTORY_LABEL: Record<string, string> = {
  sale: 'pharmacy_sale', dispense: 'pharmacy_dispense', transfer_out: 'stock_transfer',
  ward_issue: 'ward_issue', indent_issue: 'ip_indent', ot_issue: 'ot_kit', ndps: 'ndps',
  hold: 'pharmacy_hold', vendor_return: 'vendor_return',
};

/**
 * Drug movements in a window, shaped for the Detailed Analysis rollup.
 * ADMIN-349: the logged rows plus the rows rebuilt for any part of the window
 * before the log started — a November sale made before the log showed as
 * Stock Out ₹0 / "No consumption" here while department consumption (read
 * from the dispensing records) showed it.
 */
export async function drugMovementsAsStockTransactions(tenantId: string, from: Date, to: Date) {
  const logged = await drugStockMovementsReady();
  const logStart = await movementLogStart(tenantId);
  const preLog = preLogWindow(from, to, logStart);
  const [rows, rebuilt] = await Promise.all([
    logged
      ? prisma.drugStockMovement.findMany({
          where: { tenantId, createdAt: { gte: from, lte: to } },
          select: { drugId: true, movementType: true, quantity: true, unitCost: true, createdAt: true },
        })
      : Promise.resolve([]),
    preLog ? rebuildPreLogMovements(tenantId, preLog) : Promise.resolve([] as RebuiltMovement[]),
  ]);
  const loggedRows = (rows ?? []) as Array<{ drugId: string; movementType: string; quantity: number; unitCost: unknown; createdAt: Date }>;
  const drugIds = [...new Set(loggedRows.map((r) => r.drugId))];
  const drugs = drugIds.length
    ? await prisma.drugFormulary.findMany({
        where: { tenantId, id: { in: drugIds } },
        select: { id: true, drugName: true, category: true },
      })
    : [];
  const byId = new Map((drugs ?? []).map((d) => [d.id, d]));
  const shape = (r: { drugId: string; movementType: string; quantity: number; unitCost: unknown; createdAt: Date }, name?: string, category?: unknown) => {
    const qty = Math.abs(r.quantity);
    const unit = r.unitCost != null ? Number(r.unitCost) : null;
    return {
      transactionType: inventoryTypeForMovement(r.movementType, r.quantity),
      quantity: qty,
      unitCost: unit,
      totalCost: unit != null ? Math.round(unit * qty * 100) / 100 : null,
      createdAt: r.createdAt,
      inventoryItem: { id: r.drugId, itemName: name ?? 'Medication', category: String(category ?? 'drug') },
    };
  };
  return [
    ...loggedRows.map((r) => shape(r, byId.get(r.drugId)?.drugName, byId.get(r.drugId)?.category)),
    ...rebuilt.map((r) =>
      shape({ ...r, createdAt: r.date }, r.drugName, r.drug?.category),
    ),
  ];
}

/**
 * Pharmacy outflow rows for the Inventory "Stock Out" history, newest first,
 * in the same shape as `getStockTransactions` rows. `take` is how many of the
 * newest to return (the caller merges and pages).
 *
 * ADMIN-349: the same movements Detailed Analysis counts as stock out — the
 * logged outflows (not adjustments, which that report keeps separate) plus the
 * outflows rebuilt for the time before the log — each with its document number.
 */
export async function drugOutflowAsStockTransactions(
  tenantId: string,
  opts: { take: number; fromDate?: Date; toDate?: Date; search?: string },
): Promise<{ rows: any[]; total: number }> {
  const logged = await drugStockMovementsReady();
  const createdAt =
    opts.fromDate || opts.toDate
      ? { ...(opts.fromDate ? { gte: opts.fromDate } : {}), ...(opts.toDate ? { lte: opts.toDate } : {}) }
      : undefined;
  let drugIds: string[] | undefined;
  if (opts.search) {
    const hits = await prisma.drugFormulary.findMany({
      where: { tenantId, drugName: { contains: opts.search, mode: 'insensitive' } },
      select: { id: true },
      take: 500,
    });
    drugIds = (hits ?? []).map((h) => h.id);
    if (!drugIds.length) return { rows: [], total: 0 };
  }
  const where = {
    tenantId,
    quantity: { lt: 0 },
    movementType: { notIn: ['receipt', 'adjustment'] },
    ...(createdAt ? { createdAt } : {}),
    ...(drugIds ? { drugId: { in: drugIds } } : {}),
  };
  const logStart = await movementLogStart(tenantId);
  const preLog = preLogWindow(opts.fromDate ?? null, opts.toDate ?? new Date(), logStart);
  const preLogOpts = { outflowOnly: true, drugIds };
  const [rows, loggedTotal, rebuilt, rebuiltTotal] = await Promise.all([
    logged
      ? prisma.drugStockMovement.findMany({ where, orderBy: { createdAt: 'desc' }, take: opts.take })
      : Promise.resolve([]),
    logged ? prisma.drugStockMovement.count({ where }) : Promise.resolve(0),
    preLog ? rebuildPreLogMovements(tenantId, preLog, { ...preLogOpts, take: opts.take }) : Promise.resolve([] as RebuiltMovement[]),
    preLog ? countPreLogMovements(tenantId, preLog, preLogOpts) : Promise.resolve(0),
  ]);
  const loggedRows = (rows ?? []) as any[];
  const [batches, users, docNumber] = await Promise.all([
    loggedRows.length
      ? prisma.drugBatch.findMany({
          where: { tenantId, id: { in: [...new Set(loggedRows.map((r) => r.drugBatchId))] } },
          select: { id: true, batchNumber: true, drug: { select: { id: true, drugName: true, ...UNIT_SELECT } } },
        })
      : Promise.resolve([]),
    loggedRows.some((r) => r.performedBy)
      ? prisma.user.findMany({
          where: { id: { in: [...new Set(loggedRows.map((r) => r.performedBy).filter((v): v is string => !!v))] } },
          select: { id: true, firstName: true, lastName: true },
        })
      : Promise.resolve([]),
    documentNumbersFor(tenantId, loggedRows),
  ]);
  const batchById = new Map(((batches ?? []) as any[]).map((b) => [b.id, b]));
  const userById = new Map(((users ?? []) as any[]).map((u) => [u.id, u]));
  const shape = (r: {
    id: string; movementType: string; quantity: number; drugId: string; drug: any; batchNumber: string | null;
    referenceId: string | null; unitCost: unknown; notes: string | null; party: string | null;
    performer: unknown; createdAt: Date; documentNumber: string | null; reconstructed: boolean;
  }) => ({
    id: r.id,
    source: 'pharmacy',
    transactionType: 'stock_out',
    quantity: Math.abs(r.quantity),
    // 345: the same words the sale's bill line prints.
    quantityText: formatDrugQty(Math.abs(r.quantity), r.drug),
    batchNumber: r.batchNumber,
    referenceType: INVENTORY_LABEL[r.movementType] ?? r.movementType,
    referenceId: r.referenceId,
    documentNumber: r.documentNumber,
    unitCost: r.unitCost,
    notes: r.notes ?? r.party ?? null,
    department: r.party ? { id: null, name: r.party } : { id: null, name: 'Pharmacy' },
    performer: r.performer ?? null,
    supplier: null,
    createdAt: r.createdAt,
    reconstructed: r.reconstructed,
    inventoryItem: {
      id: r.drugId,
      itemName: r.drug?.drugName ?? 'Medication',
      itemCode: null,
      unitOfMeasurement: r.drug?.unitOfMeasurement ?? null,
    },
  });
  const merged = [
    ...loggedRows.map((r) => {
      const b = batchById.get(r.drugBatchId);
      return shape({
        ...r, drug: b?.drug, batchNumber: b?.batchNumber ?? null,
        performer: r.performedBy ? userById.get(r.performedBy) ?? null : null,
        documentNumber: docNumber(r), reconstructed: false,
      });
    }),
    ...rebuilt.map((r) =>
      shape({
        ...r, createdAt: r.date, notes: null,
        // The ward / patient / supplier the stock went to.
        referenceId: r.referenceId, reconstructed: true,
      }),
    ),
  ]
    .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())
    .slice(0, opts.take);
  return { total: (loggedTotal ?? 0) + rebuiltTotal, rows: merged };
}

// ── The Pharmacy Stock Ledger (349) ─────────────────────────────────────────

export type StockLedgerMovement = DrugMovementType;

export interface StockLedgerEntry {
  /** Unique per row (a bill with three lines of one batch is three rows). */
  id: string;
  date: Date;
  movementType: StockLedgerMovement;
  drugId: string;
  drugName: string;
  batchNumber: string;
  quantityIn: number;
  quantityOut: number;
  /** 345: the quantity in words — the unit the bill and the stock list print. */
  quantityText: string;
  /** 345: the running balance in words; null when there is no balance. */
  balanceText: string | null;
  party: string | null;
  /**
   * Gap 347: who made the movement — the pharmacist who sold/dispensed, the
   * user who received, returned or adjusted. Null where it was never recorded.
   */
  by: string | null;
  referenceId: string;
  /** ADMIN-349: the bill (PH-…), transfer, return or invoice number; null when the movement has none. */
  documentNumber: string | null;
  /** Running balance after this row — only when the ledger is for one drug. */
  balance: number | null;
  /** Rebuilt from source documents because it predates the movement log. */
  reconstructed: boolean;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A date-only bound is an India-time calendar day, inclusive at both ends.
 * ADMIN-349: exported so the Stock Out history filters by the same days the
 * ledger and Detailed Analysis do (it parsed '2026-11-13' as UTC midnight, so
 * a from=to filter covered no time at all and came back empty).
 */
export function istDayBound(value: string | undefined, end: boolean): Date | null {
  if (!value) return null;
  if (DATE_ONLY.test(value)) {
    return new Date(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}+05:30`);
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
const ledgerBound = istDayBound;

// ── History that predates the movement log (ADMIN-349) ──────────────────────
//
// The log only starts on the day it shipped. Sales, transfers and returns made
// before that left no movement row, so every screen that read the log alone
// (Detailed Analysis, Stock Out) showed ₹0 for those weeks while reports built
// on the source documents (department consumption) showed the sale. Every
// reader now takes the logged rows from the log's start, and rebuilds the rows
// before it from the documents — one helper, so they all agree.

/** When the tenant's movement log starts; null when nothing is logged yet. */
export async function movementLogStart(tenantId: string): Promise<Date | null> {
  if (!(await drugStockMovementsReady())) return null;
  const agg = await prisma.drugStockMovement.aggregate({ where: { tenantId }, _min: { createdAt: true } });
  return ((agg as any)?._min?.createdAt as Date | undefined) ?? null;
}

/** The part of [from, to] before the log starts (to inclusive), or null when there is none. */
export function preLogWindow(
  from: Date | null | undefined,
  to: Date,
  logStart: Date | null,
): { gte?: Date; lt: Date } | null {
  const toExclusive = new Date(to.getTime() + 1);
  const lt = logStart && logStart < toExclusive ? logStart : toExclusive;
  if (from && lt <= from) return null;
  return { ...(from ? { gte: from } : {}), lt };
}

export interface RebuiltMovement {
  id: string;
  date: Date;
  movementType: DrugMovementType;
  /** Signed base units, like a logged row. */
  quantity: number;
  drugId: string;
  drugName: string;
  /** The formulary row (units, category) for wording quantities. */
  drug: any;
  drugBatchId: string | null;
  batchNumber: string;
  unitCost: number | null;
  referenceType: string;
  referenceId: string;
  /** Bill / transfer / return / invoice number. */
  documentNumber: string | null;
  party: string | null;
  by: string | null;
  performer: { id?: string; firstName: string; lastName: string | null } | null;
}

const DRUG_SELECT = { id: true, drugName: true, category: true, ...UNIT_SELECT } as const;
const cost = (v: unknown) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Receipts, sales/dispenses, processed returns and drug transfers in a window
 * before the movement log, rebuilt from their documents, newest first.
 * `outflowOnly` keeps what left stock (sales, dispenses, vendor returns,
 * transfers). Adjustments were never itemised before the log and are not here.
 */
function preLogWheres(
  tenantId: string,
  window: { gte?: Date; lt: Date },
  opts: { drugIds?: string[]; outflowOnly?: boolean },
) {
  const drugIn = opts.drugIds ? { in: opts.drugIds } : undefined;
  const viaBatch = drugIn ? { drugBatch: { drugId: drugIn } } : {};
  return {
    receipts: { tenantId, createdAt: window, ...(drugIn ? { drugId: drugIn } : {}) },
    dispenses: { tenantId, cancelledAt: null, dispensedAt: window, ...viaBatch },
    returns: {
      tenantId, status: 'processed' as const, createdAt: window, drugBatchId: { not: null },
      ...(opts.outflowOnly ? { returnType: 'vendor_return' as const } : {}),
      ...viaBatch,
    },
    // A drug transfer left the batch when it was dispatched (old four-step
    // flow) or recorded (current flow, which stamps dispatchedAt too).
    transfers: {
      tenantId, drugBatchId: { not: null }, status: { in: ['dispatched' as const, 'received' as const] },
      dispatchedAt: window, ...viaBatch,
    },
  };
}

/** How many rows `rebuildPreLogMovements` would return (for paging totals). */
export async function countPreLogMovements(
  tenantId: string,
  window: { gte?: Date; lt: Date },
  opts: { drugIds?: string[]; outflowOnly?: boolean } = {},
): Promise<number> {
  const w = preLogWheres(tenantId, window, opts);
  const counts = await Promise.all([
    opts.outflowOnly ? Promise.resolve(0) : prisma.drugBatch.count({ where: w.receipts }),
    prisma.dispensingRecord.count({ where: w.dispenses }),
    prisma.drugReturn.count({ where: w.returns }),
    prisma.stockTransfer.count({ where: w.transfers }),
  ]);
  return counts.reduce((s: number, n) => s + (Number(n) || 0), 0);
}

export async function rebuildPreLogMovements(
  tenantId: string,
  window: { gte?: Date; lt: Date },
  opts: { drugIds?: string[]; outflowOnly?: boolean; take?: number } = {},
): Promise<RebuiltMovement[]> {
  const w = preLogWheres(tenantId, window, opts);
  // With `take`, each source gives its newest N: the merged newest N is among them.
  const newest = (field: string): any => (opts.take ? { orderBy: { [field]: 'desc' }, take: opts.take } : {});
  const batchInclude = { select: { id: true, batchNumber: true, purchasePrice: true, drug: { select: DRUG_SELECT } } };
  const [batches, dispenses, returns, transfers] = await Promise.all([
    opts.outflowOnly
      ? Promise.resolve([])
      : prisma.drugBatch.findMany({
          where: w.receipts,
          include: { drug: { select: DRUG_SELECT }, supplier: { select: { name: true } } },
          ...newest('createdAt'),
        }),
    prisma.dispensingRecord.findMany({
      where: w.dispenses,
      include: {
        drugBatch: batchInclude,
        patient: { select: { firstName: true, lastName: true, mrn: true } },
        dispenser: { select: { id: true, firstName: true, lastName: true } },
      },
      ...newest('dispensedAt'),
    }),
    prisma.drugReturn.findMany({
      where: w.returns,
      include: {
        drugBatch: batchInclude,
        drug: { select: DRUG_SELECT },
        supplier: { select: { name: true } },
        processor: { select: { id: true, firstName: true, lastName: true } },
      },
      ...newest('createdAt'),
    }),
    prisma.stockTransfer.findMany({
      where: w.transfers,
      include: {
        drugBatch: batchInclude,
        toWard: { select: { name: true } },
        toDepartment: { select: { name: true } },
        dispatcher: { select: { id: true, firstName: true, lastName: true } },
      },
      ...newest('dispatchedAt'),
    }),
  ]);

  const billIds = [...new Set((dispenses as any[]).map((d) => d.billId).filter((v): v is string => !!v))];
  const bills = billIds.length
    ? await prisma.bill.findMany({ where: { tenantId, id: { in: billIds } }, select: { id: true, billNumber: true } })
    : [];
  const billNo = new Map(((bills ?? []) as any[]).map((b) => [b.id as string, (b.billNumber as string) ?? null]));

  const out: RebuiltMovement[] = [
    ...(batches as any[]).map((b): RebuiltMovement => ({
      id: `receipt-${b.id}`, date: b.createdAt, movementType: 'receipt', quantity: b.quantityReceived ?? 0,
      drugId: b.drug?.id ?? b.drugId, drugName: b.drug?.drugName ?? 'Medication', drug: b.drug,
      drugBatchId: b.id, batchNumber: b.batchNumber, unitCost: cost(b.purchasePrice),
      referenceType: 'drug_batch', referenceId: b.id, documentNumber: b.invoiceNumber ?? null,
      // A batch row records no receiving user.
      party: b.supplier?.name ?? null, by: null, performer: null,
    })),
    ...(dispenses as any[]).map((d): RebuiltMovement => ({
      id: `dispense-${d.id}`, date: d.dispensedAt, movementType: d.billId ? 'sale' : 'dispense',
      quantity: -(d.quantityDispensed ?? 0),
      drugId: d.drugBatch?.drug?.id ?? '', drugName: d.drugBatch?.drug?.drugName ?? 'Medication', drug: d.drugBatch?.drug,
      drugBatchId: d.drugBatchId ?? d.drugBatch?.id ?? null, batchNumber: d.drugBatch?.batchNumber ?? '-',
      unitCost: cost(d.drugBatch?.purchasePrice),
      referenceType: d.billId ? 'pharmacy_sale' : 'dispensing_record', referenceId: d.billId ?? d.id,
      documentNumber: d.billId ? billNo.get(d.billId) ?? null : null,
      party: d.patient ? `${fullName(d.patient)} (${d.patient.mrn})` : null,
      by: d.dispenser ? fullName(d.dispenser) : null, performer: d.dispenser ?? null,
    })),
    ...(returns as any[]).map((r): RebuiltMovement => {
      // A vendor return LEAVES stock; the old ledger listed it as an inflow.
      const outward = r.returnType === 'vendor_return';
      const drug = r.drugBatch?.drug ?? r.drug;
      return {
        id: `return-${r.id}`, date: r.createdAt,
        movementType: outward ? 'vendor_return' : r.returnType === 'counter_return' ? 'counter_return' : 'patient_return',
        quantity: outward ? -(r.quantity ?? 0) : r.quantity ?? 0,
        drugId: drug?.id ?? '', drugName: drug?.drugName ?? 'Medication', drug,
        drugBatchId: r.drugBatchId ?? null, batchNumber: r.drugBatch?.batchNumber ?? r.batchNumber ?? '-',
        unitCost: cost(r.drugBatch?.purchasePrice),
        referenceType: 'drug_return', referenceId: r.id, documentNumber: r.returnNumber ?? null,
        party: r.supplier?.name ?? null, by: r.processor ? fullName(r.processor) : null, performer: r.processor ?? null,
      };
    }),
    ...(transfers as any[]).map((t): RebuiltMovement => ({
      id: `transfer-${t.id}`, date: t.dispatchedAt ?? t.createdAt, movementType: 'transfer_out',
      quantity: -(t.quantityTransferred ?? 0),
      drugId: t.drugBatch?.drug?.id ?? '', drugName: t.drugBatch?.drug?.drugName ?? 'Medication', drug: t.drugBatch?.drug,
      drugBatchId: t.drugBatchId ?? null, batchNumber: t.drugBatch?.batchNumber ?? t.batchNumber ?? '-',
      unitCost: cost(t.drugBatch?.purchasePrice),
      referenceType: 'stock_transfer', referenceId: t.id, documentNumber: t.transferNumber ?? null,
      party: t.toWard?.name ?? t.toDepartment?.name ?? t.toLocation ?? null,
      by: t.dispatcher ? fullName(t.dispatcher) : null, performer: t.dispatcher ?? null,
    })),
  ];
  const sorted = out
    .filter((m) => m.quantity !== 0 && !!m.drugId && (!opts.drugIds || opts.drugIds.includes(m.drugId)))
    .sort((a, b) => b.date.getTime() - a.date.getTime());
  return opts.take ? sorted.slice(0, opts.take) : sorted;
}

/**
 * The document number behind each logged movement — the PH-… bill of a sale,
 * the transfer, return or supplier-invoice number (ADMIN-349: the ledgers
 * showed a sale with no bill number). Returns a lookup by movement.
 */
export async function documentNumbersFor(
  tenantId: string,
  rows: Array<{ referenceType: string | null; referenceId: string | null; notes?: string | null }>,
): Promise<(m: { referenceType: string | null; referenceId: string | null; notes?: string | null }) => string | null> {
  const ids = (type: string) => [
    ...new Set(rows.filter((r) => r.referenceType === type && r.referenceId).map((r) => r.referenceId as string)),
  ];
  const dispenseIds = ids('dispensing_record');
  const dispenseRows = dispenseIds.length
    ? await prisma.dispensingRecord.findMany({ where: { tenantId, id: { in: dispenseIds } }, select: { id: true, billId: true } })
    : [];
  const billOfDispense = new Map(((dispenseRows ?? []) as any[]).map((d) => [d.id as string, d.billId as string | null]));
  const billIds = [...new Set([...ids('pharmacy_sale'), ...[...billOfDispense.values()].filter((v): v is string => !!v)])];
  const transferIds = ids('stock_transfer');
  const returnIds = ids('drug_return');
  const indentIds = ids('indent');
  const [bills, transfers, returns, indents] = await Promise.all([
    billIds.length
      ? prisma.bill.findMany({ where: { tenantId, id: { in: billIds } }, select: { id: true, billNumber: true } })
      : Promise.resolve([]),
    transferIds.length
      ? prisma.stockTransfer.findMany({ where: { tenantId, id: { in: transferIds } }, select: { id: true, transferNumber: true } })
      : Promise.resolve([]),
    returnIds.length
      ? prisma.drugReturn.findMany({ where: { tenantId, id: { in: returnIds } }, select: { id: true, returnNumber: true } })
      : Promise.resolve([]),
    indentIds.length
      ? prisma.medicationIndent.findMany({ where: { tenantId, id: { in: indentIds } }, select: { id: true, indentNumber: true } })
      : Promise.resolve([]),
  ]);
  const indentNo = new Map(((indents ?? []) as any[]).map((i) => [i.id as string, i.indentNumber as string | null]));
  const billNo = new Map(((bills ?? []) as any[]).map((b) => [b.id as string, b.billNumber as string | null]));
  const transferNo = new Map(((transfers ?? []) as any[]).map((t) => [t.id as string, t.transferNumber as string | null]));
  const returnNo = new Map(((returns ?? []) as any[]).map((r) => [r.id as string, r.returnNumber as string | null]));
  return (m) => {
    const ref = m.referenceId ?? '';
    const notes = m.notes ?? null;
    switch (m.referenceType) {
      // Sale movements carry the bill number in notes as a fallback.
      case 'pharmacy_sale':
        return billNo.get(ref) ?? notes;
      case 'dispensing_record': {
        const bill = billOfDispense.get(ref);
        return bill ? billNo.get(bill) ?? null : null;
      }
      case 'stock_transfer':
        return transferNo.get(ref) ?? notes;
      case 'drug_return':
        return returnNo.get(ref) ?? null;
      case 'indent':
        return indentNo.get(ref) ?? null;
      case 'drug_batch':
        return notes ? notes.replace(/^Invoice\s+/i, '') : null;
      default:
        return null;
    }
  };
}

const stockSum = (agg: any) => Number(agg?._sum?.quantityInStock ?? 0);

/**
 * The ledger for a period, built so its closing balance agrees with live stock.
 *
 * Closing is anchored on live batch quantities and walked BACK through the
 * movements dated after the period; opening is closing less the period's own
 * net movement. For a period ending today closing therefore IS live stock, by
 * construction, rather than a separately-derived figure that drifted.
 *
 * Movements are only logged from the day this shipped. For any part of the
 * period before the first logged row, receipts, dispenses, returns are
 * rebuilt from their source documents and flagged `reconstructed` (ADMIN-349:
 * drug transfers too, from the transfer record); adjustments from that era
 * cannot be itemised, so their effect sits in the opening balance, and
 * `summary.reconstructedBefore` says so.
 */
export async function buildStockLedger(
  tenantId: string,
  query: { fromDate?: string; toDate?: string; drugId?: string; page?: number; limit?: number },
) {
  const toDate = ledgerBound(query.toDate, true) ?? new Date();
  const fromDate =
    ledgerBound(query.fromDate, false) ?? new Date(toDate.getTime() - 30 * 24 * 60 * 60 * 1000);
  const page = query.page ?? 1;
  const limit = query.limit ?? 50;
  const drugFilter = query.drugId ? { drugId: query.drugId } : {};

  const logged = await drugStockMovementsReady();
  const [moves, afterAgg, firstAgg, liveAgg, expiredAgg] = await Promise.all([
    logged
      ? prisma.drugStockMovement.findMany({
          where: { tenantId, ...drugFilter, createdAt: { gte: fromDate, lte: toDate } },
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([]),
    logged
      ? prisma.drugStockMovement.aggregate({
          where: { tenantId, ...drugFilter, createdAt: { gt: toDate } },
          _sum: { quantity: true },
        })
      : Promise.resolve(null),
    // Tenant-wide on purpose: logging started for every drug at once.
    logged
      ? prisma.drugStockMovement.aggregate({ where: { tenantId }, _min: { createdAt: true } })
      : Promise.resolve(null),
    prisma.drugBatch.aggregate({ where: { tenantId, ...drugFilter }, _sum: { quantityInStock: true } }),
    prisma.drugBatch.aggregate({
      where: { tenantId, ...drugFilter, isExpired: true },
      _sum: { quantityInStock: true },
    }),
  ]);
  const movesList = ((moves ?? []) as unknown) as Array<{
    id: string; drugId: string; drugBatchId: string; movementType: string; quantity: number;
    referenceType: string | null; referenceId: string | null; party: string | null;
    performedBy?: string | null; createdAt: Date;
  }>;
  const trackedSince: Date | null = (firstAgg as any)?._min?.createdAt ?? null;

  // ── Logged rows ──
  const batchIds = [...new Set(movesList.map((m) => m.drugBatchId))];
  const saleBillIds = [
    ...new Set(
      movesList
        .filter((m) => m.referenceType === 'pharmacy_sale' && m.referenceId && !m.party)
        .map((m) => m.referenceId as string),
    ),
  ];
  const performerIds = [
    ...new Set(movesList.map((m) => m.performedBy).filter((v): v is string => !!v)),
  ];
  const [batchRows, saleBills, performers, docNumber] = await Promise.all([
    batchIds.length
      ? prisma.drugBatch.findMany({
          where: { tenantId, id: { in: batchIds } },
          select: { id: true, batchNumber: true, drug: { select: { id: true, drugName: true, ...UNIT_SELECT } } },
        })
      : Promise.resolve([]),
    saleBillIds.length
      ? prisma.bill.findMany({
          where: { tenantId, id: { in: saleBillIds } },
          select: {
            id: true, billNumber: true,
            patient: { select: { firstName: true, lastName: true, mrn: true } },
          },
        })
      : Promise.resolve([]),
    performerIds.length
      ? prisma.user.findMany({
          where: { id: { in: performerIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      : Promise.resolve([]),
    documentNumbersFor(tenantId, movesList),
  ]);
  const batchById = new Map((batchRows as any[]).map((b) => [b.id, b]));
  const billById = new Map((saleBills as any[]).map((b) => [b.id, b]));
  const performerById = new Map(((performers ?? []) as any[]).map((u) => [u.id, fullName(u)]));

  // 345: one set of unit nouns per drug, for every row and the balance.
  const unitsByDrug = new Map<string, QtyUnits>();
  const qtyWords = (qty: number, drug: any): string => {
    const units = qtyUnitsOf(drug);
    if (drug?.id) unitsByDrug.set(drug.id, units);
    return formatQty(Math.abs(qty), units);
  };

  const entries: StockLedgerEntry[] = movesList.map((m) => {
    const b = batchById.get(m.drugBatchId);
    const bill = m.referenceId ? billById.get(m.referenceId) : null;
    const party =
      m.party ??
      (bill
        ? `${bill.billNumber}${bill.patient ? ` · ${fullName(bill.patient)} (${bill.patient.mrn})` : ''}`
        : null);
    return {
      id: m.id,
      date: m.createdAt,
      movementType: m.movementType as StockLedgerMovement,
      drugId: m.drugId,
      drugName: b?.drug?.drugName ?? 'Medication',
      batchNumber: b?.batchNumber ?? '-',
      quantityIn: m.quantity > 0 ? m.quantity : 0,
      quantityOut: m.quantity < 0 ? -m.quantity : 0,
      quantityText: qtyWords(m.quantity, b?.drug),
      balanceText: null,
      party,
      by: m.performedBy ? performerById.get(m.performedBy) ?? null : null,
      referenceId: m.referenceId ?? m.id,
      documentNumber: docNumber(m),
      balance: null,
      reconstructed: false,
    };
  });

  // ── Rebuilt rows, for whatever part of the window predates the log ──
  // ADMIN-349: shared with Detailed Analysis and Stock Out (rebuildPreLogMovements),
  // and now carrying the bill / transfer number and pre-log drug transfers.
  let netAfterRebuilt = 0;
  const rebuildTo = trackedSince ?? new Date();
  const rebuilding = rebuildTo > fromDate;
  if (rebuilding) {
    const rebuilt = await rebuildPreLogMovements(
      tenantId,
      { gte: fromDate, lt: rebuildTo },
      query.drugId ? { drugIds: [query.drugId] } : {},
    );
    for (const r of rebuilt) {
      const e: StockLedgerEntry = {
        id: r.id, date: r.date, movementType: r.movementType,
        drugId: r.drugId, drugName: r.drugName, batchNumber: r.batchNumber,
        quantityIn: r.quantity > 0 ? r.quantity : 0, quantityOut: r.quantity < 0 ? -r.quantity : 0,
        quantityText: qtyWords(r.quantity, r.drug), balanceText: null,
        party: r.party, by: r.by,
        // The source document's id, as before (a sale row used to point at its dispense).
        referenceId: r.id.slice(r.id.indexOf('-') + 1),
        documentNumber: r.documentNumber, balance: null, reconstructed: true,
      };
      if (e.date > toDate) netAfterRebuilt += e.quantityIn - e.quantityOut;
      else entries.push(e);
    }
  }

  const liveStock = stockSum(liveAgg);
  const expiredOnHand = stockSum(expiredAgg);
  const netAfterLogged = Number((afterAgg as any)?._sum?.quantity ?? 0);
  const totalIn = entries.reduce((s, e) => s + e.quantityIn, 0);
  const totalOut = entries.reduce((s, e) => s + e.quantityOut, 0);
  const netChange = totalIn - totalOut;
  const closingStock = liveStock - netAfterLogged - netAfterRebuilt;
  const openingStock = closingStock - netChange;

  // Ascending for the running balance, then newest first for display.
  entries.sort((a, b) => a.date.getTime() - b.date.getTime());
  if (query.drugId) {
    let bal = openingStock;
    for (const e of entries) {
      bal += e.quantityIn - e.quantityOut;
      e.balance = bal;
      const u = unitsByDrug.get(e.drugId);
      e.balanceText = u ? formatQty(bal, u) : null;
    }
  }
  entries.reverse();

  const total = (pred: (e: StockLedgerEntry) => boolean, f: (e: StockLedgerEntry) => number) =>
    entries.filter(pred).reduce((s, e) => s + f(e), 0);
  const saleLike = (e: StockLedgerEntry) => e.movementType === 'sale' || e.movementType === 'dispense';

  return {
    fromDate: fromDate.toISOString(),
    toDate: toDate.toISOString(),
    entries: entries.slice((page - 1) * limit, page * limit),
    page,
    limit,
    total: entries.length,
    summary: {
      openingStock,
      totalReceived: total((e) => e.movementType === 'receipt', (e) => e.quantityIn - e.quantityOut),
      // Sales and dispenses, net of voided sales put back.
      totalDispensed:
        total(saleLike, (e) => e.quantityOut) -
        total((e) => e.movementType === 'sale_cancel', (e) => e.quantityIn),
      totalReturned: total(
        (e) => e.movementType === 'patient_return' || e.movementType === 'counter_return',
        (e) => e.quantityIn,
      ),
      totalIn,
      totalOut,
      netChange,
      /** Equals live stock for a period ending now. */
      closingStock,
      liveStock,
      expiredOnHand,
      saleableStock: liveStock - expiredOnHand,
      /** When the movement log starts; null until the first movement is written. */
      trackedSince: trackedSince ? trackedSince.toISOString() : null,
      /** Rows before this are rebuilt from source documents (adjustments not itemised). */
      reconstructedBefore: rebuilding ? rebuildTo.toISOString() : null,
    },
  };
}
