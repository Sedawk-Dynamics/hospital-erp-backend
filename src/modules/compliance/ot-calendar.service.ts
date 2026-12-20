import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError } from '../../shared/appError';
import { writeAudit } from '../../shared/audit';
import { fullName } from '../../shared/person-name';
import { assertHospitalAdmin } from './compliance.service';
import type { CreateOtBlockInput, OtRoomHoursInput } from './compliance.validation';
import {
  OT_ACTIVE_STATUSES,
  caseWindow,
  dateKey,
  displayDate,
  hhmmToMin,
  minToHhmm,
  schedulingDefaults,
  windowsOverlap,
} from './ot-rules';

// ============================================================
// OT room calendar — working hours, blocked time and booked surgeries.
// The booking rules in ot-rules.ts read the same hours and blocks.
// ============================================================

const ROOM_ENTITY = 'operating_theater';
const BLOCK_ENTITY = 'ot_room_block';
const toDay = (key: string) => new Date(`${key}T00:00:00.000Z`);

async function getRoom(tenantId: string, id: string) {
  const room = await prisma.operatingTheater.findFirst({ where: { id, tenantId } });
  if (!room) throw AppError.notFound('Operating theater not found');
  return room;
}

function shapeBlock(b: {
  id: string;
  startDate: Date;
  endDate: Date;
  startTime: string | null;
  endTime: string | null;
  reason: string;
}) {
  return {
    id: b.id,
    startDate: dateKey(b.startDate),
    endDate: dateKey(b.endDate),
    startTime: b.startTime,
    endTime: b.endTime,
    reason: b.reason,
  };
}

/** "20/12/2026 10:00–11:00" or "20/12/2026 – 22/12/2026, all day". */
function blockLabel(b: CreateOtBlockInput): string {
  const days =
    b.startDate === b.endDate
      ? displayDate(b.startDate)
      : `${displayDate(b.startDate)} – ${displayDate(b.endDate)}`;
  return b.startTime ? `${days} ${b.startTime}–${b.endTime}` : `${days}, all day`;
}

export async function getOtRoomCalendar(tenantId: string, otId: string, from: string, to: string) {
  const room = await getRoom(tenantId, otId);
  const [cases, blocks, { defaultDurationMinutes }] = await Promise.all([
    prisma.otRequest.findMany({
      where: {
        tenantId,
        otId,
        status: { in: ['scheduled', 'in_progress', 'completed'] },
        scheduledDate: { gte: toDay(from), lte: toDay(to) },
      },
      select: {
        id: true,
        status: true,
        urgency: true,
        procedureName: true,
        scheduledDate: true,
        scheduledStartTime: true,
        scheduledEndTime: true,
        durationMinutes: true,
        patient: { select: { firstName: true, lastName: true } },
        doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
        surgeon: { select: { user: { select: { firstName: true, lastName: true } } } },
      },
      orderBy: [{ scheduledDate: 'asc' }, { scheduledStartTime: 'asc' }],
    }),
    prisma.otRoomBlock.findMany({
      where: {
        tenantId,
        otId,
        removedAt: null,
        startDate: { lte: toDay(to) },
        endDate: { gte: toDay(from) },
      },
      orderBy: [{ startDate: 'asc' }, { startTime: 'asc' }],
    }),
    schedulingDefaults(tenantId),
  ]);

  return {
    room: { id: room.id, name: room.name, status: room.status },
    weeklyHours: room.weeklyHours ?? null,
    blocks: blocks.map(shapeBlock),
    bookings: cases.map((c) => {
      const w = caseWindow(
        { startTime: c.scheduledStartTime, endTime: c.scheduledEndTime, durationMinutes: c.durationMinutes },
        defaultDurationMinutes,
      );
      const surgeon = fullName((c.surgeon ?? c.doctor)?.user);
      return {
        id: c.id,
        status: c.status,
        urgency: c.urgency,
        procedureName: c.procedureName,
        patientName: fullName(c.patient) || null,
        surgeonName: surgeon ? `Dr. ${surgeon}` : null,
        date: dateKey(c.scheduledDate),
        startTime: w ? minToHhmm(w.start) : null,
        // A case running past midnight is drawn to the end of its own day.
        endTime: w ? (w.end >= 1440 ? '23:59' : minToHhmm(w.end)) : null,
      };
    }),
  };
}

export async function setOtRoomHours(
  tenantId: string,
  userId: string,
  roles: string[],
  otId: string,
  data: OtRoomHoursInput,
) {
  assertHospitalAdmin(roles, "change an OT room's working hours");
  const room = await getRoom(tenantId, otId);
  const updated = await prisma.operatingTheater.update({
    where: { id: otId },
    data: { weeklyHours: data.weeklyHours ?? Prisma.DbNull },
  });
  await writeAudit({
    tenantId,
    userId,
    action: 'update',
    entityType: ROOM_ENTITY,
    entityId: otId,
    description: data.weeklyHours
      ? `Changed working hours of ${room.name}`
      : `Cleared working hours of ${room.name}`,
    oldValues: { weeklyHours: room.weeklyHours },
    newValues: { weeklyHours: data.weeklyHours },
  });
  return updated;
}

export async function createOtRoomBlock(
  tenantId: string,
  userId: string,
  roles: string[],
  otId: string,
  data: CreateOtBlockInput,
) {
  assertHospitalAdmin(roles, 'block time in an OT room');
  const room = await getRoom(tenantId, otId);

  // A block never hides a surgery that is already booked there.
  const { defaultDurationMinutes } = await schedulingDefaults(tenantId);
  const booked = await prisma.otRequest.findMany({
    where: {
      tenantId,
      otId,
      status: { in: [...OT_ACTIVE_STATUSES] },
      scheduledDate: { gte: toDay(data.startDate), lte: toDay(data.endDate) },
    },
    select: {
      procedureName: true,
      scheduledDate: true,
      scheduledStartTime: true,
      scheduledEndTime: true,
      durationMinutes: true,
    },
  });
  const start = hhmmToMin(data.startTime);
  const end = hhmmToMin(data.endTime);
  const clashes = booked.filter((c) => {
    if (start == null || end == null) return true;
    const w = caseWindow(
      { startTime: c.scheduledStartTime, endTime: c.scheduledEndTime, durationMinutes: c.durationMinutes },
      defaultDurationMinutes,
    );
    return !w || windowsOverlap(w, { start, end });
  });
  if (clashes.length) {
    const list = clashes
      .slice(0, 3)
      .map((c) => {
        const time = c.scheduledStartTime ? ` at ${c.scheduledStartTime}` : '';
        return `${c.procedureName} on ${displayDate(dateKey(c.scheduledDate)!)}${time}`;
      })
      .join(', ');
    throw AppError.conflict(
      `${room.name} already has ${clashes.length} surger${clashes.length === 1 ? 'y' : 'ies'} booked then (${list}). Reschedule first, then block the time.`,
      'OT_BLOCK_HAS_SURGERY',
    );
  }

  const block = await prisma.otRoomBlock.create({
    data: {
      tenantId,
      otId,
      startDate: toDay(data.startDate),
      endDate: toDay(data.endDate),
      startTime: data.startTime ?? null,
      endTime: data.endTime ?? null,
      reason: data.reason,
      createdById: userId,
    },
  });
  await writeAudit({
    tenantId,
    userId,
    action: 'create',
    entityType: BLOCK_ENTITY,
    entityId: block.id,
    description: `Blocked ${room.name}: ${blockLabel(data)}`,
    reason: data.reason,
  });
  return shapeBlock(block);
}

export async function removeOtRoomBlock(
  tenantId: string,
  userId: string,
  roles: string[],
  otId: string,
  blockId: string,
) {
  assertHospitalAdmin(roles, 'unblock time in an OT room');
  const room = await getRoom(tenantId, otId);
  const result = await prisma.otRoomBlock.updateMany({
    where: { id: blockId, tenantId, otId, removedAt: null },
    data: { removedAt: new Date(), removedById: userId },
  });
  if (result.count === 0) throw AppError.notFound('This block no longer exists');
  await writeAudit({
    tenantId,
    userId,
    action: 'delete',
    entityType: BLOCK_ENTITY,
    entityId: blockId,
    description: `Removed a block on ${room.name}`,
  });
}
