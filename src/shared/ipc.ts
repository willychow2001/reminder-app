import type {
  BackupRestoreProbeResult,
  Phase1DiagnosticsSnapshot,
  SafeStorageProbeResult,
  SingleInstanceState,
  SqliteProbeResult,
  ToastProbeResult,
} from './types';

export const IPC_CHANNELS = {
  getSnapshot: 'phase1:get-snapshot',
  runSqliteProbe: 'phase1:run-sqlite-probe',
  runBackupProbe: 'phase1:run-backup-probe',
  runSafeStorageProbe: 'phase1:run-safestorage-probe',
  sendTestToast: 'phase1:send-test-toast',
  secondInstance: 'phase1:second-instance',
} as const;

export interface SqliteProbeRequest {
  label?: string;
}

export interface ToastProbeRequest {
  title?: string;
  body?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateBoundedOptionalString(
  record: Record<string, unknown>,
  key: string,
  maxLength = 200,
): string | undefined {
  const raw = record[key];
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new Error(`Invalid IPC payload: "${key}" must be a string.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.length > maxLength) {
    throw new Error(`Invalid IPC payload: "${key}" exceeds ${maxLength} characters.`);
  }
  return trimmed;
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new Error(`Invalid IPC payload: unexpected key "${key}".`);
    }
  }
}

export function validateSqliteProbeRequest(input: unknown): SqliteProbeRequest {
  if (input === undefined) {
    return {};
  }
  if (!isPlainRecord(input)) {
    throw new Error('Invalid IPC payload: expected plain object for SQLite probe.');
  }
  assertAllowedKeys(input, ['label']);
  const label = validateBoundedOptionalString(input, 'label', 200);
  return label !== undefined ? { label } : {};
}

export function validateToastRequest(input: unknown): ToastProbeRequest {
  if (input === undefined) {
    return {};
  }
  if (!isPlainRecord(input)) {
    throw new Error('Invalid IPC payload: expected plain object for toast request.');
  }
  assertAllowedKeys(input, ['title', 'body']);
  const title = validateBoundedOptionalString(input, 'title', 200);
  const body = validateBoundedOptionalString(input, 'body', 200);
  const result: ToastProbeRequest = {};
  if (title !== undefined) {
    result.title = title;
  }
  if (body !== undefined) {
    result.body = body;
  }
  return result;
}

export interface ReminderPreloadApi {
  getSnapshot: () => Promise<Phase1DiagnosticsSnapshot>;
  runSqliteProbe: (req?: SqliteProbeRequest) => Promise<SqliteProbeResult>;
  runBackupProbe: () => Promise<BackupRestoreProbeResult>;
  runSafeStorageProbe: () => Promise<SafeStorageProbeResult>;
  sendTestToast: (req?: ToastProbeRequest) => Promise<ToastProbeResult>;
  onSecondInstance: (callback: (state: SingleInstanceState) => void) => () => void;
}
