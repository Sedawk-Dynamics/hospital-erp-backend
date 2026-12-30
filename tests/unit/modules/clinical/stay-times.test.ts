// ADMIN-342: admission and discharge keep the time of day they happened.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../src/config/database';
import { eventTime, dischargePatient } from '../../../../src/modules/clinical/clinical.service';
import { isLegacyDateOnly, recoveredStayTime } from '../../../../src/modules/clinical/stay-time-repair';

// 18 Dec 2026, 1:40 PM IST.
const NOW = new Date('2026-12-18T08:10:00.000Z');

describe('eventTime — what the form sends becomes a real instant', () => {
  it('today with no time means now, not 05:30 AM', () => {
    expect(eventTime('2026-12-18', 'Admission', NOW).toISOString()).toBe(NOW.toISOString());
  });

  it('keeps the time typed for an earlier day', () => {
    expect(eventTime('2026-12-15T14:20:00+05:30', 'Admission', NOW).toISOString()).toBe('2026-12-15T08:50:00.000Z');
  });

  it('refuses a time in the future, allowing five minutes of clock drift', () => {
    expect(() => eventTime('2026-12-18T15:00:00+05:30', 'Discharge', NOW)).toThrow(/Discharge time .* cannot be in the future/);
    expect(eventTime('2026-12-18T13:43:00+05:30', 'Admission', NOW).toISOString()).toBe('2026-12-18T08:13:00.000Z');
    expect(() => eventTime('2026-12-19', 'Admission', NOW)).toThrow(/cannot be in the future/);
  });
});

describe('discharge cannot be before the admission (ADMIN-342)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses, naming both times, and writes nothing', async () => {
    vi.mocked(prisma.admission.findFirst).mockResolvedValue({
      id: 'adm-1', tenantId: 't1', patientId: 'p1', visitId: 'v1', status: 'admitted',
      admissionDate: new Date('2026-12-15T08:50:00.000Z'), dischargeDate: null,
    } as never);
    const err = await dischargePatient('t1', 'adm-1', 'u1', {
      dischargeDate: '2026-12-15T09:00:00+05:30', force: true, reason: 'LAMA',
    }).catch((e) => e);
    expect(err?.message).toMatch(/Discharge time \(.*09:00.*\) is before the admission time \(.*02:20.*\)/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('repair of stays saved as a bare date', () => {
  const utcMidnight = new Date('2026-11-13T00:00:00.000Z'); // shows as 13/11/2026, 05:30 AM

  it('recognises only an exact UTC midnight as date-only', () => {
    expect(isLegacyDateOnly(utcMidnight)).toBe(true);
    expect(isLegacyDateOnly(new Date('2026-11-12T18:30:00.000Z'))).toBe(false); // IST midnight, entered on purpose
    expect(isLegacyDateOnly(new Date('2026-11-13T08:10:00.000Z'))).toBe(false);
    expect(isLegacyDateOnly(null)).toBe(false);
  });

  it('takes the same-day record of when it happened (the tester’s 1:40 PM stay)', () => {
    const recorded = new Date('2026-11-13T08:10:00.000Z');
    expect(recoveredStayTime(utcMidnight, recorded)).toEqual(recorded);
  });

  it('leaves a back-dated stay alone instead of moving it to the day it was typed', () => {
    expect(recoveredStayTime(utcMidnight, new Date('2026-11-15T06:00:00.000Z'))).toBeNull();
    // Recorded before 05:30 AM IST that day: the witness predates the stored value.
    expect(recoveredStayTime(utcMidnight, new Date('2026-11-12T20:00:00.000Z'))).toBeNull();
    expect(recoveredStayTime(utcMidnight, null)).toBeNull();
    expect(recoveredStayTime(new Date('2026-11-13T08:10:00.000Z'), new Date('2026-11-13T09:00:00.000Z'))).toBeNull();
  });
});
