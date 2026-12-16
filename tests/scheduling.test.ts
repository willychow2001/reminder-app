import { describe, expect, it } from 'vitest';
import {
  SCHEDULING_POLICY_CAVEATS,
  computeCatchUpSummary,
  computeEffectiveFireInstant,
  detectTimezoneDrift,
  getLocalDateInZone,
  isTaskOverdue,
  makeDeliveryKey,
  rescheduleTaskPlannedDate,
  selectDoneTasks,
  selectDroppedTasks,
  selectNotDoneTasks,
  selectTodayTasks,
  selectUpcomingGroups,
} from '../src/shared/scheduling';
import type { QuietHoursConfig, TaskRecord } from '../src/shared/types';

const QUIET_OFF: QuietHoursConfig = {
  enabled: false,
  startLocal: '22:00',
  endLocal: '08:00',
};

const QUIET_OVERNIGHT: QuietHoursConfig = {
  enabled: true,
  startLocal: '22:00',
  endLocal: '08:00',
};

function makeTask(overrides: Partial<TaskRecord> & { id: string }): TaskRecord {
  return {
    title: `Task ${overrides.id}`,
    rawInput: `Task ${overrides.id}`,
    notes: '',
    projectId: null,
    urgency: 'normal',
    status: 'open',
    plannedDate: null,
    dueKind: 'none',
    originalDueDate: null,
    originalDueAt: null,
    dueTimezone: null,
    reminderAt: null,
    reminderTimezone: null,
    reminderRevision: 1,
    snoozedUntil: null,
    sourceNamespace: null,
    sourceId: null,
    sourceRevision: null,
    sourceHash: null,
    sourceText: null,
    sourceProvenance: null,
    sourceState: null,
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T09:00:00.000Z',
    completedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

describe('getLocalDateInZone', () => {
  it('formats YYYY-MM-DD in the target IANA zone across day boundaries', () => {
    const instant = '2026-12-17T03:30:00.000Z';
    expect(getLocalDateInZone(instant, 'UTC')).toBe('2026-12-17');
    expect(getLocalDateInZone(instant, 'America/New_York')).toBe('2026-12-16');
    expect(getLocalDateInZone(instant, 'Asia/Tokyo')).toBe('2026-12-17');
  });

  it('handles exact local midnight rollover boundaries', () => {
    expect(getLocalDateInZone('2026-12-17T04:59:59.999Z', 'America/New_York')).toBe('2026-12-16');
    expect(getLocalDateInZone('2026-12-17T05:00:00.000Z', 'America/New_York')).toBe('2026-12-17');
  });

  it('rejects invalid instants and unknown timezones', () => {
    expect(() => getLocalDateInZone('not-a-date', 'UTC')).toThrow(RangeError);
    expect(() => getLocalDateInZone('2026-12-17T00:00:00Z', 'Mars/Olympus')).toThrow(RangeError);
  });
});

describe('isTaskOverdue', () => {
  const zone = 'America/New_York';
  const nowBeforeMidnight = '2026-12-17T04:59:59.000Z'; // 2026-12-16 23:59:59 EST
  const nowAfterMidnight = '2026-12-17T05:00:00.000Z'; // 2026-12-17 00:00:00 EST

  it('returns false for non-deadline, done, dropped, and deleted tasks', () => {
    expect(isTaskOverdue(makeTask({ id: 'none', dueKind: 'none' }), nowAfterMidnight, zone)).toBe(false);
    expect(
      isTaskOverdue(
        makeTask({ id: 'done', status: 'done', dueKind: 'date', originalDueDate: '2026-12-10' }),
        nowAfterMidnight,
        zone,
      ),
    ).toBe(false);
    expect(
      isTaskOverdue(
        makeTask({ id: 'dropped', status: 'dropped', dueKind: 'instant', originalDueAt: '2026-12-10T10:00:00Z' }),
        nowAfterMidnight,
        zone,
      ),
    ).toBe(false);
    expect(
      isTaskOverdue(
        makeTask({
          id: 'deleted',
          deletedAt: '2026-12-12T00:00:00Z',
          dueKind: 'instant',
          originalDueAt: '2026-12-10T10:00:00Z',
        }),
        nowAfterMidnight,
        zone,
      ),
    ).toBe(false);
  });

  it('evaluates date-only deadlines strictly against local calendar date', () => {
    const dueToday = makeTask({
      id: 'date-task',
      dueKind: 'date',
      originalDueDate: '2026-12-16',
    });

    expect(isTaskOverdue(dueToday, nowBeforeMidnight, zone)).toBe(false);
    expect(isTaskOverdue(dueToday, nowAfterMidnight, zone)).toBe(true);
  });

  it('evaluates instant deadlines strictly against UTC instant regardless of zone', () => {
    const instantTask = makeTask({
      id: 'instant-task',
      dueKind: 'instant',
      originalDueAt: '2026-12-17T05:00:00.000Z',
    });

    expect(isTaskOverdue(instantTask, '2026-12-17T04:59:59.999Z', zone)).toBe(false);
    expect(isTaskOverdue(instantTask, '2026-12-17T05:00:00.000Z', zone)).toBe(false);
    expect(isTaskOverdue(instantTask, '2026-12-17T05:00:00.001Z', zone)).toBe(true);
    expect(isTaskOverdue(instantTask, '2026-12-17T05:00:00.001Z', 'Asia/Tokyo')).toBe(true);
  });
});

describe('query-driven views, rollover, and ordering', () => {
  const zone = 'America/New_York';

  it('rolls over past midnight without mutating plannedDate and keeps non-deadline memos in Today and Not Done', () => {
    const memoYesterday = Object.freeze(
      makeTask({
        id: 'memo-yesterday',
        dueKind: 'none',
        plannedDate: '2026-12-16',
        createdAt: '2026-12-16T09:00:00.000Z',
      }),
    );
    const memoToday = Object.freeze(
      makeTask({
        id: 'memo-today',
        dueKind: 'none',
        plannedDate: '2026-12-17',
        createdAt: '2026-12-16T10:00:00.000Z',
      }),
    );
    const tasks = [memoYesterday, memoToday];

    // Before local midnight: 2026-12-16 23:30 EST
    const beforeMidnight = '2026-12-17T04:30:00.000Z';
    expect(selectTodayTasks(tasks, beforeMidnight, zone).map((t) => t.id)).toEqual(['memo-yesterday']);
    expect(selectNotDoneTasks(tasks, beforeMidnight, zone).map((t) => t.id)).toEqual([]);
    expect(selectUpcomingGroups(tasks, beforeMidnight, zone).scheduledByDate['2026-12-17']?.map((t) => t.id)).toEqual([
      'memo-today',
    ]);

    // After local midnight: 2026-12-17 00:05 EST
    const afterMidnight = '2026-12-17T05:05:00.000Z';
    expect(selectTodayTasks(tasks, afterMidnight, zone).map((t) => t.id)).toEqual([
      'memo-yesterday',
      'memo-today',
    ]);
    expect(selectNotDoneTasks(tasks, afterMidnight, zone).map((t) => t.id)).toEqual(['memo-yesterday']);
    expect(selectUpcomingGroups(tasks, afterMidnight, zone)).toEqual({
      scheduledByDate: {},
      unscheduled: [],
    });

    // Query-driven rollover never mutates plannedDate or original deadlines
    expect(memoYesterday.plannedDate).toBe('2026-12-16');
    expect(memoToday.plannedDate).toBe('2026-12-17');
  });

  it('pins emergency tasks first and breaks ties by urgency, effective due/reminder time, createdAt, id', () => {
    const nowIso = '2026-12-16T15:00:00.000Z';
    const tasks = [
      makeTask({
        id: 'low-overdue',
        urgency: 'low',
        plannedDate: '2026-12-15',
        dueKind: 'instant',
        originalDueAt: '2026-12-15T10:00:00.000Z',
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
      makeTask({
        id: 'normal-snoozed-later',
        urgency: 'normal',
        plannedDate: '2026-12-16',
        reminderAt: '2026-12-16T14:00:00.000Z',
        snoozedUntil: '2026-12-16T20:00:00.000Z',
      }),
      makeTask({
        id: 'normal-earlier-due',
        urgency: 'normal',
        plannedDate: '2026-12-16',
        dueKind: 'instant',
        originalDueAt: '2026-12-16T18:00:00.000Z',
      }),
      makeTask({
        id: 'normal-untimed-b',
        urgency: 'normal',
        plannedDate: '2026-12-16',
        createdAt: '2026-12-10T10:00:00.000Z',
      }),
      makeTask({
        id: 'normal-untimed-a',
        urgency: 'normal',
        plannedDate: '2026-12-16',
        createdAt: '2026-12-10T10:00:00.000Z',
      }),
      makeTask({
        id: 'normal-untimed-oldest',
        urgency: 'normal',
        plannedDate: '2026-12-16',
        createdAt: '2026-12-09T10:00:00.000Z',
      }),
      makeTask({
        id: 'high-date-only',
        urgency: 'high',
        plannedDate: '2026-12-16',
        dueKind: 'date',
        originalDueDate: '2026-12-16',
      }),
      makeTask({
        id: 'emergency-untimed',
        urgency: 'emergency',
        plannedDate: '2026-12-16',
        createdAt: '2026-12-15T00:00:00.000Z',
      }),
    ];

    expect(selectTodayTasks(tasks, nowIso, zone).map((t) => t.id)).toEqual([
      'emergency-untimed',
      'high-date-only',
      'normal-earlier-due',
      'normal-snoozed-later',
      'normal-untimed-oldest',
      'normal-untimed-a',
      'normal-untimed-b',
      'low-overdue',
    ]);
  });

  it('groups future non-overdue and unscheduled tasks in Upcoming and excludes overdue/closed/deleted', () => {
    const nowIso = '2026-12-16T15:00:00.000Z';
    const tasks = [
      makeTask({ id: 'today', plannedDate: '2026-12-16' }),
      makeTask({ id: 'future-b', plannedDate: '2026-12-20', urgency: 'low' }),
      makeTask({ id: 'future-a1', plannedDate: '2026-12-18', urgency: 'normal' }),
      makeTask({ id: 'future-a2', plannedDate: '2026-12-18', urgency: 'emergency' }),
      makeTask({ id: 'unscheduled-open', plannedDate: null }),
      makeTask({
        id: 'unscheduled-but-overdue',
        plannedDate: null,
        dueKind: 'date',
        originalDueDate: '2026-12-15',
      }),
      makeTask({
        id: 'rescheduled-future-but-overdue',
        plannedDate: '2026-12-20',
        dueKind: 'date',
        originalDueDate: '2026-12-15',
      }),
      makeTask({ id: 'future-done', status: 'done', plannedDate: '2026-12-18' }),
      makeTask({
        id: 'future-deleted',
        deletedAt: '2026-12-16T00:00:00.000Z',
        plannedDate: '2026-12-18',
      }),
    ];

    const groups = selectUpcomingGroups(tasks, nowIso, zone);
    expect(Object.keys(groups.scheduledByDate)).toEqual(['2026-12-18', '2026-12-20']);
    expect(groups.scheduledByDate['2026-12-18']?.map((t) => t.id)).toEqual(['future-a2', 'future-a1']);
    expect(groups.scheduledByDate['2026-12-20']?.map((t) => t.id)).toEqual(['future-b']);
    expect(groups.unscheduled.map((t) => t.id)).toEqual(['unscheduled-open']);
  });

  it('filters and orders done and dropped history while excluding deleted tombstones', () => {
    const tasks = [
      makeTask({
        id: 'done-older',
        status: 'done',
        completedAt: '2026-12-15T10:00:00.000Z',
        updatedAt: '2026-12-15T10:00:00.000Z',
      }),
      makeTask({
        id: 'done-newer',
        status: 'done',
        completedAt: '2026-12-16T10:00:00.000Z',
        updatedAt: '2026-12-16T10:00:00.000Z',
      }),
      makeTask({
        id: 'done-deleted',
        status: 'done',
        completedAt: '2026-12-16T11:00:00.000Z',
        deletedAt: '2026-12-16T12:00:00.000Z',
      }),
      makeTask({
        id: 'dropped-1',
        status: 'dropped',
        updatedAt: '2026-12-14T08:00:00.000Z',
      }),
      makeTask({
        id: 'dropped-2',
        status: 'dropped',
        updatedAt: '2026-12-16T08:00:00.000Z',
      }),
      makeTask({
        id: 'dropped-deleted',
        status: 'dropped',
        updatedAt: '2026-12-16T09:00:00.000Z',
        deletedAt: '2026-12-16T10:00:00.000Z',
      }),
    ];

    expect(selectDoneTasks(tasks).map((t) => t.id)).toEqual(['done-newer', 'done-older']);
    expect(selectDroppedTasks(tasks).map((t) => t.id)).toEqual(['dropped-2', 'dropped-1']);
  });
});

describe('rescheduleTaskPlannedDate', () => {
  it('updates only plannedDate and updatedAt while preserving deadline metadata', () => {
    const original = Object.freeze(
      makeTask({
        id: 'deadline-task',
        plannedDate: '2026-12-14',
        dueKind: 'instant',
        originalDueDate: null,
        originalDueAt: '2026-12-15T17:00:00.000Z',
        dueTimezone: 'America/New_York',
      }),
    );

    const moved = rescheduleTaskPlannedDate(original, '2026-12-18', '2026-12-16T12:00:00.000Z');
    expect(moved).not.toBe(original);
    expect(moved.plannedDate).toBe('2026-12-18');
    expect(moved.updatedAt).toBe('2026-12-16T12:00:00.000Z');
    expect(moved.dueKind).toBe('instant');
    expect(moved.originalDueAt).toBe('2026-12-15T17:00:00.000Z');
    expect(moved.dueTimezone).toBe('America/New_York');
    expect(original.plannedDate).toBe('2026-12-14');
  });

  it('removes a non-deadline earlier memo from Not Done until its new planned date passes', () => {
    const zone = 'America/New_York';
    const memo = makeTask({
      id: 'memo',
      dueKind: 'none',
      plannedDate: '2026-12-15',
    });

    const today = '2026-12-16T15:00:00.000Z';
    expect(selectNotDoneTasks([memo], today, zone).map((t) => t.id)).toEqual(['memo']);

    const rescheduled = rescheduleTaskPlannedDate(memo, '2026-12-17', today);
    expect(selectNotDoneTasks([rescheduled], today, zone)).toEqual([]);
    expect(selectTodayTasks([rescheduled], today, zone)).toEqual([]);
    expect(selectUpcomingGroups([rescheduled], today, zone).scheduledByDate['2026-12-17']?.map((t) => t.id)).toEqual([
      'memo',
    ]);

    // Once 2026-12-18 arrives, it appears in Not Done again
    expect(selectNotDoneTasks([rescheduled], '2026-12-18T15:00:00.000Z', zone).map((t) => t.id)).toEqual(['memo']);
  });

  it('keeps an overdue date-only task in Today and Not Done when plannedDate is moved to tomorrow', () => {
    const zone = 'America/New_York';
    const overdueDateTask = makeTask({
      id: 'overdue-date',
      plannedDate: '2026-12-15',
      dueKind: 'date',
      originalDueDate: '2026-12-15',
    });

    const today = '2026-12-16T15:00:00.000Z';
    const moved = rescheduleTaskPlannedDate(overdueDateTask, '2026-12-17', today);
    expect(moved.dueKind).toBe('date');
    expect(moved.originalDueDate).toBe('2026-12-15');
    expect(isTaskOverdue(moved, today, zone)).toBe(true);
    expect(selectTodayTasks([moved], today, zone).map((t) => t.id)).toEqual(['overdue-date']);
    expect(selectNotDoneTasks([moved], today, zone).map((t) => t.id)).toEqual(['overdue-date']);
    expect(selectUpcomingGroups([moved], today, zone).scheduledByDate).toEqual({});
  });
});

describe('computeEffectiveFireInstant and DST / quiet hours', () => {
  const zone = 'America/New_York';

  it('returns null for date-only tasks with no reminder, and for deleted or closed tasks', () => {
    expect(
      computeEffectiveFireInstant(
        makeTask({
          id: 'date-only',
          dueKind: 'date',
          originalDueDate: '2026-12-16',
          reminderAt: null,
          snoozedUntil: null,
        }),
        QUIET_OVERNIGHT,
        zone,
      ),
    ).toBeNull();

    expect(
      computeEffectiveFireInstant(
        makeTask({ id: 'done', status: 'done', reminderAt: '2026-12-16T15:00:00.000Z' }),
        QUIET_OFF,
        zone,
      ),
    ).toBeNull();

    expect(
      computeEffectiveFireInstant(
        makeTask({
          id: 'deleted',
          deletedAt: '2026-12-16T12:00:00.000Z',
          reminderAt: '2026-12-16T15:00:00.000Z',
        }),
        QUIET_OFF,
        zone,
      ),
    ).toBeNull();
  });

  it('prefers snoozedUntil over reminderAt and supports quiet-hours disabled', () => {
    const task = makeTask({
      id: 'snoozed',
      reminderAt: '2026-12-16T15:00:00.000Z',
      snoozedUntil: '2026-12-16T18:30:00.000Z',
    });
    expect(computeEffectiveFireInstant(task, QUIET_OFF, zone)).toBe('2026-12-16T18:30:00.000Z');
  });

  it('handles overnight quiet hours before midnight, after midnight, and at exact boundary', () => {
    // 2026-12-16 22:00 EST -> 2026-12-17T03:00:00Z (at start boundary -> deferred to 08:00 EST = 13:00Z)
    expect(
      computeEffectiveFireInstant(
        makeTask({ id: 'at-start', reminderAt: '2026-12-17T03:00:00.000Z' }),
        QUIET_OVERNIGHT,
        zone,
      ),
    ).toBe('2026-12-17T13:00:00.000Z');

    // 2026-12-17 02:15 EST -> 2026-12-17T07:15:00Z (same local morning -> 08:00 EST = 13:00Z)
    expect(
      computeEffectiveFireInstant(
        makeTask({ id: 'early-morning', reminderAt: '2026-12-17T07:15:00.000Z' }),
        QUIET_OVERNIGHT,
        zone,
      ),
    ).toBe('2026-12-17T13:00:00.000Z');

    // 2026-12-17 08:00 EST -> 2026-12-17T13:00:00Z (end boundary is exclusive -> fires immediately)
    expect(
      computeEffectiveFireInstant(
        makeTask({ id: 'at-end', reminderAt: '2026-12-17T13:00:00.000Z' }),
        QUIET_OVERNIGHT,
        zone,
      ),
    ).toBe('2026-12-17T13:00:00.000Z');
  });

  it('handles same-day quiet hours windows and task-specific reminderTimezone', () => {
    const middayQuiet: QuietHoursConfig = { enabled: true, startLocal: '12:00', endLocal: '13:30' };
    // 2026-12-16T17:15:00Z is 12:15 EST in New York (inside), 09:15 PST in Los Angeles (outside)
    const nyTask = makeTask({
      id: 'ny',
      reminderAt: '2026-12-16T17:15:00.000Z',
      reminderTimezone: 'America/New_York',
    });
    const laTask = makeTask({
      id: 'la',
      reminderAt: '2026-12-16T17:15:00.000Z',
      reminderTimezone: 'America/Los_Angeles',
    });

    expect(computeEffectiveFireInstant(nyTask, middayQuiet, 'America/Los_Angeles')).toBe(
      '2026-12-16T18:30:00.000Z', // 13:30 EST
    );
    expect(computeEffectiveFireInstant(laTask, middayQuiet, 'America/New_York')).toBe(
      '2026-12-16T17:15:00.000Z',
    );
  });

  it('defers accurately across DST spring-forward night and non-existent spring-forward gaps', () => {
    // US spring-forward: 2026-03-08 02:00 EST (-05:00) jumps to 03:00 EDT (-04:00) at 07:00:00Z
    const beforeSpringOvernight = makeTask({
      id: 'spring-overnight',
      reminderAt: '2026-03-08T04:00:00.000Z', // 2026-03-07 23:00 EST
    });
    expect(computeEffectiveFireInstant(beforeSpringOvernight, QUIET_OVERNIGHT, zone)).toBe(
      '2026-03-08T12:00:00.000Z', // 2026-03-08 08:00 EDT (-04:00)
    );

    // Quiet window ending inside non-existent 02:30 gap -> resolves to 03:00 EDT transition instant (07:00:00Z)
    const gapQuiet: QuietHoursConfig = { enabled: true, startLocal: '22:00', endLocal: '02:30' };
    const inGapNight = makeTask({
      id: 'spring-gap',
      reminderAt: '2026-03-08T06:30:00.000Z', // 2026-03-08 01:30 EST
    });
    expect(computeEffectiveFireInstant(inGapNight, gapQuiet, zone)).toBe('2026-03-08T07:00:00.000Z');
  });

  it('defers accurately across DST fall-back night and both occurrences of a fall-back fold', () => {
    // US fall-back: 2026-11-01 01:59:59 EDT (-04:00) -> 01:00:00 EST (-05:00) at 06:00:00Z
    const fallBackOvernight = makeTask({
      id: 'fall-overnight',
      reminderAt: '2026-11-01T03:00:00.000Z', // 2026-10-31 23:00 EDT
    });
    expect(computeEffectiveFireInstant(fallBackOvernight, QUIET_OVERNIGHT, zone)).toBe(
      '2026-11-01T13:00:00.000Z', // 2026-11-01 08:00 EST (-05:00)
    );

    const foldQuiet: QuietHoursConfig = { enabled: true, startLocal: '22:00', endLocal: '01:30' };
    // 00:30 EDT (04:30Z) defers to first 01:30 EDT (05:30Z)
    const preFold = makeTask({
      id: 'pre-fold',
      reminderAt: '2026-11-01T04:30:00.000Z',
    });
    expect(computeEffectiveFireInstant(preFold, foldQuiet, zone)).toBe('2026-11-01T05:30:00.000Z');

    // 01:15 EST (06:15Z, second occurrence after fallback) must defer forward to 01:30 EST (06:30Z), never backwards to 05:30Z
    const secondFold = makeTask({
      id: 'second-fold',
      reminderAt: '2026-11-01T06:15:00.000Z',
    });
    expect(computeEffectiveFireInstant(secondFold, foldQuiet, zone)).toBe('2026-11-01T06:30:00.000Z');
  });

  it('handles 30-minute DST transitions and midnight spring-forward gaps via Intl.DateTimeFormat', () => {
    // Australia/Lord_Howe springs forward 30 minutes at 2026-10-04 02:00 (+10:30) -> 02:30 (+11:00) at 2026-10-03T15:30:00Z
    const lhGapQuiet: QuietHoursConfig = { enabled: true, startLocal: '22:00', endLocal: '02:15' };
    const lhTask = makeTask({
      id: 'lord-howe-gap',
      reminderAt: '2026-10-03T15:00:00.000Z', // 2026-10-04 01:30 +10:30
    });
    expect(computeEffectiveFireInstant(lhTask, lhGapQuiet, 'Australia/Lord_Howe')).toBe(
      '2026-10-03T15:30:00.000Z', // 2026-10-04 02:30 +11:00
    );

    // America/Sao_Paulo 2018-11-04 midnight spring-forward: 00:00 (-03:00) -> 01:00 (-02:00) at 2018-11-04T03:00:00Z
    const midnightGapQuiet: QuietHoursConfig = { enabled: true, startLocal: '22:00', endLocal: '00:30' };
    const spTask = makeTask({
      id: 'sao-paulo-midnight-gap',
      reminderAt: '2018-11-04T02:30:00.000Z', // 2018-11-03 23:30 -03:00
    });
    expect(computeEffectiveFireInstant(spTask, midnightGapQuiet, 'America/Sao_Paulo')).toBe(
      '2018-11-04T03:00:00.000Z', // 2018-11-04 01:00 -02:00
    );
  });
});

describe('makeDeliveryKey and computeCatchUpSummary', () => {
  const zone = 'America/New_York';

  it('normalizes equivalent ISO timestamps into identical delivery keys and separates revisions', () => {
    const k1 = makeDeliveryKey('task-1', 1, '2026-12-16T15:00:00Z');
    const k2 = makeDeliveryKey('task-1', 1, '2026-12-16T15:00:00.000+00:00');
    const kRev2 = makeDeliveryKey('task-1', 2, '2026-12-16T15:00:00.000Z');
    expect(k1).toBe(k2);
    expect(k1).not.toBe(kRev2);
  });

  it('deduplicates delivered alerts across normal restarts and suppresses done/dropped obsolete alerts', () => {
    const openMissed = makeTask({
      id: 'open-missed',
      reminderAt: '2026-12-16T14:00:00.000Z',
      reminderRevision: 1,
    });
    const openAlreadyDelivered = makeTask({
      id: 'open-delivered',
      reminderAt: '2026-12-16T13:00:00.000Z',
      reminderRevision: 1,
    });
    const openFuture = makeTask({
      id: 'open-future',
      reminderAt: '2026-12-16T18:00:00.000Z',
      reminderRevision: 1,
    });
    const dateOnlyNoReminder = makeTask({
      id: 'date-only',
      dueKind: 'date',
      originalDueDate: '2026-12-15',
      reminderAt: null,
    });
    const doneWithPastAlert = makeTask({
      id: 'done-past',
      status: 'done',
      reminderAt: '2026-12-16T12:00:00.000Z',
    });
    const droppedWithPastAlert = makeTask({
      id: 'dropped-past',
      status: 'dropped',
      reminderAt: '2026-12-16T12:30:00.000Z',
    });
    const deletedWithPastAlert = makeTask({
      id: 'deleted-past',
      status: 'open',
      deletedAt: '2026-12-16T11:00:00.000Z',
      reminderAt: '2026-12-16T12:00:00.000Z',
    });

    const deliveredKeys = new Set<string>([
      makeDeliveryKey('open-delivered', 1, '2026-12-16T13:00:00.000Z'),
    ]);

    const summary = computeCatchUpSummary(
      [
        openMissed,
        openAlreadyDelivered,
        openFuture,
        dateOnlyNoReminder,
        doneWithPastAlert,
        droppedWithPastAlert,
        deletedWithPastAlert,
      ],
      deliveredKeys,
      '2026-12-16T16:00:00.000Z',
      QUIET_OFF,
      zone,
    );

    expect(summary.missedOpenTasks.map((t) => t.id)).toEqual(['open-missed']);
    expect(summary.suppressedClosedCount).toBe(2);
    expect(summary.deliveryEntries).toEqual([
      {
        task: openMissed,
        effectiveFireAt: '2026-12-16T14:00:00.000Z',
        deliveryKey: makeDeliveryKey('open-missed', 1, '2026-12-16T14:00:00.000Z'),
      },
    ]);

    // Recording the returned deliveryKey prevents duplicate catch-up on next restart
    deliveredKeys.add(summary.deliveryEntries[0]!.deliveryKey);
    const secondRun = computeCatchUpSummary(
      [openMissed, openAlreadyDelivered],
      deliveredKeys,
      '2026-12-16T16:05:00.000Z',
      QUIET_OFF,
      zone,
    );
    expect(secondRun.missedOpenTasks).toEqual([]);
    expect(secondRun.deliveryEntries).toEqual([]);

    // Bumping reminderRevision creates a new key so edited/snoozed alerts can fire again
    const revisedTask = { ...openMissed, reminderRevision: 2 };
    const revisedRun = computeCatchUpSummary(
      [revisedTask],
      deliveredKeys,
      '2026-12-16T16:05:00.000Z',
      QUIET_OFF,
      zone,
    );
    expect(revisedRun.missedOpenTasks.map((t) => t.id)).toEqual(['open-missed']);
  });

  it('respects quiet hours deferral during catch-up evaluation', () => {
    const overnightTask = makeTask({
      id: 'overnight',
      reminderAt: '2026-12-17T04:00:00.000Z', // 23:00 EST -> deferred to 08:00 EST (13:00Z)
    });

    // At 02:00 EST (07:00Z), effectiveFireAt is still in the future (13:00Z)
    const duringQuiet = computeCatchUpSummary(
      [overnightTask],
      new Set(),
      '2026-12-17T07:00:00.000Z',
      QUIET_OVERNIGHT,
      zone,
    );
    expect(duringQuiet.missedOpenTasks).toEqual([]);

    // At 08:30 EST (13:30Z), effectiveFireAt (13:00Z) is now due
    const afterQuiet = computeCatchUpSummary(
      [overnightTask],
      new Set(),
      '2026-12-17T13:30:00.000Z',
      QUIET_OVERNIGHT,
      zone,
    );
    expect(afterQuiet.missedOpenTasks.map((t) => t.id)).toEqual(['overnight']);
    expect(afterQuiet.deliveryEntries[0]?.effectiveFireAt).toBe('2026-12-17T13:00:00.000Z');
  });

  it('defers pre-quiet and older missed catch-up notifications during current quiet hours while keeping stable delivery keys', () => {
    const preQuietTask = makeTask({
      id: 'pre-quiet-missed',
      reminderTimezone: 'UTC',
      reminderRevision: 1,
      reminderAt: '2026-12-16T21:00:00.000Z',
    });

    const duringFirstQuiet = computeCatchUpSummary(
      [preQuietTask],
      new Set(),
      '2026-12-16T23:00:00.000Z',
      QUIET_OVERNIGHT,
      'UTC',
    );
    expect(duringFirstQuiet.deferredByQuietHours).toBe(true);
    expect(duringFirstQuiet.deferredUntil).toBe('2026-12-17T08:00:00.000Z');
    expect(duringFirstQuiet.missedOpenTasks).toEqual([]);
    expect(duringFirstQuiet.deliveryEntries).toEqual([]);
    expect(duringFirstQuiet.deferredOpenTasks.map((t) => t.id)).toEqual(['pre-quiet-missed']);
    expect(duringFirstQuiet.deferredEntries).toEqual([
      {
        task: preQuietTask,
        effectiveFireAt: '2026-12-16T21:00:00.000Z',
        deliveryKey: makeDeliveryKey('pre-quiet-missed', 1, '2026-12-16T21:00:00.000Z'),
      },
    ]);

    // Older deferred reminder (originally 23:00Z day 1 -> deferred to 08:00Z day 2) resumed during day 2's quiet window (23:00Z)
    const olderDeferredTask = makeTask({
      id: 'older-deferred',
      reminderTimezone: 'UTC',
      reminderRevision: 3,
      reminderAt: '2026-12-15T23:00:00.000Z',
    });
    const expectedOlderKey = makeDeliveryKey('older-deferred', 3, '2026-12-16T08:00:00.000Z');

    const resumedDuringLaterQuiet = computeCatchUpSummary(
      [preQuietTask, olderDeferredTask],
      new Set(),
      '2026-12-16T23:30:00.000Z',
      QUIET_OVERNIGHT,
      'UTC',
    );
    expect(resumedDuringLaterQuiet.deferredByQuietHours).toBe(true);
    expect(resumedDuringLaterQuiet.deferredUntil).toBe('2026-12-17T08:00:00.000Z');
    expect(resumedDuringLaterQuiet.missedOpenTasks).toEqual([]);
    expect(resumedDuringLaterQuiet.deferredEntries.map((e) => e.deliveryKey)).toEqual([
      expectedOlderKey,
      makeDeliveryKey('pre-quiet-missed', 1, '2026-12-16T21:00:00.000Z'),
    ]);

    // Once quiet hours end at 08:00Z, both become eligible with the exact preserved deliveryKeys
    const atQuietEnd = computeCatchUpSummary(
      [preQuietTask, olderDeferredTask],
      new Set(),
      '2026-12-17T08:00:00.000Z',
      QUIET_OVERNIGHT,
      'UTC',
    );
    expect(atQuietEnd.deferredByQuietHours).toBe(false);
    expect(atQuietEnd.deferredUntil).toBeNull();
    expect(atQuietEnd.deferredOpenTasks).toEqual([]);
    expect(atQuietEnd.deferredEntries).toEqual([]);
    expect(atQuietEnd.missedOpenTasks.map((t) => t.id)).toEqual(['older-deferred', 'pre-quiet-missed']);
    expect(atQuietEnd.deliveryEntries.map((e) => e.deliveryKey)).toEqual([
      expectedOlderKey,
      makeDeliveryKey('pre-quiet-missed', 1, '2026-12-16T21:00:00.000Z'),
    ]);

    // Recording delivered keys prevents duplicate delivery on restart
    const delivered = new Set(atQuietEnd.deliveryEntries.map((e) => e.deliveryKey));
    const afterRestart = computeCatchUpSummary(
      [preQuietTask, olderDeferredTask],
      delivered,
      '2026-12-17T08:05:00.000Z',
      QUIET_OVERNIGHT,
      'UTC',
    );
    expect(afterRestart.missedOpenTasks).toEqual([]);
    expect(afterRestart.deliveryEntries).toEqual([]);
    expect(afterRestart.deferredEntries).toEqual([]);
  });
});

describe('detectTimezoneDrift and policy caveats', () => {
  it('detects when system timezone diverges from stored app timezone', () => {
    expect(detectTimezoneDrift('America/New_York', 'America/New_York')).toEqual({
      drifted: false,
      storedZone: 'America/New_York',
      currentSystemZone: 'America/New_York',
    });

    expect(detectTimezoneDrift('America/New_York', 'America/Chicago')).toEqual({
      drifted: true,
      storedZone: 'America/New_York',
      currentSystemZone: 'America/Chicago',
    });
  });

  it('documents crash vs DB non-exactly-once delivery and sleep/off/DND/quit caveats', () => {
    const joined = SCHEDULING_POLICY_CAVEATS.join(' ').toLowerCase();
    expect(SCHEDULING_POLICY_CAVEATS.length).toBeGreaterThanOrEqual(4);
    expect(joined).toContain('exactly-once');
    expect(joined).toContain('crash');
    expect(joined).toContain('sleep');
    expect(joined).toContain('powered off');
    expect(joined).toContain('do not disturb');
    expect(joined).toContain('explicitly quit');
  });
});
