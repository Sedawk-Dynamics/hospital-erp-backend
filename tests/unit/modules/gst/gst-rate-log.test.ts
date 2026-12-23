import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import {
  itemChangeFromAudit, itemChangeLogStart, pickRateChangeReason, recordItemRateChange, recordItemRateChanges,
} from '../../../../src/modules/gst/gst-rate-log';
import { seedDrugGstClassification } from '../../../../src/seeds/drug-gst-classification';
import { updateFormularyItem } from '../../../../src/modules/pharmacy/pharmacy.service';
import { updateServiceTariff } from '../../../../src/modules/billing/billing.service';

const TENANT = 'tenant-1';

beforeEach(() => {
  vi.clearAllMocks();
});

/** The audit row's reason, once the fire-and-forget write has landed. */
async function loggedReason(): Promise<string | null> {
  await vi.waitFor(() => expect(prisma.gstItemRateChange.create).toHaveBeenCalled());
  return (prisma.gstItemRateChange.create as any).mock.calls[0][0].data.reason;
}

describe('pickRateChangeReason (gap 279 / 263)', () => {
  it('prefers gstChangeReason, then gstRateReason, then the fallback', () => {
    expect(pickRateChangeReason({ gstChangeReason: 'Notification 05/2026', gstRateReason: 'x' }, 'f')).toBe('Notification 05/2026');
    expect(pickRateChangeReason({ gstRateReason: '  Supplier invoice at 12%  ' }, 'f')).toBe('Supplier invoice at 12%');
    expect(pickRateChangeReason({ gstChangeReason: '  ', gstRateReason: null }, 'fallback')).toBe('fallback');
    expect(pickRateChangeReason(undefined, 'fallback')).toBe('fallback');
  });
});

describe('recordItemRateChange', () => {
  it('stores the given reason against the change', async () => {
    await recordItemRateChange({
      tenantId: TENANT, itemType: 'drug', itemId: 'd1', itemName: 'QALOC20',
      before: { rate: 5, code: '3004', treatment: 'taxable' },
      after: { rate: 12, code: '3004', treatment: 'taxable' },
      reason: 'Rate revised per supplier', changedBy: 'u1',
    });
    expect((prisma.gstItemRateChange.create as any).mock.calls[0][0].data).toMatchObject({
      previousRate: 5, newRate: 12, action: 'update', reason: 'Rate revised per supplier',
    });
  });
});

describe('save paths pass the typed reason into the audit row', () => {
  it('formulary drug edit records the form\'s gstRateReason, not the generic text', async () => {
    // Not under 3004: a 3004 medicine may only be 5% (or 0% if named in
    // Annexure I), and this test is about the logged reason, not the rate rule.
    const existing = {
      id: 'd1', tenantId: TENANT, drugName: 'QALOC20', category: 'drug', taxPercent: 5,
      hsnCode: '9018', gstTreatment: 'taxable', gtin: null, casePackGtin: null,
    };
    (prisma.drugFormulary.findFirst as any).mockResolvedValue(existing);
    (prisma.drugFormulary.update as any).mockResolvedValue({ ...existing, taxPercent: 12 });

    await updateFormularyItem(TENANT, ['admin'], 'd1', {
      taxPercent: 12, gstRateReason: 'Supplier bills it at 12%',
    } as any);

    expect(await loggedReason()).toBe('Supplier bills it at 12%');
  });

  it('service tariff edit records gstChangeReason or, failing that, gstRateReason', async () => {
    const existing = {
      id: 's1', tenantId: TENANT, serviceName: 'QALOC20 Room', serviceCode: 'R1', category: 'room',
      gstRatePercent: 0, sacCode: '999311', gstTreatment: 'exempt', isCosmetic: false,
      gstApproved: false, gstEffectiveFrom: null,
    };
    (prisma.serviceTariff.findFirst as any).mockResolvedValue(existing);
    (prisma.serviceTariff.update as any).mockResolvedValue({ ...existing, gstRatePercent: 5, gstTreatment: 'taxable' });

    await updateServiceTariff(TENANT, 's1', {
      taxRate: 5, gstTreatment: 'taxable', gstRateReason: 'Room rent above ₹5,000',
    } as any);

    expect(await loggedReason()).toBe('Room rent above ₹5,000');
  });
});

// Gap item 279: older changes recovered from the general audit log.
describe('itemChangeFromAudit', () => {
  const entry = (over: Record<string, unknown> = {}) => ({
    tenantId: 't1', entityType: 'drug_formulary', entityId: 'd1', action: 'update', userId: 'u1',
    createdAt: new Date('2026-10-02T05:00:00Z'),
    oldValues: { drugName: 'R2 Syrup', taxPercent: 5, hsnCode: '3004', gstTreatment: 'taxable' },
    newValues: { drugName: 'R2 Syrup', taxPercent: 18, hsnCode: '3004', gstTreatment: 'taxable' },
    ...over,
  });

  it('recovers a drug rate change with its date and user', () => {
    expect(itemChangeFromAudit(entry())).toMatchObject({
      itemType: 'drug', itemId: 'd1', itemName: 'R2 Syrup', changedBy: 'u1', changedAt: new Date('2026-10-02T05:00:00Z'),
      before: { rate: 5, code: '3004' }, after: { rate: 18, code: '3004' }, reason: 'Recovered from the audit log',
    });
  });

  it('reads a service edit and a create', () => {
    const r = itemChangeFromAudit(entry({
      entityType: 'service_tariff', action: 'create', oldValues: null,
      newValues: { serviceName: 'Facial', gstRatePercent: 18, sacCode: '999722', gstTreatment: 'taxable' },
    }));
    expect(r).toMatchObject({ itemType: 'service', itemName: 'Facial', before: null, after: { rate: 18, code: '999722', treatment: 'taxable' } });
  });

  it('ignores an edit that did not touch the GST fields, or touched only one side of them', () => {
    expect(itemChangeFromAudit(entry({ newValues: { drugName: 'R2 Syrup', price: 120 } }))).toBeNull();
    expect(itemChangeFromAudit(entry({ newValues: { taxPercent: 5 } }))).toBeNull();
    expect(itemChangeFromAudit(entry({ entityType: 'patient' }))).toBeNull();
    expect(itemChangeFromAudit(entry({ action: 'merge' }))).toBeNull();
  });
});

describe('recordItemRateChanges and the log start', () => {
  it('writes only the rows that changed', async () => {
    (prisma.gstItemRateChange.createMany as any).mockResolvedValue({ count: 1 });
    const same = { rate: 5, code: '3004', treatment: 'taxable' };
    const n = await recordItemRateChanges([
      { tenantId: 't1', itemType: 'drug', itemId: 'a', before: same, after: same, reason: 'x' },
      { tenantId: 't1', itemType: 'drug', itemId: 'b', before: { ...same, code: null }, after: same, reason: 'x' },
    ]);
    expect(n).toBe(1);
    expect((prisma.gstItemRateChange.createMany as any).mock.calls[0][0].data.map((d: any) => d.itemId)).toEqual(['b']);
  });

  it('says when the log starts', async () => {
    (prisma.gstItemRateChange.findFirst as any).mockResolvedValue({ changedAt: new Date('2026-10-02T05:00:00Z') });
    expect(await itemChangeLogStart('t1')).toEqual(new Date('2026-10-02T05:00:00Z'));
  });
});

describe('the medicine GST classifier at start-up', () => {
  it('logs each hospital drug it fills in', async () => {
    const db: any = {
      drugMaster: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
      drugFormulary: {
        findMany: vi.fn()
          .mockResolvedValueOnce([{ id: 'd1', tenantId: 't1', drugName: 'Paracetamol 500 mg Tablet', genericName: 'Paracetamol',
            composition: 'Paracetamol 500 mg', hsnCode: null, taxPercent: null, gstTreatment: null, gstTreatmentSource: null }])
          .mockResolvedValueOnce([]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    (prisma.gstItemRateChange.createMany as any).mockResolvedValue({ count: 1 });
    await seedDrugGstClassification(db);
    const rows = (prisma.gstItemRateChange.createMany as any).mock.calls.flatMap((c: any[]) => c[0].data);
    expect(rows).toEqual([expect.objectContaining({
      tenantId: 't1', itemType: 'drug', itemId: 'd1', previousCode: null, previousRate: null,
      reason: 'Filled in by the medicine GST classifier (GST notification rules)',
    })]);
    expect(rows[0].newCode).toBeTruthy();
  });
});
