import type { DueKind, TaskStatus } from './types';
import { isIanaTimeZone, isValidCalendarDate } from './due';

export const TASK_SCHEMA_VERSION = 1 as const;
export const TASK_TITLE_MAX_CHARS = 200 as const;
export const TASK_NOTES_MAX_CHARS = 4000 as const;
const TASK_TITLE_MAX_RAW_LENGTH = 4096 as const;
const TASK_NOTES_MAX_RAW_LENGTH = 32_768 as const;
export const TASK_LIST_DEFAULT_LIMIT = 200 as const;
export const TASK_LIST_MAX_LIMIT = 500 as const;
export const TASK_LIST_MAX_OFFSET = 100_000 as const;

export const TAURI_TASK_COMMANDS = {
  list: 'list_tasks',
  create: 'create_task',
  update: 'update_task',
  delete: 'delete_task',
  setCompleted: 'set_task_completed',
} as const;

export const TAURI_STICKY_COMMANDS = {
  getTask: 'get_task',
  openSticky: 'open_sticky_note',
  getOpenStickies: 'get_open_sticky_notes',
  getContext: 'get_sticky_context',
  startDrag: 'start_sticky_drag',
  setDirty: 'set_sticky_dirty',
  closeSticky: 'close_sticky_note',
  focusMain: 'focus_main_window',
} as const;

export const TASKS_CHANGED_EVENT = 'tasks://changed' as const;
export const STICKY_CHANGED_EVENT = 'sticky://changed' as const;
export const STICKY_CLOSE_REQUESTED_EVENT = 'sticky://close-requested' as const;
export const STICKY_MAIN_CLOSE_BLOCKED_EVENT = 'sticky://main-close-blocked' as const;

export type TaskListFilter = 'all' | 'open' | 'completed';

export type TaskErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_ID'
  | 'NOT_FOUND'
  | 'DATABASE_ERROR'
  | 'SCHEMA_ERROR'
  | 'PERMISSION_DENIED'
  | 'RUNTIME_UNAVAILABLE';

export interface TaskCommandErrorPayload {
  code: TaskErrorCode;
  message: string;
  field?: string;
}

export interface TaskDueInput {
  dueKind: DueKind;
  originalDueDate?: string | null;
  originalDueAt?: string | null;
  dueTimezone?: string | null;
}

export interface TaskItem {
  id: string;
  title: string;
  notes: string;
  status: TaskStatus;
  completed: boolean;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  dueKind: DueKind;
  originalDueDate: string | null;
  originalDueAt: string | null;
  dueTimezone: string | null;
  /** Native snapshot order within the running Tauri database session. */
  snapshotSequence?: number;
  dueNeedsReview?: boolean;
}

export interface ListTasksRequest {
  filter?: TaskListFilter;
  limit?: number;
  offset?: number;
}

export interface ValidatedListTasksRequest {
  filter: TaskListFilter;
  limit: number;
  offset: number;
}

export interface ListTasksResponse {
  tasks: TaskItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  schemaVersion: number;
}

export interface CreateTaskRequest {
  title: string;
  notes?: string;
  due?: TaskDueInput;
}

export interface ValidatedCreateTaskRequest {
  title: string;
  notes: string;
  due?: ValidatedTaskDueInput;
}

export interface ValidatedTaskDueInput {
  dueKind: DueKind;
  originalDueDate: string | null;
  originalDueAt: string | null;
  dueTimezone: string | null;
}

export interface UpdateTaskRequest {
  id: string;
  title?: string;
  notes?: string;
  due?: TaskDueInput;
}

export interface DeleteTaskRequest {
  id: string;
}

export interface DeleteTaskResult {
  id: string;
  deleted: boolean;
  alreadyDeleted: boolean;
  deletedAt: string;
}

export interface SetTaskCompletedRequest {
  id: string;
  completed: boolean;
}

export interface GetTaskRequest {
  id: string;
}

export interface OpenStickyNoteRequest {
  taskId?: string;
}

export interface OpenStickyNoteResult {
  label: string;
  taskId: string | null;
  focusedExisting: boolean;
}

export interface OpenStickyNotesResponse {
  openTaskIds: string[];
  totalOpen: number;
}

export interface StickyContext {
  label: string;
  taskId: string | null;
  task: TaskItem | null;
}

export interface TasksChangedEvent {
  reason: 'created' | 'updated' | 'deleted' | 'completed';
  taskId: string;
}

export interface StickyChangedEvent {
  openTaskIds: string[];
  totalOpen: number;
}

export interface SetStickyDirtyRequest {
  dirty: boolean;
}

export interface MainCloseBlockedEvent {
  dirtyCount: number;
}

const CANONICAL_UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// Explicit shared trim set matching Rust: Unicode White_Space (25 code points) union U+FEFF (BOM).
const TASK_TITLE_EDGE_TRIM_RE =
  /^[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$/g;
const VALID_TASK_STATUSES = new Set<TaskStatus>(['open', 'done', 'dropped']);
const VALID_DUE_KINDS = new Set<DueKind>(['none', 'date', 'instant']);
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRICT_RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/;
const VALID_LIST_FILTERS = new Set<TaskListFilter>(['all', 'open', 'completed']);
const VALID_ERROR_CODES = new Set<TaskErrorCode>([
  'VALIDATION_ERROR',
  'INVALID_ID',
  'NOT_FOUND',
  'DATABASE_ERROR',
  'SCHEMA_ERROR',
  'PERMISSION_DENIED',
  'RUNTIME_UNAVAILABLE',
]);

export class TaskContractError extends Error {
  readonly code: TaskErrorCode;
  readonly field?: string;

  constructor(code: TaskErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'TaskContractError';
    this.code = code;
    if (field !== undefined) {
      this.field = field;
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new TaskContractError(
        'VALIDATION_ERROR',
        `Invalid task payload: unexpected key "${key}".`,
        key,
      );
    }
  }
}

export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function countUnicodeChars(text: string): number {
  let count = 0;
  for (const _char of text) {
    count += 1;
  }
  return count;
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function trimTaskTitleEdges(text: string): string {
  return text.replace(TASK_TITLE_EDGE_TRIM_RE, '');
}

export function validateTaskId(id: unknown): string {
  if (typeof id !== 'string' || !CANONICAL_UUID_V4_RE.test(id)) {
    throw new TaskContractError(
      'INVALID_ID',
      'Task id must be a canonical lowercase UUID v4 string.',
      'id',
    );
  }
  return id;
}

export function validateTaskTitle(title: unknown): string {
  if (typeof title !== 'string') {
    throw new TaskContractError('VALIDATION_ERROR', 'Task title must be a string.', 'title');
  }
  if (title.length > TASK_TITLE_MAX_RAW_LENGTH) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      `Task title exceeds ${TASK_TITLE_MAX_CHARS} characters.`,
      'title',
    );
  }
  if (title.includes('\0') || hasLoneSurrogate(title)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Task title contains disallowed control or invalid Unicode characters.',
      'title',
    );
  }
  const normalized = trimTaskTitleEdges(normalizeLineEndings(title));
  if (normalized.length === 0) {
    throw new TaskContractError('VALIDATION_ERROR', 'Task title cannot be empty.', 'title');
  }
  if (countUnicodeChars(normalized) > TASK_TITLE_MAX_CHARS) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      `Task title exceeds ${TASK_TITLE_MAX_CHARS} characters.`,
      'title',
    );
  }
  return normalized;
}

export function validateTaskNotes(notes: unknown): string {
  if (typeof notes !== 'string') {
    throw new TaskContractError('VALIDATION_ERROR', 'Task notes must be a string.', 'notes');
  }
  if (notes.length > TASK_NOTES_MAX_RAW_LENGTH) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      `Task notes exceed ${TASK_NOTES_MAX_CHARS} characters.`,
      'notes',
    );
  }
  if (notes.includes('\0') || hasLoneSurrogate(notes)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Task notes contain disallowed control or invalid Unicode characters.',
      'notes',
    );
  }
  const normalized = normalizeLineEndings(notes);
  if (countUnicodeChars(normalized) > TASK_NOTES_MAX_CHARS) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      `Task notes exceed ${TASK_NOTES_MAX_CHARS} characters.`,
      'notes',
    );
  }
  return normalized;
}

function isValidIsoDateOnly(value: string): boolean {
  return value.length === 10 && ISO_DATE_ONLY_RE.test(value) &&
    isValidCalendarDate(Number(value.slice(0, 4)), Number(value.slice(5, 7)), Number(value.slice(8)));
}

function parseStrictRfc3339Instant(value: string): string | null {
  const match = STRICT_RFC3339_RE.exec(value);
  if (!match || match[0] !== value) return null;
  const datePart = `${match[1]}-${match[2]}-${match[3]}`;
  if (!isValidIsoDateOnly(datePart)) return null;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (match[7] !== 'Z') {
    const offH = Number(match[9]);
    const offM = Number(match[10]);
    if (offH > 23 || offM > 59) return null;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const utc = new Date(ms);
  if (utc.getUTCFullYear() < 1 || utc.getUTCFullYear() > 9999) return null;
  return utc.toISOString();
}

function validateDueTimezone(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !isIanaTimeZone(raw)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Due timezone must be a valid IANA timezone identifier.',
      'due',
    );
  }
  return raw;
}

export function validateTaskDueInput(input: unknown): ValidatedTaskDueInput {
  if (!isPlainRecord(input)) {
    throw new TaskContractError('VALIDATION_ERROR', 'Invalid task due payload.', 'due');
  }
  assertAllowedKeys(input, ['dueKind', 'originalDueDate', 'originalDueAt', 'dueTimezone']);
  const { dueKind, originalDueDate, originalDueAt, dueTimezone } = input;
  if (typeof dueKind !== 'string' || !VALID_DUE_KINDS.has(dueKind as DueKind)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Due kind must be "none", "date", or "instant".',
      'due',
    );
  }
  if (dueKind === 'none') {
    if (
      (originalDueDate !== undefined && originalDueDate !== null) ||
      (originalDueAt !== undefined && originalDueAt !== null) ||
      (dueTimezone !== undefined && dueTimezone !== null)
    ) {
      throw new TaskContractError(
        'VALIDATION_ERROR',
        'Cleared due date must not include date, instant, or timezone fields.',
        'due',
      );
    }
    return {
      dueKind: 'none',
      originalDueDate: null,
      originalDueAt: null,
      dueTimezone: null,
    };
  }
  if (dueKind === 'date') {
    if (typeof originalDueDate !== 'string' || !isValidIsoDateOnly(originalDueDate)) {
      throw new TaskContractError(
        'VALIDATION_ERROR',
        'Due date must be a valid YYYY-MM-DD calendar date.',
        'due',
      );
    }
    if (originalDueAt !== undefined && originalDueAt !== null) {
      throw new TaskContractError(
        'VALIDATION_ERROR',
        'Date-only due value cannot include an instant timestamp.',
        'due',
      );
    }
    return {
      dueKind: 'date',
      originalDueDate,
      originalDueAt: null,
      dueTimezone: validateDueTimezone(dueTimezone),
    };
  }
  const normalizedInstant =
    typeof originalDueAt === 'string' ? parseStrictRfc3339Instant(originalDueAt) : null;
  if (!normalizedInstant) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Due date and time must be a valid ISO-8601 timestamp.',
      'due',
    );
  }
  if (originalDueDate !== undefined && originalDueDate !== null) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Timed due value cannot include a date-only field.',
      'due',
    );
  }
  return {
    dueKind: 'instant',
    originalDueDate: null,
    originalDueAt: normalizedInstant,
    dueTimezone: validateDueTimezone(dueTimezone),
  };
}

export function validateListTasksRequest(input?: unknown): ValidatedListTasksRequest {
  if (input === undefined) {
    return {
      filter: 'all',
      limit: TASK_LIST_DEFAULT_LIMIT,
      offset: 0,
    };
  }
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid list_tasks payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['filter', 'limit', 'offset']);

  let filter: TaskListFilter = 'all';
  if (input.filter !== undefined) {
    if (typeof input.filter !== 'string' || !VALID_LIST_FILTERS.has(input.filter as TaskListFilter)) {
      throw new TaskContractError(
        'VALIDATION_ERROR',
        'Task list filter must be "all", "open", or "completed".',
        'filter',
      );
    }
    filter = input.filter as TaskListFilter;
  }

  let limit: number = TASK_LIST_DEFAULT_LIMIT;
  if (input.limit !== undefined) {
    if (
      typeof input.limit !== 'number' ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > TASK_LIST_MAX_LIMIT
    ) {
      throw new TaskContractError(
        'VALIDATION_ERROR',
        `Task list limit must be an integer between 1 and ${TASK_LIST_MAX_LIMIT}.`,
        'limit',
      );
    }
    limit = input.limit;
  }

  let offset = 0;
  if (input.offset !== undefined) {
    if (
      typeof input.offset !== 'number' ||
      !Number.isInteger(input.offset) ||
      input.offset < 0 ||
      input.offset > TASK_LIST_MAX_OFFSET
    ) {
      throw new TaskContractError(
        'VALIDATION_ERROR',
        `Task list offset must be an integer between 0 and ${TASK_LIST_MAX_OFFSET}.`,
        'offset',
      );
    }
    offset = input.offset;
  }

  return { filter, limit, offset };
}

export function validateCreateTaskRequest(input: unknown): ValidatedCreateTaskRequest {
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid create_task payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['title', 'notes', 'due']);
  const title = validateTaskTitle(input.title);
  const notes = input.notes === undefined ? '' : validateTaskNotes(input.notes);
  const result: ValidatedCreateTaskRequest = { title, notes };
  if (input.due !== undefined) {
    result.due = validateTaskDueInput(input.due);
  }
  return result;
}

export function validateUpdateTaskRequest(input: unknown): UpdateTaskRequest {
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid update_task payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['id', 'title', 'notes', 'due']);
  const id = validateTaskId(input.id);

  const result: UpdateTaskRequest = { id };
  if (input.title !== undefined) {
    result.title = validateTaskTitle(input.title);
  }
  if (input.notes !== undefined) {
    result.notes = validateTaskNotes(input.notes);
  }
  if (input.due !== undefined) {
    result.due = validateTaskDueInput(input.due);
  }
  if (result.title === undefined && result.notes === undefined && result.due === undefined) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Task update requires at least one of title, notes, or due.',
    );
  }
  return result;
}

export function validateDeleteTaskRequest(input: unknown): DeleteTaskRequest {
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid delete_task payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['id']);
  return { id: validateTaskId(input.id) };
}

export function validateGetTaskRequest(input: unknown): GetTaskRequest {
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid get_task payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['id']);
  return { id: validateTaskId(input.id) };
}

export function validateOpenStickyNoteRequest(input?: unknown): OpenStickyNoteRequest {
  if (input === undefined) {
    return {};
  }
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid open_sticky_note payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['taskId']);
  if (input.taskId === undefined) {
    return {};
  }
  return { taskId: validateTaskId(input.taskId) };
}

export function validateSetTaskCompletedRequest(input: unknown): SetTaskCompletedRequest {
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid set_task_completed payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['id', 'completed']);
  const id = validateTaskId(input.id);
  if (typeof input.completed !== 'boolean') {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Task completed flag must be a boolean.',
      'completed',
    );
  }
  return { id, completed: input.completed };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function validateSetStickyDirtyRequest(input: unknown): SetStickyDirtyRequest {
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid set_sticky_dirty payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['dirty']);
  if (typeof input.dirty !== 'boolean') {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Sticky dirty flag must be a boolean.',
      'dirty',
    );
  }
  return { dirty: input.dirty };
}

export function parseTaskItem(value: unknown): TaskItem {
  if (!isPlainRecord(value)) {
    throw new TaskContractError('DATABASE_ERROR', 'Invalid task item response.');
  }
  const {
    id,
    title,
    notes,
    status,
    completed,
    completedAt,
    createdAt,
    updatedAt,
    dueKind,
    originalDueDate,
    originalDueAt,
    dueTimezone,
    snapshotSequence,
    dueNeedsReview,
  } = value;
  const dueTimezoneValid = dueTimezone === null ||
    (dueKind !== 'none' && typeof dueTimezone === 'string' && isIanaTimeZone(dueTimezone));
  const dueValid =
    typeof dueKind === 'string' &&
    VALID_DUE_KINDS.has(dueKind as DueKind) &&
    dueTimezoneValid &&
    ((dueKind === 'none' && originalDueDate === null && originalDueAt === null) ||
      (dueKind === 'date' &&
        typeof originalDueDate === 'string' &&
        isValidIsoDateOnly(originalDueDate) &&
        originalDueAt === null) ||
      (dueKind === 'instant' &&
        typeof originalDueAt === 'string' &&
        parseStrictRfc3339Instant(originalDueAt) !== null &&
        originalDueDate === null));
  if (
    !isNonEmptyString(id) ||
    typeof title !== 'string' ||
    typeof notes !== 'string' ||
    typeof status !== 'string' ||
    !VALID_TASK_STATUSES.has(status as TaskStatus) ||
    typeof completed !== 'boolean' ||
    completed !== (status === 'done') ||
    !(completedAt === null || isNonEmptyString(completedAt)) ||
    !isNonEmptyString(createdAt) ||
    !isNonEmptyString(updatedAt) ||
    (snapshotSequence !== undefined &&
      (typeof snapshotSequence !== 'number' || !Number.isSafeInteger(snapshotSequence) || snapshotSequence < 1)) ||
    (dueNeedsReview !== undefined && typeof dueNeedsReview !== 'boolean') ||
    !dueValid
  ) {
    throw new TaskContractError('DATABASE_ERROR', 'Malformed task item response.');
  }
  return {
    id,
    title,
    notes,
    status: status as TaskStatus,
    completed,
    completedAt,
    createdAt,
    updatedAt,
    dueKind: dueKind as DueKind,
    originalDueDate: originalDueDate as string | null,
    originalDueAt: originalDueAt as string | null,
    dueTimezone: dueTimezone as string | null,
    ...(snapshotSequence === undefined ? {} : { snapshotSequence }),
    ...(dueNeedsReview === undefined ? {} : { dueNeedsReview }),
  };
}

export function parseListTasksResponse(value: unknown): ListTasksResponse {
  if (!isPlainRecord(value)) {
    throw new TaskContractError('DATABASE_ERROR', 'Invalid list_tasks response.');
  }
  const { tasks, total, limit, offset, hasMore, schemaVersion } = value;
  if (
    !Array.isArray(tasks) ||
    typeof total !== 'number' ||
    !Number.isInteger(total) ||
    total < 0 ||
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > TASK_LIST_MAX_LIMIT ||
    typeof offset !== 'number' ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    typeof hasMore !== 'boolean' ||
    typeof schemaVersion !== 'number' ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1
  ) {
    throw new TaskContractError('DATABASE_ERROR', 'Malformed list_tasks response.');
  }
  return {
    tasks: tasks.map(parseTaskItem),
    total,
    limit,
    offset,
    hasMore,
    schemaVersion,
  };
}

export function parseDeleteTaskResult(value: unknown): DeleteTaskResult {
  if (!isPlainRecord(value)) {
    throw new TaskContractError('DATABASE_ERROR', 'Invalid delete_task response.');
  }
  const { id, deleted, alreadyDeleted, deletedAt } = value;
  if (
    !isNonEmptyString(id) ||
    typeof deleted !== 'boolean' ||
    typeof alreadyDeleted !== 'boolean' ||
    deleted === alreadyDeleted ||
    !isNonEmptyString(deletedAt)
  ) {
    throw new TaskContractError('DATABASE_ERROR', 'Malformed delete_task response.');
  }
  return { id, deleted, alreadyDeleted, deletedAt };
}

export function parseOpenStickyNoteResult(value: unknown): OpenStickyNoteResult {
  if (!isPlainRecord(value)) {
    throw new TaskContractError('DATABASE_ERROR', 'Invalid open_sticky_note response.');
  }
  const { label, taskId, focusedExisting } = value;
  if (
    !isNonEmptyString(label) ||
    !(taskId === null || isNonEmptyString(taskId)) ||
    typeof focusedExisting !== 'boolean'
  ) {
    throw new TaskContractError('DATABASE_ERROR', 'Malformed open_sticky_note response.');
  }
  return { label, taskId, focusedExisting };
}

export function parseOpenStickyNotesResponse(value: unknown): OpenStickyNotesResponse {
  if (!isPlainRecord(value)) {
    throw new TaskContractError('DATABASE_ERROR', 'Invalid get_open_sticky_notes response.');
  }
  const { openTaskIds, totalOpen } = value;
  if (
    !Array.isArray(openTaskIds) ||
    !openTaskIds.every(isNonEmptyString) ||
    typeof totalOpen !== 'number' ||
    !Number.isInteger(totalOpen) ||
    totalOpen < 0
  ) {
    throw new TaskContractError('DATABASE_ERROR', 'Malformed get_open_sticky_notes response.');
  }
  return { openTaskIds, totalOpen };
}

export function parseStickyContext(value: unknown): StickyContext {
  if (!isPlainRecord(value)) {
    throw new TaskContractError('DATABASE_ERROR', 'Invalid get_sticky_context response.');
  }
  const { label, taskId, task } = value;
  if (!isNonEmptyString(label) || !(taskId === null || isNonEmptyString(taskId))) {
    throw new TaskContractError('DATABASE_ERROR', 'Malformed get_sticky_context response.');
  }
  return {
    label,
    taskId,
    task: task === null ? null : parseTaskItem(task),
  };
}

export function normalizeTaskCommandError(error: unknown): TaskContractError {
  if (error instanceof TaskContractError) {
    return error;
  }
  if (isPlainRecord(error)) {
    const { code, message, field } = error;
    if (
      typeof code === 'string' &&
      VALID_ERROR_CODES.has(code as TaskErrorCode) &&
      typeof message === 'string' &&
      message.length > 0 &&
      (field === undefined || typeof field === 'string')
    ) {
      return new TaskContractError(code as TaskErrorCode, message, field);
    }
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const lower = rawMessage.toLowerCase();
  if (lower.includes('not allowed') || lower.includes('permission') || lower.includes('restricted')) {
    return new TaskContractError('PERMISSION_DENIED', rawMessage);
  }
  return new TaskContractError('DATABASE_ERROR', rawMessage || 'Task command failed.');
}
