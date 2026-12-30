import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { createOTRequest } from './compliance.service';
import type { BookEmergencyOtInput, EmergencyRoomsQuery } from './compliance.validation';
import { findOtConflicts, istMinutesNow, istTodayKey, minToHhmm, schedulingDefaults } from './ot-rules';

// ============================================================
// Emergency OT — a doctor books an admitted patient into a room right now.
// Booking, alerts and clash rules are the normal ones (createOTRequest).
// ============================================================

async function callerDoctor(tenantId: string, userId: string): Promise<string> {
  const profile = await prisma.doctorProfile.findFirst({ where: { tenantId, userId }, select: { id: true } });
  if (!profile) throw AppError.forbidden('Only a doctor can book an emergency surgery');
  return profile.id;
}

/** free: take it. reason: busy, but an emergency may take it. unavailable: never. */
export type EmergencyRoomState = 'free' | 'reason' | 'unavailable';
const ORDER: Record<EmergencyRoomState, number> = { free: 0, reason: 1, unavailable: 2 };

/** Every room as it is this minute, free ones first, and who is busy elsewhere. */
export async function findEmergencyRooms(tenantId: string, userId: string, query: EmergencyRoomsQuery) {
  const surgeonId = await callerDoctor(tenantId, userId);
  const [rooms, { defaultDurationMinutes }] = await Promise.all([
    prisma.operatingTheater.findMany({
      where: { tenantId },
      select: { id: true, name: true, location: true },
      orderBy: { name: 'asc' },
    }),
    schedulingDefaults(tenantId),
  ]);
  const durationMinutes = query.durationMinutes ?? defaultDurationMinutes;
  const slot = { date: istTodayKey(), startTime: minToHhmm(istMinutesNow()), durationMinutes };

  const [people, ...perRoom] = await Promise.all([
    findOtConflicts(tenantId, {
      ...slot,
      surgeonId,
      anaesthetistId: query.anaesthetistId,
      patientId: query.patientId ?? '',
    }),
    ...rooms.map((room) => findOtConflicts(tenantId, { ...slot, otId: room.id, patientId: '' })),
  ]);

  return {
    durationMinutes,
    rooms: rooms
      .map((room, i) => {
        const problems = perRoom[i];
        const state: EmergencyRoomState = !problems.length
          ? 'free'
          : problems.some((p) => p.override === 'never')
            ? 'unavailable'
            : 'reason';
        return { ...room, state, problems: problems.map((p) => p.message) };
      })
      .sort((a, b) => ORDER[a.state] - ORDER[b.state]),
    // OPD hours ("anyone") do not matter in an emergency.
    people: people
      .filter((p) => p.override !== 'anyone')
      .map((p) => ({ message: p.message, blocked: p.override === 'never' })),
  };
}

export async function bookEmergencyOt(tenantId: string, userId: string, data: BookEmergencyOtInput) {
  const surgeonId = await callerDoctor(tenantId, userId);
  const { defaultDurationMinutes } = await schedulingDefaults(tenantId);
  const durationMinutes = data.durationMinutes ?? defaultDurationMinutes;
  // The server's clock decides "now", not the doctor's computer.
  const start = istMinutesNow();
  const end = start + durationMinutes;

  return createOTRequest(tenantId, userId, {
    patientId: data.patientId,
    surgeryName: data.surgeryName,
    preOpDiagnosis: data.preOpDiagnosis,
    urgency: 'emergency',
    surgeryType: 'Emergency',
    doctorId: surgeonId,
    surgeonId,
    anaesthetistId: data.anaesthetistId,
    otId: data.otId,
    scheduledDate: istTodayKey(),
    scheduledStartTime: minToHhmm(start),
    scheduledEndTime: end < 1440 ? minToHhmm(end) : undefined,
    durationMinutes,
    // A busy slot still needs the reason; OPD-hours warnings do not.
    overrideConflicts: true,
    overrideReason: data.reason,
  });
}
