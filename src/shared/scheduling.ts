import type { QuietHoursConfig, TaskRecord, Urgency } from './types';

export interface UpcomingGroups {
  scheduledByDate: Record<string, TaskRecord[]>;
  unscheduled: TaskRecord[];
}

export interface CatchUpDeliveryEntry {
  task: TaskRecord;
  effectiveFireAt: string;
  deliveryKey: string;
}

export interface CatchUpSummary {
  missedOpenTasks: TaskRecord[];
  suppressedClosedCount: number;
  deliveryEntries: CatchUpDeliveryEntry[];
  deferredByQuietHours: boolean;
  deferredUntil: string | null;
  deferredOpenTasks: TaskRecord[];
  deferredEntries: CatchUpDeliveryEntry[];
}

export interface TimezoneDriftReport {
  drifted: boolean;
  storedZone: string;
  currentSystemZone: string;
}

export const SCHEDULING_POLICY_CAVEATS: readonly string[] = Object.freeze([
  'OS toast dispatch and SQLite delivery-key commits cannot guarantee exactly-once delivery across every process or OS crash; normal restarts deduplicate alerts using (taskId, reminderRevision, scheduledFor) delivery keys.',
  'Real-time notifications cannot be guaranteed while Windows is powered off, sleeping/hibernating, or when the app is explicitly quit; missed open alerts are consolidated into a single catch-up summary on next launch or resume.',
  'Windows Focus Assist, Do Not Disturb, or user/system notification settings can suppress or delay OS toasts outside the application.',
  'Date-only deadlines keep their calendar dates without an invented reminder instant and never trigger notifications unless an explicit reminderAt or snoozedUntil timestamp is set.',
  'Day rollover is query-driven rather than mutative: advancing past midnight never rewrites plannedDate or original deadlines.',
]);

const URGENCY_RANK: Readonly<Record<Urgency, number>> = {
  emergency: 0,
  high: 1,
  normal: 2,
  low: 3,
};

interface ZonedWallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const DATE_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const DATETIME_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(ianaZone: string): Intl.DateTimeFormat {
  let formatter = DATE_FORMATTER_CACHE.get(ianaZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: ianaZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    DATE_FORMATTER_CACHE.set(ianaZone, formatter);
  }
  return formatter;
}

function getDateTimeFormatter(ianaZone: string): Intl.DateTimeFormat {
  let formatter = DATETIME_FORMATTER_CACHE.get(ianaZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: ianaZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    DATETIME_FORMATTER_CACHE.set(ianaZone, formatter);
  }
  return formatter;
}

function parseInstantMs(iso: string, label = 'instant'): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new RangeError(`Invalid ISO ${label}: "${iso}"`);
  }
  return ms;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseLocalDateParts(dateStr: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new RangeError(`Invalid local date (expected YYYY-MM-DD): "${dateStr}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    throw new RangeError(`Non-existent calendar date: "${dateStr}"`);
  }
  return { year, month, day };
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number } {
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function parseHourMinute(hm: string, label: string): { hour: number; minute: number; totalMinutes: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hm);
  if (!match) {
    throw new RangeError(`Invalid ${label} (expected HH:mm): "${hm}"`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return { hour, minute, totalMinutes: hour * 60 + minute };
}

function getZonedWallClockParts(ms: number, ianaZone: string): ZonedWallClockParts {
  const parts = getDateTimeFormatter(ianaZone).formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour': {
        const parsedHour = Number(part.value);
        hour = parsedHour === 24 ? 0 : parsedHour;
        break;
      }
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
      default:
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

function localEpochFromMs(ms: number, ianaZone: string): number {
  const p = getZonedWallClockParts(ms, ianaZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
}

function getZoneOffsetMs(ms: number, ianaZone: string): number {
  const wholeSecMs = Math.floor(ms / 1000) * 1000;
  return localEpochFromMs(wholeSecMs, ianaZone) - wholeSecMs;
}

/**
 * Resolves a local wall-clock boundary `(year, month, day, hour, minute)` in `ianaZone`
 * to the earliest UTC instant `>= minInstantMs` where the zone exits or crosses that target.
 * Handles DST fall-back folds (picking the second occurrence if `minInstantMs` is already past
 * the first occurrence) and DST spring-forward gaps (resolving to the transition instant).
 */
function resolveZonedBoundaryAtOrAfter(
  minInstantMs: number,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  ianaZone: string,
): number {
  const targetNaiveUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const hourMs = 3_600_000;
  const probes = [
    minInstantMs,
    targetNaiveUtc - 18 * hourMs,
    targetNaiveUtc - 12 * hourMs,
    targetNaiveUtc - 2 * hourMs,
    targetNaiveUtc,
    targetNaiveUtc + 2 * hourMs,
    targetNaiveUtc + 12 * hourMs,
    targetNaiveUtc + 18 * hourMs,
  ];

  let earliestExactMatch = Number.POSITIVE_INFINITY;

  for (const probeMs of probes) {
    let guess = targetNaiveUtc - getZoneOffsetMs(probeMs, ianaZone);
    for (let step = 0; step < 4; step++) {
      const localMs = localEpochFromMs(guess, ianaZone);
      if (localMs === targetNaiveUtc) {
        if (guess >= minInstantMs && guess < earliestExactMatch) {
          earliestExactMatch = guess;
        }
        break;
      }
      guess += targetNaiveUtc - localMs;
    }
    if (localEpochFromMs(guess, ianaZone) === targetNaiveUtc && guess >= minInstantMs && guess < earliestExactMatch) {
      earliestExactMatch = guess;
    }
  }

  if (Number.isFinite(earliestExactMatch)) {
    return earliestExactMatch;
  }

  // No exact match exists at or after minInstantMs: targetNaiveUtc falls inside a DST spring-forward gap.
  // Binary-search whole seconds for the transition instant where local wall time crosses >= targetNaiveUtc.
  let loSec = Math.floor(minInstantMs / 1000);
  let hiSec = Math.ceil((targetNaiveUtc + 18 * hourMs) / 1000);

  while (loSec < hiSec) {
    const midSec = Math.floor((loSec + hiSec) / 2);
    if (localEpochFromMs(midSec * 1000, ianaZone) >= targetNaiveUtc) {
      hiSec = midSec;
    } else {
      loSec = midSec + 1;
    }
  }

  return Math.max(minInstantMs, loSec * 1000);
}

function getEffectiveDueOrReminderMs(task: TaskRecord, appTimezone: string): number | null {
  let dueMs: number | null = null;
  if (task.dueKind === 'instant' && task.originalDueAt !== null) {
    dueMs = parseInstantMs(task.originalDueAt, 'originalDueAt');
  } else if (task.dueKind === 'date' && task.originalDueDate !== null) {
    const { year, month, day } = parseLocalDateParts(task.originalDueDate);
    const nextDay = addCalendarDays(year, month, day, 1);
    const dueZone = task.dueTimezone ?? appTimezone;
    const nextMidnightMs = resolveZonedBoundaryAtOrAfter(
      Date.UTC(nextDay.year, nextDay.month - 1, nextDay.day, 0, 0, 0, 0) - 18 * 3_600_000,
      nextDay.year,
      nextDay.month,
      nextDay.day,
      0,
      0,
      dueZone,
    );
    dueMs = nextMidnightMs - 1;
  }

  const effectiveReminderIso = task.snoozedUntil ?? task.reminderAt;
  const reminderMs = effectiveReminderIso !== null ? parseInstantMs(effectiveReminderIso, 'reminder') : null;

  if (dueMs !== null && reminderMs !== null) {
    return Math.min(dueMs, reminderMs);
  }
  return dueMs ?? reminderMs;
}

function compareTasksByUrgencyScheduleCreatedId(
  a: TaskRecord,
  b: TaskRecord,
  appTimezone: string,
): number {
  const urgencyDiff = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
  if (urgencyDiff !== 0) {
    return urgencyDiff;
  }

  const timeA = getEffectiveDueOrReminderMs(a, appTimezone);
  const timeB = getEffectiveDueOrReminderMs(b, appTimezone);
  if (timeA !== null || timeB !== null) {
    if (timeA === null) {
      return 1;
    }
    if (timeB === null) {
      return -1;
    }
    if (timeA !== timeB) {
      return timeA - timeB;
    }
  }

  const createdDiff = parseInstantMs(a.createdAt, 'createdAt') - parseInstantMs(b.createdAt, 'createdAt');
  if (createdDiff !== 0) {
    return createdDiff;
  }

  return compareStrings(a.id, b.id);
}

/**
 * Formats an ISO-8601 instant as a local `YYYY-MM-DD` calendar date in `ianaZone`.
 */
export function getLocalDateInZone(instantIso: string, ianaZone: string): string {
  const ms = parseInstantMs(instantIso);
  return getDateFormatter(ianaZone).format(new Date(ms));
}

/**
 * Determines whether an open, non-deleted task is overdue relative to `nowIso` in `appTimezone`.
 */
export function isTaskOverdue(task: TaskRecord, nowIso: string, appTimezone: string): boolean {
  const nowMs = parseInstantMs(nowIso, 'nowIso');
  if (task.deletedAt !== null || task.status !== 'open') {
    return false;
  }

  switch (task.dueKind) {
    case 'none':
      return false;
    case 'date': {
      if (task.originalDueDate === null) {
        return false;
      }
      const todayLocal = getLocalDateInZone(nowIso, appTimezone);
      return task.originalDueDate < todayLocal;
    }
    case 'instant': {
      if (task.originalDueAt === null) {
        return false;
      }
      const dueMs = parseInstantMs(task.originalDueAt, 'originalDueAt');
      return dueMs < nowMs;
    }
  }
}

/**
 * Selects open, non-deleted tasks due or planned on or before today (plus overdue open tasks),
 * ordered by urgency (emergency pinned first), earliest effective due/reminder time, createdAt asc, id asc.
 */
export function selectTodayTasks(
  tasks: readonly TaskRecord[],
  nowIso: string,
  appTimezone: string,
): TaskRecord[] {
  const todayLocal = getLocalDateInZone(nowIso, appTimezone);
  const selected = tasks.filter((task) => {
    if (task.deletedAt !== null || task.status !== 'open') {
      return false;
    }
    if (task.plannedDate !== null && task.plannedDate <= todayLocal) {
      return true;
    }
    return isTaskOverdue(task, nowIso, appTimezone);
  });

  return selected.sort((a, b) => compareTasksByUrgencyScheduleCreatedId(a, b, appTimezone));
}

/**
 * Selects open, non-deleted tasks carried over from an earlier planned date or overdue,
 * without mutating `plannedDate`.
 */
export function selectNotDoneTasks(
  tasks: readonly TaskRecord[],
  nowIso: string,
  appTimezone: string,
): TaskRecord[] {
  const todayLocal = getLocalDateInZone(nowIso, appTimezone);
  const selected = tasks.filter((task) => {
    if (task.deletedAt !== null || task.status !== 'open') {
      return false;
    }
    if (task.plannedDate !== null && task.plannedDate < todayLocal) {
      return true;
    }
    return isTaskOverdue(task, nowIso, appTimezone);
  });

  return selected.sort((a, b) => compareTasksByUrgencyScheduleCreatedId(a, b, appTimezone));
}

/**
 * Groups open, non-deleted, non-overdue future/unscheduled tasks into sorted `scheduledByDate`
 * buckets (`plannedDate > todayLocal`) and `unscheduled` (`plannedDate === null`).
 */
export function selectUpcomingGroups(
  tasks: readonly TaskRecord[],
  nowIso: string,
  appTimezone: string,
): UpcomingGroups {
  const todayLocal = getLocalDateInZone(nowIso, appTimezone);
  const rawBuckets = new Map<string, TaskRecord[]>();
  const unscheduled: TaskRecord[] = [];

  for (const task of tasks) {
    if (task.deletedAt !== null || task.status !== 'open') {
      continue;
    }
    if (isTaskOverdue(task, nowIso, appTimezone)) {
      continue;
    }
    if (task.plannedDate === null) {
      unscheduled.push(task);
    } else if (task.plannedDate > todayLocal) {
      const existing = rawBuckets.get(task.plannedDate);
      if (existing) {
        existing.push(task);
      } else {
        rawBuckets.set(task.plannedDate, [task]);
      }
    }
  }

  const sortedDates = Array.from(rawBuckets.keys()).sort(compareStrings);
  const scheduledByDate: Record<string, TaskRecord[]> = {};
  for (const dateKey of sortedDates) {
    const bucket = rawBuckets.get(dateKey);
    if (bucket) {
      scheduledByDate[dateKey] = bucket.sort((a, b) =>
        compareTasksByUrgencyScheduleCreatedId(a, b, appTimezone),
      );
    }
  }

  unscheduled.sort((a, b) => compareTasksByUrgencyScheduleCreatedId(a, b, appTimezone));

  return { scheduledByDate, unscheduled };
}

/**
 * Selects non-deleted completed tasks, ordered most recently completed first.
 */
export function selectDoneTasks(tasks: readonly TaskRecord[]): TaskRecord[] {
  return tasks
    .filter((task) => task.deletedAt === null && task.status === 'done')
    .sort((a, b) => {
      const completedA = parseInstantMs(a.completedAt ?? a.updatedAt, 'completedAt');
      const completedB = parseInstantMs(b.completedAt ?? b.updatedAt, 'completedAt');
      if (completedA !== completedB) {
        return completedB - completedA;
      }
      const updatedDiff = parseInstantMs(b.updatedAt, 'updatedAt') - parseInstantMs(a.updatedAt, 'updatedAt');
      if (updatedDiff !== 0) {
        return updatedDiff;
      }
      const createdDiff = parseInstantMs(b.createdAt, 'createdAt') - parseInstantMs(a.createdAt, 'createdAt');
      if (createdDiff !== 0) {
        return createdDiff;
      }
      return compareStrings(a.id, b.id);
    });
}

/**
 * Selects non-deleted dropped tasks, ordered most recently updated first.
 */
export function selectDroppedTasks(tasks: readonly TaskRecord[]): TaskRecord[] {
  return tasks
    .filter((task) => task.deletedAt === null && task.status === 'dropped')
    .sort((a, b) => {
      const updatedDiff = parseInstantMs(b.updatedAt, 'updatedAt') - parseInstantMs(a.updatedAt, 'updatedAt');
      if (updatedDiff !== 0) {
        return updatedDiff;
      }
      const createdDiff = parseInstantMs(b.createdAt, 'createdAt') - parseInstantMs(a.createdAt, 'createdAt');
      if (createdDiff !== 0) {
        return createdDiff;
      }
      return compareStrings(a.id, b.id);
    });
}

/**
 * Returns an updated copy of `task` with only `plannedDate` and `updatedAt` modified,
 * leaving deadline metadata (`dueKind`, `originalDueDate`, `originalDueAt`, `dueTimezone`) intact.
 */
export function rescheduleTaskPlannedDate(
  task: TaskRecord,
  targetLocalDate: string,
  nowIso: string,
): TaskRecord {
  parseLocalDateParts(targetLocalDate);
  parseInstantMs(nowIso, 'nowIso');

  return {
    ...task,
    plannedDate: targetLocalDate,
    updatedAt: nowIso,
  };
}

/**
 * Builds a stable, normalized delivery deduplication key for a reminder firing.
 */
export function makeDeliveryKey(
  taskId: string,
  reminderRevision: number,
  scheduledForIso: string,
): string {
  if (taskId.length === 0) {
    throw new RangeError('taskId must not be empty');
  }
  if (!Number.isInteger(reminderRevision) || reminderRevision < 0) {
    throw new RangeError(`Invalid reminderRevision: ${reminderRevision}`);
  }
  const normalizedIso = new Date(parseInstantMs(scheduledForIso, 'scheduledForIso')).toISOString();
  return `${encodeURIComponent(taskId)}:${reminderRevision}:${normalizedIso}`;
}

function deferInstantOutOfQuietHours(
  instantMs: number,
  quietHours: QuietHoursConfig,
  zone: string,
): { deferred: boolean; effectiveMs: number } {
  if (!quietHours.enabled) {
    return { deferred: false, effectiveMs: instantMs };
  }

  const start = parseHourMinute(quietHours.startLocal, 'quietHours.startLocal');
  const end = parseHourMinute(quietHours.endLocal, 'quietHours.endLocal');

  if (start.totalMinutes === end.totalMinutes) {
    return { deferred: false, effectiveMs: instantMs };
  }

  const local = getZonedWallClockParts(instantMs, zone);
  const localMinutes = local.hour * 60 + local.minute;
  const isOvernight = start.totalMinutes > end.totalMinutes;

  const inQuietHours = isOvernight
    ? localMinutes >= start.totalMinutes || localMinutes < end.totalMinutes
    : localMinutes >= start.totalMinutes && localMinutes < end.totalMinutes;

  if (!inQuietHours) {
    return { deferred: false, effectiveMs: instantMs };
  }

  const targetDate =
    isOvernight && localMinutes >= start.totalMinutes
      ? addCalendarDays(local.year, local.month, local.day, 1)
      : { year: local.year, month: local.month, day: local.day };

  const effectiveMs = resolveZonedBoundaryAtOrAfter(
    instantMs,
    targetDate.year,
    targetDate.month,
    targetDate.day,
    end.hour,
    end.minute,
    zone,
  );

  return { deferred: true, effectiveMs };
}

/**
 * Computes the effective UTC ISO fire instant for an open, non-deleted task's reminder or snooze,
 * deferring across configured quiet hours in the task's reminder zone (or `appTimezone`).
 * Returns `null` when the task is closed/deleted or has no explicit reminder/snooze time.
 */
export function computeEffectiveFireInstant(
  task: TaskRecord,
  quietHours: QuietHoursConfig,
  appTimezone: string,
): string | null {
  if (task.deletedAt !== null || task.status !== 'open') {
    return null;
  }

  const candidateIso = task.snoozedUntil ?? task.reminderAt;
  if (candidateIso === null) {
    return null;
  }

  const candidateMs = parseInstantMs(candidateIso, 'reminder');
  const zone = task.reminderTimezone ?? appTimezone;
  const { effectiveMs } = deferInstantOutOfQuietHours(candidateMs, quietHours, zone);
  return new Date(effectiveMs).toISOString();
}

/**
 * Computes a consolidated catch-up summary at `nowIso` for missed open reminders not yet present
 * in `deliveredKeys`, enforcing a delivery-time quiet-hours gate while preserving stable original
 * delivery keys and counting obsolete alerts for done/dropped tasks as suppressed.
 */
export function computeCatchUpSummary(
  tasks: readonly TaskRecord[],
  deliveredKeys: ReadonlySet<string>,
  nowIso: string,
  quietHours: QuietHoursConfig,
  appTimezone: string,
): CatchUpSummary {
  const nowMs = parseInstantMs(nowIso, 'nowIso');
  const pendingEntries: CatchUpDeliveryEntry[] = [];
  let suppressedClosedCount = 0;

  for (const task of tasks) {
    if (task.deletedAt !== null) {
      continue;
    }

    if (task.status === 'open') {
      const effectiveFireAt = computeEffectiveFireInstant(task, quietHours, appTimezone);
      if (effectiveFireAt === null) {
        continue;
      }
      if (Date.parse(effectiveFireAt) > nowMs) {
        continue;
      }
      const deliveryKey = makeDeliveryKey(task.id, task.reminderRevision, effectiveFireAt);
      if (!deliveredKeys.has(deliveryKey)) {
        pendingEntries.push({ task, effectiveFireAt, deliveryKey });
      }
      continue;
    }

    if (task.status === 'done' || task.status === 'dropped') {
      const effectiveFireAt = computeEffectiveFireInstant(
        { ...task, status: 'open' },
        quietHours,
        appTimezone,
      );
      if (effectiveFireAt === null) {
        continue;
      }
      if (Date.parse(effectiveFireAt) > nowMs) {
        continue;
      }
      const deliveryKey = makeDeliveryKey(task.id, task.reminderRevision, effectiveFireAt);
      if (!deliveredKeys.has(deliveryKey)) {
        suppressedClosedCount += 1;
      }
    }
  }

  pendingEntries.sort((a, b) => {
    const fireDiff = Date.parse(a.effectiveFireAt) - Date.parse(b.effectiveFireAt);
    if (fireDiff !== 0) {
      return fireDiff;
    }
    return compareTasksByUrgencyScheduleCreatedId(a.task, b.task, appTimezone);
  });

  const nowQuiet = deferInstantOutOfQuietHours(nowMs, quietHours, appTimezone);
  if (nowQuiet.deferred) {
    return {
      missedOpenTasks: [],
      suppressedClosedCount,
      deliveryEntries: [],
      deferredByQuietHours: true,
      deferredUntil: new Date(nowQuiet.effectiveMs).toISOString(),
      deferredOpenTasks: pendingEntries.map((entry) => entry.task),
      deferredEntries: pendingEntries,
    };
  }

  return {
    missedOpenTasks: pendingEntries.map((entry) => entry.task),
    suppressedClosedCount,
    deliveryEntries: pendingEntries,
    deferredByQuietHours: false,
    deferredUntil: null,
    deferredOpenTasks: [],
    deferredEntries: [],
  };
}

/**
 * Detects whether the operating system IANA timezone differs from the stored app timezone.
 */
export function detectTimezoneDrift(
  storedZone: string,
  currentSystemZone: string,
): TimezoneDriftReport {
  return {
    drifted: storedZone !== currentSystemZone,
    storedZone,
    currentSystemZone,
  };
}
