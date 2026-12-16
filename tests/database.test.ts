import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ReminderDatabase } from '../src/main/db/database';
import { applyMigrations, MIGRATIONS, type Migration } from '../src/main/db/migrations';

const tempDirs: string[] = [];
const openDatabases: ReminderDatabase[] = [];
const rawDatabases: DatabaseSync[] = [];

function createTempDir(prefix = 'reminder-db-test-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackDb(db: ReminderDatabase): ReminderDatabase {
  openDatabases.push(db);
  return db;
}

function trackRawDb(db: DatabaseSync): DatabaseSync {
  rawDatabases.push(db);
  return db;
}

afterEach(async () => {
  while (openDatabases.length > 0) {
    const db = openDatabases.pop();
    if (db) {
      await db.close().catch(() => undefined);
    }
  }
  while (rawDatabases.length > 0) {
    const raw = rawDatabases.pop();
    if (raw?.isOpen) {
      try {
        raw.close();
      } catch {
        // Ignore already-closed handles.
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SQLite migrations and ReminderDatabase', () => {
  it('applies v1 migrations idempotently and skips onBeforeUpgrade on fresh or up-to-date DBs', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'reminder.db');

    const rawDb = trackRawDb(new DatabaseSync(dbPath));
    rawDb.exec('PRAGMA foreign_keys = ON;');

    let hookCalls = 0;
    const firstResult = await applyMigrations(rawDb, () => {
      hookCalls += 1;
    });
    expect(firstResult.previousVersion).toBe(0);
    expect(firstResult.currentVersion).toBe(1);
    expect(firstResult.appliedVersions).toEqual([1]);
    expect(hookCalls).toBe(0);

    const secondResult = await applyMigrations(rawDb, () => {
      hookCalls += 1;
    });
    expect(secondResult.previousVersion).toBe(1);
    expect(secondResult.currentVersion).toBe(1);
    expect(secondResult.appliedVersions).toEqual([]);
    expect(hookCalls).toBe(0);

    const tables = rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual([
      'app_settings',
      'projects',
      'reminder_deliveries',
      'schema_migrations',
      'task_local_overrides',
      'tasks',
    ]);

    rawDb.close();
  });

  it('calls onBeforeUpgrade before upgrading an existing DB and rolls back failed migrations transactionally', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'upgrade.db');

    const db = trackDb(new ReminderDatabase(dbPath));
    await db.open();
    await db.upsertSampleTask({
      id: 'task-before-upgrade',
      title: 'Existing task before v2',
    });
    await db.close();

    const rawDb = trackRawDb(new DatabaseSync(dbPath));
    rawDb.exec('PRAGMA foreign_keys = ON;');

    const hookEvents: Array<{ currentVersion: number; targetVersion: number; pendingVersions: number[] }> = [];
    const failingMigrations: readonly Migration[] = [
      ...MIGRATIONS,
      {
        version: 2,
        name: 'failing_v2',
        upSql: `
          CREATE TABLE v2_temp (id TEXT PRIMARY KEY);
          INSERT INTO v2_temp (id) VALUES ('ok');
          INSERT INTO non_existent_table (id) VALUES ('boom');
        `,
      },
    ];

    await expect(
      applyMigrations(
        rawDb,
        (info) => {
          hookEvents.push(info);
        },
        failingMigrations,
      ),
    ).rejects.toThrow();

    expect(hookEvents).toEqual([
      {
        currentVersion: 1,
        targetVersion: 2,
        pendingVersions: [2],
      },
    ]);

    const versionRow = rawDb
      .prepare('SELECT MAX(version) AS version FROM schema_migrations')
      .get() as { version: number };
    expect(Number(versionRow.version)).toBe(1);

    const tempTable = rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'v2_temp'")
      .get();
    expect(tempTable).toBeUndefined();

    rawDb.close();
  });

  it('creates an automatic pre-migration online backup in ReminderDatabase.open() on version upgrade', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'auto-backup-upgrade.db');

    const dbV1 = trackDb(new ReminderDatabase(dbPath));
    await dbV1.open();
    await dbV1.upsertSampleTask({ id: 'keep-me', title: 'Survives v2 upgrade' });
    await dbV1.close();

    const v2Migrations: readonly Migration[] = [
      ...MIGRATIONS,
      {
        version: 2,
        name: 'add_test_marker',
        upSql: `CREATE TABLE v2_marker (id TEXT PRIMARY KEY);`,
      },
    ];

    const dbV2 = trackDb(new ReminderDatabase(dbPath, { migrations: v2Migrations }));
    await dbV2.open();
    expect(dbV2.getSchemaVersion()).toBe(2);
    expect(dbV2.getTaskById('keep-me')?.title).toBe('Survives v2 upgrade');

    const { readdirSync } = await import('node:fs');
    const preBackupFiles = readdirSync(dir).filter((name) => name.includes('.pre-v2-') && name.endsWith('.bak'));
    expect(preBackupFiles.length).toBe(1);

    const backupDb = trackRawDb(
      new DatabaseSync(path.join(dir, preBackupFiles[0]!), { readOnly: true }),
    );
    const vRow = backupDb.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as {
      version: number;
    };
    expect(Number(vRow.version)).toBe(1);
    const taskRow = backupDb.prepare('SELECT title FROM tasks WHERE id = ?').get('keep-me') as
      | { title: string }
      | undefined;
    expect(taskRow?.title).toBe('Survives v2 upgrade');
    backupDb.close();

    await dbV2.close();
  });

  it('enforces due_kind consistency, foreign keys, and partial unique source index constraints', async () => {
    const dir = createTempDir();
    const db = trackDb(new ReminderDatabase(path.join(dir, 'constraints.db')));
    await db.open();

    // Invalid due_kind value rejected
    await expect(
      db.upsertSampleTask({
        title: 'Bad due kind',
        dueKind: 'invalid' as never,
      }),
    ).rejects.toThrow();

    // due_kind = 'none' with original_due_date rejected
    await expect(
      db.upsertSampleTask({
        title: 'None with date',
        dueKind: 'none',
        originalDueDate: '2026-12-20',
      }),
    ).rejects.toThrow();

    // due_kind = 'date' missing original_due_date rejected
    await expect(
      db.upsertSampleTask({
        title: 'Date missing date',
        dueKind: 'date',
      }),
    ).rejects.toThrow();

    // due_kind = 'date' with original_due_at rejected
    await expect(
      db.upsertSampleTask({
        title: 'Date with instant',
        dueKind: 'date',
        originalDueDate: '2026-12-20',
        originalDueAt: '2026-12-20T15:00:00.000Z',
      }),
    ).rejects.toThrow();

    // due_kind = 'instant' missing original_due_at rejected
    await expect(
      db.upsertSampleTask({
        title: 'Instant missing instant',
        dueKind: 'instant',
      }),
    ).rejects.toThrow();

    // Valid date and instant tasks succeed
    const dateTask = await db.upsertSampleTask({
      title: 'Valid date task',
      dueKind: 'date',
      originalDueDate: '2026-12-21',
    });
    expect(dateTask.dueKind).toBe('date');
    expect(dateTask.originalDueDate).toBe('2026-12-21');

    const instantTask = await db.upsertSampleTask({
      title: 'Valid instant task',
      dueKind: 'instant',
      originalDueAt: '2026-12-21T16:30:00.000Z',
      dueTimezone: 'America/New_York',
    });
    expect(instantTask.dueKind).toBe('instant');
    expect(instantTask.originalDueAt).toBe('2026-12-21T16:30:00.000Z');

    // Foreign key constraint on project_id
    await expect(
      db.upsertSampleTask({
        title: 'Orphan project ref',
        projectId: 'missing-project-uuid',
      }),
    ).rejects.toThrow();

    // Partial unique index on (source_namespace, source_id) WHERE source_id IS NOT NULL AND deleted_at IS NULL
    const firstImported = await db.upsertSampleTask({
      id: randomUUID(),
      title: 'Imported step 1',
      sourceNamespace: 'markdown:plan-a',
      sourceId: 'step-1',
    });

    await expect(
      db.upsertSampleTask({
        id: randomUUID(),
        title: 'Duplicate active imported step 1',
        sourceNamespace: 'markdown:plan-a',
        sourceId: 'step-1',
      }),
    ).rejects.toThrow();

    // Soft-deleting the first row frees the partial unique index slot
    await db.upsertSampleTask({
      id: firstImported.id,
      title: firstImported.title,
      sourceNamespace: 'markdown:plan-a',
      sourceId: 'step-1',
      deletedAt: '2026-12-16T08:00:00.000Z',
    });

    const reimported = await db.upsertSampleTask({
      id: randomUUID(),
      title: 'Re-imported step 1',
      sourceNamespace: 'markdown:plan-a',
      sourceId: 'step-1',
    });
    expect(reimported.sourceId).toBe('step-1');

    // Multiple local tasks without sourceId do not collide
    await db.upsertSampleTask({ title: 'Local memo 1', sourceNamespace: null, sourceId: null });
    await db.upsertSampleTask({ title: 'Local memo 2', sourceNamespace: null, sourceId: null });
    expect(db.countTasks()).toBe(5);

    await db.close();
  });

  it('persists tasks and settings across close/reopen and serializes concurrent async writes', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'persist.db');

    const db1 = trackDb(new ReminderDatabase(dbPath));
    await db1.open();
    expect(db1.getJournalMode()).toBe('wal');
    expect(db1.getSchemaVersion()).toBe(1);

    const taskId = randomUUID();
    await Promise.all([
      db1.upsertSampleTask({
        id: taskId,
        title: 'Persistent probe task',
        rawInput: 'Persistent probe task !high',
        notes: 'Keep across restart',
        urgency: 'emergency',
        plannedDate: '2026-12-16',
        dueKind: 'instant',
        originalDueAt: '2026-12-16T18:00:00.000Z',
        dueTimezone: 'America/Los_Angeles',
        reminderAt: '2026-12-16T17:30:00.000Z',
        reminderTimezone: 'America/Los_Angeles',
        reminderRevision: 2,
      }),
      db1.setSetting('theme', 'dark'),
      db1.setSetting('quietHours', { enabled: true, startLocal: '22:00', endLocal: '07:30' }),
    ]);

    await db1.close();

    const db2 = trackDb(new ReminderDatabase(dbPath));
    await db2.open();

    const loaded = db2.getTaskById(taskId);
    expect(loaded).not.toBeNull();
    expect(loaded).toMatchObject({
      id: taskId,
      title: 'Persistent probe task',
      rawInput: 'Persistent probe task !high',
      notes: 'Keep across restart',
      urgency: 'emergency',
      status: 'open',
      plannedDate: '2026-12-16',
      dueKind: 'instant',
      originalDueAt: '2026-12-16T18:00:00.000Z',
      dueTimezone: 'America/Los_Angeles',
      reminderAt: '2026-12-16T17:30:00.000Z',
      reminderTimezone: 'America/Los_Angeles',
      reminderRevision: 2,
    });
    expect(db2.listTasks().map((t) => t.id)).toEqual([taskId]);
    expect(db2.getSetting('theme')).toBe('dark');
    expect(db2.getSetting('quietHours')).toEqual({
      enabled: true,
      startLocal: '22:00',
      endLocal: '07:30',
    });

    await db2.close();
  });

  it('runs online node:sqlite backup() and verifyBackupEquivalence() under active WAL writes', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'live.db');
    const backupPath = path.join(dir, 'backups', 'live-backup.db');

    const db = trackDb(new ReminderDatabase(dbPath));
    await db.open();

    // Disable automatic WAL checkpointing to ensure uncheckpointed WAL frames exist during backup.
    db.getConnection().exec('PRAGMA wal_autocheckpoint = 0;');

    for (let i = 0; i < 40; i += 1) {
      await db.upsertSampleTask({
        title: `WAL batch task ${i}`,
        notes: 'x'.repeat(256),
        urgency: i % 2 === 0 ? 'high' : 'normal',
      });
    }
    await db.setSetting('appTimezone', 'America/Chicago');
    await db.setSetting('openAtLogin', true);

    expect(existsSync(`${dbPath}-wal`)).toBe(true);

    // Mutate from the active connection while online backup steps pages (rate: 1)
    let injectedDuringBackup = false;
    const pagesCopied = await db.backupOnline(backupPath, {
      rate: 1,
      progress: () => {
        if (!injectedDuringBackup) {
          injectedDuringBackup = true;
          const now = new Date().toISOString();
          db.getConnection()
            .prepare(
              `INSERT INTO tasks (
                id, title, raw_input, notes, urgency, status, due_kind, created_at, updated_at
              ) VALUES (?, ?, ?, '', 'emergency', 'open', 'none', ?, ?)`,
            )
            .run(randomUUID(), 'Injected during backup step', 'Injected during backup step', now, now);
        }
      },
    });

    expect(pagesCopied).toBeGreaterThan(0);
    expect(injectedDuringBackup).toBe(true);

    const firstVerification = await db.verifyBackupEquivalence(backupPath);
    expect(firstVerification.ok).toBe(true);
    expect(firstVerification.taskCountBackup).toBe(41);

    // Also verify a separate concurrent WAL writer connection does not corrupt online backup
    const externalWriter = trackRawDb(new DatabaseSync(dbPath));
    externalWriter.exec('PRAGMA busy_timeout = 5000;');
    const nowExternal = new Date().toISOString();
    externalWriter
      .prepare(
        `INSERT INTO tasks (
          id, title, raw_input, notes, urgency, status, due_kind, created_at, updated_at
        ) VALUES (?, ?, ?, '', 'low', 'open', 'none', ?, ?)`,
      )
      .run(
        randomUUID(),
        'External connection WAL write',
        'External connection WAL write',
        nowExternal,
        nowExternal,
      );
    externalWriter.close();

    const backupPathAfterExternal = path.join(dir, 'backups', 'live-backup-after-external.db');
    await db.backupOnline(backupPathAfterExternal);
    const verification = await db.verifyBackupEquivalence(backupPathAfterExternal);
    expect(verification.ok).toBe(true);
    expect(verification.integrityOk).toBe(true);
    expect(verification.schemaVersionMatch).toBe(true);
    expect(verification.taskCountSource).toBe(42);
    expect(verification.taskCountBackup).toBe(42);
    expect(verification.settingsCountSource).toBe(2);
    expect(verification.settingsCountBackup).toBe(2);
    expect(verification.recordsEquivalent).toBe(true);
    expect(verification.error).toBeNull();

    // Verify refusal to overwrite live DB path
    await expect(db.backupOnline(dbPath)).rejects.toThrow();

    // Mutating source after backup breaks equivalence
    await db.upsertSampleTask({ title: 'Post-backup divergence' });
    const diverged = await db.verifyBackupEquivalence(backupPathAfterExternal);
    expect(diverged.ok).toBe(false);
    expect(diverged.recordsEquivalent).toBe(false);
    expect(diverged.taskCountSource).toBe(43);
    expect(diverged.taskCountBackup).toBe(42);

    await db.close();
  });

  it('deduplicates reminder_deliveries by delivery_key while allowing new revisions', async () => {
    const dir = createTempDir();
    const db = trackDb(new ReminderDatabase(path.join(dir, 'deliveries.db')));
    await db.open();

    const task = await db.upsertSampleTask({
      title: 'Remind me',
      reminderAt: '2026-12-16T15:00:00.000Z',
      reminderRevision: 1,
    });

    const keyRev1 = `${task.id}:rev1:2026-12-16T15:00:00.000Z`;
    expect(db.hasDeliveryKey(keyRev1)).toBe(false);

    const firstInsert = await db.recordDelivery({
      deliveryKey: keyRev1,
      taskId: task.id,
      reminderRevision: 1,
      scheduledFor: '2026-12-16T15:00:00.000Z',
      deliveredAt: '2026-12-16T15:00:02.000Z',
      deliveryKind: 'toast',
    });
    expect(firstInsert).toBe(true);
    expect(db.hasDeliveryKey(keyRev1)).toBe(true);

    // Duplicate delivery key must be ignored (deduplicated)
    const duplicateInsert = await db.recordDelivery({
      deliveryKey: keyRev1,
      taskId: task.id,
      reminderRevision: 1,
      scheduledFor: '2026-12-16T15:00:00.000Z',
      deliveredAt: '2026-12-16T15:01:00.000Z',
      deliveryKind: 'catchup_summary',
    });
    expect(duplicateInsert).toBe(false);

    // Bumped revision produces distinct delivery key
    const keyRev2 = `${task.id}:rev2:2026-12-16T16:00:00.000Z`;
    const secondRevisionInsert = await db.recordDelivery({
      deliveryKey: keyRev2,
      taskId: task.id,
      reminderRevision: 2,
      scheduledFor: '2026-12-16T16:00:00.000Z',
      deliveredAt: '2026-12-16T16:00:01.000Z',
      deliveryKind: 'toast',
    });
    expect(secondRevisionInsert).toBe(true);
    expect(db.hasDeliveryKey(keyRev2)).toBe(true);

    const deliveryRows = db
      .getConnection()
      .prepare('SELECT COUNT(*) AS count FROM reminder_deliveries')
      .get() as { count: number };
    expect(Number(deliveryRows.count)).toBe(2);

    await db.close();
  });
});
