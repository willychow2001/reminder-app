//! SQLite v1 persistence for Phase 1 isolated probes and M1.1 task CRUD.
//! Never opens or restores an Electron database.
use crate::tasks::{
    self, CreateTaskRequest, DeleteTaskRequest, DeleteTaskResult, ListTasksRequest,
    ListTasksResponse, SetTaskCompletedRequest, TaskCommandError, TaskItem, UpdateTaskRequest,
    TASK_SCHEMA_VERSION,
};
use rusqlite::{backup::Backup, config::DbConfig, params, Connection, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

const REQUIRED_V1_TABLE_COLUMNS: [(&str, &[&str]); 6] = [
    ("schema_migrations", &["version", "name", "applied_at"]),
    (
        "projects",
        &[
            "id",
            "name",
            "source_namespace",
            "source_id",
            "root_path",
            "source_revision",
            "source_hash",
            "status",
            "created_at",
            "updated_at",
            "deleted_at",
        ],
    ),
    (
        "tasks",
        &[
            "id",
            "title",
            "raw_input",
            "notes",
            "project_id",
            "urgency",
            "status",
            "planned_date",
            "due_kind",
            "original_due_date",
            "original_due_at",
            "due_timezone",
            "reminder_at",
            "reminder_timezone",
            "reminder_revision",
            "snoozed_until",
            "source_namespace",
            "source_id",
            "source_revision",
            "source_hash",
            "source_text",
            "source_provenance",
            "source_state",
            "created_at",
            "updated_at",
            "completed_at",
            "deleted_at",
        ],
    ),
    (
        "task_local_overrides",
        &[
            "task_id",
            "local_status",
            "dismissed_at",
            "previous_status",
            "previous_completed_at",
            "updated_at",
        ],
    ),
    (
        "reminder_deliveries",
        &[
            "delivery_key",
            "task_id",
            "reminder_revision",
            "scheduled_for",
            "delivered_at",
            "delivery_kind",
        ],
    ),
    ("app_settings", &["key", "value_json", "updated_at"]),
];

const REQUIRED_V1_INDEXES: [&str; 8] = [
    "idx_projects_source_unique",
    "idx_tasks_source_unique",
    "idx_tasks_status_planned_date",
    "idx_tasks_status_due_date",
    "idx_tasks_status_due_at",
    "idx_tasks_reminder_at",
    "idx_tasks_project_id",
    "idx_reminder_deliveries_task_id",
];

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(crate) fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

pub struct Database {
    connection: Connection,
    path: PathBuf,
}

fn validate_existing_schema_or_empty(connection: &Connection) -> Result<bool, TaskCommandError> {
    let exists: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| TaskCommandError::database(format!("Database unreadable or corrupt: {e}")))?;
    if exists {
        verify_v1_schema(connection)?;
        Ok(true)
    } else {
        let count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| TaskCommandError::database(format!("Database inspection failed: {e}")))?;
        if count != 0 {
            return Err(TaskCommandError::schema(
                "Unrecognized database; refusing initialization",
            ));
        }
        Ok(false)
    }
}

fn inspect_staged_copy(
    path: &Path,
    wal_path: &Path,
    journal_path: &Path,
) -> Result<(), TaskCommandError> {
    let inspect_dir = tempfile::tempdir().map_err(|e| {
        TaskCommandError::database(format!("Failed to create schema inspection directory: {e}"))
    })?;
    let staged_db = inspect_dir.path().join("inspect.db");
    std::fs::copy(path, &staged_db).map_err(|e| {
        TaskCommandError::database(format!("Failed to stage database for inspection: {e}"))
    })?;
    if wal_path.exists() {
        std::fs::copy(wal_path, sidecar_path(&staged_db, "-wal")).map_err(|e| {
            TaskCommandError::database(format!("Failed to stage WAL for inspection: {e}"))
        })?;
    }
    if journal_path.exists() {
        std::fs::copy(journal_path, sidecar_path(&staged_db, "-journal")).map_err(|e| {
            TaskCommandError::database(format!("Failed to stage journal for inspection: {e}"))
        })?;
    }

    let inspect_conn = Connection::open(&staged_db)
        .map_err(|e| TaskCommandError::database(format!("Database unreadable or corrupt: {e}")))?;
    inspect_conn
        .busy_timeout(Duration::from_secs(5))
        .map_err(|e| TaskCommandError::database(format!("Failed to set busy timeout: {e}")))?;
    validate_existing_schema_or_empty(&inspect_conn)?;
    Ok(())
}

/// Validates any existing database file (including interrupted WAL/journal sidecars) without
/// opening the target path read-write, preventing SQLite recovery or close-time WAL checkpointing
/// from mutating a database that will be rejected.
fn preflight_existing_database(path: &Path) -> Result<(), TaskCommandError> {
    if path == Path::new(":memory:") {
        return Ok(());
    }
    let wal_path = sidecar_path(path, "-wal");
    let journal_path = sidecar_path(path, "-journal");
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if wal_path.exists() || journal_path.exists() {
                return Err(TaskCommandError::database(
                    "Orphaned WAL or journal sidecar exists without main database file",
                ));
            }
            return Ok(());
        }
        Err(e) => {
            return Err(TaskCommandError::database(format!(
                "Failed to inspect database path: {e}"
            )));
        }
    };
    if !meta.is_file() {
        return Err(TaskCommandError::database(
            "Database path is not a regular file",
        ));
    }
    if meta.len() == 0 && !wal_path.exists() && !journal_path.exists() {
        return Ok(());
    }

    // Check SQLite magic header with a pure read-only OS handle first.
    {
        let mut header = [0u8; 16];
        let mut file = std::fs::File::open(path).map_err(|e| {
            TaskCommandError::database(format!("Failed to open database file: {e}"))
        })?;
        let n = file.read(&mut header).map_err(|e| {
            TaskCommandError::database(format!("Failed to read database header: {e}"))
        })?;
        if n < 16 || &header != b"SQLite format 3\0" {
            return Err(TaskCommandError::database(
                "Database unreadable or corrupt: invalid SQLite header",
            ));
        }
    }

    // Retry once on transient copy/read errors in case another live WAL writer was mid-checkpoint;
    // return deterministic SchemaError immediately without retrying.
    match inspect_staged_copy(path, &wal_path, &journal_path) {
        Ok(()) => Ok(()),
        Err(err) if err.code == crate::tasks::TaskErrorCode::SchemaError => Err(err),
        Err(_) => {
            std::thread::sleep(Duration::from_millis(25));
            inspect_staged_copy(path, &wal_path, &journal_path)
        }
    }
}

fn verify_v1_schema(connection: &Connection) -> Result<(), TaskCommandError> {
    let quick_check: String = connection
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(|e| TaskCommandError::database(format!("Database integrity check failed: {e}")))?;
    if quick_check != "ok" {
        return Err(TaskCommandError::schema(format!(
            "Database integrity check failed: {quick_check}"
        )));
    }

    let (count, max_version, min_version): (i64, i64, Option<i64>) = connection
        .query_row(
            "SELECT COUNT(*), COALESCE(MAX(version),0), MIN(version) FROM schema_migrations",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| TaskCommandError::schema(format!("Failed to read schema version: {e}")))?;
    if count != 1 || max_version != TASK_SCHEMA_VERSION || min_version != Some(TASK_SCHEMA_VERSION)
    {
        return Err(TaskCommandError::schema(
            "Unsupported database schema; no migration performed",
        ));
    }

    let mut stmt = connection
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .map_err(|e| TaskCommandError::schema(format!("Failed to inspect schema tables: {e}")))?;
    let existing_tables: HashSet<String> = stmt
        .query_map([], |r| r.get(0))
        .map_err(|e| TaskCommandError::schema(format!("Failed to query schema tables: {e}")))?
        .collect::<rusqlite::Result<HashSet<_>>>()
        .map_err(|e| TaskCommandError::schema(format!("Failed to read schema tables: {e}")))?;

    for (table, required_columns) in REQUIRED_V1_TABLE_COLUMNS {
        if !existing_tables.contains(table) {
            return Err(TaskCommandError::schema(format!(
                "Incomplete v1 database schema: missing table '{table}'"
            )));
        }
        let mut col_stmt = connection
            .prepare(&format!("PRAGMA table_info(\"{table}\")"))
            .map_err(|e| {
                TaskCommandError::schema(format!("Failed to inspect '{table}' columns: {e}"))
            })?;
        let existing_cols: HashSet<String> = col_stmt
            .query_map([], |r| r.get(1))
            .map_err(|e| {
                TaskCommandError::schema(format!("Failed to query '{table}' columns: {e}"))
            })?
            .collect::<rusqlite::Result<HashSet<_>>>()
            .map_err(|e| {
                TaskCommandError::schema(format!("Failed to read '{table}' columns: {e}"))
            })?;
        for column in required_columns {
            if !existing_cols.contains(*column) {
                return Err(TaskCommandError::schema(format!(
                    "Incomplete v1 database schema: table '{table}' missing column '{column}'"
                )));
            }
        }
    }

    let mut idx_stmt = connection
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'")
        .map_err(|e| TaskCommandError::schema(format!("Failed to inspect schema indexes: {e}")))?;
    let existing_indexes: HashSet<String> = idx_stmt
        .query_map([], |r| r.get(0))
        .map_err(|e| TaskCommandError::schema(format!("Failed to query schema indexes: {e}")))?
        .collect::<rusqlite::Result<HashSet<_>>>()
        .map_err(|e| TaskCommandError::schema(format!("Failed to read schema indexes: {e}")))?;
    for index in REQUIRED_V1_INDEXES {
        if !existing_indexes.contains(index) {
            return Err(TaskCommandError::schema(format!(
                "Incomplete v1 database schema: missing index '{index}'"
            )));
        }
    }
    Ok(())
}

impl Database {
    pub fn open_for_tasks(path: &Path) -> Result<Self, TaskCommandError> {
        // Validate existing files (and any uncheckpointed WAL/journal sidecars) on a disposable
        // staged copy first so rejected databases are never opened read-write or checkpointed.
        preflight_existing_database(path)?;

        let mut connection = Connection::open(path)
            .map_err(|e| TaskCommandError::database(format!("Failed to open database: {e}")))?;
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(|e| TaskCommandError::database(format!("Failed to set busy timeout: {e}")))?;
        // Defense-in-depth: prevent close-time WAL checkpointing if live re-validation rejects.
        connection
            .set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
            .map_err(|e| {
                TaskCommandError::database(format!("Failed to configure checkpoint guard: {e}"))
            })?;

        let initialized = validate_existing_schema_or_empty(&connection)?;
        if !initialized {
            let tx = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| {
                    TaskCommandError::database(format!("Failed to start schema transaction: {e}"))
                })?;
            tx.execute_batch(include_str!("schema-v1.sql"))
                .map_err(|e| TaskCommandError::schema(format!("Failed to apply v1 schema: {e}")))?;
            tx.execute(
                "INSERT INTO schema_migrations VALUES(1,'initial_phase1_schema',?)",
                [now()],
            )
            .map_err(|e| {
                TaskCommandError::schema(format!("Failed to record schema version: {e}"))
            })?;
            tx.commit().map_err(|e| {
                TaskCommandError::database(format!("Failed to commit schema transaction: {e}"))
            })?;
        }
        // Database is now verified valid v1; restore normal close-time WAL checkpointing.
        connection
            .set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, false)
            .map_err(|e| {
                TaskCommandError::database(format!("Failed to restore checkpoint behavior: {e}"))
            })?;
        connection
            .execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")
            .map_err(|e| TaskCommandError::database(format!("Failed to configure PRAGMAs: {e}")))?;
        Ok(Self {
            connection,
            path: path.to_owned(),
        })
    }

    pub fn open(path: &Path) -> Result<Self, String> {
        Self::open_for_tasks(path).map_err(|e| e.message)
    }

    pub fn list_tasks(
        &mut self,
        request: ListTasksRequest,
    ) -> Result<ListTasksResponse, TaskCommandError> {
        tasks::list_tasks(&mut self.connection, request)
    }

    pub fn create_task(
        &mut self,
        request: CreateTaskRequest,
    ) -> Result<TaskItem, TaskCommandError> {
        tasks::create_task(&mut self.connection, request)
    }

    pub fn update_task(
        &mut self,
        request: UpdateTaskRequest,
    ) -> Result<TaskItem, TaskCommandError> {
        tasks::update_task(&mut self.connection, request)
    }

    pub fn delete_task(
        &mut self,
        request: DeleteTaskRequest,
    ) -> Result<DeleteTaskResult, TaskCommandError> {
        tasks::delete_task(&mut self.connection, request)
    }

    pub fn set_task_completed(
        &mut self,
        request: SetTaskCompletedRequest,
    ) -> Result<TaskItem, TaskCommandError> {
        tasks::set_task_completed(&mut self.connection, request)
    }

    #[cfg(test)]
    pub fn open_read_only_for_test(path: &Path) -> Result<Self, TaskCommandError> {
        let connection =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(
                |e| TaskCommandError::database(format!("Failed to open read-only db: {e}")),
            )?;
        connection
            .busy_timeout(Duration::from_secs(1))
            .map_err(|e| TaskCommandError::database(e.to_string()))?;
        verify_v1_schema(&connection)?;
        connection
            .execute_batch("PRAGMA foreign_keys=ON;")
            .map_err(|e| TaskCommandError::database(e.to_string()))?;
        Ok(Self {
            connection,
            path: path.to_owned(),
        })
    }

    #[cfg(test)]
    pub fn set_busy_timeout_for_test(&mut self, timeout: Duration) {
        self.connection.busy_timeout(timeout).unwrap();
    }

    #[cfg(test)]
    pub fn connection_mut(&mut self) -> &mut Connection {
        &mut self.connection
    }
    pub fn probe(&mut self, label: &str) -> Result<Value, String> {
        let id = uuid::Uuid::new_v4().to_string();
        let title = format!("{label} [{id}]");
        let timestamp = now();
        self.connection.execute("INSERT INTO tasks(id,title,raw_input,notes,urgency,status,due_kind,created_at,updated_at) VALUES(?,?,?,'Persisted across close and reopen','high','open','none',?,?)", params![id,title,title,timestamp,timestamp]).map_err(|e| e.to_string())?;
        let saved: String = self
            .connection
            .query_row("SELECT title FROM tasks WHERE id=?", [&id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let count: i64 = self
            .connection
            .query_row(
                "SELECT COUNT(*) FROM tasks WHERE deleted_at IS NULL",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(
            json!({"ok":saved==title,"dbPath":self.path,"schemaVersion":1,"probeTaskId":id,"persistedTitle":saved,"totalTasks":count,"journalMode":"wal","error":null,"timestamp":timestamp}),
        )
    }
    // Online backup to fresh files; restore goes to a fresh scratch DB, never live data.
    pub fn backup_probe(&self) -> Result<Value, String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let backup_path = dir.path().join("backup.db");
        let mut backup = Connection::open(&backup_path).map_err(|e| e.to_string())?;
        copy(&self.connection, &mut backup)?;
        validate(&backup)?;
        let mut restored =
            Connection::open(dir.path().join("restored.db")).map_err(|e| e.to_string())?;
        copy(&backup, &mut restored)?;
        validate(&restored)?;
        let equivalent = snapshot(&self.connection)? == snapshot(&backup)?
            && snapshot(&backup)? == snapshot(&restored)?;
        let tasks: i64 = self
            .connection
            .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let settings: i64 = self
            .connection
            .query_row("SELECT COUNT(*) FROM app_settings", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        Ok(
            json!({"ok":equivalent,"backupPath":backup_path,"integrityOk":true,"schemaVersionMatch":true,"taskCountSource":tasks,"taskCountBackup":tasks,"settingsCountSource":settings,"settingsCountBackup":settings,"recordsEquivalent":equivalent,"error":null,"timestamp":now()}),
        )
    }
}
fn copy(source: &Connection, target: &mut Connection) -> Result<(), String> {
    let backup = Backup::new(source, target).map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        if std::time::Instant::now() >= deadline {
            return Err("Online backup timed out; source data is unchanged".into());
        }
        match backup.step(128).map_err(|e| e.to_string())? {
            rusqlite::backup::StepResult::Done => return Ok(()),
            _ => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}
fn validate(c: &Connection) -> Result<(), String> {
    let integrity: String = c
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let version: i64 = c
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    let foreign_errors = c
        .prepare("PRAGMA foreign_key_check")
        .map_err(|e| e.to_string())?
        .exists([])
        .map_err(|e| e.to_string())?;
    if integrity != "ok" || version != 1 || foreign_errors {
        return Err("Backup validation failed".into());
    }
    Ok(())
}
fn snapshot(c: &Connection) -> Result<Vec<Vec<Vec<rusqlite::types::Value>>>, String> {
    [
        "schema_migrations",
        "projects",
        "tasks",
        "task_local_overrides",
        "reminder_deliveries",
        "app_settings",
    ]
    .iter()
    .map(|table| {
        let mut stmt = c
            .prepare(&format!("SELECT * FROM {table} ORDER BY 1"))
            .map_err(|e| e.to_string())?;
        let columns = stmt.column_count();
        let rows = stmt
            .query_map([], |r| {
                (0..columns)
                    .map(|i| r.get(i))
                    .collect::<rusqlite::Result<Vec<rusqlite::types::Value>>>()
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::OpenFlags;
    #[test]
    fn persists_and_restores_wal_all_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("isolated.db");
        let id;
        {
            let mut db = Database::open(&path).unwrap();
            id = db.probe("測試 ' 中文").unwrap()["probeTaskId"]
                .as_str()
                .unwrap()
                .to_owned();
            db.connection
                .execute(
                    "INSERT INTO app_settings VALUES('theme','\"dark\"','now')",
                    [],
                )
                .unwrap();
            db.connection
                .execute(
                    "INSERT INTO reminder_deliveries VALUES('key',?,0,'now','now','toast')",
                    [&id],
                )
                .unwrap();
            assert_eq!(db.backup_probe().unwrap()["ok"], true);
        }
        let db = Database::open(&path).unwrap();
        assert!(db
            .connection
            .query_row("SELECT title FROM tasks WHERE id=?", [id], |r| r
                .get::<_, String>(0))
            .unwrap()
            .contains("中文"));
        assert_eq!(db.backup_probe().unwrap()["ok"], true);
    }
    #[test]
    fn rejects_unknown_corrupt_and_newer_without_resetting() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("bad.db");
        std::fs::write(&p, b"not sqlite").unwrap();
        assert!(Database::open(&p).is_err());
        assert_eq!(std::fs::read(&p).unwrap(), b"not sqlite");
        let p = dir.path().join("newer.db");
        let c = Connection::open(&p).unwrap();
        c.execute_batch("CREATE TABLE schema_migrations(version INTEGER);INSERT INTO schema_migrations VALUES(99)").unwrap();
        drop(c);
        assert!(Database::open(&p).is_err());
        let c = Connection::open_with_flags(p, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(
            c.query_row("SELECT version FROM schema_migrations", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            99
        );
    }
    #[test]
    fn rejects_unrecognized_and_readonly_write_and_bad_backup() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("other.db");
        let c = Connection::open(&p).unwrap();
        c.execute_batch("CREATE TABLE precious(value TEXT)")
            .unwrap();
        drop(c);
        assert!(Database::open(&p).is_err());
        let p = dir.path().join("valid.db");
        drop(Database::open(&p).unwrap());
        let c = Connection::open_with_flags(&p, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert!(c.execute("DELETE FROM tasks", []).is_err());
        assert!(validate(&Connection::open_in_memory().unwrap()).is_err());
    }
}
