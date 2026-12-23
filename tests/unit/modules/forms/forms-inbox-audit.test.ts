import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import {
  archiveHospitalForm,
  cloneTemplateToHospital,
  createHospitalForm,
  discardHospitalFormDraft,
  listSubmissions,
  restoreHospitalForm,
  submissionsSummary,
  updateHospitalForm,
} from '../../../../src/modules/forms/forms.service';

// Gap 036 — every change to a hospital form lands in the audit log, and the
// submissions inbox / forms report can filter by date, patient and submitter.

const TENANT = 'tenant-1';
const ADMIN = ['admin'];
const ADMIN_ID = 'admin-user';
const SCHEMA = { fields: [{ id: 'pulse', key: 'pulse', label: 'Pulse', type: 'text', required: false, width: 'full' }], version: 1 };

const p = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;
const audits = () => p.auditLog.create.mock.calls.map((c) => c[0].data);

const FORM = {
  id: 'form-1',
  tenantId: TENANT,
  name: 'Fall risk',
  description: null,
  category: 'assessment',
  schema: SCHEMA,
  draftSchema: null,
  isPublished: true,
  version: 1,
  archivedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

beforeEach(() => {
  vi.clearAllMocks();
  p.auditLog.create.mockResolvedValue({});
  p.hospitalForm.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...FORM, ...data, id: 'form-1' }));
  // Like Prisma, an undefined field in `data` leaves the column alone.
  p.hospitalForm.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...FORM,
    ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)),
  }));
  p.hospitalFormSubmission.aggregate.mockResolvedValue({ _max: { formVersion: null } });
});

describe('audit log for hospital forms', () => {
  it('records creating a draft and creating a published form', async () => {
    await createHospitalForm(TENANT, ADMIN_ID, ADMIN, { name: 'Fall risk', category: 'assessment', schema: SCHEMA, isPublished: false } as never);
    await createHospitalForm(TENANT, ADMIN_ID, ADMIN, { name: 'Fall risk', category: 'assessment', schema: SCHEMA, isPublished: true } as never);
    expect(audits()).toEqual([
      expect.objectContaining({ tenantId: TENANT, userId: ADMIN_ID, action: 'create', entityType: 'hospital_form', entityId: 'form-1', description: 'Created draft form "Fall risk"' }),
      expect.objectContaining({ action: 'create', description: 'Created and published form "Fall risk" (v1)' }),
    ]);
  });

  it('records a publish with the new version', async () => {
    p.hospitalForm.findFirst.mockResolvedValue({ ...FORM, draftSchema: { ...SCHEMA, fields: [] } });
    await updateHospitalForm(TENANT, ADMIN, 'form-1', { isPublished: true } as never, ADMIN_ID);
    expect(audits()).toEqual([
      expect.objectContaining({
        action: 'update',
        description: 'Published form "Fall risk" as v2',
        oldValues: { version: 1 },
        newValues: { version: 2, published: true },
      }),
    ]);
  });

  it('records an edit to a published form as unpublished changes, with what changed', async () => {
    p.hospitalForm.findFirst.mockResolvedValue({ ...FORM });
    await updateHospitalForm(TENANT, ADMIN, 'form-1', { name: 'Fall risk (adult)', schema: { ...SCHEMA, fields: [] } } as never, ADMIN_ID);
    const [entry] = audits();
    expect(entry.description).toBe('Edited form "Fall risk (adult)" (unpublished changes; staff still see the published version)');
    expect(entry.oldValues).toEqual({ name: 'Fall risk' });
    expect(entry.newValues).toEqual({ name: 'Fall risk (adult)', fieldsEdited: true });
  });

  it('writes nothing when a save changes nothing', async () => {
    p.hospitalForm.findFirst.mockResolvedValue({ ...FORM });
    await updateHospitalForm(TENANT, ADMIN, 'form-1', { name: 'Fall risk' } as never, ADMIN_ID);
    await updateHospitalForm(TENANT, ADMIN, 'form-1', { isPublished: true } as never, ADMIN_ID);
    expect(audits()).toEqual([]);
  });

  it('records discarding a draft, archiving with the reason, and restoring', async () => {
    p.hospitalForm.findFirst.mockResolvedValueOnce({ ...FORM, draftSchema: SCHEMA });
    await discardHospitalFormDraft(TENANT, ADMIN, 'form-1');
    p.hospitalForm.findFirst.mockResolvedValueOnce({ ...FORM });
    await archiveHospitalForm(TENANT, ADMIN_ID, ADMIN, 'form-1', { reason: 'Replaced by v2 checklist' });
    p.hospitalForm.findFirst.mockResolvedValueOnce({ ...FORM, archivedAt: new Date() });
    await restoreHospitalForm(TENANT, ADMIN, 'form-1');

    // discard and restore take the actor from the request; none is set in a unit test.
    expect(p.auditLog.create).toHaveBeenCalledTimes(1);
    expect(audits()[0]).toEqual(
      expect.objectContaining({
        userId: ADMIN_ID,
        description: 'Archived form "Fall risk" — Reason: Replaced by v2 checklist',
        newValues: { archived: true },
      }),
    );
  });

  it('records adding a form from a template', async () => {
    p.formTemplate.findUnique.mockResolvedValue({ id: 'tpl-1', name: 'Discharge Readiness', isPublished: true, schema: SCHEMA, category: 'other', description: null });
    await cloneTemplateToHospital(TENANT, ADMIN_ID, ADMIN, 'tpl-1', {} as never);
    expect(audits()[0]).toEqual(
      expect.objectContaining({ action: 'create', description: 'Added form "Discharge Readiness (cloned)" from template "Discharge Readiness" (published v1)' }),
    );
  });
});

describe('submissions inbox', () => {
  beforeEach(() => {
    p.hospitalFormSubmission.findMany.mockResolvedValue([]);
    p.hospitalFormSubmission.count.mockResolvedValue(0);
  });

  it('filters by IST day range, submitter and patient words, and names the patient', async () => {
    await listSubmissions(TENANT, { page: 1, limit: 20, from: '2026-12-01', to: '2026-12-10', submittedById: 'nurse-1', search: 'anjali MRN-2026' } as never);
    const args = p.hospitalFormSubmission.findMany.mock.calls[0][0];
    expect(args.where.tenantId).toBe(TENANT);
    expect(args.where.submittedById).toBe('nurse-1');
    // IST midnight is 18:30 UTC the day before.
    expect(args.where.createdAt.gte.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(args.where.createdAt.lte.toISOString()).toBe('2026-12-10T18:29:59.999Z');
    expect(args.where.patient.AND).toHaveLength(2);
    expect(args.where.patient.AND[0].OR).toEqual(
      expect.arrayContaining([{ firstName: { contains: 'anjali', mode: 'insensitive' } }, { mrn: { contains: 'anjali', mode: 'insensitive' } }]),
    );
    expect(args.include.patient).toEqual({ select: { id: true, firstName: true, lastName: true, mrn: true } });
    expect(p.hospitalFormSubmission.count.mock.calls[0][0].where).toBe(args.where);
  });

  it('leaves out filters that were not given', async () => {
    await listSubmissions(TENANT, { page: 1, limit: 20, search: '   ' } as never);
    const { where } = p.hospitalFormSubmission.findMany.mock.calls[0][0];
    expect(where).toEqual({ tenantId: TENANT });
  });
});

describe('forms report', () => {
  it('counts submissions per form, most used first, archived forms included', async () => {
    const last = new Date('2026-12-10T06:00:00Z');
    p.hospitalFormSubmission.groupBy.mockResolvedValue([
      { formId: 'f-a', _count: { _all: 2 }, _max: { createdAt: last } },
      { formId: 'f-b', _count: { _all: 5 }, _max: { createdAt: last } },
    ]);
    p.hospitalForm.findMany.mockResolvedValue([
      { id: 'f-a', name: 'Fall risk', category: 'assessment', archivedAt: new Date() },
      { id: 'f-b', name: 'Admission vitals', category: 'vitals', archivedAt: null },
    ]);
    const r = await submissionsSummary(TENANT, { from: '2026-12-01' });
    expect(p.hospitalFormSubmission.groupBy.mock.calls[0][0].where.createdAt.gte.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(r.total).toBe(7);
    expect(r.forms.map((f) => [f.name, f.count, f.archived])).toEqual([
      ['Admission vitals', 5, false],
      ['Fall risk', 2, true],
    ]);
  });

  it('is empty when nothing was submitted', async () => {
    p.hospitalFormSubmission.groupBy.mockResolvedValue([]);
    expect(await submissionsSummary(TENANT, {})).toEqual({ total: 0, forms: [] });
    expect(p.hospitalForm.findMany).not.toHaveBeenCalled();
  });
});
