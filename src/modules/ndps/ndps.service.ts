import { prisma } from '../../config/database';
import { ACTIVE_ADMISSION_STATUS } from '../../shared/admission-status';
import { logger } from '../../config/logger';
import { AppError } from '../../shared/appError';
import { findOpenChargeBill } from '../../shared/charge-bill';
import { createBillInSeries } from '../../shared/bill-number';
import { taxResolverFor, billItemTaxFields, type TaxResolver } from '../gst/gst-resolver.service';
import { recordDrugStockMovement } from '../pharmacy/pharmacy.stock-movement';

// ============================================================
// NDPS Narcotic Accounting (spec — Essential Narcotic Drug lifecycle)
// ============================================================
// Drives the statutory Form 3C (incoming consignments), Form 3E (patient-wise
// consumption) and Form 3H (daily account) with a location-aware chain of
// custody from the Central Vault to the patient's bedside.

const NDPS_ADMIN_ROLES = new Set(['super_admin', 'admin', 'hospital_manager', 'pharmacy_admin']);
const DISPOSAL_REASONS = new Set(['breakage', 'contamination', 'expiry', 'other']);

function assertNdpsAdmin(roles: string[], action: string) {
  if (!roles.some((r) => NDPS_ADMIN_ROLES.has(r))) {
    throw AppError.forbidden(`You do not have permission to ${action}.`);
  }
}

/** Ensure the tenant's Central Vault exists (auto-provisioned on first use). */
export async function getOrCreateMainVault(tenantId: string) {
  const existing = await prisma.ndpsLocation.findFirst({
    where: { tenantId, type: 'main_vault' },
  });
  if (existing) return existing;
  return prisma.ndpsLocation.create({
    data: { tenantId, name: 'Central Vault', type: 'main_vault' },
  });
}

export async function listLocations(tenantId: string) {
  await getOrCreateMainVault(tenantId);
  return prisma.ndpsLocation.findMany({
    where: { tenantId, isActive: true },
    orderBy: [{ type: 'asc' }, { name: 'asc' }],
  });
}

export async function createLocation(
  tenantId: string,
  roles: string[],
  data: { name: string; type?: string; wardId?: string },
) {
  assertNdpsAdmin(roles, 'manage NDPS locations');
  const dup = await prisma.ndpsLocation.findFirst({ where: { tenantId, name: data.name } });
  if (dup) throw AppError.conflict('A location with this name already exists');
  return prisma.ndpsLocation.create({
    data: { tenantId, name: data.name, type: data.type === 'main_vault' ? 'main_vault' : 'sub_store', wardId: data.wardId ?? null },
  });
}

/** Round to 2 decimals (currency). */
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Assert a drug is an NDPS narcotic before any register operation touches it. */
async function assertNarcoticDrug(tenantId: string, drugFormularyId: string) {
  const drug = await prisma.drugFormulary.findFirst({
    where: { id: drugFormularyId, tenantId },
    select: { id: true, drugName: true, isNarcotic: true, price: true, taxPercent: true, hsnCode: true },
  });
  if (!drug) throw AppError.notFound('Drug not found in formulary');
  if (!drug.isNarcotic) {
    throw AppError.badRequest(`${drug.drugName} is not flagged as an NDPS narcotic drug.`);
  }
  return drug;
}

/**
 * Spec Step 3 — post the narcotic dose cost to the patient's active inpatient
 * bill, simultaneously with the clinical Form 3E record. Mirrors the pharmacy
 * ward-dispense charge path: append to the open bill (or open a draft IP bill)
 * and increment its totals. The price is the hospital's own formulary price
 * (tax-inclusive); if no price is configured the consumption is still recorded
 * clinically and no charge is posted. Returns the billing summary, or null.
 */
export async function postConsumptionCharge(
  tx: any,
  tenantId: string,
  userId: string,
  p: {
    patientId: string;
    drugName: string;
    unitPrice: number;
    taxPercent: number;
    hsnCode?: string | null;
    quantity: number;
    bedNumber: string;
    ndpsTxnId: string;
  },
  resolver: TaxResolver,
) {
  if (!(p.unitPrice > 0)) return null;

  const admission = await tx.admission.findFirst({
    where: { tenantId, patientId: p.patientId, status: ACTIVE_ADMISSION_STATUS },
    orderBy: { admissionDate: 'desc' },
    select: { id: true },
  });

  // Prefers this stay's running draft, and never the `ADV-` advance bucket — a
  // narcotic dose posted there was invisible on every list and every ledger.
  // See shared/charge-bill.
  let bill = await findOpenChargeBill(tx, { tenantId, patientId: p.patientId, admissionId: admission?.id ?? null });
  if (!bill) {
    // IPW- is the ward-dispense series; a bedside narcotic dose joins the same
    // running IP bill the ward pharmacy posts to.
    bill = await createBillInSeries(tx, 'IPW', {
      tenantId,
      patientId: p.patientId,
      admissionId: admission?.id ?? null,
      billDate: new Date(),
      status: 'draft',
      generatedBy: userId,
    });
  }

  const gross = round2(p.unitPrice * p.quantity);

  // A dose given at the bedside is given to an admitted patient in the course
  // of their treatment, so it is part of the same composite supply as every
  // other ward medicine — and exempt for the same reason.
  const priced = resolver.price(
    {
      kind: 'medicine',
      hsnCode: p.hsnCode ?? null,
      itemRatePercent: p.taxPercent,
      itemTreatment: p.taxPercent > 0 ? 'taxable' : null,
      taxInclusive: true,
      patientAdmitted: true,
      issuedForTreatment: true,
    },
    { unitPrice: p.unitPrice, quantity: p.quantity },
  );
  const taxAmt = priced.money.taxAmount;

  await tx.billItem.create({
    data: {
      billId: bill.id,
      description: `${p.drugName} — NDPS bedside administration (bed ${p.bedNumber}), ${p.quantity} dose(s)`,
      category: 'pharmacy',
      quantity: p.quantity,
      unitPrice: p.unitPrice,
      ...billItemTaxFields(priced),
      referenceType: 'ndps_consumption',
      referenceId: p.ndpsTxnId,
      isAutoPulled: true,
    },
  });

  await tx.bill.update({
    where: { id: bill.id },
    data: {
      subtotal: { increment: gross },
      taxAmount: { increment: taxAmt },
      totalAmount: { increment: gross },
      patientPayableAmount: { increment: gross },
      balanceDue: { increment: gross },
    },
  });

  return { billId: bill.id, billNumber: bill.billNumber, charged: gross };
}

/** Adjust the live per-drug × location balance inside a transaction. */
async function adjustBalance(
  tx: any,
  tenantId: string,
  drugFormularyId: string,
  locationId: string,
  delta: number,
) {
  const existing = await tx.ndpsStockBalance.findFirst({
    where: { tenantId, drugFormularyId, locationId },
  });
  const current = existing?.quantity ?? 0;
  const next = current + delta;
  if (next < 0) {
    throw AppError.badRequest(
      `Insufficient narcotic stock at this location — only ${current} unit(s) available, need ${Math.abs(delta)}. ` +
        `Receive a Form 3C consignment into the vault and transfer stock to this location first.`,
    );
  }
  if (existing) {
    await tx.ndpsStockBalance.update({ where: { id: existing.id }, data: { quantity: next } });
  } else {
    await tx.ndpsStockBalance.create({
      data: { tenantId, drugFormularyId, locationId, quantity: next },
    });
  }
  return next;
}


/**
 * Take `qty` out of real batch stock, FEFO, and report which batch it came from.
 *
 * Narcotic quantity lives in DrugBatch now, so anything that consumes it must
 * decrement there too — otherwise the location breakdown and the stock would
 * drift apart again, which is exactly the split this unification removed.
 *
 * Returns null when the drug has no batch stock at all. That is not an error
 * here: the location balance is still authoritative for the statutory register,
 * and refusing a legally-recorded consumption because the batch side is behind
 * would be the wrong failure.
 */
async function drawFromBatches(
  tx: any,
  tenantId: string,
  drugFormularyId: string,
  qty: number,
): Promise<string | null> {
  const batches = await tx.drugBatch.findMany({
    where: {
      tenantId,
      drugId: drugFormularyId,
      quantityInStock: { gt: 0 },
      isExpired: false,
      isRecalled: false,
    },
    orderBy: [{ expiryDate: 'asc' }, { createdAt: 'asc' }],
  });
  let remaining = qty;
  let firstUsed: string | null = null;
  for (const b of batches) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, b.quantityInStock);
    await tx.drugBatch.update({
      where: { id: b.id },
      data: { quantityInStock: { decrement: take } },
    });
    // 349: NDPS consumption drawn from pharmacy batch stock.
    await recordDrugStockMovement(tx, {
      tenantId, drugId: drugFormularyId, drugBatchId: b.id, movementType: 'ndps', quantity: -take,
      referenceType: 'ndps_consumption',
    });
    firstUsed ??= b.id;
    remaining -= take;
  }
  return firstUsed;
}

/**
 * Step 1 — Form 3C inward. Receives a narcotic consignment into the Central
 * Vault, capturing the vendor's NDPS licence, the Form 3C consignment-note
 * number, transport details and gross weight. Stock is added to the vault (it is
 * implicitly "locked in the main safe" until transferred out via a dual-auth
 * challan).
 */
export async function receiveConsignment(
  tenantId: string,
  userId: string,
  roles: string[],
  data: {
    drugFormularyId: string;
    quantity: number;
    ndpsLicenseNumber: string;
    form3cNumber: string;
    transportDetails?: string;
    grossWeight?: string;
    supplierId?: string;
    batchNumber?: string;
    expiryDate?: string;
    notes?: string;
  },
) {
  assertNdpsAdmin(roles, 'receive an NDPS consignment');
  await assertNarcoticDrug(tenantId, data.drugFormularyId);
  if (data.quantity <= 0) throw AppError.badRequest('Quantity must be positive');
  const vault = await getOrCreateMainVault(tenantId);

  // A narcotic consignment is stock like any other, so it lands in DrugBatch —
  // which is what makes it visible to valuation, expiry alerts, recalls, the GST
  // report and the stock ledger. NdpsStockBalance then says only WHERE it is.
  // The batch number defaults to the Form 3C note number when the consignment
  // did not carry one, so a batch always has a traceable identity.
  const batchNumber = data.batchNumber?.trim() || `3C-${data.form3cNumber.trim()}`;
  const expiryDate = data.expiryDate
    ? new Date(data.expiryDate)
    : (() => {
        // The column is required. Two years is a placeholder to be corrected at
        // the next physical count, not a claim about this consignment.
        const d = new Date();
        d.setFullYear(d.getFullYear() + 2);
        return d;
      })();

  return prisma.$transaction(async (tx) => {
    // Re-use the batch when the same Form 3C note is received twice (a split
    // delivery), rather than creating a second batch with the same number.
    const existingBatch = await tx.drugBatch.findFirst({
      where: { tenantId, drugId: data.drugFormularyId, batchNumber },
      select: { id: true },
    });
    const batch = existingBatch
      ? await tx.drugBatch.update({
          where: { id: existingBatch.id },
          data: {
            quantityInStock: { increment: data.quantity },
            quantityReceived: { increment: data.quantity },
          },
        })
      : await tx.drugBatch.create({
          data: {
            tenantId,
            drugId: data.drugFormularyId,
            batchNumber,
            expiryDate,
            quantityInStock: data.quantity,
            quantityReceived: data.quantity,
            supplierId: data.supplierId ?? null,
          },
        });

    // 349: the Form 3C receipt into pharmacy batch stock.
    await recordDrugStockMovement(tx, {
      tenantId, drugId: data.drugFormularyId, drugBatchId: batch?.id, movementType: 'receipt',
      quantity: data.quantity, referenceType: 'ndps_inward', referenceId: batch?.id, performedBy: userId,
      notes: `NDPS inward ${batchNumber}`,
    });
    await adjustBalance(tx, tenantId, data.drugFormularyId, vault.id, data.quantity);
    return tx.ndpsTransaction.create({
      data: {
        tenantId,
        drugFormularyId: data.drugFormularyId,
        entryType: 'inward',
        quantity: data.quantity,
        toLocationId: vault.id,
        ndpsLicenseNumber: data.ndpsLicenseNumber,
        form3cNumber: data.form3cNumber,
        transportDetails: data.transportDetails ?? null,
        grossWeight: data.grossWeight ?? null,
        supplierId: data.supplierId ?? null,
        batchNumber,
        expiryDate,
        // Nullable by design: the register entry is the statutory record and
        // must exist even if the batch write did not come back.
        drugBatchId: batch?.id ?? null,
        recordedById: userId,
        notes: data.notes ?? null,
      },
    });
  });
}

/**
 * Internal NDPS transfer was REMOVED, not lost.
 *
 * It moved narcotic stock between locations by adjusting NdpsStockBalance — the
 * ledger that existed before narcotic stock was unified onto DrugBatch. Keeping
 * it alive after the NDPS page was merged into the stock-transfer board left a
 * second, UI-less write path that moved the OLD ledger while the board moved
 * batches: call both and the two disagree about how much morphine the hospital
 * holds.
 *
 * Moving a narcotic is now a stock transfer like any other, on the one board
 * that handles every schedule, with the same dual-custody rule ported into
 * `inventory/transfer-custody.ts`.
 *
 * Historical `entryType: 'transfer'` rows are untouched and still read by the
 * controlled register — deleting the writer must not erase what it already
 * wrote.
 */

/**
 * Step 3 — Form 3E patient consumption. Logs a bedside administration: drops the
 * sub-store inventory by the exact dose and records the mandatory audit fields a
 * drug inspector verifies — the prescribing doctor's NMC/State-Council number,
 * the patient's UHID and bed, and the medical justification (diagnosis).
 */
export async function recordConsumption(
  tenantId: string,
  userId: string,
  roles: string[],
  data: {
    drugFormularyId: string;
    fromLocationId: string;
    quantity: number;
    patientId: string;
    doctorRegNo: string;
    bedNumber: string;
    diagnosis: string;
    notes?: string;
  },
) {
  assertNdpsAdmin(roles, 'record NDPS consumption');
  const drug = await assertNarcoticDrug(tenantId, data.drugFormularyId);
  if (data.quantity <= 0) throw AppError.badRequest('Quantity must be positive');
  if (!data.doctorRegNo?.trim()) throw AppError.badRequest("The prescribing doctor's registration number is mandatory.");
  if (!data.bedNumber?.trim()) throw AppError.badRequest("The patient's bed number is mandatory.");
  if (!data.diagnosis?.trim()) throw AppError.badRequest('A medical justification (diagnosis) is mandatory.');

  const [location, patient] = await Promise.all([
    prisma.ndpsLocation.findFirst({ where: { id: data.fromLocationId, tenantId } }),
    prisma.patient.findFirst({ where: { id: data.patientId, tenantId }, select: { id: true } }),
  ]);
  if (!location) throw AppError.notFound('Sub-store location not found');
  if (!patient) throw AppError.notFound('Patient not found');

  // Read outside the transaction: the vault movement holds locks and must not
  // wait on a settings or master read.
  const resolver = await taxResolverFor(tenantId);

  return prisma.$transaction(async (tx) => {
    await adjustBalance(tx, tenantId, data.drugFormularyId, data.fromLocationId, -data.quantity);
    // Keep real stock in step with the register — see drawFromBatches above.
    const drugBatchId = await drawFromBatches(tx, tenantId, data.drugFormularyId, data.quantity);
    const txn = await tx.ndpsTransaction.create({
      data: {
        tenantId,
        drugFormularyId: data.drugFormularyId,
        drugBatchId,
        entryType: 'dispense',
        quantity: data.quantity,
        fromLocationId: data.fromLocationId,
        patientId: data.patientId,
        doctorRegNo: data.doctorRegNo.trim(),
        bedNumber: data.bedNumber.trim(),
        diagnosis: data.diagnosis.trim(),
        recordedById: userId,
        notes: data.notes ?? null,
      },
    });
    // Spec Step 3 — bill the dose to the patient's active IP ledger, atomically.
    const billing = await postConsumptionCharge(
      tx,
      tenantId,
      userId,
      {
        patientId: data.patientId,
        drugName: drug.drugName,
        unitPrice: Number(drug.price ?? 0),
        taxPercent: Number(drug.taxPercent ?? 0),
        hsnCode: (drug as any).hsnCode ?? null,
        quantity: data.quantity,
        bedNumber: data.bedNumber.trim(),
        ndpsTxnId: txn.id,
      },
      resolver,
    );
    return { ...txn, billing };
  });
}

/**
 * Non-clinical disposal (broken / spoiled / contaminated vial). Deducts from the
 * location's inventory and records a reason code, the police-complaint or
 * institutional-destruction reference, an evidence attachment and the executive
 * medical director's co-sign. Surfaces as a flagged line in Form 3H.
 */
export async function logDisposal(
  tenantId: string,
  userId: string,
  roles: string[],
  data: {
    drugFormularyId: string;
    locationId: string;
    quantity: number;
    reasonCode: string;
    referenceNumber: string;
    coSignById: string;
    attachmentUrl?: string;
    notes?: string;
  },
) {
  assertNdpsAdmin(roles, 'log an NDPS disposal');
  await assertNarcoticDrug(tenantId, data.drugFormularyId);
  if (data.quantity <= 0) throw AppError.badRequest('Quantity must be positive');
  if (!DISPOSAL_REASONS.has(data.reasonCode)) throw AppError.badRequest('Invalid disposal reason code');
  if (!data.referenceNumber?.trim()) {
    throw AppError.badRequest('A police-complaint / destruction reference number is mandatory.');
  }
  if (!data.coSignById || data.coSignById === userId) {
    throw AppError.badRequest("The medical director's co-sign is mandatory for a narcotic disposal.");
  }
  const location = await prisma.ndpsLocation.findFirst({ where: { id: data.locationId, tenantId } });
  if (!location) throw AppError.notFound('Location not found');

  return prisma.$transaction(async (tx) => {
    await adjustBalance(tx, tenantId, data.drugFormularyId, data.locationId, -data.quantity);
    // A destroyed vial leaves real stock as well as the register.
    const drugBatchId = await drawFromBatches(tx, tenantId, data.drugFormularyId, data.quantity);
    return tx.ndpsTransaction.create({
      data: {
        tenantId,
        drugFormularyId: data.drugFormularyId,
        drugBatchId,
        entryType: 'disposal',
        quantity: data.quantity,
        fromLocationId: data.locationId,
        reasonCode: data.reasonCode,
        referenceNumber: data.referenceNumber.trim(),
        attachmentUrl: data.attachmentUrl ?? null,
        coSignById: data.coSignById,
        recordedById: userId,
        notes: data.notes ?? null,
      },
    });
  });
}

/**
 * Step 4 — Form 3H daily close. For each narcotic drug computes
 * opening + received − dispensed − disposed = closing for the given date and
 * hard-writes one Form 3H row. Idempotent (re-running a date overwrites it). The
 * opening balance comes from the previous day's close, else is derived from the
 * current live total net of the day's movement.
 */
export async function runDailyClose(tenantId: string, dateStr?: string) {
  const day = dateStr ? new Date(dateStr) : new Date();
  const start = new Date(day); start.setHours(0, 0, 0, 0);
  const end = new Date(day); end.setHours(23, 59, 59, 999);
  const prevDay = new Date(start); prevDay.setDate(prevDay.getDate() - 1);

  const narcotics = await prisma.drugFormulary.findMany({
    where: { tenantId, isNarcotic: true },
    select: { id: true, drugName: true },
  });

  const rows = [] as any[];
  for (const drug of narcotics) {
    const [txns, prevClose, liveBalances] = await Promise.all([
      prisma.ndpsTransaction.findMany({
        where: { tenantId, drugFormularyId: drug.id, occurredAt: { gte: start, lte: end } },
        select: { entryType: true, quantity: true },
      }),
      prisma.ndpsDailyBalance.findFirst({
        where: { tenantId, drugFormularyId: drug.id, date: prevDay },
        select: { closingBalance: true },
      }),
      prisma.ndpsStockBalance.aggregate({
        where: { tenantId, drugFormularyId: drug.id },
        _sum: { quantity: true },
      }),
    ]);

    const received = txns.filter((t) => t.entryType === 'inward').reduce((s, t) => s + t.quantity, 0);
    const dispensed = txns.filter((t) => t.entryType === 'dispense').reduce((s, t) => s + t.quantity, 0);
    const disposed = txns.filter((t) => t.entryType === 'disposal').reduce((s, t) => s + t.quantity, 0);
    const liveTotal = liveBalances._sum.quantity ?? 0;
    // Opening: previous close if recorded, else back out today's net from the live total.
    const opening = prevClose ? prevClose.closingBalance : liveTotal - (received - dispensed - disposed);
    const closing = opening + received - dispensed - disposed;

    const existing = await prisma.ndpsDailyBalance.findFirst({
      where: { tenantId, drugFormularyId: drug.id, date: start },
    });
    const saved = existing
      ? await prisma.ndpsDailyBalance.update({
          where: { id: existing.id },
          data: { openingBalance: opening, received, dispensed, disposed, closingBalance: closing, closedAt: new Date() },
        })
      : await prisma.ndpsDailyBalance.create({
          data: { tenantId, drugFormularyId: drug.id, date: start, openingBalance: opening, received, dispensed, disposed, closingBalance: closing },
        });
    rows.push({ ...saved, drugName: drug.drugName });
  }

  logger.info({ tenantId, date: start, drugs: rows.length }, 'NDPS Form 3H daily close run');
  return { date: start, count: rows.length, rows };
}

/** Sign off a Form 3H row against the physical count (matched / variance). */
export async function verifyDailyBalance(
  tenantId: string,
  userId: string,
  roles: string[],
  id: string,
  physicalCount: number,
) {
  assertNdpsAdmin(roles, 'verify the NDPS daily account');
  const row = await prisma.ndpsDailyBalance.findFirst({ where: { id, tenantId } });
  if (!row) throw AppError.notFound('Daily account row not found');
  return prisma.ndpsDailyBalance.update({
    where: { id },
    data: { physicalCount, isVerified: true, verifiedById: userId },
  });
}

// ── Inspector Dashboard read models ─────────────────────────

/**
 * One-click physical-vs-digital: the live system balance of each narcotic drug
 * across the whole facility, broken down by where the vials are (vault + carts).
 */
export async function getStockByLocation(tenantId: string, drugFormularyId?: string) {
  const locations = await listLocations(tenantId);
  const locById = new Map(locations.map((l) => [l.id, l]));
  const balances = await prisma.ndpsStockBalance.findMany({
    where: { tenantId, ...(drugFormularyId ? { drugFormularyId } : {}), quantity: { gt: 0 } },
    include: { drug: { select: { id: true, drugName: true, strength: true } } },
  });

  // Real batch stock per drug. Narcotics live in DrugBatch now, so the register
  // and the shelf can be shown side by side — and any drift between them named
  // rather than hidden, which is the whole point of a physical-vs-digital check.
  const drugIds = [...new Set(balances.map((b) => b.drugFormularyId))];
  const batchTotals = drugIds.length
    ? await prisma.drugBatch.groupBy({
        by: ['drugId'],
        where: { tenantId, drugId: { in: drugIds }, isExpired: false, isRecalled: false },
        _sum: { quantityInStock: true },
      })
    : [];
  const batchByDrug = new Map(batchTotals.map((t) => [t.drugId, t._sum.quantityInStock ?? 0]));

  const byDrug = new Map<string, { drugId: string; drugName: string; strength: string | null; total: number; batchStock: number; variance: number; locations: Array<{ locationId: string; name: string; type: string; quantity: number }> }>();
  for (const b of balances) {
    const key = b.drugFormularyId;
    const cur = byDrug.get(key) ?? {
      drugId: key,
      drugName: b.drug?.drugName ?? '-',
      strength: b.drug?.strength ?? null,
      total: 0,
      batchStock: batchByDrug.get(key) ?? 0,
      variance: 0,
      locations: [],
    };
    const loc = locById.get(b.locationId);
    cur.total += b.quantity;
    cur.locations.push({ locationId: b.locationId, name: loc?.name ?? '-', type: loc?.type ?? 'sub_store', quantity: b.quantity });
    byDrug.set(key, cur);
  }
  // variance = register minus shelf. Zero once unified; anything else is a real
  // discrepancy somebody has to explain.
  for (const d of byDrug.values()) d.variance = d.total - d.batchStock;
  return { items: [...byDrug.values()].sort((a, b) => a.drugName.localeCompare(b.drugName)) };
}

/**
 * Statutory register listing for the Inspector Dashboard. formType maps to the
 * entry types: 3C → inward, 3E → dispense, disposal → disposal, else all.
 */
export async function getRegister(
  tenantId: string,
  query: { formType?: string; drugFormularyId?: string; fromDate?: string; toDate?: string },
) {
  const where: any = { tenantId };
  if (query.formType === '3C') where.entryType = 'inward';
  else if (query.formType === '3E') where.entryType = 'dispense';
  else if (query.formType === 'disposal') where.entryType = 'disposal';
  else if (query.formType === 'transfer') where.entryType = 'transfer';
  if (query.drugFormularyId) where.drugFormularyId = query.drugFormularyId;
  if (query.fromDate || query.toDate) {
    where.occurredAt = {};
    if (query.fromDate) where.occurredAt.gte = new Date(query.fromDate);
    if (query.toDate) where.occurredAt.lte = new Date(query.toDate);
  }

  const rows = await prisma.ndpsTransaction.findMany({
    where,
    orderBy: { occurredAt: 'desc' },
    take: 3000,
    include: { drug: { select: { drugName: true, strength: true } } },
  });

  // Resolve location + person names in one batch each.
  const locations = await prisma.ndpsLocation.findMany({ where: { tenantId }, select: { id: true, name: true } });
  const locName = new Map(locations.map((l) => [l.id, l.name]));
  const userIds = [...new Set(rows.flatMap((r) => [r.recordedById, r.counterpartyId, r.coSignById].filter(Boolean)))] as string[];
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  const userName = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName ?? ''}`.trim()]));
  const patientIds = [...new Set(rows.map((r) => r.patientId).filter(Boolean))] as string[];
  const patients = patientIds.length
    ? await prisma.patient.findMany({ where: { id: { in: patientIds } }, select: { id: true, mrn: true, firstName: true, lastName: true } })
    : [];
  const patientById = new Map(patients.map((p) => [p.id, p]));

  return {
    items: rows.map((r) => ({
      id: r.id,
      occurredAt: r.occurredAt,
      entryType: r.entryType,
      drugName: r.drug?.drugName ?? '-',
      strength: r.drug?.strength ?? null,
      quantity: r.quantity,
      from: r.fromLocationId ? locName.get(r.fromLocationId) ?? null : null,
      to: r.toLocationId ? locName.get(r.toLocationId) ?? null : null,
      recordedBy: userName.get(r.recordedById) ?? null,
      counterparty: r.counterpartyId ? userName.get(r.counterpartyId) ?? null : null,
      coSignBy: r.coSignById ? userName.get(r.coSignById) ?? null : null,
      // Form 3C
      ndpsLicenseNumber: r.ndpsLicenseNumber,
      form3cNumber: r.form3cNumber,
      transportDetails: r.transportDetails,
      grossWeight: r.grossWeight,
      batchNumber: r.batchNumber,
      // Form 3E
      patient: r.patientId ? (() => { const p = patientById.get(r.patientId!); return p ? { mrn: p.mrn, name: `${p.firstName} ${p.lastName ?? ''}`.trim() } : null; })() : null,
      doctorRegNo: r.doctorRegNo,
      bedNumber: r.bedNumber,
      diagnosis: r.diagnosis,
      // Disposal
      reasonCode: r.reasonCode,
      referenceNumber: r.referenceNumber,
      attachmentUrl: r.attachmentUrl,
      patientDoseId: r.patientDoseId,
      emarScheduleId: r.emarScheduleId,
      labelledQuantity: r.labelledQuantity,
      administeredQuantity: r.administeredQuantity,
      residualQuantity: r.residualQuantity,
      quantityUnit: r.quantityUnit,
      residualDisposition: r.residualDisposition,
      stockSource: r.stockSource,
      notes: r.notes,
    })),
    total: rows.length,
  };
}

/** Tenant/hospital identity block for the statutory PDF headers. */
export async function getTenantHeader(tenantId: string) {
  return prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { name: true, address: true, city: true, state: true, phone: true, email: true, licenseNumber: true },
  });
}

/** Bundle the register + tenant header for a Form 3C/3E/transfer/disposal PDF. */
export async function getRegisterExport(
  tenantId: string,
  query: { formType?: string; drugFormularyId?: string; fromDate?: string; toDate?: string },
) {
  const [tenant, reg] = await Promise.all([getTenantHeader(tenantId), getRegister(tenantId, query)]);
  return { tenant, items: reg.items, formType: query.formType ?? 'all', from: query.fromDate, to: query.toDate };
}

/** Bundle the daily accounts + tenant header for the Form 3H PDF. */
export async function getDailyExport(
  tenantId: string,
  query: { drugFormularyId?: string; fromDate?: string; toDate?: string },
) {
  const [tenant, daily] = await Promise.all([getTenantHeader(tenantId), getDailyBalances(tenantId, query)]);
  return { tenant, items: daily.items, from: query.fromDate, to: query.toDate };
}

/** Form 3H listing (daily accounts) for the Inspector Dashboard. */
export async function getDailyBalances(
  tenantId: string,
  query: { drugFormularyId?: string; fromDate?: string; toDate?: string },
) {
  const where: any = { tenantId };
  if (query.drugFormularyId) where.drugFormularyId = query.drugFormularyId;
  if (query.fromDate || query.toDate) {
    where.date = {};
    if (query.fromDate) where.date.gte = new Date(query.fromDate);
    if (query.toDate) where.date.lte = new Date(query.toDate);
  }
  const rows = await prisma.ndpsDailyBalance.findMany({
    where,
    orderBy: [{ date: 'desc' }],
    take: 2000,
    include: { drug: { select: { drugName: true, strength: true } } },
  });
  return {
    items: rows.map((r) => ({
      id: r.id,
      date: r.date,
      drugName: r.drug?.drugName ?? '-',
      strength: r.drug?.strength ?? null,
      openingBalance: r.openingBalance,
      received: r.received,
      dispensed: r.dispensed,
      disposed: r.disposed,
      closingBalance: r.closingBalance,
      physicalCount: r.physicalCount,
      isVerified: r.isVerified,
      variance: r.physicalCount != null ? r.physicalCount - r.closingBalance : null,
    })),
    total: rows.length,
  };
}
