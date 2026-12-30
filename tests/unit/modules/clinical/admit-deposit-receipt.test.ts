import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';

// Gap item 283: a deposit taken when admitting from a request or a reservation
// gets its receipt and receipt voucher, like one taken on the admission form.
const recordAdmissionDepositReceipt = vi.fn(async () => ({ paymentId: 'pay-1', receiptNumber: 'R1', voucherNumber: 'RV/1' }));
vi.mock('../../../../src/modules/billing/billing.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordAdmissionDepositReceipt,
}));

import { acceptAdmissionRequest, admitFromReservation } from '../../../../src/modules/clinical/clinical.service';

const T = 'tenant-1';
const U = 'user-1';
const p = prisma as any;

beforeEach(() => {
  vi.clearAllMocks();
  p.visit.findFirst.mockResolvedValue({ id: 'visit-1', visitType: 'ip' });
  p.admission.findUnique.mockResolvedValue(null);
  p.admission.create.mockImplementation(async (a: any) => ({ id: 'adm-1', ...a.data }));
  p.admissionRequest.update.mockResolvedValue({ id: 'req-1', requestedById: null });
  p.reservation.update.mockResolvedValue({});
});

describe('deposit on admit (gap item 283)', () => {
  const request = { id: 'req-1', tenantId: T, status: 'pending', patientId: 'pat-1', doctorId: 'doc-1', visitId: 'visit-1', reason: 'Fever' };

  it('issues a receipt for the deposit on a direct admit from a request', async () => {
    p.admissionRequest.findFirst.mockResolvedValue(request);
    await acceptAdmissionRequest(T, 'req-1', U, { directAdmit: true, depositAmount: 2000, depositPaymentMethod: 'upi' } as any);
    expect(recordAdmissionDepositReceipt).toHaveBeenCalledWith(expect.anything(), T, U, {
      patientId: 'pat-1', admissionId: 'adm-1', amount: 2000, paymentMethod: 'upi',
    });
  });

  it('takes the advance typed on the request when no deposit is given', async () => {
    p.admissionRequest.findFirst.mockResolvedValue(request);
    await acceptAdmissionRequest(T, 'req-1', U, { directAdmit: true, advanceAmount: 500 } as any);
    expect(recordAdmissionDepositReceipt).toHaveBeenCalledWith(expect.anything(), T, U, expect.objectContaining({ amount: 500 }));
  });

  it('issues no receipt when nothing was taken', async () => {
    p.admissionRequest.findFirst.mockResolvedValue(request);
    await acceptAdmissionRequest(T, 'req-1', U, { directAdmit: true } as any);
    expect(recordAdmissionDepositReceipt).not.toHaveBeenCalled();
  });

  it('issues a receipt for the reservation advance taken on admission', async () => {
    p.reservation.findFirst.mockResolvedValue({
      id: 'res-1', tenantId: T, status: 'reserved', patientId: 'pat-2', doctorId: 'doc-1', wardId: null, bedId: null, advanceAmount: 3000,
    });
    await admitFromReservation(T, 'res-1', U, {} as any);
    expect(recordAdmissionDepositReceipt).toHaveBeenCalledWith(expect.anything(), T, U, {
      patientId: 'pat-2', admissionId: 'adm-1', amount: 3000, paymentMethod: undefined,
    });
  });
});
