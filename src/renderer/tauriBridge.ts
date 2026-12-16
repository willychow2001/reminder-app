import { invoke, isTauri } from '@tauri-apps/api/core';
import type { SqliteProbeResult, BackupRestoreProbeResult, ToastProbeResult } from '../shared/types';
import { validateToastRequest, type ToastProbeRequest } from '../shared/ipc';
import {
  normalizeTaskCommandError,
  parseDeleteTaskResult,
  parseListTasksResponse,
  parseTaskItem,
  TAURI_TASK_COMMANDS,
  TaskContractError,
  validateCreateTaskRequest,
  validateDeleteTaskRequest,
  validateListTasksRequest,
  validateSetTaskCompletedRequest,
  validateUpdateTaskRequest,
  type CreateTaskRequest,
  type DeleteTaskRequest,
  type DeleteTaskResult,
  type ListTasksRequest,
  type ListTasksResponse,
  type SetTaskCompletedRequest,
  type TaskItem,
  type UpdateTaskRequest,
} from '../shared/tasks';

export interface ShellStatus {
  protocolVersion: 1;
  runtime: 'tauri';
  appVersion: string;
  platform: string;
  arch: string;
  diagnostics: 'sqlite-toast';
}

// Keep transport private: only fixed commands and validated toast text are exposed.
export async function readShellStatus(): Promise<ShellStatus> {
  if (!isTauri()) throw new Error('Tauri runtime unavailable; open the native Tauri shell.');
  const result: unknown = await invoke('get_shell_status');
  if (!result || typeof result !== 'object') throw new Error('Invalid shell status response.');
  const status = result as Record<string, unknown>;
  if (
    status.protocolVersion !== 1 || status.runtime !== 'tauri' || status.diagnostics !== 'sqlite-toast' ||
    !['appVersion', 'platform', 'arch'].every((key) =>
      typeof status[key] === 'string' && status[key].length > 0 && status[key].length <= 80)
  ) throw new Error('Unsupported shell status response.');
  return status as unknown as ShellStatus;
}

export const tauriAvailable = () => isTauri();
async function nativeProbe<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new Error('Tauri runtime unavailable; open the native Tauri shell.');
  const result: unknown = args ? await invoke(command, args) : await invoke(command);
  if (!result || typeof result !== 'object' || typeof (result as Record<string, unknown>).ok !== 'boolean') {
    throw new Error('Invalid native probe response.');
  }
  return result as T;
}
export const runTauriSqliteProbe = () => nativeProbe<SqliteProbeResult>('run_sqlite_probe');
export const runTauriBackupProbe = () => nativeProbe<BackupRestoreProbeResult>('run_backup_probe');
export interface TauriToastResult extends ToastProbeResult {
  notificationId: string;
  accepted: boolean;
  focusSucceeded: boolean;
  identityRegistered: boolean;
  notificationSetting: string | null;
  activationSource?: 'protocol';
  coldStart?: boolean;
}
export const sendTauriToast = (request: ToastProbeRequest = {}) =>
  nativeProbe<TauriToastResult>('send_test_toast', { request: validateToastRequest(request) });
export async function readTauriToast(): Promise<TauriToastResult | null> {
  if (!isTauri()) throw new Error('Tauri runtime unavailable; open the native Tauri shell.');
  return invoke<TauriToastResult | null>('get_toast_status');
}

async function invokeTaskCommand<T>(
  command: (typeof TAURI_TASK_COMMANDS)[keyof typeof TAURI_TASK_COMMANDS],
  prepareRequest: () => unknown,
  parseResponse: (raw: unknown) => T,
): Promise<T> {
  if (!isTauri()) {
    throw new TaskContractError(
      'RUNTIME_UNAVAILABLE',
      'Tauri runtime unavailable; open the native Tauri shell.',
    );
  }
  const request = prepareRequest();
  try {
    const result: unknown = await invoke(command, { request });
    return parseResponse(result);
  } catch (error) {
    throw normalizeTaskCommandError(error);
  }
}

export function listTauriTasks(request?: ListTasksRequest): Promise<ListTasksResponse> {
  return invokeTaskCommand(
    TAURI_TASK_COMMANDS.list,
    () => validateListTasksRequest(request),
    parseListTasksResponse,
  );
}

export function createTauriTask(request: CreateTaskRequest): Promise<TaskItem> {
  return invokeTaskCommand(
    TAURI_TASK_COMMANDS.create,
    () => validateCreateTaskRequest(request),
    parseTaskItem,
  );
}

export function updateTauriTask(request: UpdateTaskRequest): Promise<TaskItem> {
  return invokeTaskCommand(
    TAURI_TASK_COMMANDS.update,
    () => validateUpdateTaskRequest(request),
    parseTaskItem,
  );
}

export function deleteTauriTask(request: DeleteTaskRequest): Promise<DeleteTaskResult> {
  return invokeTaskCommand(
    TAURI_TASK_COMMANDS.delete,
    () => validateDeleteTaskRequest(request),
    parseDeleteTaskResult,
  );
}

export function setTauriTaskCompleted(request: SetTaskCompletedRequest): Promise<TaskItem> {
  return invokeTaskCommand(
    TAURI_TASK_COMMANDS.setCompleted,
    () => validateSetTaskCompletedRequest(request),
    parseTaskItem,
  );
}
