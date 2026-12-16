import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup, type BackupOptions, type SQLOutputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type {
  BackupRestoreProbeResult,
  DueKind,
  ReminderDeliveryRecord,
  SourceState,
  TaskRecord,
  TaskStatus,
  Urgency,
} from '../../shared/types';
import {
  applyMigrations,
  getSchemaVersion as readSchemaVersion,
  MIGRATIONS,
  type BeforeUpgradeHook,
  type Migration,
} from './migrations';

export interface UpsertTaskInput {
  id?: string;
  title: string;
  rawInput?: string;
  notes?: string;
  projectId?: string | null;
  urgency?: Urgency;
  status?: TaskStatus;
  plannedDate?: string | null;
  dueKind?: DueKind;
  originalDueDate?: string | null;
  originalDueAt?: string | null;
  dueTimezone?: string | null;
  reminderAt?: string | null;
  reminderTimezone?: string | null;
  reminderRevision?: number;
  snoozedUntil?: string | null;
  sourceNamespace?: string | null;
  sourceId?: string | null;
  sourceRevision?: string | null;
  sourceHash?: string | null;
  sourceText?: string | null;
  sourceProvenance?: string | null;
  sourceState?: SourceState | null;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
  deletedAt?: string | null;
}

export interface ReminderDatabaseOptions {
  migrations?: readonly Migration[];
  onBeforeUpgrade?: BeforeUpgradeHook;
}

interface RawTaskRow {
  id: string;
  title: string;
  raw_input: string;
  notes: string;
  project_id: string | null;
  urgency: Urgency;
  status: TaskStatus;
  planned_date: string | null;
  due_kind: DueKind;
  original_due_date: string | null;
  original_due_at: string | null;
  due_timezone: string | null;
  reminder_at: string | null;
  reminder_timezone: string | null;
  reminder_revision: number;
  snoozed_until: string | null;
  source_namespace: string | null;
  source_id: string | null;
  source_revision: string | null;
  source_hash: string | null;
  source_text: string | null;
  source_provenance: string | null;
  source_state: SourceState | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  deleted_at: string | null;
}

const TASK_SELECT_COLUMNS = `
  id,
  title,
  raw_input,
  notes,
  project_id,
  urgency,
  status,
  planned_date,
  due_kind,
  original_due_date,
  original_due_at,
  due_timezone,
  reminder_at,
  reminder_timezone,
  reminder_revision,
  snoozed_until,
  source_namespace,
  source_id,
  source_revision,
  source_hash,
  source_text,
  source_provenance,
  source_state,
  created_at,
  updated_at,
  completed_at,
  deleted_at
`;

function mapTaskRow(row: RawTaskRow): TaskRecord {
  return {
    id: row.id,
    title: row.title,
    rawInput: row.raw_input,
    notes: row.notes,
    projectId: row.project_id,
    urgency: row.urgency,
    status: row.status,
    plannedDate: row.planned_date,
    dueKind: row.due_kind,
    originalDueDate: row.original_due_date,
    originalDueAt: row.original_due_at,
    dueTimezone: row.due_timezone,
    reminderAt: row.reminder_at,
    reminderTimezone: row.reminder_timezone,
    reminderRevision: Number(row.reminder_revision),
    snoozedUntil: row.snoozed_until,
    sourceNamespace: row.source_namespace,
    sourceId: row.source_id,
    sourceRevision: row.source_revision,
    sourceHash: row.source_hash,
    sourceText: row.source_text,
    sourceProvenance: row.source_provenance,
    sourceState: row.source_state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    deletedAt: row.deleted_at,
  };
}

function normalizeRows(rows: Record<string, SQLOutputValue>[]): Record<string, SQLOutputValue>[] {
  return rows.map((row) => ({ ...row }));
}

function cleanupWalSidecars(dbFilePath: string): void {
  for (const candidate of [dbFilePath, `${dbFilePath}-wal`, `${dbFilePath}-shm`]) {
    rmSync(candidate, { force: true });
  }
}

export class ReminderDatabase {
  private readonly dbPath: string;
  private readonly migrations: readonly Migration[];
  private readonly onBeforeUpgrade?: BeforeUpgradeHook;
  private db: DatabaseSync | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dbPath: string, options: ReminderDatabaseOptions = {}) {
    this.dbPath = dbPath;
    this.migrations = options.migrations ?? MIGRATIONS;
    this.onBeforeUpgrade = options.onBeforeUpgrade;
  }

  private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.writeQueue.then(() => operation());
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private requireDb(): DatabaseSync {
    if (!this.db || !this.db.isOpen) {
      throw new Error('ReminderDatabase is not open.');
    }
    return this.db;
  }

  async open(): Promise<void> {
    return this.enqueue(async () => {
      if (this.db?.isOpen) {
        return;
      }
      if (this.dbPath !== ':memory:' && !this.dbPath.startsWith('file:')) {
        mkdirSync(path.dirname(this.dbPath), { recursive: true });
      }

      const connection = new DatabaseSync(this.dbPath);
      try {
        connection.exec('PRAGMA journal_mode = WAL;');
        connection.exec('PRAGMA foreign_keys = ON;');
        connection.exec('PRAGMA busy_timeout = 5000;');

        const upgradeHook: BeforeUpgradeHook = async (info) => {
          if (this.onBeforeUpgrade) {
            await this.onBeforeUpgrade(info);
            return;
          }
          if (this.dbPath !== ':memory:' && !this.dbPath.startsWith('file:')) {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const preUpgradeBackup = `${this.dbPath}.pre-v${info.targetVersion}-${stamp}.bak`;
            cleanupWalSidecars(preUpgradeBackup);
            await backup(connection, preUpgradeBackup);
          }
        };

        await applyMigrations(connection, upgradeHook, this.migrations);
        this.db = connection;
      } catch (error) {
        try {
          if (connection.isOpen) {
            connection.close();
          }
        } catch {
          // Ignore close error after failed open.
        }
        throw error;
      }
    });
  }

  async close(): Promise<void> {
    return this.enqueue(() => {
      if (this.db?.isOpen) {
        this.db.close();
      }
      this.db = null;
    });
  }

  getConnection(): DatabaseSync {
    return this.requireDb();
  }

  getSchemaVersion(): number {
    return readSchemaVersion(this.requireDb());
  }

  getJournalMode(): string {
    const row = this.requireDb().prepare('PRAGMA journal_mode;').get() as
      | { journal_mode?: string }
      | undefined;
    return String(row?.journal_mode ?? '').toLowerCase();
  }

  async upsertSampleTask(input: UpsertTaskInput): Promise<TaskRecord> {
    return this.enqueue(() => {
      const db = this.requireDb();
      const id = input.id ?? randomUUID();
      const nowIso = new Date().toISOString();
      const createdAt = input.createdAt ?? nowIso;
      const updatedAt = input.updatedAt ?? nowIso;

      db.prepare(`
        INSERT INTO tasks (
          id,
          title,
          raw_input,
          notes,
          project_id,
          urgency,
          status,
          planned_date,
          due_kind,
          original_due_date,
          original_due_at,
          due_timezone,
          reminder_at,
          reminder_timezone,
          reminder_revision,
          snoozed_until,
          source_namespace,
          source_id,
          source_revision,
          source_hash,
          source_text,
          source_provenance,
          source_state,
          created_at,
          updated_at,
          completed_at,
          deleted_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          raw_input = excluded.raw_input,
          notes = excluded.notes,
          project_id = excluded.project_id,
          urgency = excluded.urgency,
          status = excluded.status,
          planned_date = excluded.planned_date,
          due_kind = excluded.due_kind,
          original_due_date = excluded.original_due_date,
          original_due_at = excluded.original_due_at,
          due_timezone = excluded.due_timezone,
          reminder_at = excluded.reminder_at,
          reminder_timezone = excluded.reminder_timezone,
          reminder_revision = excluded.reminder_revision,
          snoozed_until = excluded.snoozed_until,
          source_namespace = excluded.source_namespace,
          source_id = excluded.source_id,
          source_revision = excluded.source_revision,
          source_hash = excluded.source_hash,
          source_text = excluded.source_text,
          source_provenance = excluded.source_provenance,
          source_state = excluded.source_state,
          updated_at = excluded.updated_at,
          completed_at = excluded.completed_at,
          deleted_at = excluded.deleted_at
      `).run(
        id,
        input.title,
        input.rawInput ?? input.title,
        input.notes ?? '',
        input.projectId ?? null,
        input.urgency ?? 'normal',
        input.status ?? 'open',
        input.plannedDate ?? null,
        input.dueKind ?? 'none',
        input.originalDueDate ?? null,
        input.originalDueAt ?? null,
        input.dueTimezone ?? null,
        input.reminderAt ?? null,
        input.reminderTimezone ?? null,
        input.reminderRevision ?? 0,
        input.snoozedUntil ?? null,
        input.sourceNamespace ?? null,
        input.sourceId ?? null,
        input.sourceRevision ?? null,
        input.sourceHash ?? null,
        input.sourceText ?? null,
        input.sourceProvenance ?? null,
        input.sourceState ?? null,
        createdAt,
        updatedAt,
        input.completedAt ?? null,
        input.deletedAt ?? null,
      );

      const saved = this.getTaskById(id);
      if (!saved) {
        throw new Error(`Failed to read back upserted task "${id}".`);
      }
      return saved;
    });
  }

  getTaskById(id: string): TaskRecord | null {
    const row = this.requireDb()
      .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE id = ? LIMIT 1`)
      .get(id) as RawTaskRow | undefined;
    return row ? mapTaskRow(row) : null;
  }

  listTasks(options: { includeDeleted?: boolean } = {}): TaskRecord[] {
    const whereClause = options.includeDeleted ? '' : 'WHERE deleted_at IS NULL';
    const rows = this.requireDb()
      .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks ${whereClause} ORDER BY created_at ASC, id ASC`)
      .all() as unknown as RawTaskRow[];
    return rows.map(mapTaskRow);
  }

  countTasks(options: { includeDeleted?: boolean } = {}): number {
    const whereClause = options.includeDeleted ? '' : 'WHERE deleted_at IS NULL';
    const row = this.requireDb()
      .prepare(`SELECT COUNT(*) AS count FROM tasks ${whereClause}`)
      .get() as { count?: number | bigint } | undefined;
    return Number(row?.count ?? 0);
  }

  getSetting<T = unknown>(key: string): T | null {
    const row = this.requireDb()
      .prepare('SELECT value_json FROM app_settings WHERE key = ? LIMIT 1')
      .get(key) as { value_json?: string } | undefined;
    if (!row || typeof row.value_json !== 'string') {
      return null;
    }
    return JSON.parse(row.value_json) as T;
  }

  async setSetting(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      throw new Error(`Setting "${key}" cannot be undefined.`);
    }
    return this.enqueue(() => {
      const db = this.requireDb();
      const serialized = JSON.stringify(value);
      const nowIso = new Date().toISOString();
      db.prepare(`
        INSERT INTO app_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `).run(key, serialized, nowIso);
    });
  }

  async recordDelivery(record: ReminderDeliveryRecord): Promise<boolean> {
    return this.enqueue(() => {
      const result = this.requireDb()
        .prepare(`
          INSERT INTO reminder_deliveries (
            delivery_key,
            task_id,
            reminder_revision,
            scheduled_for,
            delivered_at,
            delivery_kind
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(delivery_key) DO NOTHING
        `)
        .run(
          record.deliveryKey,
          record.taskId,
          record.reminderRevision,
          record.scheduledFor,
          record.deliveredAt,
          record.deliveryKind,
        );
      return Number(result.changes) > 0;
    });
  }

  hasDeliveryKey(key: string): boolean {
    const row = this.requireDb()
      .prepare('SELECT 1 AS present FROM reminder_deliveries WHERE delivery_key = ? LIMIT 1')
      .get(key);
    return Boolean(row);
  }

  async backupOnline(destPath: string, options?: BackupOptions): Promise<number> {
    return this.enqueue(async () => {
      const db = this.requireDb();
      const resolvedDest = path.resolve(destPath);
      if (this.dbPath !== ':memory:' && !this.dbPath.startsWith('file:')) {
        if (resolvedDest.toLowerCase() === path.resolve(this.dbPath).toLowerCase()) {
          throw new Error('Online backup destination must not overwrite the active database file.');
        }
      }

      mkdirSync(path.dirname(resolvedDest), { recursive: true });
      cleanupWalSidecars(resolvedDest);
      return options ? await backup(db, resolvedDest, options) : await backup(db, resolvedDest);
    });
  }

  async verifyBackupEquivalence(backupPath: string): Promise<BackupRestoreProbeResult> {
    return this.enqueue(() => {
      const timestamp = new Date().toISOString();
      const sourceDb = this.requireDb();
      const resolvedBackup = path.resolve(backupPath);
      const sourceTaskCountAll = Number(
        (
          sourceDb.prepare('SELECT COUNT(*) AS count FROM tasks').get() as
            | { count?: number | bigint }
            | undefined
        )?.count ?? 0,
      );
      const sourceSettingsCountAll = Number(
        (
          sourceDb.prepare('SELECT COUNT(*) AS count FROM app_settings').get() as
            | { count?: number | bigint }
            | undefined
        )?.count ?? 0,
      );
      let backupDb: DatabaseSync | null = null;

      try {
        backupDb = new DatabaseSync(resolvedBackup, { readOnly: true });

        const integrityRows = backupDb.prepare('PRAGMA integrity_check;').all() as Array<{
          integrity_check?: string;
        }>;
        const integrityOk =
          integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';

        const sourceSchema = readSchemaVersion(sourceDb);
        const backupSchema = readSchemaVersion(backupDb);
        const schemaVersionMatch = sourceSchema === backupSchema;

        const sourceTasks = normalizeRows(
          sourceDb.prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks ORDER BY id ASC`).all(),
        );
        const backupTasks = normalizeRows(
          backupDb.prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks ORDER BY id ASC`).all(),
        );

        const sourceSettings = normalizeRows(
          sourceDb
            .prepare('SELECT key, value_json, updated_at FROM app_settings ORDER BY key ASC')
            .all(),
        );
        const backupSettings = normalizeRows(
          backupDb
            .prepare('SELECT key, value_json, updated_at FROM app_settings ORDER BY key ASC')
            .all(),
        );

        const sourceProjects = normalizeRows(
          sourceDb.prepare('SELECT * FROM projects ORDER BY id ASC').all(),
        );
        const backupProjects = normalizeRows(
          backupDb.prepare('SELECT * FROM projects ORDER BY id ASC').all(),
        );

        const sourceOverrides = normalizeRows(
          sourceDb.prepare('SELECT * FROM task_local_overrides ORDER BY task_id ASC').all(),
        );
        const backupOverrides = normalizeRows(
          backupDb.prepare('SELECT * FROM task_local_overrides ORDER BY task_id ASC').all(),
        );

        const sourceDeliveries = normalizeRows(
          sourceDb.prepare('SELECT * FROM reminder_deliveries ORDER BY delivery_key ASC').all(),
        );
        const backupDeliveries = normalizeRows(
          backupDb.prepare('SELECT * FROM reminder_deliveries ORDER BY delivery_key ASC').all(),
        );

        const recordsEquivalent =
          isDeepStrictEqual(sourceTasks, backupTasks) &&
          isDeepStrictEqual(sourceSettings, backupSettings) &&
          isDeepStrictEqual(sourceProjects, backupProjects) &&
          isDeepStrictEqual(sourceOverrides, backupOverrides) &&
          isDeepStrictEqual(sourceDeliveries, backupDeliveries);

        const taskCountSource = sourceTasks.length;
        const taskCountBackup = backupTasks.length;
        const settingsCountSource = sourceSettings.length;
        const settingsCountBackup = backupSettings.length;

        const ok =
          integrityOk &&
          schemaVersionMatch &&
          taskCountSource === taskCountBackup &&
          settingsCountSource === settingsCountBackup &&
          recordsEquivalent;

        return {
          ok,
          backupPath: resolvedBackup,
          integrityOk,
          schemaVersionMatch,
          taskCountSource,
          taskCountBackup,
          settingsCountSource,
          settingsCountBackup,
          recordsEquivalent,
          error: ok ? null : 'Backup verification detected integrity or record mismatch.',
          timestamp,
        };
      } catch (error) {
        return {
          ok: false,
          backupPath: resolvedBackup,
          integrityOk: false,
          schemaVersionMatch: false,
          taskCountSource: sourceTaskCountAll,
          taskCountBackup: 0,
          settingsCountSource: sourceSettingsCountAll,
          settingsCountBackup: 0,
          recordsEquivalent: false,
          error: error instanceof Error ? error.message : String(error),
          timestamp,
        };
      } finally {
        try {
          if (backupDb?.isOpen) {
            backupDb.close();
          }
        } catch {
          // Ignore close errors on read-only verification handle.
        }
      }
    });
  }
}
