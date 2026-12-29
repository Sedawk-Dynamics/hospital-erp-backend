import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import { getGstr1Amendments } from '../../../../src/modules/gst/gst-reports.amendments';

const TENANT = 'tenant-1';
const CTIN = '24AAACC1206D1ZM';

// What the file builder would return TODAY for a period being compared. Set
// per test; the amendment is whatever this disagrees with in the snapshot.
let today: Record<string, unknown> = {};

vi.mock('../../../../src/modules/gst/gst-reports.gstr1-json', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    buildGstr1Json: vi.fn(async () => ({ json: today, warnings: [] })),
  };
});

const inv = (o: Record<string, unknown> = {}) => ({
  inum: 'TI/1', idt: '03-09-2026', val: 10_000, pos: '27',
  itms: [{ num: 1, itm_det: { rt: 5, txval: 10_000, camt: 250, samt: 250, iamt: 0, csamt: 0 } }],
  ...o,
});

/** A filed period whose snapshot carries the document sections. */
function filedPeriod(sections: Record<string, unknown>, o: Record<string, unknown> = {}) {
  return {
    id: 'f1', returnPeriod: '092026',
    periodFrom: new Date('2026-09-01T00:00:00Z'),
    periodTo: new Date('2026-09-30T00:00:00Z'),
    filedAt: new Date('2026-10-05T00:00:00Z'),
    lockedAt: null,
    snapshot: { capturedAt: '2026-10-05', gstr1Json: sections },
    ...o,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  today = {};
  (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([]);
});

describe('getGstr1Amendments', () => {
  // An amendment is a change to a return that has already gone in. Until one
  // has, corrections are simply edits — and saying "0 amendments" would imply
  // the question had been asked and answered.
  it('distinguishes having nothing to amend from having filed nothing', async () => {
    const out = await getGstr1Amendments(TENANT);
    expect(out.summary.amendments).toBe(0);
    expect(out.note).toMatch(/No period has been filed yet/);
  });

  // The difference between "nothing changed" and "nothing to compare against"
  // is the whole value of this report.
  it('refuses to call a period clean when its snapshot cannot be compared', async () => {
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
      { ...filedPeriod({}), snapshot: { capturedAt: '2026-10-05' } },
    ]);
    const out = await getGstr1Amendments(TENANT);
    expect(out.summary.comparablePeriods).toBe(0);
    expect(out.periods[0].comparable).toBe(false);
    expect(out.periods[0].note).toMatch(/nothing to compare against/);
    expect(out.note).toMatch(/predates the document-level snapshot/);
  });

  it('reports nothing when today still matches what went in', async () => {
    const sections = { b2b: [{ ctin: CTIN, inv: [inv()] }], b2cs: [], cdnr: [] };
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([filedPeriod(sections)]);
    today = sections;
    const out = await getGstr1Amendments(TENANT);
    expect(out.summary.amendments).toBe(0);
    expect(out.note).toMatch(/still matches what went in/);
  });

  describe('table 9A — B2B invoices', () => {
    it('finds an invoice whose value has moved since filing', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [{ ctin: CTIN, inv: [inv()] }], b2cs: [], cdnr: [] }),
      ]);
      today = { b2b: [{ ctin: CTIN, inv: [inv({ val: 11_000 })] }], b2cs: [], cdnr: [] };
      const out = await getGstr1Amendments(TENANT);
      expect(out.summary.table9A).toBe(1);
      expect(out.rows[0]).toMatchObject({
        table: '9A', change: 'amended', originalNumber: 'TI/1',
        filedValue: 10_000, currentValue: 11_000, difference: 1000,
      });
    });

    // The pair the portal matches on is the ORIGINAL number and date; the rest
    // of the entry is the invoice as it stands today.
    it('tags the amendment with the number and date it was filed under', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [{ ctin: CTIN, inv: [inv()] }], b2cs: [], cdnr: [] }),
      ]);
      today = { b2b: [{ ctin: CTIN, inv: [inv({ val: 11_000 })] }], b2cs: [], cdnr: [] };
      const out = await getGstr1Amendments(TENANT);
      expect(out.sections.b2ba).toEqual([
        { ctin: CTIN, inv: [expect.objectContaining({ val: 11_000, oinum: 'TI/1', oidt: '03-09-2026' })] },
      ]);
    });

    it('notices a change in tax even where the invoice value did not move', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [{ ctin: CTIN, inv: [inv()] }], b2cs: [], cdnr: [] }),
      ]);
      today = {
        b2b: [{ ctin: CTIN, inv: [inv({ itms: [{ num: 1, itm_det: { rt: 18, txval: 10_000, camt: 900, samt: 900 } }] })] }],
        b2cs: [], cdnr: [],
      };
      const out = await getGstr1Amendments(TENANT);
      expect(out.rows[0]).toMatchObject({ table: '9A', filedTax: 500, currentTax: 1800, difference: 0 });
    });

    it('calls out a recipient GSTIN that has changed, and says so', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [{ ctin: CTIN, inv: [inv()] }], b2cs: [], cdnr: [] }),
      ]);
      today = { b2b: [{ ctin: '29AAACC1206D1ZM', inv: [inv()] }], b2cs: [], cdnr: [] };
      const out = await getGstr1Amendments(TENANT);
      expect(out.rows[0].reason).toMatch(/recipient GSTIN changed/);
    });

    // There is nothing to amend it TO, and a fabricated zero-value invoice
    // with empty rate blocks is a row the portal rejects.
    it('reports a vanished invoice but keeps it out of the file', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [{ ctin: CTIN, inv: [inv()] }], b2cs: [], cdnr: [] }),
      ]);
      today = { b2b: [], b2cs: [], cdnr: [] };
      const out = await getGstr1Amendments(TENANT);
      expect(out.rows[0]).toMatchObject({ change: 'removed', currentValue: null, difference: -10_000 });
      expect(out.sections.b2ba).toEqual([]);
      // A person reads this, so the period is a month, not the portal code (gap item 310).
      expect(out.sections.vanished).toEqual(['TI/1 (Sep 2026)']);
      // Gap item 281: A-13 reads the same headline and status as C-6.
      expect(out.periods[0]).toMatchObject({ status: expect.stringMatching(/^filed_/), filed: expect.objectContaining({ outwardTax: expect.any(Number) }) });
    });

    // Not an amendment: there is no original row to replace, so it goes into
    // the current return's ordinary b2b section instead.
    it('flags a late invoice as missing from the return rather than as an amendment', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [], b2cs: [], cdnr: [] }),
      ]);
      today = { b2b: [{ ctin: CTIN, inv: [inv()] }], b2cs: [], cdnr: [] };
      const out = await getGstr1Amendments(TENANT);
      expect(out.rows[0]).toMatchObject({ change: 'added', filedValue: null });
      expect(out.rows[0].reason).toMatch(/missing invoice rather than an amendment/);
      expect(out.sections.b2ba).toEqual([]);
    });
  });

  describe('table 10 — B2C, amended in aggregate', () => {
    const b2cs = (o: Record<string, unknown> = {}) => ({
      sply_ty: 'INTRA', pos: '27', typ: 'OE', rt: 5, txval: 1000,
      camt: 25, samt: 25, iamt: 0, csamt: 0, ...o,
    });

    it('compares the total for the state and rate, not the bills behind it', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [], b2cs: [b2cs()], cdnr: [] }),
      ]);
      today = { b2b: [], b2cs: [b2cs({ txval: 1500 })], cdnr: [] };
      const out = await getGstr1Amendments(TENANT);
      expect(out.rows[0]).toMatchObject({ table: '10', originalNumber: '27 @ 5%', difference: 500 });
      expect(out.sections.b2csa[0]).toMatchObject({ txval: 1500, omon: '092026' });
    });

    // Unlike an invoice, an aggregate of zero is a legitimate figure — it is
    // how the portal is told the supplies were removed.
    it('declares a row that has gone to nothing, at zero', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [], b2cs: [b2cs()], cdnr: [] }),
      ]);
      today = { b2b: [], b2cs: [], cdnr: [] };
      const out = await getGstr1Amendments(TENANT);
      expect(out.rows[0]).toMatchObject({ table: '10', change: 'removed', difference: -1000 });
      expect(out.sections.b2csa[0]).toMatchObject({ pos: '27', rt: 5, txval: 0, omon: '092026' });
    });
  });

  describe('table 9C — credit and debit notes', () => {
    const nt = (o: Record<string, unknown> = {}) => ({
      ntty: 'C', nt_num: 'CN/1', nt_dt: '10-09-2026', val: 2000, pos: '27', ...o,
    });

    it('finds a note whose value has moved, and carries the original number', async () => {
      (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
        filedPeriod({ b2b: [], b2cs: [], cdnr: [{ ctin: CTIN, nt: [nt()] }] }),
      ]);
      today = { b2b: [], b2cs: [], cdnr: [{ ctin: CTIN, nt: [nt({ val: 2500 })] }] };
      const out = await getGstr1Amendments(TENANT);
      expect(out.summary.table9C).toBe(1);
      expect(out.sections.cdnra[0].nt[0]).toMatchObject({ val: 2500, ont_num: 'CN/1', ont_dt: '10-09-2026' });
    });
  });

  // A return cannot amend itself: the month being prepared is reported in the
  // ordinary tables, and an amendment row for it would declare the supply twice.
  it('can be told to leave the period being filed out of the comparison', async () => {
    await getGstr1Amendments(TENANT, { excludePeriod: '092026' });
    const where = (prisma.gstFiledPeriod.findMany as any).mock.calls[0][0].where;
    expect(where.returnPeriod).toEqual({ not: '092026' });
  });
});

// ── Gap 281: amendments against the ORIGINAL snapshot of a reopened period ──
describe('a period reopened for correction (gap 281)', () => {
  const october = (o: Record<string, unknown> = {}) =>
    filedPeriod(
      { b2b: [{ ctin: CTIN, inv: [inv()] }], b2cs: [], cdnr: [] },
      {
        id: 'oct', returnPeriod: '102026',
        periodFrom: new Date('2026-10-01T00:00:00Z'), periodTo: new Date('2026-10-31T00:00:00Z'),
        filedAt: new Date('2026-11-05T00:00:00Z'),
        lockedAt: new Date('2026-11-12T00:00:00Z'),
        history: [
          { action: 'unlocked', version: null, reason: 'TI/1 under-billed', userId: 'u1', createdAt: new Date('2026-11-10') },
          { action: 'locked', version: null, reason: null, userId: 'u1', createdAt: new Date('2026-11-12') },
        ],
        ...o,
      },
    );

  it('shows a change made while it was open as an amendment against the original filing', async () => {
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([october()]);
    (prisma.user.findMany as any).mockResolvedValue([{ id: 'u1', firstName: 'Fin', lastName: 'Ance' }]);
    today = { b2b: [{ ctin: CTIN, inv: [inv({ val: 12_000 })] }], b2cs: [], cdnr: [] };
    const out = await getGstr1Amendments(TENANT, { excludePeriod: '112026' });
    expect(out.rows[0]).toMatchObject({
      table: '9A', change: 'amended', originalPeriod: '102026', filedValue: 10_000, currentValue: 12_000,
    });
    expect(out.sections.b2ba[0].inv[0]).toMatchObject({ oinum: 'TI/1', val: 12_000 });
    const p = out.periods[0];
    expect(p.baseline).toEqual({ kind: 'original', inPeriod: null });
    expect(p.corrections.map((c) => c.action)).toEqual(['unlocked', 'locked']);
    expect(p.corrections[0]).toMatchObject({ reason: 'TI/1 under-billed', by: 'Fin Ance' });
  });

  // Once the next return has declared the amendment it must not be declared
  // again — the original snapshot is kept, so the baseline moves instead.
  it('does not declare an amendment twice once a later return has carried it', async () => {
    const amended = { b2b: [{ ctin: CTIN, inv: [inv({ val: 12_000 })] }], b2cs: [], cdnr: [] };
    const november = filedPeriod(
      { b2b: [], b2cs: [], cdnr: [] },
      {
        id: 'nov', returnPeriod: '112026', filedAt: new Date('2026-12-05T00:00:00Z'),
        periodFrom: new Date('2026-11-01T00:00:00Z'), periodTo: new Date('2026-11-30T00:00:00Z'),
        snapshot: {
          capturedAt: '2026-12-05',
          gstr1Json: { b2b: [], b2cs: [], cdnr: [] },
          amendmentsDeclared: { count: 1, periods: { '102026': amended } },
        },
      },
    );
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([october(), november]);
    today = amended;
    const out = await getGstr1Amendments(TENANT, { excludePeriod: '122026' });
    // (The mock rebuilds every period the same way, so only October is asserted on.)
    expect(out.rows.filter((r) => r.originalPeriod === '102026')).toHaveLength(0);
    expect(out.periods.find((p) => p.returnPeriod === '102026')?.baseline).toEqual({
      kind: 'declared', inPeriod: '112026',
    });

    // Re-downloading November's own file still carries the October amendment.
    const again = await getGstr1Amendments(TENANT, { excludePeriod: '112026' });
    expect(again.rows.filter((r) => r.originalPeriod === '102026')).toHaveLength(1);
  });

  it('hands the filing the amended periods as they stand, so it can record them', async () => {
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([october()]);
    today = { b2b: [{ ctin: CTIN, inv: [inv({ val: 12_000 })] }], b2cs: [], cdnr: [] };
    const out = await getGstr1Amendments(TENANT, { excludePeriod: '112026', withCurrentSections: true });
    expect(out.currentSections?.['102026'].b2b[0].inv[0].val).toBe(12_000);
  });
});

describe('table 10 — the new Table 7 layout is not an amendment', () => {
  const b2csRow = (o: Record<string, unknown> = {}) => ({ sply_ty: 'INTRA', pos: '27', typ: 'OE', rt: 5, txval: 8000, iamt: 0, camt: 200, samt: 200, csamt: 0, ...o });
  const oldNote = { ntty: 'C', nt_num: 'CN/1', nt_dt: '10-09-2026', val: -1050, pos: '27', inum: 'TI/1', itms: [{ num: 1, itm_det: { rt: 5, txval: -1000, iamt: 0, camt: -25, samt: -25, csamt: 0 } }] };

  // Filed before: the small-B2C note sat in CDNUR with no typ and Table 7 was
  // gross. Built today: the note is netted into Table 7. Same supplies.
  it('a small-B2C note moved from CDNUR into Table 7 is unchanged', async () => {
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
      filedPeriod({ gstin: '27AAPFU0939F1ZV', b2b: [], b2cs: [b2csRow()], cdnur: [oldNote], cdnr: [] }),
    ]);
    today = { gstin: '27AAPFU0939F1ZV', b2b: [], b2cs: [b2csRow({ txval: 7000, camt: 175, samt: 175 })], cdnr: [] };
    const out = await getGstr1Amendments(TENANT);
    expect(out.rows.filter((r) => r.table === '10')).toHaveLength(0);
  });

  it("an intra-state row filed under another state's code is unchanged under the hospital's own", async () => {
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
      filedPeriod({ gstin: '27AAPFU0939F1ZV', b2b: [], b2cs: [b2csRow({ pos: '33' })], cdnr: [] }),
    ]);
    today = { gstin: '27AAPFU0939F1ZV', b2b: [], b2cs: [b2csRow()], cdnr: [] };
    const out = await getGstr1Amendments(TENANT);
    expect(out.rows.filter((r) => r.table === '10')).toHaveLength(0);
  });
});

describe('table 9C — the sign of a credit note is not an amendment', () => {
  const nt = (val: number) => ({ ntty: 'C', nt_num: 'CN/29', nt_dt: '10-09-2026', val, pos: '27' });

  // Returns filed before the fix carried a credit note as -1000; the file now
  // writes it as 1000 with ntty 'C'. Same note, same value.
  it('a note filed as -1000 and built today as 1000 is unchanged', async () => {
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
      filedPeriod({ b2b: [], b2cs: [], cdnr: [{ ctin: CTIN, nt: [nt(-1000)] }] }),
    ]);
    today = { b2b: [], b2cs: [], cdnr: [{ ctin: CTIN, nt: [nt(1000)] }] };
    const out = await getGstr1Amendments(TENANT);
    expect(out.rows.filter((r) => r.table === '9C')).toHaveLength(0);
  });

  it('a note whose value really moved is still an amendment', async () => {
    (prisma.gstFiledPeriod.findMany as any).mockResolvedValue([
      filedPeriod({ b2b: [], b2cs: [], cdnr: [{ ctin: CTIN, nt: [nt(-1000)] }] }),
    ]);
    today = { b2b: [], b2cs: [], cdnr: [{ ctin: CTIN, nt: [nt(1200)] }] };
    const out = await getGstr1Amendments(TENANT);
    expect(out.rows.filter((r) => r.table === '9C')).toHaveLength(1);
    expect(out.rows.find((r) => r.table === '9C')?.difference).toBe(200);
  });
});
