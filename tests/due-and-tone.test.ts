import { describe, expect, it } from 'vitest';
import {
  dueDraftFromTask,
  formatTaskDueDisplay,
  getStickyNoteTone,
  isDueDraftDirty,
  isoInstantToLocalInput,
  localInputToDueInput,
  msUntilNextDueBoundary,
} from '../src/shared/due';
import type { TaskItem } from '../src/shared/tasks';

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: '550e8400-e29b-41d4-a716-446655440000',
    title: 'Test task',
    notes: '',
    status: 'open',
    completed: false,
    completedAt: null,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    dueKind: 'none',
    originalDueDate: null,
    originalDueAt: null,
    dueTimezone: null,
    ...overrides,
  };
}

describe('due time conversion and sticky note tone state', () => {
  it('converts local datetime input round-trip without inventing defaults', () => {
    expect(localInputToDueInput('')).toEqual({ dueKind: 'none' });
    expect(localInputToDueInput('   ')).toEqual({ dueKind: 'none' });
    expect(isoInstantToLocalInput(null)).toBe('');

    const due = localInputToDueInput('2026-12-31T15:45', 'Asia/Taipei');
    expect(due.dueKind).toBe('instant');
    expect(due.dueTimezone).toBe('Asia/Taipei');
    expect(due.originalDueAt).toBeTruthy();

    // Round-trip back to local input matches the exact entered local wall time.
    expect(isoInstantToLocalInput(due.originalDueAt ?? null)).toBe('2026-12-31T15:45');

    // Rejects impossible calendar dates and malformed strings.
    expect(() => localInputToDueInput('2026-02-31T10:00')).toThrow(/does not exist/i);
    expect(() => localInputToDueInput('not-a-date')).toThrow(/valid due/i);
    expect(() => localInputToDueInput('2026-12-31T25:00')).toThrow(/valid time/i);
  });

  it('tracks due dirty state accurately and never invents midnight on date-only tasks', () => {
    const emptyTask = makeTask();
    expect(dueDraftFromTask(emptyTask)).toEqual({
      kind: 'none',
      localDateTime: '',
      dateOnly: null,
      timezone: null,
    });
    expect(isDueDraftDirty(dueDraftFromTask(emptyTask), emptyTask)).toBe(false);

    const dateTask = makeTask({
      dueKind: 'date',
      originalDueDate: '2026-12-31',
      dueTimezone: 'Asia/Hong_Kong',
    });
    const dateDraft = dueDraftFromTask(dateTask);
    expect(dateDraft.kind).toBe('date');
    expect(dateDraft.localDateTime).toBe('');
    expect(isDueDraftDirty(dateDraft, dateTask)).toBe(false);
    expect(formatTaskDueDisplay(dateTask)).toBe('2026-12-31');

    const clearedDraft = { kind: 'none' as const, localDateTime: '', dateOnly: null, timezone: null };
    expect(isDueDraftDirty(clearedDraft, dateTask)).toBe(true);

    const timedTask = makeTask({
      dueKind: 'instant',
      originalDueAt: new Date(2026, 11, 31, 18, 30, 0, 0).toISOString(),
      dueTimezone: 'Asia/Taipei',
    });
    const timedDraft = dueDraftFromTask(timedTask);
    expect(timedDraft.kind).toBe('instant');
    expect(timedDraft.localDateTime).toBe('2026-12-31T18:30');
    expect(isDueDraftDirty(timedDraft, timedTask)).toBe(false);
    expect(isDueDraftDirty({ ...timedDraft, localDateTime: '2026-12-31T19:00' }, timedTask)).toBe(true);
    expect(isDueDraftDirty(clearedDraft, timedTask)).toBe(true);
  });

  it('applies exact yellow / red / grey tone boundaries and uncomplete reversal', () => {
    const dueIso = '2026-12-31T10:00:00.000Z';
    const dueMs = Date.parse(dueIso);

    // No deadline -> yellow
    expect(getStickyNoteTone(null, dueMs)).toBe('yellow');
    expect(getStickyNoteTone(makeTask(), dueMs)).toBe('yellow');

    // Date-only task has no dueAt instant -> stays yellow (no invented midnight)
    expect(
      getStickyNoteTone(makeTask({ dueKind: 'date', originalDueDate: '2020-01-01' }), dueMs),
    ).toBe('yellow');

    // P3-1: Dropped task with past deadline must NOT show red overdue
    expect(
      getStickyNoteTone(
        makeTask({ status: 'dropped', completed: false, dueKind: 'instant', originalDueAt: dueIso }),
        dueMs + 60_000,
      ),
    ).toBe('yellow');
    expect(
      msUntilNextDueBoundary(
        makeTask({ status: 'dropped', completed: false, dueKind: 'instant', originalDueAt: dueIso }),
        dueMs - 1000,
      ),
    ).toBeNull();

    // Incomplete with future / exact / past dueAt
    const timedOpen = makeTask({ dueKind: 'instant', originalDueAt: dueIso });
    expect(getStickyNoteTone(timedOpen, dueMs - 1)).toBe('yellow');
    expect(getStickyNoteTone(timedOpen, dueMs)).toBe('red');
    expect(getStickyNoteTone(timedOpen, dueMs + 60_000)).toBe('red');

    // Completed is ALWAYS grey regardless of deadline
    expect(getStickyNoteTone(makeTask({ completed: true, status: 'done' }), dueMs)).toBe('grey');
    expect(
      getStickyNoteTone(
        makeTask({ completed: true, status: 'done', dueKind: 'instant', originalDueAt: dueIso }),
        dueMs - 60_000,
      ),
    ).toBe('grey');
    expect(
      getStickyNoteTone(
        makeTask({ completed: true, status: 'done', dueKind: 'instant', originalDueAt: dueIso }),
        dueMs + 60_000,
      ),
    ).toBe('grey');

    // Uncomplete restores yellow (future) or red (overdue)
    expect(
      getStickyNoteTone(
        makeTask({ completed: false, status: 'open', dueKind: 'instant', originalDueAt: dueIso }),
        dueMs - 1000,
      ),
    ).toBe('yellow');
    expect(
      getStickyNoteTone(
        makeTask({ completed: false, status: 'open', dueKind: 'instant', originalDueAt: dueIso }),
        dueMs,
      ),
    ).toBe('red');
  });

  it('computes exact ms until the next deadline boundary for live transitions', () => {
    const dueIso = '2026-12-31T10:00:00.000Z';
    const dueMs = Date.parse(dueIso);
    const timedOpen = makeTask({ dueKind: 'instant', originalDueAt: dueIso });

    expect(msUntilNextDueBoundary(timedOpen, dueMs - 4500)).toBe(4500);
    expect(msUntilNextDueBoundary(timedOpen, dueMs)).toBeNull();
    expect(msUntilNextDueBoundary(timedOpen, dueMs + 10)).toBeNull();
    expect(msUntilNextDueBoundary(makeTask(), dueMs)).toBeNull();
    expect(
      msUntilNextDueBoundary(
        makeTask({ completed: true, status: 'done', dueKind: 'instant', originalDueAt: dueIso }),
        dueMs - 4500,
      ),
    ).toBeNull();
  });
});
