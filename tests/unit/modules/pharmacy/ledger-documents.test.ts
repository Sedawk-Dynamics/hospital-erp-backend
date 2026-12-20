import { describe, it, expect, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import { buildStockLedger, resetDrugStockMovementProbe } from '../../../../src/modules/pharmacy/pharmacy.stock-movement';
import { getWardLedger } from '../../../../src/modules/pharmacy/pharmacy.service';

// ADMIN-349 (retest 16 Dec): the 13 Nov pharmacy sale had no PH document
// number on the ledger, and a ward "received" row named no transfer.

const T = 'tenant-1';
const drug = { id: 'd1', drugName: 'R2 Tablet', category: 'tablet', unitOfMeasurement: 'tablet' };
const batch = { id: 'b1', batchNumber: 'R2-B1', purchasePrice: 60, drug };

beforeEach(() => {
  for (const m of [
    prisma.drugStockMovement.findMany, prisma.drugStockMovement.aggregate, prisma.drugBatch.findMany,
    prisma.drugBatch.aggregate, prisma.dispensingRecord.findMany, prisma.drugReturn.findMany,
    prisma.stockTransfer.findMany, prisma.bill.findMany, prisma.user.findMany, prisma.wardStockLedger.findMany,
    prisma.patient.findMany, prisma.medicationIndent.findMany,
  ] as any[]) m.mockReset();
  resetDrugStockMovementProbe(true);
  (prisma.drugBatch.findMany as any).mockResolvedValue([]);
  (prisma.drugReturn.findMany as any).mockResolvedValue([]);
  (prisma.stockTransfer.findMany as any).mockResolvedValue([]);
  (prisma.dispensingRecord.findMany as any).mockResolvedValue([]);
  (prisma.bill.findMany as any).mockResolvedValue([]);
  (prisma.user.findMany as any).mockResolvedValue([]);
  (prisma.patient.findMany as any).mockResolvedValue([]);
  (prisma.medicationIndent.findMany as any).mockResolvedValue([]);
});

describe('Pharmacy Stock Ledger — document numbers', () => {
  const live = (n: number) =>
    (prisma.drugBatch.aggregate as any).mockImplementation(async (args: any) =>
      args?.where?.isExpired ? { _sum: { quantityInStock: 0 } } : { _sum: { quantityInStock: n } },
    );

  it('a sale and a transfer from before the log carry their PH bill / ST transfer number, and the ledger balances', async () => {
    // The log started 1 Dec: November is rebuilt from the documents.
    (prisma.drugStockMovement.findMany as any).mockResolvedValue([]);
    (prisma.drugStockMovement.aggregate as any).mockImplementation(async (args: any) =>
      args?._min ? { _min: { createdAt: new Date('2026-12-01T04:00:00.000Z') } } : { _sum: { quantity: -3 } },
    );
    (prisma.dispensingRecord.findMany as any).mockResolvedValue([
      {
        id: 'disp-1', billId: 'bill-1', drugBatchId: 'b1', quantityDispensed: 1, dispensedAt: new Date('2026-11-13T05:00:00.000Z'),
        drugBatch: batch, patient: { firstName: 'Asha', lastName: 'K', mrn: 'MRN-1' }, dispenser: { firstName: 'Pharma', lastName: 'Cist' },
      },
    ]);
    (prisma.bill.findMany as any).mockResolvedValue([{ id: 'bill-1', billNumber: 'PH-20261113-0001' }]);
    (prisma.stockTransfer.findMany as any).mockResolvedValue([
      {
        id: 'tr-1', transferNumber: 'ST-20261113-0001', drugBatchId: 'b1', quantityTransferred: 4, status: 'received',
        dispatchedAt: new Date('2026-11-13T06:00:00.000Z'), drugBatch: batch, toWard: { name: 'General Ward' },
      },
    ]);
    live(20);

    const r = await buildStockLedger(T, { fromDate: '2026-11-01', toDate: '2026-11-30', drugId: 'd1' });
    const sale = r.entries.find((e) => e.movementType === 'sale')!;
    expect(sale).toMatchObject({
      documentNumber: 'PH-20261113-0001', drugName: 'R2 Tablet', batchNumber: 'R2-B1', quantityOut: 1, reconstructed: true,
    });
    expect(sale.party).toContain('Asha K');
    const transfer = r.entries.find((e) => e.movementType === 'transfer_out')!;
    expect(transfer).toMatchObject({ documentNumber: 'ST-20261113-0001', quantityOut: 4, party: 'General Ward' });

    // 3 more left after November: on 30 Nov there were 23. Opening + in − out = closing.
    const s = r.summary;
    expect(s.closingStock).toBe(23);
    expect(s.openingStock + s.totalIn - s.totalOut).toBe(s.closingStock);
    expect(s.totalOut).toBe(5);
    expect(r.entries[r.entries.length - 1].balance).toBe(s.openingStock - 1);
    expect(r.entries[0].balance).toBe(s.closingStock);
  });

  it('a logged sale names its bill even when the row also names a party; a logged transfer its number', async () => {
    const day = new Date('2026-12-05T05:00:00.000Z');
    (prisma.drugStockMovement.findMany as any).mockResolvedValue([
      { id: 'm1', drugId: 'd1', drugBatchId: 'b1', movementType: 'sale', quantity: -1, referenceType: 'pharmacy_sale', referenceId: 'bill-9', party: 'Walk-in', notes: null, createdAt: day },
      { id: 'm2', drugId: 'd1', drugBatchId: 'b1', movementType: 'transfer_out', quantity: -2, referenceType: 'stock_transfer', referenceId: 'tr-9', party: 'Ward A', notes: null, createdAt: day },
      { id: 'm3', drugId: 'd1', drugBatchId: 'b1', movementType: 'adjustment', quantity: -1, referenceType: 'stock_adjustment', referenceId: 'b1', party: null, notes: 'breakage', createdAt: day },
    ]);
    (prisma.drugStockMovement.aggregate as any).mockImplementation(async (args: any) =>
      args?._min ? { _min: { createdAt: new Date('2026-11-01T00:00:00.000Z') } } : { _sum: { quantity: 0 } },
    );
    (prisma.drugBatch.findMany as any).mockResolvedValue([{ id: 'b1', batchNumber: 'R2-B1', drug }]);
    (prisma.bill.findMany as any).mockResolvedValue([{ id: 'bill-9', billNumber: 'PH-20261205-0003', patient: null }]);
    (prisma.stockTransfer.findMany as any).mockResolvedValue([{ id: 'tr-9', transferNumber: 'ST-20261205-0001' }]);
    live(10);

    const r = await buildStockLedger(T, { fromDate: '2026-12-01', toDate: '2026-12-18' });
    const byId = new Map(r.entries.map((e) => [e.id, e]));
    expect(byId.get('m1')!.documentNumber).toBe('PH-20261205-0003');
    expect(byId.get('m2')!.documentNumber).toBe('ST-20261205-0001');
    // A reason is not a document number.
    expect(byId.get('m3')!.documentNumber).toBeNull();
    expect(r.summary.closingStock).toBe(r.summary.liveStock);
  });
});

describe('Ward ledger — document numbers', () => {
  const at = new Date('2026-11-13T06:00:00.000Z');
  beforeEach(() => {
    (prisma.drugBatch.findMany as any).mockResolvedValue([{ id: 'b1', batchNumber: 'R2-B1', drug: { drugName: 'R2 Tablet', category: 'tablet' } }]);
  });

  it('a received row names its transfer, from the reason or by matching the transfer; a dispensed row its bill', async () => {
    (prisma.wardStockLedger.findMany as any).mockResolvedValue([
      { id: 'w1', movementType: 'received', drugBatchId: 'b1', quantity: 4, billId: null, patientId: null, reason: 'Stock transfer ST-20261113-0001', createdAt: at },
      // Written before the transfer flow recorded its number.
      { id: 'w2', movementType: 'received', drugBatchId: 'b1', quantity: 6, billId: null, patientId: null, reason: null, createdAt: at },
      { id: 'w3', movementType: 'dispensed', drugBatchId: 'b1', quantity: 1, billId: 'bill-1', patientId: null, reason: null, createdAt: at },
      // A direct issue from the central pharmacy has no document.
      { id: 'w4', movementType: 'received', drugBatchId: 'b1', quantity: 9, billId: null, patientId: null, reason: null, createdAt: at },
    ]);
    (prisma.stockTransfer.findMany as any).mockResolvedValue([
      { transferNumber: 'ST-20261112-0002', drugBatchId: 'b1', quantityTransferred: 6, receivedAt: new Date(at.getTime() + 1000), dispatchedAt: null },
    ]);
    (prisma.bill.findMany as any).mockResolvedValue([{ id: 'bill-1', billNumber: 'PH-20261113-0001' }]);

    const r = await getWardLedger(T, { wardId: 'ward-1' });
    const doc = Object.fromEntries(r.items.map((i: any) => [i.id, i.documentNumber]));
    expect(doc).toEqual({
      w1: 'ST-20261113-0001',
      w2: 'ST-20261112-0002',
      w3: 'PH-20261113-0001',
      w4: null,
    });
    expect((prisma.stockTransfer.findMany as any).mock.calls[0][0].where).toMatchObject({ tenantId: T, toWardId: 'ward-1' });
  });
});
