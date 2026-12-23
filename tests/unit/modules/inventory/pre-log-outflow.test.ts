import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';

vi.mock('../../../../src/modules/inventory/inventory.reports.service', () => ({
  getExpiryWasteReport: vi.fn().mockResolvedValue({ summary: {}, expiringBatches: [] }),
  getDepartmentConsumptionReport: vi.fn().mockResolvedValue({
    departments: [{ departmentName: 'Pharmacy (drug sub-store)', totalQuantity: 1, totalCost: 60 }],
  }),
}));
vi.mock('../../../../src/modules/inventory/stock-valuation.service', () => ({
  getStockValuation: vi.fn().mockResolvedValue({
    basis: 'purchase_cost', basisLabel: '', asOf: '', itemCount: 0, units: 0, costValue: 0, retailValue: 0, byCategory: [],
  }),
}));

import {
  getInventoryDetailedReport,
  getConsumptionTransactions,
} from '../../../../src/modules/inventory/inventory.detailed-report.service';
import { getDepartmentConsumptionReport } from '../../../../src/modules/inventory/inventory.reports.service';
import { getStockTransactions } from '../../../../src/modules/inventory/inventory.service';
import { resetDrugStockMovementProbe } from '../../../../src/modules/pharmacy/pharmacy.stock-movement';

// ADMIN-349 (retest 16 Dec): a 13 Nov pharmacy sale made before the movement
// log started showed on Department consumption (read from dispensing records)
// but Detailed Analysis read the log only — Stock Out ₹0 / "No consumption".

const T = 'tenant-1';
const DRUG = '11111111-1111-4111-8111-111111111111';
const LOG_START = new Date('2026-12-01T04:00:00.000Z');
const drug = { id: DRUG, drugName: 'R2 Tablet', category: 'tablet', packSize: null, looseUnitLabel: null, unitOfMeasurement: 'tablet', dosageForm: 'tablet' };
const batch = { id: 'b1', batchNumber: 'R2-B1', purchasePrice: 60, drug };
const sale13Nov = {
  id: 'disp-1', billId: 'bill-1', drugBatchId: 'b1', quantityDispensed: 1, dispensedAt: new Date('2026-11-13T05:00:00.000Z'),
  drugBatch: batch, patient: { firstName: 'Asha', lastName: 'K', mrn: 'MRN-1' }, dispenser: { id: 'u1', firstName: 'Pharma', lastName: 'Cist' },
};

// The window filter a findMany received, applied the way Postgres would.
const inWindow = (w: any, d: Date) => (!w?.gte || d >= w.gte) && (!w?.lt || d < w.lt) && (!w?.lte || d <= w.lte);

beforeEach(() => {
  for (const m of [
    prisma.drugStockMovement.findMany, prisma.drugStockMovement.count, prisma.drugStockMovement.aggregate,
    prisma.dispensingRecord.findMany, prisma.dispensingRecord.count, prisma.bill.findMany,
    prisma.drugBatch.findMany, prisma.drugReturn.findMany, prisma.stockTransfer.findMany, prisma.stockTransfer.count,
    prisma.stockTransaction.findMany, prisma.stockTransaction.count, prisma.drugFormulary.findMany, prisma.drugFormulary.findFirst,
  ] as any[]) m.mockReset();
  resetDrugStockMovementProbe(true);
  (prisma.drugStockMovement.aggregate as any).mockResolvedValue({ _min: { createdAt: LOG_START } });
  (prisma.drugStockMovement.findMany as any).mockResolvedValue([]);
  (prisma.drugStockMovement.count as any).mockResolvedValue(0);
  (prisma.dispensingRecord.findMany as any).mockImplementation(async (args: any) =>
    [sale13Nov].filter((d) => inWindow(args?.where?.dispensedAt, d.dispensedAt)),
  );
  (prisma.dispensingRecord.count as any).mockImplementation(async (args: any) =>
    [sale13Nov].filter((d) => inWindow(args?.where?.dispensedAt, d.dispensedAt)).length,
  );
  (prisma.bill.findMany as any).mockResolvedValue([{ id: 'bill-1', billNumber: 'PH-20261113-0001' }]);
  (prisma.drugBatch.findMany as any).mockResolvedValue([]);
  (prisma.drugReturn.findMany as any).mockResolvedValue([]);
  (prisma.stockTransfer.findMany as any).mockResolvedValue([]);
  (prisma.stockTransfer.count as any).mockResolvedValue(0);
  (prisma.stockTransaction.findMany as any).mockResolvedValue([]);
  (prisma.stockTransaction.count as any).mockResolvedValue(0);
  (prisma.drugFormulary.findMany as any).mockResolvedValue([]);
  (prisma.drugFormulary.findFirst as any).mockResolvedValue({ drugName: 'R2 Tablet', unitOfMeasurement: 'tablet' });
});

describe('Detailed Analysis counts pharmacy sales made before the movement log', () => {
  const nov = { fromDate: '2026-11-01', toDate: '2026-11-30' };

  it('Stock Out, the movement summary and Top consumed include the 13 Nov sale', async () => {
    const r = await getInventoryDetailedReport(T, nov);
    expect(r.movements.stockOut).toEqual({ qty: 1, value: 60 });
    expect(r.topConsumed).toEqual([
      expect.objectContaining({ kind: 'drug', refId: DRUG, itemName: 'R2 Tablet', qty: 1, value: 60, transactions: 1 }),
    ]);
    // …and now agrees with Department consumption on the same report.
    expect(r.departments[0]).toMatchObject({ quantity: 1, cost: 60 });
  });

  it('its drill-down reconciles and names the PH bill, batch and date', async () => {
    const r = await getInventoryDetailedReport(T, nov);
    const drill = await getConsumptionTransactions(T, { ...nov, kind: 'drug', refId: DRUG });
    expect(drill.totals).toEqual({ transactions: 1, qty: r.topConsumed[0].qty, value: r.topConsumed[0].value });
    expect(drill.rows[0]).toMatchObject({
      documentNumber: 'PH-20261113-0001', batchNumber: 'R2-B1', quantity: 1, value: 60,
      date: sale13Nov.dispensedAt,
    });
  });

  it('does not rebuild (or double count) anything once the log has started', async () => {
    const dec = { fromDate: '2026-12-02', toDate: '2026-12-10' };
    (prisma.drugStockMovement.findMany as any).mockResolvedValue([
      { drugId: DRUG, movementType: 'sale', quantity: -2, unitCost: 60, createdAt: new Date('2026-12-05T05:00:00.000Z') },
    ]);
    (prisma.drugFormulary.findMany as any).mockResolvedValue([drug]);
    const r = await getInventoryDetailedReport(T, dec);
    expect(r.movements.stockOut).toEqual({ qty: 2, value: 120 });
    expect(prisma.dispensingRecord.findMany).not.toHaveBeenCalled();
  });

  it('asks Department consumption for the same India-time window', async () => {
    await getInventoryDetailedReport(T, nov);
    expect(getDepartmentConsumptionReport).toHaveBeenLastCalledWith(T, {
      fromDate: '2026-10-31T18:30:00.000Z',
      toDate: '2026-11-30T18:29:59.999Z',
    });
  });
});

describe('Stock Out history', () => {
  it('lists the pre-log sale with its bill number, for a one-day India-time filter', async () => {
    const r = await getStockTransactions(T, { transactionType: 'stock_out', fromDate: '2026-11-13', toDate: '2026-11-13', page: 1, limit: 50 } as any);
    expect(r.total).toBe(1);
    expect(r.transactions[0]).toMatchObject({
      source: 'pharmacy', transactionType: 'stock_out', quantity: 1, batchNumber: 'R2-B1',
      referenceType: 'pharmacy_sale', documentNumber: 'PH-20261113-0001', reconstructed: true,
      inventoryItem: expect.objectContaining({ itemName: 'R2 Tablet' }),
    });
    // 13 Nov in India, not UTC midnight to UTC midnight (which is no time at all).
    const where = (prisma.stockTransaction.findMany as any).mock.calls[0][0].where;
    expect(where.createdAt).toEqual({
      gte: new Date('2026-11-12T18:30:00.000Z'),
      lte: new Date('2026-11-13T18:29:59.999Z'),
    });
  });

  it('is truly empty for a period with no outflow', async () => {
    const r = await getStockTransactions(T, { transactionType: 'stock_out', fromDate: '2026-11-14', toDate: '2026-11-20', page: 1, limit: 50 } as any);
    expect(r).toMatchObject({ total: 0, transactions: [] });
  });

  it('reads the same logged movements Detailed Analysis counts as stock out (not adjustments)', async () => {
    await getStockTransactions(T, { transactionType: 'stock_out', page: 1, limit: 50 } as any);
    const where = (prisma.drugStockMovement.findMany as any).mock.calls[0][0].where;
    expect(where).toMatchObject({ quantity: { lt: 0 }, movementType: { notIn: ['receipt', 'adjustment'] } });
  });

  it('names the bill of a logged sale too', async () => {
    (prisma.drugStockMovement.findMany as any).mockResolvedValue([
      { id: 'm1', drugId: DRUG, drugBatchId: 'b1', movementType: 'sale', quantity: -1, referenceType: 'pharmacy_sale', referenceId: 'bill-9', notes: null, party: null, unitCost: 60, performedBy: null, createdAt: new Date('2026-12-05T05:00:00.000Z') },
    ]);
    (prisma.drugStockMovement.count as any).mockResolvedValue(1);
    (prisma.drugBatch.findMany as any).mockResolvedValue([{ id: 'b1', batchNumber: 'R2-B1', drug }]);
    (prisma.bill.findMany as any).mockResolvedValue([{ id: 'bill-9', billNumber: 'PH-20261205-0003' }]);
    const r = await getStockTransactions(T, { transactionType: 'stock_out', fromDate: '2026-12-05', toDate: '2026-12-05', page: 1, limit: 50 } as any);
    expect(r.transactions[0]).toMatchObject({ documentNumber: 'PH-20261205-0003', batchNumber: 'R2-B1', reconstructed: false });
  });
});
