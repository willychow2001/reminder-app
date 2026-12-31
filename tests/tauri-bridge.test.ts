import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeTauriStickyNote,
  createTauriTask,
  deleteTauriTask,
  focusTauriMainWindow,
  getOpenTauriStickyNotes,
  getTauriStickyContext,
  getTauriTask,
  listTauriTasks,
  openTauriStickyNote,
  readShellStatus,
  readTauriToast,
  runTauriBackupProbe,
  runTauriSqliteProbe,
  sendTauriToast,
  setTauriTaskCompleted,
  startTauriStickyDrag,
  updateTauriTask,
} from '../src/renderer/tauriBridge';
import { TaskContractError } from '../src/shared/tasks';

const { invoke, isTauri, listen } = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
  listen: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));

const validStatus = {
  protocolVersion: 1, runtime: 'tauri', appVersion: '0.1.0', platform: 'windows', arch: 'x86_64', diagnostics: 'sqlite-toast',
};
const VALID_TASK_ID = '550e8400-e29b-41d4-a716-446655440000';
const validTask = {
  id: VALID_TASK_ID,
  title: '買牛奶',
  notes: '第一行\n第二行',
  status: 'open' as const,
  completed: false,
  completedAt: null,
  createdAt: '2026-12-16T09:00:00.000Z',
  updatedAt: '2026-12-16T09:00:00.000Z',
  dueKind: 'none' as const,
  originalDueDate: null,
  originalDueAt: null,
  dueTimezone: null,
};

describe('restricted Tauri bridge', () => {
  beforeEach(() => { vi.resetAllMocks(); isTauri.mockReturnValue(true); });

  it('invokes only the metadata command with no arguments', async () => {
    invoke.mockResolvedValue(validStatus);
    await expect(readShellStatus()).resolves.toEqual(validStatus);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('get_shell_status');
  });

  it('does not invoke native commands in a regular browser', async () => {
    isTauri.mockReturnValue(false);
    await expect(readShellStatus()).rejects.toThrow('Tauri runtime unavailable');
    await expect(runTauriSqliteProbe()).rejects.toThrow('Tauri runtime unavailable');
    await expect(runTauriBackupProbe()).rejects.toThrow('Tauri runtime unavailable');
    await expect(sendTauriToast()).rejects.toThrow('Tauri runtime unavailable');
    await expect(readTauriToast()).rejects.toThrow('Tauri runtime unavailable');
    await expect(listTauriTasks()).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(createTauriTask({ title: 'Test' })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(updateTauriTask({ id: VALID_TASK_ID, title: 'Edit' })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(deleteTauriTask({ id: VALID_TASK_ID })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(setTauriTaskCompleted({ id: VALID_TASK_ID, completed: true })).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('uses fixed probe commands without SQL or path arguments', async () => {
    invoke.mockResolvedValue({ok:true});
    await runTauriSqliteProbe(); await runTauriBackupProbe(); await sendTauriToast({title:'中文'});
    expect(invoke.mock.calls).toEqual([['run_sqlite_probe'],['run_backup_probe'],['send_test_toast',{request:{title:'中文'}}]]);
    expect(() => sendTauriToast({body:'x'.repeat(201)})).toThrow('exceeds 200');
    expect(() => sendTauriToast({path:'secret'} as never)).toThrow('unexpected key');
  });

  it('uses fixed M1.1 task CRUD commands and rejects invalid payloads before invoke', async () => {
    invoke
      .mockResolvedValueOnce(validTask)
      .mockResolvedValueOnce({
        tasks: [validTask],
        total: 1,
        limit: 200,
        offset: 0,
        hasMore: false,
        schemaVersion: 1,
      })
      .mockResolvedValueOnce({ ...validTask, title: '更新標題' })
      .mockResolvedValueOnce({
        ...validTask,
        status: 'done',
        completed: true,
        completedAt: '2026-12-16T09:05:00.000Z',
      })
      .mockResolvedValueOnce({
        id: VALID_TASK_ID,
        deleted: true,
        alreadyDeleted: false,
        deletedAt: '2026-12-16T09:06:00.000Z',
      });

    await expect(createTauriTask({ title: '  買牛奶  ', notes: '第一行\r\n第二行' })).resolves.toEqual(validTask);
    await expect(listTauriTasks()).resolves.toMatchObject({ total: 1, schemaVersion: 1 });
    await expect(updateTauriTask({ id: VALID_TASK_ID, title: '更新標題' })).resolves.toMatchObject({ title: '更新標題' });
    await expect(setTauriTaskCompleted({ id: VALID_TASK_ID, completed: true })).resolves.toMatchObject({ completed: true });
    await expect(deleteTauriTask({ id: VALID_TASK_ID })).resolves.toMatchObject({ deleted: true });

    expect(invoke.mock.calls).toEqual([
      ['create_task', { request: { title: '買牛奶', notes: '第一行\n第二行' } }],
      ['list_tasks', { request: { filter: 'all', limit: 200, offset: 0 } }],
      ['update_task', { request: { id: VALID_TASK_ID, title: '更新標題' } }],
      ['set_task_completed', { request: { id: VALID_TASK_ID, completed: true } }],
      ['delete_task', { request: { id: VALID_TASK_ID } }],
    ]);

    invoke.mockClear();
    await expect(createTauriTask({ title: '   ' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(createTauriTask({ title: 'ok', path: 'C:/secret.db' } as never)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(listTauriTasks({ sql: 'SELECT * FROM tasks' } as never)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(deleteTauriTask({ id: 'bad-id' })).rejects.toMatchObject({ code: 'INVALID_ID' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('propagates structured Rust errors, ACL failures, and rejects malformed task responses', async () => {
    invoke.mockRejectedValueOnce({ code: 'NOT_FOUND', message: 'Task not found', field: 'id' });
    await expect(deleteTauriTask({ id: VALID_TASK_ID })).rejects.toEqual(
      expect.objectContaining({ code: 'NOT_FOUND', field: 'id' }),
    );

    invoke.mockRejectedValueOnce(new Error('command create_task not allowed'));
    await expect(createTauriTask({ title: 'Blocked' })).rejects.toBeInstanceOf(TaskContractError);

    invoke.mockResolvedValueOnce({ id: VALID_TASK_ID, title: 'Bad', status: 'done', completed: false });
    await expect(createTauriTask({ title: 'Malformed' })).rejects.toMatchObject({ code: 'DATABASE_ERROR' });
  });

  it('propagates ACL/transport failures without manufacturing success', async () => {
    invoke.mockRejectedValue(new Error('command not allowed'));
    await expect(readShellStatus()).rejects.toThrow('command not allowed');
  });

  it('validates M2.1 sticky-note bridge commands and responses', async () => {
    invoke
      .mockResolvedValueOnce(validTask)
      .mockResolvedValueOnce({ label: `sticky-task-${VALID_TASK_ID}`, taskId: VALID_TASK_ID, focusedExisting: false })
      .mockResolvedValueOnce({ openTaskIds: [VALID_TASK_ID], totalOpen: 1 })
      .mockResolvedValueOnce({ label: `sticky-task-${VALID_TASK_ID}`, taskId: VALID_TASK_ID, task: validTask })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);

    await expect(getTauriTask({ id: VALID_TASK_ID })).resolves.toEqual(validTask);
    await expect(openTauriStickyNote({ taskId: VALID_TASK_ID })).resolves.toMatchObject({ focusedExisting: false });
    await expect(getOpenTauriStickyNotes()).resolves.toEqual({ openTaskIds: [VALID_TASK_ID], totalOpen: 1 });
    await expect(getTauriStickyContext()).resolves.toMatchObject({ taskId: VALID_TASK_ID, task: validTask });
    await expect(startTauriStickyDrag()).resolves.toBeUndefined();
    await expect(closeTauriStickyNote()).resolves.toBeUndefined();
    await expect(focusTauriMainWindow()).resolves.toBeUndefined();

    invoke.mockClear();
    await expect(getTauriTask({ id: 'bad-id' })).rejects.toMatchObject({ code: 'INVALID_ID' });
    await expect(openTauriStickyNote({ taskId: 'not-uuid' })).rejects.toMatchObject({ code: 'INVALID_ID' });
    await expect(openTauriStickyNote({ path: 'C:/secret' } as never)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(invoke).not.toHaveBeenCalled();

    isTauri.mockReturnValue(false);
    await expect(openTauriStickyNote()).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(getTauriStickyContext()).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    null, {}, { ...validStatus, protocolVersion: 2 }, { ...validStatus, runtime: 'electron' },
    { ...validStatus, diagnostics: 'passed' }, { ...validStatus, platform: '' },
    { ...validStatus, appVersion: 'x'.repeat(81) }, { ...validStatus, arch: 42 },
  ])('rejects malformed or unsupported metadata: %j', async (result) => {
    invoke.mockResolvedValue(result);
    await expect(readShellStatus()).rejects.toThrow(/shell status response/);
  });
});
