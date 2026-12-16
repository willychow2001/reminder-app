import type { TaskStatus } from './types';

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

export interface TaskItem {
  id: string;
  title: string;
  notes: string;
  status: TaskStatus;
  completed: boolean;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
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
}

export interface ValidatedCreateTaskRequest {
  title: string;
  notes: string;
}

export interface UpdateTaskRequest {
  id: string;
  title?: string;
  notes?: string;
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

const CANONICAL_UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// Explicit shared trim set matching Rust: Unicode White_Space (25 code points) union U+FEFF (BOM).
const TASK_TITLE_EDGE_TRIM_RE =
  /^[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$/g;
const VALID_TASK_STATUSES = new Set<TaskStatus>(['open', 'done', 'dropped']);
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
  assertAllowedKeys(input, ['title', 'notes']);
  const title = validateTaskTitle(input.title);
  const notes = input.notes === undefined ? '' : validateTaskNotes(input.notes);
  return { title, notes };
}

export function validateUpdateTaskRequest(input: unknown): UpdateTaskRequest {
  if (!isPlainRecord(input)) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Invalid update_task payload: expected plain object.',
    );
  }
  assertAllowedKeys(input, ['id', 'title', 'notes']);
  const id = validateTaskId(input.id);

  const result: UpdateTaskRequest = { id };
  if (input.title !== undefined) {
    result.title = validateTaskTitle(input.title);
  }
  if (input.notes !== undefined) {
    result.notes = validateTaskNotes(input.notes);
  }
  if (result.title === undefined && result.notes === undefined) {
    throw new TaskContractError(
      'VALIDATION_ERROR',
      'Task update requires at least one of title or notes.',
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

export function parseTaskItem(value: unknown): TaskItem {
  if (!isPlainRecord(value)) {
    throw new TaskContractError('DATABASE_ERROR', 'Invalid task item response.');
  }
  const { id, title, notes, status, completed, completedAt, createdAt, updatedAt } = value;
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
    !isNonEmptyString(updatedAt)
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
