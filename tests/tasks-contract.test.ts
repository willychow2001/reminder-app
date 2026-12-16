import { describe, expect, it } from 'vitest';
import {
  countUnicodeChars,
  normalizeTaskCommandError,
  parseDeleteTaskResult,
  parseListTasksResponse,
  parseTaskItem,
  TASK_LIST_DEFAULT_LIMIT,
  TASK_LIST_MAX_LIMIT,
  TASK_LIST_MAX_OFFSET,
  TASK_NOTES_MAX_CHARS,
  TASK_SCHEMA_VERSION,
  TASK_TITLE_MAX_CHARS,
  TaskContractError,
  validateCreateTaskRequest,
  validateDeleteTaskRequest,
  validateListTasksRequest,
  validateSetTaskCompletedRequest,
  validateTaskId,
  validateTaskNotes,
  validateTaskTitle,
  validateUpdateTaskRequest,
} from '../src/shared/tasks';

const VALID_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('M1.1 shared task data contract', () => {
  it('counts Unicode scalar values accurately for Chinese and emoji', () => {
    expect(countUnicodeChars('買牛奶📝')).toBe(4);
    expect('📝'.length).toBe(2);
    expect(countUnicodeChars('📝'.repeat(200))).toBe(200);
  });

  it('rejects empty, whitespace-only, U+0085/U+FEFF, NUL, lone surrogate, and overlong titles', () => {
    const sharedTrimChars = [
      '\u0009', '\u000A', '\u000B', '\u000C', '\u000D', '\u0020', '\u0085', '\u00A0',
      '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006',
      '\u2007', '\u2008', '\u2009', '\u200A', '\u2028', '\u2029', '\u202F', '\u205F',
      '\u3000', '\uFEFF',
    ];
    for (const ch of sharedTrimChars) {
      expect(() => validateTaskTitle(ch)).toThrowError(TaskContractError);
      expect(validateTaskTitle(`${ch}abc${ch}`)).toBe('abc');
    }
    for (const bad of [
      '',
      '   ',
      '\t\r\n ',
      '\u3000\u00A0',
      '\u0085\uFEFF',
      'bad\0title',
      'bad\uD800surrogate',
    ]) {
      expect(() => validateTaskTitle(bad)).toThrowError(TaskContractError);
    }
    expect(validateTaskTitle('\u0085\uFEFF  買牛奶  \uFEFF\u0085')).toBe('買牛奶');
    expect(() => validateTaskTitle('a'.repeat(TASK_TITLE_MAX_CHARS + 1))).toThrow(/exceeds 200/);
    expect(() => validateTaskTitle('測'.repeat(TASK_TITLE_MAX_CHARS + 1))).toThrow(/exceeds 200/);
    expect(() => validateTaskTitle('📝'.repeat(TASK_TITLE_MAX_CHARS + 1))).toThrow(/exceeds 200/);

    const maxEmojiChinese = `${'中'.repeat(100)}${'📝'.repeat(100)}`;
    expect(validateTaskTitle(`  ${maxEmojiChinese}  `)).toBe(maxEmojiChinese);
  });

  it('normalizes Chinese multi-line notes and enforces bounds', () => {
    expect(validateTaskNotes('第一行\r\n  第二行\r第三行\n\n第五行')).toBe(
      '第一行\n  第二行\n第三行\n\n第五行',
    );
    expect(validateTaskNotes('註'.repeat(TASK_NOTES_MAX_CHARS))).toHaveLength(TASK_NOTES_MAX_CHARS);
    expect(() => validateTaskNotes('註'.repeat(TASK_NOTES_MAX_CHARS + 1))).toThrow(/exceed 4000/);
    expect(() => validateTaskNotes('bad\0note')).toThrowError(TaskContractError);
    expect(() => validateTaskNotes('bad\uDC00note')).toThrowError(TaskContractError);
  });

  it('validates canonical lowercase RFC 4122 UUID v4 strictly', () => {
    for (const valid of [
      VALID_ID,
      '00000000-0000-4000-8000-000000000000',
      '12345678-1234-4123-9123-123456789abc',
      'abcdef01-2345-4678-b9ab-cdef01234567',
    ]) {
      expect(validateTaskId(valid)).toBe(valid);
    }
    for (const bad of [
      '',
      '   ',
      'not-a-uuid',
      '../reminder.db',
      "'; DROP TABLE tasks; --",
      '00000000-0000-0000-0000-000000000000', // nil UUID
      'ffffffff-ffff-ffff-ffff-ffffffffffff', // max UUID
      '869d62ec-0849-1de2-986d-fce321152b21', // UUID v1
      '0190f8c0-0000-7000-8000-000000000000', // UUID v7
      '550e8400-e29b-41d4-0716-446655440000', // NCS variant (not RFC 4122)
      '550e8400-e29b-41d4-c716-446655440000', // Microsoft variant (not RFC 4122)
      VALID_ID.toUpperCase(),
      ` ${VALID_ID} `,
      123,
      null,
    ]) {
      try {
        validateTaskId(bad);
        expect.fail(`expected invalid id for ${String(bad)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(TaskContractError);
        expect((err as TaskContractError).code).toBe('INVALID_ID');
        expect((err as TaskContractError).field).toBe('id');
      }
    }
  });

  it('validates create, update, delete, completion, and restricted list requests', () => {
    expect(validateCreateTaskRequest({ title: '  買牛奶  ' })).toEqual({
      title: '買牛奶',
      notes: '',
    });
    expect(validateCreateTaskRequest({ title: '備忘', notes: '一\r\n二' })).toEqual({
      title: '備忘',
      notes: '一\n二',
    });
    expect(() => validateCreateTaskRequest({ title: 'x', path: 'C:/db.sqlite' })).toThrow(
      /unexpected key/,
    );
    expect(() => validateCreateTaskRequest({ title: 'x', sql: 'SELECT 1' })).toThrow(
      /unexpected key/,
    );

    expect(validateUpdateTaskRequest({ id: VALID_ID, title: '  新標題  ' })).toEqual({
      id: VALID_ID,
      title: '新標題',
    });
    expect(validateUpdateTaskRequest({ id: VALID_ID, notes: '新備註\r\n第二行' })).toEqual({
      id: VALID_ID,
      notes: '新備註\n第二行',
    });
    expect(() => validateUpdateTaskRequest({ id: VALID_ID })).toThrow(/at least one/);
    expect(() => validateUpdateTaskRequest({ id: VALID_ID, title: 'x', query: '1' })).toThrow(
      /unexpected key/,
    );

    expect(validateDeleteTaskRequest({ id: VALID_ID })).toEqual({ id: VALID_ID });
    expect(() => validateDeleteTaskRequest({ id: VALID_ID, force: true })).toThrow(
      /unexpected key/,
    );

    expect(validateSetTaskCompletedRequest({ id: VALID_ID, completed: true })).toEqual({
      id: VALID_ID,
      completed: true,
    });
    expect(() => validateSetTaskCompletedRequest({ id: VALID_ID, completed: 'yes' })).toThrow(
      /boolean/,
    );

    expect(validateListTasksRequest()).toEqual({
      filter: 'all',
      limit: TASK_LIST_DEFAULT_LIMIT,
      offset: 0,
    });
    expect(validateListTasksRequest({ filter: 'completed', limit: 50, offset: 10 })).toEqual({
      filter: 'completed',
      limit: 50,
      offset: 10,
    });
    expect(() => validateListTasksRequest({ filter: 'dropped' })).toThrow(/filter/);
    expect(() => validateListTasksRequest({ limit: 0 })).toThrow(/limit/);
    expect(() => validateListTasksRequest({ limit: TASK_LIST_MAX_LIMIT + 1 })).toThrow(/limit/);
    expect(() => validateListTasksRequest({ limit: 1.5 })).toThrow(/limit/);
    expect(() => validateListTasksRequest({ offset: -1 })).toThrow(/offset/);
    expect(() => validateListTasksRequest({ offset: TASK_LIST_MAX_OFFSET + 1 })).toThrow(/offset/);
    expect(() => validateListTasksRequest({ where: '1=1' })).toThrow(/unexpected key/);
  });

  it('validates response shapes and normalizes structured or ACL errors', () => {
    const validTask = {
      id: VALID_ID,
      title: '買牛奶',
      notes: '第一行\n第二行',
      status: 'open' as const,
      completed: false,
      completedAt: null,
      createdAt: '2026-12-16T09:00:00.000Z',
      updatedAt: '2026-12-16T09:00:00.000Z',
    };
    expect(parseTaskItem(validTask)).toEqual(validTask);
    expect(() => parseTaskItem({ ...validTask, completed: true })).toThrow(/Malformed task item/);

    const validList = {
      tasks: [validTask],
      total: 1,
      limit: 200,
      offset: 0,
      hasMore: false,
      schemaVersion: TASK_SCHEMA_VERSION,
    };
    expect(parseListTasksResponse(validList)).toEqual(validList);
    expect(() => parseListTasksResponse({ ...validList, total: -1 })).toThrow(
      /Malformed list_tasks/,
    );

    expect(
      parseDeleteTaskResult({
        id: VALID_ID,
        deleted: true,
        alreadyDeleted: false,
        deletedAt: '2026-12-16T09:01:00.000Z',
      }),
    ).toMatchObject({ id: VALID_ID, deleted: true, alreadyDeleted: false });
    expect(() =>
      parseDeleteTaskResult({
        id: VALID_ID,
        deleted: true,
        alreadyDeleted: true,
        deletedAt: '2026-12-16T09:01:00.000Z',
      }),
    ).toThrow(/Malformed delete_task/);

    const fromRust = normalizeTaskCommandError({
      code: 'NOT_FOUND',
      message: 'Task not found',
      field: 'id',
    });
    expect(fromRust).toBeInstanceOf(TaskContractError);
    expect(fromRust.code).toBe('NOT_FOUND');
    expect(fromRust.field).toBe('id');

    const fromAcl = normalizeTaskCommandError('command create_task not allowed on window');
    expect(fromAcl.code).toBe('PERMISSION_DENIED');
  });
});
