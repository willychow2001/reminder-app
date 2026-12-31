import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { SqliteProbeResult, BackupRestoreProbeResult, ToastProbeResult } from '../shared/types';
import { validateToastRequest, type ToastProbeRequest } from '../shared/ipc';
import {
  normalizeTaskCommandError,
  parseDeleteTaskResult,
  parseListTasksResponse,
  parseOpenStickyNoteResult,
  parseOpenStickyNotesResponse,
  parseStickyContext,
  parseTaskItem,
  STICKY_CHANGED_EVENT,
  STICKY_CLOSE_REQUESTED_EVENT,
  STICKY_MAIN_CLOSE_BLOCKED_EVENT,
  TAURI_STICKY_COMMANDS,
  TAURI_TASK_COMMANDS,
  TaskContractError,
  TASKS_CHANGED_EVENT,
  validateCreateTaskRequest,
  validateDeleteTaskRequest,
  validateGetTaskRequest,
  validateListTasksRequest,
  validateOpenStickyNoteRequest,
  validateSetStickyDirtyRequest,
  validateSetTaskCompletedRequest,
  validateUpdateTaskRequest,
  type CreateTaskRequest,
  type DeleteTaskRequest,
  type DeleteTaskResult,
  type GetTaskRequest,
  type ListTasksRequest,
  type ListTasksResponse,
  type MainCloseBlockedEvent,
  type OpenStickyNoteRequest,
  type OpenStickyNoteResult,
  type OpenStickyNotesResponse,
  type SetStickyDirtyRequest,
  type SetTaskCompletedRequest,
  type StickyChangedEvent,
  type StickyContext,
  type TaskItem,
  type TasksChangedEvent,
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
  command:
    | (typeof TAURI_TASK_COMMANDS)[keyof typeof TAURI_TASK_COMMANDS]
    | (typeof TAURI_STICKY_COMMANDS)[keyof typeof TAURI_STICKY_COMMANDS],
  prepareRequest: (() => unknown) | null,
  parseResponse: (raw: unknown) => T,
): Promise<T> {
  if (!isTauri()) {
    throw new TaskContractError(
      'RUNTIME_UNAVAILABLE',
      'Tauri runtime unavailable; open the native Tauri shell.',
    );
  }
  const request = prepareRequest ? prepareRequest() : undefined;
  try {
    const result: unknown = prepareRequest
      ? await invoke(command, { request })
      : await invoke(command);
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

export function getTauriTask(request: GetTaskRequest): Promise<TaskItem> {
  return invokeTaskCommand(
    TAURI_STICKY_COMMANDS.getTask,
    () => validateGetTaskRequest(request),
    parseTaskItem,
  );
}

export function openTauriStickyNote(request?: OpenStickyNoteRequest): Promise<OpenStickyNoteResult> {
  return invokeTaskCommand(
    TAURI_STICKY_COMMANDS.openSticky,
    () => validateOpenStickyNoteRequest(request),
    parseOpenStickyNoteResult,
  );
}

export function getOpenTauriStickyNotes(): Promise<OpenStickyNotesResponse> {
  return invokeTaskCommand(
    TAURI_STICKY_COMMANDS.getOpenStickies,
    null,
    parseOpenStickyNotesResponse,
  );
}

export function getTauriStickyContext(): Promise<StickyContext> {
  return invokeTaskCommand(
    TAURI_STICKY_COMMANDS.getContext,
    null,
    parseStickyContext,
  );
}

export function startTauriStickyDrag(): Promise<void> {
  return invokeTaskCommand(TAURI_STICKY_COMMANDS.startDrag, null, () => undefined);
}

export function setTauriStickyDirty(request: SetStickyDirtyRequest): Promise<void> {
  return invokeTaskCommand(
    TAURI_STICKY_COMMANDS.setDirty,
    () => validateSetStickyDirtyRequest(request),
    () => undefined,
  );
}

export function closeTauriStickyNote(): Promise<void> {
  return invokeTaskCommand(TAURI_STICKY_COMMANDS.closeSticky, null, () => undefined);
}

export function focusTauriMainWindow(): Promise<void> {
  return invokeTaskCommand(TAURI_STICKY_COMMANDS.focusMain, null, () => undefined);
}

export function listenTauriTasksChanged(
  handler: (event: TasksChangedEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => undefined);
  }
  return listen<TasksChangedEvent>(TASKS_CHANGED_EVENT, (ev) => {
    if (ev.payload && typeof ev.payload.taskId === 'string') {
      handler(ev.payload);
    }
  });
}

export function listenTauriStickyChanged(
  handler: (event: StickyChangedEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => undefined);
  }
  return listen<StickyChangedEvent>(STICKY_CHANGED_EVENT, (ev) => {
    if (ev.payload && Array.isArray(ev.payload.openTaskIds)) {
      handler(ev.payload);
    }
  });
}

export function listenTauriStickyCloseRequested(handler: () => void): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => undefined);
  }
  return listen<unknown>(STICKY_CLOSE_REQUESTED_EVENT, () => {
    handler();
  });
}

export function listenTauriMainCloseBlocked(
  handler: (event: MainCloseBlockedEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => undefined);
  }
  return listen<MainCloseBlockedEvent>(STICKY_MAIN_CLOSE_BLOCKED_EVENT, (ev) => {
    if (ev.payload && typeof ev.payload.dirtyCount === 'number') {
      handler(ev.payload);
    }
  });
}
