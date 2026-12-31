import { type FormEvent, type KeyboardEvent, type PointerEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  TASK_NOTES_MAX_CHARS,
  TASK_TITLE_MAX_CHARS,
  TaskContractError,
  type TaskDueInput,
  type TaskItem,
} from '../shared/tasks';
import {
  type DueDraftState,
  activeDeadlineMs,
  DEADLINE_HEARTBEAT_MS,
  dueDraftFromTask,
  formatTaskDueDisplay,
  getLocalTimeZone,
  getStickyNoteTone,
  isDueDraftDirty,
  localInputToDueInput,
  msUntilNextDueBoundary,
} from '../shared/due';
import {
  closeTauriStickyNote,
  createTauriTask,
  deleteTauriTask,
  focusTauriMainWindow,
  getTauriStickyContext,
  getTauriTask,
  listenTauriStickyCloseRequested,
  listenTauriTasksChanged,
  openTauriStickyNote,
  setTauriStickyDirty,
  setTauriTaskCompleted,
  startTauriStickyDrag,
  updateTauriTask,
} from './tauriBridge';

type ConfirmMode = null | 'delete' | 'discard-close';
type RemoteStatus = Pick<TaskItem, 'completed' | 'status' | 'completedAt'>;

function IconGrip() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="4" r="1.25" />
      <circle cx="11" cy="4" r="1.25" />
      <circle cx="5" cy="8" r="1.25" />
      <circle cx="11" cy="8" r="1.25" />
      <circle cx="5" cy="12" r="1.25" />
      <circle cx="11" cy="12" r="1.25" />
    </svg>
  );
}

function IconAlert() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}

function IconClock() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  );
}

function IconPlus() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

function IconArrowUpRight() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 17 17 7" />
      <path d="M7 7h10v10" />
    </svg>
  );
}

function IconX() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function formatStickyError(error: unknown): string {
  if (error instanceof TaskContractError) {
    switch (error.code) {
      case 'VALIDATION_ERROR':
        return error.message;
      case 'RUNTIME_UNAVAILABLE':
        return 'Open this sticky note inside the Reminder desktop app.';
      case 'NOT_FOUND':
        return 'This task is no longer available.';
      case 'PERMISSION_DENIED':
        return 'Sticky note access was denied.';
      case 'SCHEMA_ERROR':
        return 'The task database version is incompatible.';
    }
  }
  return 'Could not save changes to the task database.';
}

const EMPTY_DUE_DRAFT: DueDraftState = {
  kind: 'none',
  localDateTime: '',
  dateOnly: null,
  timezone: null,
};

function hasTaskContentChanged(a: TaskItem, b: TaskItem): boolean {
  return (
    a.title !== b.title ||
    a.notes !== b.notes ||
    a.dueKind !== b.dueKind ||
    a.originalDueDate !== b.originalDueDate ||
    a.originalDueAt !== b.originalDueAt ||
    a.dueTimezone !== b.dueTimezone ||
    a.dueNeedsReview !== b.dueNeedsReview
  );
}

function buildDuePayloadFromDraft(
  draft: DueDraftState,
  localZone: string,
): TaskDueInput | undefined {
  if (draft.kind === 'instant') {
    return localInputToDueInput(draft.localDateTime, localZone);
  }
  if (draft.kind === 'date' && draft.dateOnly) {
    return {
      dueKind: 'date',
      originalDueDate: draft.dateOnly,
      dueTimezone: draft.timezone,
    };
  }
  return undefined;
}

export function StickyNoteApp() {
  const titleId = useId();
  const dueId = useId();
  const notesId = useId();
  const errorId = useId();
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const dueRef = useRef<HTMLInputElement>(null);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const deleteBtnRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const cancelConfirmRef = useRef<HTMLButtonElement>(null);

  const [loading, setLoading] = useState(true);
  const [task, setTask] = useState<TaskItem | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null);
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [dueDraft, setDueDraft] = useState<DueDraftState>(EMPTY_DUE_DRAFT);
  const [dueBadInput, setDueBadInput] = useState(false);
  const [clearLegacyDue, setClearLegacyDue] = useState(false);
  const [dueSyncVersion, setDueSyncVersion] = useState(0);
  const [clock, setClock] = useState<{ nowMs: number; tick: number }>(() => ({
    nowMs: Date.now(),
    tick: 0,
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [statusNote, setStatusNote] = useState('');
  const [deletedExternally, setDeletedExternally] = useState(false);
  const [hasConflict, setHasConflict] = useState(false);
  const [confirmMode, setConfirmMode] = useState<ConfirmMode>(null);

  const localZone = getLocalTimeZone();
  const isNew = task === null && !deletedExternally;
  const dueDirty = dueBadInput || clearLegacyDue || isDueDraftDirty(dueDraft, task);
  const isDirty = task
    ? title !== task.title || notes !== task.notes || dueDirty
    : title.length > 0 || notes.length > 0 || dueDraft.kind !== 'none' || dueBadInput;
  const invalidField = error instanceof TaskContractError ? error.field : undefined;

  // Overlay authoritative remote completion state while preserving unsaved draft baseline.
  const effectiveTask = task && remoteStatus ? { ...task, ...remoteStatus } : task;
  const tone = deletedExternally ? 'yellow' : getStickyNoteTone(effectiveTask, clock.nowMs);

  const taskRef = useRef<TaskItem | null>(null);
  const latestTaskRef = useRef<TaskItem | null>(null);
  const deletedTaskIdRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const readRequestRef = useRef(0);
  const acceptedReadRef = useRef(0);
  dirtyRef.current = isDirty;

  const bumpClock = useCallback(() => {
    setClock((prev) => ({ nowMs: Date.now(), tick: prev.tick + 1 }));
  }, []);

  const reportDirtyNow = useCallback((dirty: boolean) => {
    void setTauriStickyDirty({ dirty }).catch(() => {
      // Non-fatal in browser mocks without native sticky state command.
    });
  }, []);

  const setBusy = useCallback((busy: boolean) => {
    savingRef.current = busy;
    setSaving(busy);
  }, []);

  const replaceDraft = useCallback((snapshot: TaskItem) => {
    taskRef.current = snapshot;
    if (dirtyRef.current) reportDirtyNow(false);
    dirtyRef.current = false;
    setTask(snapshot);
    setRemoteStatus(null);
    setHasConflict(false);
    setTitle(snapshot.title);
    setNotes(snapshot.notes);
    setDueDraft(dueDraftFromTask(snapshot));
    setDueBadInput(false);
    setClearLegacyDue(false);
    setDueSyncVersion((v) => v + 1);
    document.title = `${snapshot.title} — Sticky Note`;
    bumpClock();
  }, [bumpClock, reportDirtyNow]);

  const markDeleted = useCallback((id: string) => {
    deletedTaskIdRef.current = id;
    latestTaskRef.current = null;
    setDeletedExternally(true);
    setHasConflict(false);
    setRemoteStatus(null);
    setConfirmMode(null);
    if (!dirtyRef.current) {
      taskRef.current = null;
      setTask(null);
      setTitle('');
      setNotes('');
      setDueDraft(EMPTY_DUE_DRAFT);
      setDueBadInput(false);
      setClearLegacyDue(false);
      reportDirtyNow(false);
    }
    document.title = 'Deleted Task — Sticky Note';
  }, [reportDirtyNow]);

  const acceptSnapshot = useCallback((incoming: TaskItem) => {
    if (deletedTaskIdRef.current === incoming.id) return null;
    const latest = latestTaskRef.current;
    if (latest?.id === incoming.id && latest.snapshotSequence !== undefined &&
        (incoming.snapshotSequence === undefined || incoming.snapshotSequence < latest.snapshotSequence)) {
      return latest;
    }
    latestTaskRef.current = incoming;
    return incoming;
  }, []);

  const reconcileSnapshot = useCallback((snapshot: TaskItem) => {
    const baseline = taskRef.current;
    if (!baseline || baseline.id !== snapshot.id) return;
    const contentChanged = hasTaskContentChanged(snapshot, baseline);
    const completionChanged = snapshot.status !== baseline.status ||
      snapshot.completedAt !== baseline.completedAt;
    if (dirtyRef.current && contentChanged) {
      setHasConflict(true);
      setRemoteStatus({
        completed: snapshot.completed,
        status: snapshot.status,
        completedAt: snapshot.completedAt,
      });
    } else if (dirtyRef.current) {
      taskRef.current = snapshot;
      setTask(snapshot);
      setRemoteStatus(null);
      setHasConflict(false);
    } else if (contentChanged || completionChanged) {
      replaceDraft(snapshot);
      setStatusNote('Synced');
      return;
    }
    bumpClock();
  }, [bumpClock, replaceDraft]);

  const refreshBoundTask = useCallback(async (id: string, active: () => boolean = () => true): Promise<boolean> => {
    const seq = ++readRequestRef.current;
    const isCurrent = () => active() && taskRef.current?.id === id && deletedTaskIdRef.current !== id;
    try {
      const latest = await getTauriTask({ id });
      if (!isCurrent()) return false;
      if (latest.id !== id) {
        throw new TaskContractError('DATABASE_ERROR', 'Task refresh returned a different task.');
      }
      // Only unsequenced clients need request order as a fallback.
      if ((latest.snapshotSequence !== undefined || seq === readRequestRef.current) &&
          acceptSnapshot(latest) === latest) {
        acceptedReadRef.current += 1;
        reconcileSnapshot(latest);
      }
      return true;
    } catch (reason) {
      if (!isCurrent()) return false;
      if (reason instanceof TaskContractError && reason.code === 'NOT_FOUND') {
        markDeleted(id);
        return false;
      }
      throw reason;
    }
  }, [acceptSnapshot, markDeleted, reconcileSnapshot]);

  const bindSnapshot = useCallback((snapshot: TaskItem) => {
    // The submitted draft is committed. Events for this ID can now reach the
    // renderer while the authoritative read catches changes made before binding.
    deletedTaskIdRef.current = null;
    latestTaskRef.current = snapshot;
    setDeletedExternally(false);
    replaceDraft(snapshot);
  }, [replaceDraft]);

  // Reconcile native Rust dirty-state guard (protects Alt+F4 / taskbar WM_CLOSE / main close).
  useEffect(() => {
    reportDirtyNow(isDirty);
  }, [isDirty, reportDirtyNow]);

  // Apply surface tone to root so native scrollbars/edges match the sticky note.
  useEffect(() => {
    document.documentElement.dataset.tone = tone;
  }, [tone]);

  // Push authoritative dueDraft.localDateTime into the uncontrolled datetime-local input
  // only on load/save/clear/external sync so React never clobbers partial Chromium segment edits.
  useEffect(() => {
    if (dueRef.current && dueDraft.kind !== 'date') {
      dueRef.current.value = dueDraft.localDateTime;
    }
  }, [dueSyncVersion, dueDraft.kind, loading, deletedExternally]);

  // Automatically flip yellow -> red exactly when now crosses dueAt.
  // `clock.tick` guarantees React never bails out via Object.is on same-ms or NTP rollback.
  const pendingDelay = msUntilNextDueBoundary(effectiveTask, clock.nowMs);
  useEffect(() => {
    if (pendingDelay === null) return;
    const timer = window.setTimeout(bumpClock, pendingDelay);
    return () => window.clearTimeout(timer);
  }, [pendingDelay, clock.tick, bumpClock]);

  // Keep checking overdue deadlines so a backward clock adjustment can make them upcoming.
  const hasActiveDeadline = activeDeadlineMs(effectiveTask) !== null && !deletedExternally;
  useEffect(() => {
    if (!hasActiveDeadline) return;
    const interval = window.setInterval(bumpClock, DEADLINE_HEARTBEAT_MS);
    return () => window.clearInterval(interval);
  }, [hasActiveDeadline, bumpClock]);

  // Refresh clock after window focus, resume from sleep, or visibility change.
  useEffect(() => {
    window.addEventListener('focus', bumpClock);
    document.addEventListener('visibilitychange', bumpClock);
    return () => {
      window.removeEventListener('focus', bumpClock);
      document.removeEventListener('visibilitychange', bumpClock);
    };
  }, [bumpClock]);

  // Handle native OS WM_CLOSE / Alt+F4 / main-close intercepted by Rust dirty guard.
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    listenTauriStickyCloseRequested(() => {
      if (!active || savingRef.current) return;
      if (dirtyRef.current) {
        setConfirmMode('discard-close');
      } else {
        void closeTauriStickyNote().catch((reason: unknown) => setError(reason));
      }
    })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!loading && isNew && !deletedExternally) {
      titleRef.current?.focus();
    }
  }, [loading, isNew, deletedExternally]);

  useEffect(() => {
    if (confirmMode !== null) {
      cancelConfirmRef.current?.focus();
    }
  }, [confirmMode]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    const listen = listenTauriTasksChanged((event) => {
      if (!active) return;
      const current = taskRef.current;
      if (!current || event.taskId !== current.id || deletedTaskIdRef.current === current.id) return;

      if (event.reason === 'deleted') {
        markDeleted(current.id);
        return;
      }

      void refreshBoundTask(current.id, () => active).catch(() => undefined);
    })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {
        // Non-fatal in mock/browser environments without Tauri event transport.
      });

    async function loadContext() {
      try {
        await listen;
        if (!active) return;
        const ctx = await getTauriStickyContext();
        if (!active) return;
        if (ctx.task) {
          bindSnapshot(ctx.task);
          await refreshBoundTask(ctx.task.id, () => active);
        } else if (ctx.taskId !== null) {
          markDeleted(ctx.taskId);
        } else {
          document.title = 'New Sticky Note — Reminder';
        }
      } catch (reason) {
        if (active) setError(reason);
      } finally {
        if (active) setLoading(false);
      }
    }
    void loadContext();

    return () => {
      active = false;
      unlisten?.();
    };
  }, [bindSnapshot, markDeleted, refreshBoundTask]);

  const acceptMutation = useCallback((result: TaskItem, readAtStart: number) => {
    if (deletedTaskIdRef.current === result.id) return null;
    if (result.snapshotSequence === undefined) {
      if (acceptedReadRef.current !== readAtStart) return latestTaskRef.current;
      readRequestRef.current += 1;
    }
    return acceptSnapshot(result);
  }, [acceptSnapshot]);

  const performSave = useCallback(async (): Promise<boolean> => {
    if (loading || savingRef.current || (deletedTaskIdRef.current !== null && !dirtyRef.current)) return false;

    // Shared validation gate for submit button, Ctrl+S, Ctrl+Enter, and close-banner Save.
    if (dueDraft.kind !== 'date' && (dueBadInput || dueRef.current?.validity.badInput)) {
      setError(
        new TaskContractError(
          'VALIDATION_ERROR',
          'Enter a complete valid due date and time, or click Clear to remove it.',
          'due',
        ),
      );
      dueRef.current?.focus();
      return false;
    }

    setBusy(true);
    setError(null);
    setStatusNote('');

    const current = taskRef.current;
    let duePayload: TaskDueInput | undefined;
    try {
      if (!current || deletedExternally) {
        duePayload = buildDuePayloadFromDraft(dueDraft, localZone);
      } else if (clearLegacyDue || isDueDraftDirty(dueDraft, current)) {
        duePayload =
          dueDraft.kind === 'none'
            ? { dueKind: 'none' }
            : buildDuePayloadFromDraft(dueDraft, localZone);
      }
    } catch (reason) {
      setBusy(false);
      setError(
        new TaskContractError(
          'VALIDATION_ERROR',
          reason instanceof Error ? reason.message : String(reason),
          'due',
        ),
      );
      dueRef.current?.focus();
      return false;
    }

    try {
      const readAtStart = acceptedReadRef.current;
      if (!current || deletedExternally) {
        const created = await createTauriTask(
          duePayload ? { title, notes, due: duePayload } : { title, notes },
        );
        setLoading(true);
        bindSnapshot(created);
        try {
          if (!await refreshBoundTask(created.id)) return false;
        } finally {
          setLoading(false);
        }
      } else {
        const updated = await updateTauriTask(
          duePayload
            ? { id: current.id, title, notes, due: duePayload }
            : { id: current.id, title, notes },
        );
        const snapshot = acceptMutation(updated, readAtStart);
        if (!snapshot) return false;
        replaceDraft(snapshot);
      }
      setStatusNote('Saved');
      return true;
    } catch (reason) {
      if (current && !deletedExternally && reason instanceof TaskContractError && reason.code === 'NOT_FOUND') {
        markDeleted(current.id);
      }
      setError(reason);
      if (reason instanceof TaskContractError && reason.field === 'notes') {
        notesRef.current?.focus();
      } else if (reason instanceof TaskContractError && reason.field === 'due') {
        dueRef.current?.focus();
      } else {
        titleRef.current?.focus();
      }
      return false;
    } finally {
      setBusy(false);
    }
  }, [title, notes, dueDraft, dueBadInput, clearLegacyDue, deletedExternally, loading, localZone,
    acceptMutation, bindSnapshot, markDeleted, refreshBoundTask, replaceDraft, setBusy]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void performSave();
  };

  const handleToggleComplete = async () => {
    if (!effectiveTask || savingRef.current || deletedExternally || effectiveTask.status === 'dropped') return;
    setBusy(true);
    setError(null);
    try {
      const readAtStart = acceptedReadRef.current;
      const updated = await setTauriTaskCompleted({
        id: effectiveTask.id,
        completed: !effectiveTask.completed,
      });
      const snapshot = acceptMutation(updated, readAtStart);
      if (!snapshot) return;
      reconcileSnapshot(snapshot);
      setStatusNote(snapshot.completed ? 'Completed' : 'Reopened');
    } catch (reason) {
      if (reason instanceof TaskContractError && reason.code === 'NOT_FOUND') {
        markDeleted(effectiveTask.id);
      }
      setError(reason);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!task || savingRef.current) return;
    setBusy(true);
    setError(null);
    try {
      await deleteTauriTask({ id: task.id });
      reportDirtyNow(false);
      await closeTauriStickyNote();
    } catch (reason) {
      setBusy(false);
      setConfirmMode(null);
      setError(reason);
    }
  };

  const handleCloseClick = () => {
    if (savingRef.current) return;
    if (isDirty) {
      setConfirmMode('discard-close');
      return;
    }
    void closeTauriStickyNote().catch((reason: unknown) => setError(reason));
  };

  const handleSaveAndClose = async () => {
    const ok = await performSave();
    if (ok) {
      try {
        await closeTauriStickyNote();
      } catch (reason) {
        setError(reason);
      }
    } else {
      setConfirmMode(null);
    }
  };

  const handleDiscardAndClose = () => {
    reportDirtyNow(false);
    void closeTauriStickyNote().catch((reason: unknown) => setError(reason));
  };

  const handleCancelConfirm = () => {
    const prev = confirmMode;
    setConfirmMode(null);
    if (prev === 'delete') deleteBtnRef.current?.focus();
    if (prev === 'discard-close') closeBtnRef.current?.focus();
  };

  const handleNewNote = () => {
    void openTauriStickyNote({}).catch((reason: unknown) => setError(reason));
  };

  const handleFocusMain = () => {
    void focusTauriMainWindow().catch((reason: unknown) => setError(reason));
  };

  const handleHeaderPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, a')) return;
    void startTauriStickyDrag().catch(() => {
      // Ignore drag errors outside native Tauri shell.
    });
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void performSave();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
        return;
      }
      notesRef.current?.focus();
    }
  };

  const handleNotesKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void performSave();
    }
  };

  const handleShellKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void performSave();
      return;
    }
    if (event.key === 'Escape' && confirmMode !== null && !saving) {
      event.preventDefault();
      handleCancelConfirm();
    }
  };

  const handleApplyExternalUpdate = async () => {
    const id = taskRef.current?.id;
    if (!id || !hasConflict || savingRef.current || deletedTaskIdRef.current === id) return;
    setBusy(true);
    const readAtStart = acceptedReadRef.current;
    try {
      const latest = await getTauriTask({ id });
      if (deletedTaskIdRef.current === id) return;
      const snapshot = latest.snapshotSequence === undefined && acceptedReadRef.current !== readAtStart
        ? latestTaskRef.current
        : acceptSnapshot(latest);
      if (!snapshot) return;
      replaceDraft(snapshot);
      setError(null);
      setStatusNote('Loaded latest');
    } catch (reason) {
      if (reason instanceof TaskContractError && reason.code === 'NOT_FOUND') {
        markDeleted(id);
      } else {
        setError(reason);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDueInputChange = (raw: string, badInput: boolean) => {
    if (badInput) {
      // Partial segment edit (e.g. Backspace inside Chromium datetime-local):
      // never silently treat as explicit clear.
      setDueBadInput(true);
      reportDirtyNow(true);
      if (error != null) setError(null);
      if (statusNote) setStatusNote('');
      return;
    }
    setDueBadInput(false);
    if (raw === '') {
      setDueDraft(EMPTY_DUE_DRAFT);
      if (taskRef.current && taskRef.current.dueKind !== 'none') reportDirtyNow(true);
    } else {
      setDueDraft({ kind: 'instant', localDateTime: raw, dateOnly: null, timezone: localZone });
      reportDirtyNow(true);
    }
    if (error != null) setError(null);
    if (statusNote) setStatusNote('');
  };

  const handleClearDue = () => {
    setDueDraft(EMPTY_DUE_DRAFT);
    setDueBadInput(false);
    setClearLegacyDue(taskRef.current?.dueNeedsReview === true);
    setDueSyncVersion((v) => v + 1);
    if (dueRef.current) {
      dueRef.current.value = '';
    }
    if (taskRef.current && (taskRef.current.dueKind !== 'none' || taskRef.current.dueNeedsReview)) {
      reportDirtyNow(true);
    }
    if (error != null) setError(null);
    if (statusNote) setStatusNote('');
    dueRef.current?.focus();
  };

  const headerLabel = (() => {
    if (deletedExternally) return 'Note Removed';
    if (isNew) return 'New Note';
    if (tone === 'grey') return 'Completed';
    if (tone === 'red') return 'Overdue';
    return 'Sticky Note';
  })();

  const footerStatus = (() => {
    if (saving) return 'Saving…';
    if (deletedExternally) return 'Deleted in list';
    if (isNew) return isDirty ? 'Unsaved draft' : 'New note';
    if (isDirty) return 'Unsaved changes';
    if (statusNote) return statusNote;
    if (tone === 'grey') return 'Completed';
    if (tone === 'red') return 'Overdue';
    return 'Saved';
  })();

  const savedDueZoneDiffers =
    task && task.dueKind === 'instant' && task.dueTimezone && task.dueTimezone !== localZone && !dueDirty
      ? task.dueTimezone
      : null;

  return (
    <div className="sticky-shell" data-tone={tone} onKeyDown={handleShellKeyDown}>
      <h1 className="visually-hidden">
        {effectiveTask ? `Sticky note: ${effectiveTask.title}` : 'New sticky note'}
      </h1>

      <header
        className="sticky-bar"
        role="toolbar"
        aria-label="Sticky note window controls"
        onPointerDown={handleHeaderPointerDown}
      >
        <span className="sticky-bar-title">
          {tone === 'red' ? <IconAlert /> : <IconGrip />}
          <span>{headerLabel}</span>
        </span>
        <div className="sticky-bar-actions">
          <button
            type="button"
            className="sticky-icon-btn"
            aria-label="Open new sticky note"
            title="New sticky note"
            onClick={handleNewNote}
          >
            <IconPlus />
          </button>
          <button
            type="button"
            className="sticky-icon-btn"
            aria-label="Open Reminder task list"
            title="Show main window"
            onClick={handleFocusMain}
          >
            <IconArrowUpRight />
          </button>
          <button
            ref={closeBtnRef}
            type="button"
            className="sticky-icon-btn sticky-icon-btn-close"
            aria-label="Close sticky note"
            title="Close note"
            disabled={saving}
            onClick={handleCloseClick}
          >
            <IconX />
          </button>
        </div>
      </header>

      {loading ? (
        <div className="sticky-empty-state" role="status">
          <p>Loading note…</p>
        </div>
      ) : deletedExternally && !isDirty ? (
        <div className="sticky-empty-state" role="status">
          <p>This task was deleted from your task list.</p>
          <button type="button" className="sticky-btn sticky-btn-save" onClick={handleDiscardAndClose}>
            Close note
          </button>
        </div>
      ) : (
        <form className="sticky-form" noValidate onSubmit={handleSubmit}>
          <div className="sticky-body">
            {deletedExternally && (
              <div className="sticky-banner sticky-banner-error" role="alert">
                <span>This task was deleted elsewhere. Save to create a new copy, or close.</span>
              </div>
            )}

            {hasConflict && (
              <div className="sticky-banner" role="status">
                <span>Updated in task list.</span>
                <span className="sticky-banner-actions">
                  <button type="button" className="sticky-btn" disabled={saving} onClick={() => void handleApplyExternalUpdate()}>
                    Load latest
                  </button>
                </span>
              </div>
            )}

            {confirmMode === 'delete' && (
              <div className="sticky-banner sticky-banner-error" role="alert">
                <span>Delete this task from Reminder?</span>
                <span className="sticky-banner-actions">
                  <button ref={cancelConfirmRef} type="button" className="sticky-btn" disabled={saving} onClick={handleCancelConfirm}>
                    Cancel
                  </button>
                  <button type="button" className="sticky-btn sticky-btn-danger" disabled={saving} onClick={() => void handleConfirmDelete()}>
                    {saving ? 'Deleting…' : 'Delete'}
                  </button>
                </span>
              </div>
            )}

            {confirmMode === 'discard-close' && (
              <div className="sticky-banner" role="alert">
                <span>Save changes before closing?</span>
                <span className="sticky-banner-actions">
                  <button ref={cancelConfirmRef} type="button" className="sticky-btn" disabled={saving} onClick={handleCancelConfirm}>
                    Cancel
                  </button>
                  <button type="button" className="sticky-btn sticky-btn-danger" disabled={saving} onClick={handleDiscardAndClose}>
                    Discard
                  </button>
                  <button type="button" className="sticky-btn sticky-btn-save" disabled={saving} onClick={() => void handleSaveAndClose()}>
                    Save
                  </button>
                </span>
              </div>
            )}

            <div className="sticky-title-row">
              {effectiveTask && !deletedExternally && (
                <input
                  type="checkbox"
                  className="sticky-checkbox"
                  checked={effectiveTask.completed}
                  disabled={saving || effectiveTask.status === 'dropped'}
                  aria-label={`Completed: ${effectiveTask.title}`}
                  onChange={() => void handleToggleComplete()}
                />
              )}
              <label htmlFor={titleId} className="visually-hidden">
                Task title (up to {TASK_TITLE_MAX_CHARS} characters)
              </label>
              <textarea
                ref={titleRef}
                id={titleId}
                className={`sticky-title-input${effectiveTask?.completed && !deletedExternally ? ' is-done' : ''}`}
                rows={1}
                placeholder="Task title…"
                value={title}
                disabled={saving}
                aria-required="true"
                aria-invalid={invalidField === 'title'}
                aria-describedby={invalidField === 'title' ? errorId : undefined}
                onKeyDown={handleTitleKeyDown}
                onChange={(event) => {
                  setTitle(event.target.value);
                  reportDirtyNow(true);
                  if (error != null) setError(null);
                  if (statusNote) setStatusNote('');
                }}
              />
            </div>

            <div className="sticky-due-row">
              <span className="sticky-due-icon" title="Due date and time (local)">
                <IconClock />
              </span>
              {dueDraft.kind === 'date' ? (
                <>
                  <span className="sticky-due-readonly">
                    Due {formatTaskDueDisplay({
                      dueKind: 'date',
                      originalDueDate: dueDraft.dateOnly,
                      originalDueAt: null,
                      dueTimezone: dueDraft.timezone,
                    })} (date only)
                  </span>
                  <button
                    type="button"
                    className="sticky-due-clear"
                    disabled={saving}
                    aria-label="Clear due date"
                    onClick={handleClearDue}
                  >
                    Clear
                  </button>
                </>
              ) : (
                <>
                  <label htmlFor={dueId} className="visually-hidden">
                    Due date and time (optional, local time)
                  </label>
                  <input
                    ref={dueRef}
                    id={dueId}
                    type="datetime-local"
                    className="sticky-due-input"
                    defaultValue={dueDraft.localDateTime}
                    disabled={saving}
                    aria-invalid={invalidField === 'due' || dueBadInput}
                    aria-describedby={invalidField === 'due' ? errorId : undefined}
                    onInput={(event) =>
                      handleDueInputChange(event.currentTarget.value, event.currentTarget.validity.badInput)
                    }
                    onChange={(event) =>
                      handleDueInputChange(event.currentTarget.value, event.currentTarget.validity.badInput)
                    }
                  />
                  {savedDueZoneDiffers && (
                    <span className="sticky-due-tz" title={`Saved in ${savedDueZoneDiffers}; displayed in ${localZone}`}>
                      local
                    </span>
                  )}
                  {(dueDraft.kind !== 'none' || dueBadInput || (task?.dueNeedsReview && !clearLegacyDue)) && (
                    <button
                      type="button"
                      className="sticky-due-clear"
                      disabled={saving}
                      aria-label="Clear due date and time"
                      onClick={handleClearDue}
                    >
                      Clear
                    </button>
                  )}
                </>
              )}
            </div>
            {task?.dueNeedsReview && !dueDirty && (
              <div className="sticky-banner" role="status">
                Review the saved due date or clear it.
              </div>
            )}

            <label htmlFor={notesId} className="visually-hidden">
              Notes (optional, up to {TASK_NOTES_MAX_CHARS} characters)
            </label>
            <textarea
              ref={notesRef}
              id={notesId}
              className="sticky-notes-input"
              placeholder="Write a note…"
              value={notes}
              disabled={saving}
              aria-invalid={invalidField === 'notes'}
              aria-describedby={invalidField === 'notes' ? errorId : undefined}
              onKeyDown={handleNotesKeyDown}
              onChange={(event) => {
                setNotes(event.target.value);
                reportDirtyNow(true);
                if (error != null) setError(null);
                if (statusNote) setStatusNote('');
              }}
            />

            {error != null && (
              <div id={errorId} className="sticky-banner sticky-banner-error" role="alert">
                {formatStickyError(error)}
              </div>
            )}
          </div>

          <footer className="sticky-footer">
            <span
              className={`sticky-status${tone === 'grey' && !isDirty && !deletedExternally ? ' is-done' : ''}${tone === 'red' && !isDirty && !deletedExternally ? ' is-overdue' : ''}`}
              role="status"
              aria-live="polite"
            >
              {footerStatus}
            </span>
            <div className="sticky-footer-actions">
              {task && !deletedExternally && (
                <button
                  ref={deleteBtnRef}
                  type="button"
                  className="sticky-btn sticky-btn-danger"
                  disabled={saving}
                  aria-label="Delete task"
                  onClick={() => setConfirmMode('delete')}
                >
                  Delete
                </button>
              )}
              <button
                type="submit"
                className="sticky-btn sticky-btn-save"
                disabled={saving || (!isNew && !deletedExternally && !isDirty)}
              >
                {saving ? 'Saving…' : deletedExternally ? 'Save copy' : isNew ? 'Add task' : 'Save'}
              </button>
            </div>
          </footer>
        </form>
      )}
    </div>
  );
}
