import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  version: number;
  name: string;
  upSql: string;
}

export interface BeforeUpgradeInfo {
  currentVersion: number;
  targetVersion: number;
  pendingVersions: number[];
}

export type BeforeUpgradeHook = (info: BeforeUpgradeInfo) => void | Promise<void>;

export interface MigrationResult {
  previousVersion: number;
  currentVersion: number;
  appliedVersions: number[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_phase1_schema',
    upSql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_namespace TEXT,
        source_id TEXT,
        root_path TEXT,
        source_revision TEXT,
        source_hash TEXT,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'stale', 'removed', 'ambiguous')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        raw_input TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        urgency TEXT NOT NULL DEFAULT 'normal'
          CHECK (urgency IN ('emergency', 'high', 'normal', 'low')),
        status TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'done', 'dropped')),
        planned_date TEXT,
        due_kind TEXT NOT NULL DEFAULT 'none'
          CHECK (due_kind IN ('none', 'date', 'instant')),
        original_due_date TEXT,
        original_due_at TEXT,
        due_timezone TEXT,
        reminder_at TEXT,
        reminder_timezone TEXT,
        reminder_revision INTEGER NOT NULL DEFAULT 0
          CHECK (reminder_revision >= 0),
        snoozed_until TEXT,
        source_namespace TEXT,
        source_id TEXT,
        source_revision TEXT,
        source_hash TEXT,
        source_text TEXT,
        source_provenance TEXT,
        source_state TEXT
          CHECK (source_state IS NULL OR source_state IN ('active', 'stale', 'removed', 'ambiguous')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        deleted_at TEXT,
        CHECK (
          (due_kind = 'none' AND original_due_date IS NULL AND original_due_at IS NULL)
          OR (due_kind = 'date' AND original_due_date IS NOT NULL AND original_due_at IS NULL)
          OR (due_kind = 'instant' AND original_due_at IS NOT NULL AND original_due_date IS NULL)
        )
      );

      CREATE TABLE IF NOT EXISTS task_local_overrides (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        local_status TEXT
          CHECK (local_status IS NULL OR local_status IN ('open', 'done', 'dropped')),
        dismissed_at TEXT,
        previous_status TEXT
          CHECK (previous_status IS NULL OR previous_status IN ('open', 'done', 'dropped')),
        previous_completed_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reminder_deliveries (
        delivery_key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        reminder_revision INTEGER NOT NULL CHECK (reminder_revision >= 0),
        scheduled_for TEXT NOT NULL,
        delivered_at TEXT NOT NULL,
        delivery_kind TEXT NOT NULL
          CHECK (delivery_kind IN ('toast', 'catchup_summary', 'suppressed_done', 'deferred_quiet_hours'))
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_source_unique
        ON projects(source_namespace, source_id)
        WHERE source_id IS NOT NULL AND deleted_at IS NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_source_unique
        ON tasks(source_namespace, source_id)
        WHERE source_id IS NOT NULL AND deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_tasks_status_planned_date
        ON tasks(status, planned_date)
        WHERE deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_tasks_status_due_date
        ON tasks(status, original_due_date)
        WHERE deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_tasks_status_due_at
        ON tasks(status, original_due_at)
        WHERE deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_tasks_reminder_at
        ON tasks(status, reminder_at, snoozed_until)
        WHERE deleted_at IS NULL AND reminder_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_tasks_project_id
        ON tasks(project_id)
        WHERE deleted_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_reminder_deliveries_task_id
        ON reminder_deliveries(task_id);
    `,
  },
];

function validateAndSortMigrations(migrations: readonly Migration[]): Migration[] {
  const seen = new Set<number>();
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (const migration of sorted) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`Invalid migration version: ${migration.version}`);
    }
    if (seen.has(migration.version)) {
      throw new Error(`Duplicate migration version: ${migration.version}`);
    }
    seen.add(migration.version);
  }
  return sorted;
}

export function getSchemaVersion(db: DatabaseSync): number {
  const tableExists = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations' LIMIT 1")
    .get();
  if (!tableExists) {
    return 0;
  }
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as
    | { version?: number | bigint }
    | undefined;
  return Number(row?.version ?? 0);
}

export async function applyMigrations(
  db: DatabaseSync,
  onBeforeUpgrade?: BeforeUpgradeHook,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<MigrationResult> {
  const ordered = validateAndSortMigrations(migrations);
  const currentVersion = getSchemaVersion(db);
  const pending = ordered.filter((migration) => migration.version > currentVersion);

  if (pending.length === 0) {
    return {
      previousVersion: currentVersion,
      currentVersion,
      appliedVersions: [],
    };
  }

  const targetVersion = pending[pending.length - 1]!.version;
  if (currentVersion > 0 && pending.length > 0 && onBeforeUpgrade) {
    await onBeforeUpgrade({
      currentVersion,
      targetVersion,
      pendingVersions: pending.map((migration) => migration.version),
    });
  }

  const appliedVersions: number[] = [];
  for (const migration of pending) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(migration.upSql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      db.exec('COMMIT;');
      appliedVersions.push(migration.version);
    } catch (error) {
      try {
        if (db.isTransaction) {
          db.exec('ROLLBACK;');
        }
      } catch {
        // Ignore rollback failure if SQLite already aborted the transaction.
      }
      throw error;
    }
  }

  return {
    previousVersion: currentVersion,
    currentVersion: getSchemaVersion(db),
    appliedVersions,
  };
}
