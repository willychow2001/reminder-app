import type { DueKind } from './types';
import type { TaskDueInput, TaskItem } from './tasks';
import ianaZones from './iana-timezones-2026a.json';

// Public-domain Zone and Link names from the IANA tzdata2026a release, including backward.
// Rust reads the same list so browser ICU updates cannot change the accepted wire contract.
const ianaNames = new Set(ianaZones.map((zone) => zone.toLowerCase()));

export function isIanaTimeZone(zone: string): boolean {
  return !/[^\x00-\x7f]/.test(zone) && ianaNames.has(zone.toLowerCase());
}

export function getLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || year < 1 || year > 9999) return false;
  if (!Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() + 1 === month &&
    probe.getUTCDate() === day
  );
}

/**
 * Formats a UTC ISO instant into a `YYYY-MM-DDTHH:mm` value suitable for
 * `<input type="datetime-local">` using the user's local wall clock.
 * Returns `''` if invalid.
 */
export function isoInstantToLocalInput(isoInstant: string | null): string {
  if (!isoInstant) return '';
  const ms = Date.parse(isoInstant);
  if (Number.isNaN(ms)) return '';
  const d = new Date(ms);
  const year = d.getFullYear();
  if (year < 1 || year > 9999) return '';
  return `${String(year).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Converts a local `YYYY-MM-DDTHH:mm` input string into a `TaskDueInput`
 * carrying the UTC ISO-8601 instant and local IANA timezone.
 * Empty string yields `{ dueKind: 'none' }` without inventing a deadline.
 * Throws a plain Error on malformed, non-existent, or DST-skipped local times.
 */
export function localInputToDueInput(
  rawValue: string,
  timeZone: string = getLocalTimeZone(),
): TaskDueInput {
  const value = rawValue.trim();
  if (value === '') {
    return { dueKind: 'none' };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) {
    throw new Error('Choose a valid due date and time.');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;

  if (!isValidCalendarDate(year, month, day)) {
    throw new Error('That calendar date does not exist.');
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    throw new Error('Enter a valid time between 00:00 and 23:59.');
  }

  const localDate = new Date(2000, 0, 1, 12);
  localDate.setFullYear(year, month - 1, day);
  localDate.setHours(hour, minute, second, 0);
  if (
    localDate.getFullYear() !== year ||
    localDate.getMonth() + 1 !== month ||
    localDate.getDate() !== day ||
    localDate.getHours() !== hour ||
    localDate.getMinutes() !== minute
  ) {
    throw new Error('That local time does not exist in your timezone (clock change). Choose another time.');
  }

  return {
    dueKind: 'instant',
    originalDueAt: localDate.toISOString(),
    dueTimezone: isIanaTimeZone(timeZone) ? timeZone : null,
  };
}

/**
 * Formats a persisted task due value for display without inventing a time on
 * date-only tasks or shifting calendar dates across timezones.
 */
export function formatTaskDueDisplay(
  task: Pick<TaskItem, 'dueKind' | 'originalDueDate' | 'originalDueAt' | 'dueTimezone'>,
  options?: { locale?: string },
): string | null {
  if (task.dueKind === 'none') {
    return null;
  }
  if (task.dueKind === 'date') {
    return task.originalDueDate ?? null;
  }
  if (!task.originalDueAt) {
    return null;
  }
  const ms = Date.parse(task.originalDueAt);
  if (Number.isNaN(ms)) {
    return task.originalDueAt;
  }
  const formatted = new Intl.DateTimeFormat(options?.locale ?? undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
  return formatted;
}

export interface DueDraftState {
  /** 'none' | 'date' | 'instant' mode represented by the editor draft. */
  kind: DueKind;
  /** `YYYY-MM-DDTHH:mm` local value when `kind === 'instant'`, otherwise `''`. */
  localDateTime: string;
  /** `YYYY-MM-DD` date-only value when preserving an existing `kind === 'date'` task. */
  dateOnly: string | null;
  /** Original IANA timezone retained when preserving a `date` or untouched `instant`. */
  timezone: string | null;
}

export function dueDraftFromTask(task: TaskItem | null): DueDraftState {
  if (!task || task.dueKind === 'none') {
    return { kind: 'none', localDateTime: '', dateOnly: null, timezone: null };
  }
  if (task.dueKind === 'date') {
    return {
      kind: 'date',
      localDateTime: '',
      dateOnly: task.originalDueDate,
      timezone: task.dueTimezone,
    };
  }
  return {
    kind: 'instant',
    localDateTime: isoInstantToLocalInput(task.originalDueAt),
    dateOnly: null,
    timezone: task.dueTimezone,
  };
}

export type StickyNoteTone = 'yellow' | 'red' | 'grey';
type DeadlineTask = Pick<TaskItem, 'completed' | 'status' | 'dueKind' | 'originalDueAt'>;

export const DEADLINE_HEARTBEAT_MS = 30_000;

export function activeDeadlineMs(task: DeadlineTask | null): number | null {
  if (!task || task.completed || task.status !== 'open') return null;
  if (task.dueKind !== 'instant' || !task.originalDueAt) return null;
  const dueMs = Date.parse(task.originalDueAt);
  return Number.isFinite(dueMs) ? dueMs : null;
}

/**
 * Computes the sticky note surface tone strictly from the persisted task state:
 * - completed (`status === 'done'` or `completed === true`) => 'grey' regardless of deadline
 * - incomplete with timed `dueKind === 'instant'` and `nowMs >= dueMs` => 'red'
 * - incomplete with future `dueAt`, date-only (no invented midnight), or no deadline => 'yellow'
 */
export function getStickyNoteTone(
  task: DeadlineTask | null,
  nowMs: number = Date.now(),
): StickyNoteTone {
  if (!task) return 'yellow';
  if (task.completed || task.status === 'done') return 'grey';
  const dueMs = activeDeadlineMs(task);
  return dueMs !== null && nowMs >= dueMs ? 'red' : 'yellow';
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Returns milliseconds until the task crosses from future-yellow to overdue-red,
 * or `null` if no transition is pending (completed, no instant due, or already overdue).
 */
export function msUntilNextDueBoundary(
  task: DeadlineTask | null,
  nowMs: number = Date.now(),
): number | null {
  const dueMs = activeDeadlineMs(task);
  if (dueMs === null || nowMs >= dueMs) return null;
  return Math.min(Math.max(1, dueMs - nowMs), MAX_TIMEOUT_MS);
}

export function isDueDraftDirty(draft: DueDraftState, task: TaskItem | null): boolean {
  const baseline = dueDraftFromTask(task);
  if (draft.kind !== baseline.kind) return true;
  if (draft.kind === 'date') return draft.dateOnly !== baseline.dateOnly;
  if (draft.kind === 'instant') return draft.localDateTime !== baseline.localDateTime;
  return false;
}
