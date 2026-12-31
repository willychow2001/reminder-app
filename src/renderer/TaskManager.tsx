import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  TASK_LIST_MAX_OFFSET, TASK_NOTES_MAX_CHARS, TASK_TITLE_MAX_CHARS, TaskContractError,
  type ListTasksResponse, type TaskItem, type TaskListFilter,
} from '../shared/tasks';
import { activeDeadlineMs, DEADLINE_HEARTBEAT_MS, formatTaskDueDisplay, getStickyNoteTone, msUntilNextDueBoundary } from '../shared/due';
import {
  createTauriTask,
  deleteTauriTask,
  getOpenTauriStickyNotes,
  listTauriTasks,
  listenTauriMainCloseBlocked,
  listenTauriStickyChanged,
  listenTauriTasksChanged,
  openTauriStickyNote,
  setTauriTaskCompleted,
  updateTauriTask,
} from './tauriBridge';
import './styles/tasks.css';

const filters = { all: 'All', open: 'Open', completed: 'Completed' } as const;
const limit = 50;
type Action = { kind: 'add' } | { kind: 'edit' | 'delete'; task: TaskItem };
type Query = { filter: TaskListFilter; offset: number };

function errorText(error: unknown) {
  if (error instanceof TaskContractError) {
    switch (error.code) {
      case 'VALIDATION_ERROR': return error.message;
      case 'RUNTIME_UNAVAILABLE': return 'Open Reminder in the Tauri desktop app to access your tasks.';
      case 'NOT_FOUND': return 'This task is no longer available. Refresh the list.';
      case 'PERMISSION_DENIED': return 'Task access was denied. Check the app permissions.';
      case 'SCHEMA_ERROR': return 'This task database is incompatible with this version of Reminder.';
    }
  }
  return 'Could not access the task database. Try again.';
}

function TaskDialog({ action, onCancel, onSaved }: {
  action: Action;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const task = action.kind === 'add' ? undefined : action.task;
  const deleting = action.kind === 'delete';
  const [title, setTitle] = useState(task?.title ?? '');
  const [notes, setNotes] = useState(task?.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const invalid = error instanceof TaskContractError ? error.field : undefined;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function submit() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      switch (action.kind) {
        case 'add': await createTauriTask({ title, notes }); break;
        case 'edit': await updateTauriTask({ id: action.task.id, title, notes }); break;
        case 'delete': await deleteTauriTask({ id: action.task.id }); break;
      }
      onSaved();
    } catch (reason) {
      setSaving(false);
      setError(reason);
    }
  }

  return (
    <dialog ref={dialog} className="task-dialog" aria-labelledby="task-action"
      onCancel={event => saving ? event.preventDefault() : onCancel()}>
      <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        <h2 id="task-action">{deleting ? 'Delete task?' : task ? 'Edit task' : 'Add task'}</h2>
        {deleting ? <div className="task-copy">{title}</div> : (
          <>
            <label>Title <small>Up to {TASK_TITLE_MAX_CHARS} characters</small>
              <textarea rows={2} value={title} disabled={saving} aria-required="true"
                aria-invalid={invalid === 'title'} aria-describedby={invalid === 'title' ? 'task-error' : undefined}
                onChange={event => setTitle(event.target.value)} />
            </label>
            <label>Notes <small>Optional, up to {TASK_NOTES_MAX_CHARS} characters</small>
              <textarea rows={5} value={notes} disabled={saving}
                aria-invalid={invalid === 'notes'} aria-describedby={invalid === 'notes' ? 'task-error' : undefined}
                onChange={event => setNotes(event.target.value)} />
            </label>
          </>
        )}
        {error != null && <div id="task-error" role="alert">{errorText(error)}</div>}
        <div className="task-actions">
          <button className="btn" type="button" disabled={saving} onClick={onCancel}>Cancel</button>
          <button className={deleting ? 'btn task-danger' : 'btn btn-primary'} disabled={saving}>
            {saving ? 'Saving…' : deleting ? 'Delete' : task ? 'Save changes' : 'Add task'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function TaskManager() {
  const [query, setQuery] = useState<Query>({ filter: 'all', offset: 0 });
  const [page, setPage] = useState<ListTasksResponse>();
  const [action, setAction] = useState<Action>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [openStickyIds, setOpenStickyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reloadTick, setReloadTick] = useState(0);
  const [clock, setClock] = useState<{ nowMs: number; tick: number }>(() => ({
    nowMs: Date.now(),
    tick: 0,
  }));
  const openingStickyRef = useRef<Set<string>>(new Set());

  const bumpClock = () => setClock((prev) => ({ nowMs: Date.now(), tick: prev.tick + 1 }));

  function load(next: Query) {
    setBusy(true);
    setPage(undefined);
    setError('');
    setQuery({ ...next });
  }

  useEffect(() => {
    let active = true;
    let unlistenTasks: (() => void) | undefined;
    let unlistenSticky: (() => void) | undefined;
    let unlistenCloseBlocked: (() => void) | undefined;

    getOpenTauriStickyNotes()
      .then((res) => {
        if (active) setOpenStickyIds(new Set(res.openTaskIds));
      })
      .catch(() => {
        // Ignore optional sticky indicator errors outside full native transport.
      });

    listenTauriTasksChanged(() => {
      if (active) setReloadTick((tick) => tick + 1);
    })
      .then((fn) => {
        if (active) unlistenTasks = fn;
        else fn();
      })
      .catch(() => undefined);

    listenTauriStickyChanged((ev) => {
      if (active) setOpenStickyIds(new Set(ev.openTaskIds));
    })
      .then((fn) => {
        if (active) unlistenSticky = fn;
        else fn();
      })
      .catch(() => undefined);

    listenTauriMainCloseBlocked((ev) => {
      if (active) {
        setError(
          `Save or discard unsaved changes in ${ev.dirtyCount} open sticky note${ev.dirtyCount === 1 ? '' : 's'} before closing Reminder.`,
        );
      }
    })
      .then((fn) => {
        if (active) unlistenCloseBlocked = fn;
        else fn();
      })
      .catch(() => undefined);

    return () => {
      active = false;
      unlistenTasks?.();
      unlistenSticky?.();
      unlistenCloseBlocked?.();
    };
  }, []);

  useEffect(() => {
    window.addEventListener('focus', bumpClock);
    document.addEventListener('visibilitychange', bumpClock);
    return () => {
      window.removeEventListener('focus', bumpClock);
      document.removeEventListener('visibilitychange', bumpClock);
    };
  }, []);

  let soonestDueMs: number | null = null;
  if (page?.tasks.length) {
    for (const task of page.tasks) {
      const ms = msUntilNextDueBoundary(task, clock.nowMs);
      if (ms !== null && (soonestDueMs === null || ms < soonestDueMs)) soonestDueMs = ms;
    }
  }

  useEffect(() => {
    if (soonestDueMs === null) return;
    const timer = window.setTimeout(bumpClock, soonestDueMs);
    return () => window.clearTimeout(timer);
  }, [soonestDueMs, clock.tick]);

  const hasActiveDeadline = page?.tasks.some((task) => activeDeadlineMs(task) !== null) ?? false;
  useEffect(() => {
    if (!hasActiveDeadline) return;
    const interval = window.setInterval(bumpClock, DEADLINE_HEARTBEAT_MS);
    return () => window.clearInterval(interval);
  }, [hasActiveDeadline]);

  useEffect(() => {
    let cancelled = false;
    listTauriTasks({ ...query, limit }).then(result => {
      if (cancelled) return;
      if (!result.tasks.length && query.offset > 0) {
        setQuery({ ...query, offset: Math.max(0, Math.ceil(result.total / limit) - 1) * limit });
        return;
      }
      bumpClock();
      setPage(result);
      setBusy(false);
    }).catch(reason => {
      if (cancelled) return;
      setError(errorText(reason));
      setBusy(false);
    });
    return () => { cancelled = true; };
  }, [query, reloadTick]);

  async function openSticky(taskId?: string) {
    const key = taskId ?? '__new__';
    if (taskId && openingStickyRef.current.has(key)) {
      return;
    }
    if (taskId) openingStickyRef.current.add(key);
    setError('');
    try {
      await openTauriStickyNote(taskId ? { taskId } : {});
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      if (taskId) openingStickyRef.current.delete(key);
    }
  }

  async function toggle(task: TaskItem) {
    setBusy(true);
    setError('');
    try {
      await setTauriTaskCompleted({ id: task.id, completed: !task.completed });
      load(query);
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
    }
  }

  return (
    <section className="tasks" aria-labelledby="tasks-heading">
      <div className="task-toolbar">
        <h2 id="tasks-heading">My tasks</h2>
        <div className="task-actions">
          <button className="btn" type="button" disabled={!page || busy} onClick={() => void openSticky()}>
            New sticky note
          </button>
          <button className="btn btn-primary" disabled={!page || busy} onClick={() => setAction({ kind: 'add' })}>
            Add task
          </button>
        </div>
      </div>
      <div className="task-toolbar">
        <div className="theme-switcher" role="group" aria-label="Filter tasks">
          {(Object.keys(filters) as TaskListFilter[]).map(filter => (
            <button className="theme-btn" key={filter} aria-pressed={query.filter === filter}
              disabled={busy} onClick={() => load({ filter, offset: 0 })}>{filters[filter]}</button>
          ))}
        </div>
        <button className="btn" disabled={busy} onClick={() => load(query)}>Refresh</button>
      </div>
      {error && <div role="alert">{error}</div>}
      {busy && <div role="status">{page ? 'Updating task…' : 'Loading tasks…'}</div>}
      {page && !page.tasks.length && (
        <p className="task-empty" role="status">
          {query.filter === 'all' ? 'No tasks yet. Add a task to get started.' : 'No ' + filters[query.filter].toLowerCase() + ' tasks.'}
        </p>
      )}
      {page && page.tasks.length > 0 && (
        <ul className="task-list">
          {page.tasks.map(task => {
            const dueText = formatTaskDueDisplay(task);
            const tone = getStickyNoteTone(task, clock.nowMs);
            const isOpenSticky = openStickyIds.has(task.id);
            return (
            <li key={task.id}>
              <input type="checkbox" checked={task.completed} disabled={busy || task.status === 'dropped'}
                aria-label={'Completed: ' + task.title} onChange={() => void toggle(task)} />
              <div className="task-copy">
                <strong>{task.title}</strong>
                {task.status === 'dropped' && <small> Dropped</small>}
                {dueText && (
                  <span className={tone === 'red' ? 'task-due is-overdue' : tone === 'grey' ? 'task-due is-done' : 'task-due'}>
                    {tone === 'red' ? 'Overdue · ' : 'Due '}{dueText}{task.dueKind === 'date' ? ' (date only)' : ''}
                  </span>
                )}
                {task.dueNeedsReview && <span className="task-due">Review due date</span>}
                {task.notes && <div>{task.notes}</div>}
              </div>
              <div className="task-actions">
                <button
                  className={isOpenSticky ? `btn task-note-open tone-${tone}` : 'btn'}
                  type="button"
                  disabled={busy}
                  aria-label={(isOpenSticky ? 'Focus Note for ' : 'Open Note for ') + task.title}
                  onClick={() => void openSticky(task.id)}
                >
                  Note
                </button>
                <button className="btn" disabled={busy} aria-label={'Edit ' + task.title}
                  onClick={() => setAction({ kind: 'edit', task })}>Edit</button>
                <button className="btn task-danger" disabled={busy} aria-label={'Delete ' + task.title}
                  onClick={() => setAction({ kind: 'delete', task })}>Delete</button>
              </div>
            </li>
            );
          })}
        </ul>
      )}
      {page && page.total > limit && (
        <div className="task-toolbar">
          <button className="btn" disabled={busy || !query.offset}
            onClick={() => load({ ...query, offset: query.offset - limit })}>Previous</button>
          <span>{query.offset + 1}–{query.offset + page.tasks.length} of {page.total}</span>
          <button className="btn" disabled={busy || !page.hasMore || query.offset + limit > TASK_LIST_MAX_OFFSET}
            onClick={() => load({ ...query, offset: query.offset + limit })}>Next</button>
        </div>
      )}
      {action && <TaskDialog action={action} onCancel={() => setAction(undefined)} onSaved={() => {
        setAction(undefined);
        load(action.kind === 'add' ? { filter: 'all', offset: 0 } : query);
      }} />}
    </section>
  );
}
