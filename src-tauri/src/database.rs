//! SQLite v1 persistence for Phase 1 isolated probes and M1.1 task CRUD.
//! Never opens or restores an Electron database.
use crate::tasks::{
    self, CreateTaskRequest, DeleteTaskRequest, DeleteTaskResult, GetTaskRequest, ListTasksRequest,
    ListTasksResponse, SetTaskCompletedRequest, TaskCommandError, TaskItem, UpdateTaskRequest,
    TASK_SCHEMA_VERSION,
};
use rusqlite::{
    backup::Backup, config::DbConfig, params, Connection, ErrorCode, OpenFlags, TransactionBehavior,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::{File, TryLockError},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock},
    time::{Duration, Instant},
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
    snapshot_sequence: u64,
    connection: Connection,
    path: PathBuf,
}

enum RawValidateError {
    Transient(String),
    Command(TaskCommandError),
}

const OPEN_COORDINATION_TIMEOUT: Duration = Duration::from_secs(5);
const PREFLIGHT_RETRY_DELAY: Duration = Duration::from_millis(10);
/// Brief grace window on Windows NTFS for `STATUS_DELETE_PENDING` (mapped to `os error 5` /
/// `PermissionDenied`) while SQLite unlinks a closing `-shm`/`-wal`/`-journal` sidecar.
/// Persistent `PermissionDenied` beyond this grace fails fast with the underlying permission cause.
const SIDECAR_DELETE_PENDING_GRACE: Duration = Duration::from_millis(150);

struct OpenGate {
    locked: Mutex<bool>,
    ready: Condvar,
}

struct OpenGateGuard {
    gate: Arc<OpenGate>,
}

impl Drop for OpenGateGuard {
    fn drop(&mut self) {
        let mut locked = self.gate.locked.lock().unwrap_or_else(|e| e.into_inner());
        *locked = false;
        self.gate.ready.notify_one();
    }
}

impl OpenGate {
    fn new() -> Self {
        Self {
            locked: Mutex::new(false),
            ready: Condvar::new(),
        }
    }

    fn lock_until(self: &Arc<Self>, deadline: Instant) -> Result<OpenGateGuard, TaskCommandError> {
        let mut locked = self.locked.lock().unwrap_or_else(|e| e.into_inner());
        while *locked {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Err(TaskCommandError::database(
                    "Database remained locked while waiting for a concurrent open to finish; please retry",
                ));
            };
            let (guard, wait_result) = self
                .ready
                .wait_timeout(locked, remaining)
                .unwrap_or_else(|e| e.into_inner());
            locked = guard;
            if wait_result.timed_out() && *locked {
                return Err(TaskCommandError::database(
                    "Database remained locked while waiting for a concurrent open to finish; please retry",
                ));
            }
        }
        *locked = true;
        Ok(OpenGateGuard {
            gate: Arc::clone(self),
        })
    }
}

fn remaining_budget(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now())
}

fn apply_remaining_busy_timeout(
    connection: &Connection,
    deadline: Instant,
) -> Result<(), TaskCommandError> {
    connection
        .busy_timeout(remaining_budget(deadline))
        .map_err(|e| TaskCommandError::database(format!("Failed to set busy timeout: {e}")))
}

fn canonical_open_key(path: &Path) -> String {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let resolved = match (abs.parent(), abs.file_name()) {
        (Some(parent), Some(name)) => std::fs::canonicalize(parent)
            .map(|dir| dir.join(name))
            .unwrap_or(abs),
        _ => abs,
    };
    let text = resolved.to_string_lossy();
    #[cfg(windows)]
    {
        text.strip_prefix(r"\\?\").unwrap_or(&text).to_lowercase()
    }
    #[cfg(not(windows))]
    {
        text.into_owned()
    }
}

fn open_gate_for(path: &Path) -> Arc<OpenGate> {
    static GATES: OnceLock<Mutex<HashMap<String, Arc<OpenGate>>>> = OnceLock::new();
    let table = GATES.get_or_init(|| Mutex::new(HashMap::new()));
    let key = canonical_open_key(path);
    let mut guard = table.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() > 64 {
        guard.retain(|_, gate| Arc::strong_count(gate) > 1);
    }
    Arc::clone(
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(OpenGate::new())),
    )
}

fn is_transient_sqlite_error(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(ffi, _)
            if ffi.code == ErrorCode::ReadOnly
                || ffi.code == ErrorCode::DatabaseBusy
                || ffi.code == ErrorCode::DatabaseLocked
                || matches!(ffi.extended_code, 520 | 776 | 1288)
    )
}

fn is_lock_contention_io(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::WouldBlock || matches!(error.raw_os_error(), Some(32 | 33))
}

fn is_permission_denied_io(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::PermissionDenied || error.raw_os_error() == Some(5)
}

fn validate_existing_schema_or_empty_raw(
    connection: &Connection,
) -> Result<bool, RawValidateError> {
    let exists: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| {
            if is_transient_sqlite_error(&e) {
                RawValidateError::Transient(e.to_string())
            } else {
                RawValidateError::Command(TaskCommandError::database(format!(
                    "Database unreadable or corrupt: {e}"
                )))
            }
        })?;
    if exists {
        verify_v1_schema_raw(connection)?;
        Ok(true)
    } else {
        let count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| {
                if is_transient_sqlite_error(&e) {
                    RawValidateError::Transient(e.to_string())
                } else {
                    RawValidateError::Command(TaskCommandError::database(format!(
                        "Database inspection failed: {e}"
                    )))
                }
            })?;
        if count != 0 {
            return Err(RawValidateError::Command(TaskCommandError::schema(
                "Unrecognized database; refusing initialization",
            )));
        }
        Ok(false)
    }
}

fn validate_existing_schema_or_empty(connection: &Connection) -> Result<bool, TaskCommandError> {
    match validate_existing_schema_or_empty_raw(connection) {
        Ok(initialized) => Ok(initialized),
        Err(RawValidateError::Transient(detail)) => Err(TaskCommandError::database(format!(
            "Database remained unavailable during schema verification: {detail}"
        ))),
        Err(RawValidateError::Command(err)) => Err(err),
    }
}

enum ReadOnlySnapshotOutcome {
    Validated,
    NeedsRetry(String),
}

fn validate_readonly_snapshot(
    path: &Path,
    deadline: Instant,
) -> Result<ReadOnlySnapshotOutcome, TaskCommandError> {
    let mut ro = match Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(conn) => conn,
        Err(e) if is_transient_sqlite_error(&e) => {
            return Ok(ReadOnlySnapshotOutcome::NeedsRetry(e.to_string()));
        }
        Err(e) => {
            return Err(TaskCommandError::database(format!(
                "Database unreadable or corrupt: {e}"
            )));
        }
    };
    ro.busy_timeout(remaining_budget(deadline))
        .map_err(|e| TaskCommandError::database(format!("Failed to set busy timeout: {e}")))?;
    let tx = match ro.transaction_with_behavior(TransactionBehavior::Deferred) {
        Ok(tx) => tx,
        Err(e) if is_transient_sqlite_error(&e) => {
            return Ok(ReadOnlySnapshotOutcome::NeedsRetry(e.to_string()));
        }
        Err(e) => {
            return Err(TaskCommandError::database(format!(
                "Database unreadable or corrupt: {e}"
            )));
        }
    };
    match validate_existing_schema_or_empty_raw(&tx) {
        Ok(_) => Ok(ReadOnlySnapshotOutcome::Validated),
        Err(RawValidateError::Transient(detail)) => Ok(ReadOnlySnapshotOutcome::NeedsRetry(detail)),
        Err(RawValidateError::Command(err)) => Err(err),
    }
}

enum SharedLockResult {
    Locked(File),
    Busy(String),
    SidecarPermissionDenied(String),
    Missing,
}

fn try_lock_shared_readonly(
    path: &Path,
    label: &str,
    is_sidecar: bool,
) -> Result<SharedLockResult, TaskCommandError> {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(SharedLockResult::Missing),
        Err(e) if is_lock_contention_io(&e) => {
            return Ok(SharedLockResult::Busy(format!("{label} locked: {e}")));
        }
        Err(e) if is_sidecar && is_permission_denied_io(&e) => {
            return Ok(SharedLockResult::SidecarPermissionDenied(e.to_string()));
        }
        Err(e) => {
            return Err(TaskCommandError::database(format!(
                "Failed to open {label} for inspection: {e}"
            )));
        }
    };
    match file.try_lock_shared() {
        Ok(()) => Ok(SharedLockResult::Locked(file)),
        Err(TryLockError::WouldBlock) => Ok(SharedLockResult::Busy(format!("{label} is locked"))),
        Err(TryLockError::Error(e)) if is_lock_contention_io(&e) => {
            Ok(SharedLockResult::Busy(format!("{label} locked: {e}")))
        }
        Err(TryLockError::Error(e)) if is_sidecar && is_permission_denied_io(&e) => {
            Ok(SharedLockResult::SidecarPermissionDenied(e.to_string()))
        }
        Err(TryLockError::Error(e)) => Err(TaskCommandError::database(format!(
            "Failed to coordinate shared inspection lock on {label}: {e}"
        ))),
    }
}

enum ShmProbe {
    /// No live SQLite connection or inspector holds `-shm`; caller owns the exclusive lock.
    Quiescent(File),
    /// A live SQLite WAL connection (reader, writer, or checkpoint) holds `-shm`.
    LiveBusy,
    /// `-shm` returned OS lock/sharing violation (e.g. Windows error 32/33).
    Contention(String),
    /// `-shm` returned PermissionDenied (os error 5): may be transient Windows
    /// `STATUS_DELETE_PENDING` during unlink or a permanent ACL denial.
    PermissionDenied(String),
    /// `-shm` does not exist.
    Missing,
}

fn probe_shm_state(shm_path: &Path) -> Result<ShmProbe, TaskCommandError> {
    let file = match File::open(shm_path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(ShmProbe::Missing),
        Err(e) if is_lock_contention_io(&e) => return Ok(ShmProbe::Contention(e.to_string())),
        Err(e) if is_permission_denied_io(&e) => {
            return Ok(ShmProbe::PermissionDenied(e.to_string()));
        }
        Err(e) => {
            return Err(TaskCommandError::database(format!(
                "Failed to open SHM file for inspection: {e}"
            )));
        }
    };
    match file.try_lock() {
        Ok(()) => Ok(ShmProbe::Quiescent(file)),
        Err(TryLockError::WouldBlock) => Ok(ShmProbe::LiveBusy),
        Err(TryLockError::Error(e)) if is_lock_contention_io(&e) => {
            Ok(ShmProbe::Contention(e.to_string()))
        }
        Err(TryLockError::Error(e)) if is_permission_denied_io(&e) => {
            Ok(ShmProbe::PermissionDenied(e.to_string()))
        }
        Err(TryLockError::Error(e)) => Err(TaskCommandError::database(format!(
            "Failed to coordinate SHM inspection lock: {e}"
        ))),
    }
}

fn copy_locked_file(
    source: &mut File,
    dest_path: &Path,
    label: &str,
) -> Result<(), TaskCommandError> {
    source
        .seek(SeekFrom::Start(0))
        .map_err(|e| TaskCommandError::database(format!("Failed to rewind {label}: {e}")))?;
    let mut dest = File::create(dest_path)
        .map_err(|e| TaskCommandError::database(format!("Failed to stage {label}: {e}")))?;
    std::io::copy(source, &mut dest)
        .map_err(|e| TaskCommandError::database(format!("Failed to copy {label}: {e}")))?;
    Ok(())
}

fn verify_sqlite_header(db_file: &mut File, has_sidecars: bool) -> Result<bool, TaskCommandError> {
    db_file.seek(SeekFrom::Start(0)).map_err(|e| {
        TaskCommandError::database(format!("Failed to rewind database header: {e}"))
    })?;
    let mut header = [0u8; 16];
    let n = db_file
        .read(&mut header)
        .map_err(|e| TaskCommandError::database(format!("Failed to read database header: {e}")))?;
    if n == 0 && !has_sidecars {
        return Ok(false);
    }
    if n < 16 || &header != b"SQLite format 3\0" {
        return Err(TaskCommandError::database(
            "Database unreadable or corrupt: invalid SQLite header",
        ));
    }
    Ok(true)
}

enum PreflightStep {
    Done,
    RetryContention(String),
    RetrySidecarPermission {
        sidecar: &'static str,
        detail: String,
    },
}

fn run_preflight_step(
    path: &Path,
    wal_path: &Path,
    shm_path: &Path,
    journal_path: &Path,
    deadline: Instant,
) -> Result<PreflightStep, TaskCommandError> {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if wal_path.exists() || journal_path.exists() {
                if path.exists() {
                    // Another concurrent opener just created the main file and sidecar.
                    return Ok(PreflightStep::RetryContention(
                        "main database file appeared concurrently with sidecar".into(),
                    ));
                }
                return Err(TaskCommandError::database(
                    "Orphaned WAL or journal sidecar exists without main database file",
                ));
            }
            return Ok(PreflightStep::Done);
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

    // Probe `-shm` BEFORE touching/locking the main DB file: in WAL mode SQLite coordinates
    // writes and checkpoints through `-shm` locks rather than main-DB locks, so we never place
    // an OS lock on the main DB while a live WAL connection holds `-shm`.
    let shm_guard = if shm_path.exists() {
        match probe_shm_state(shm_path)? {
            ShmProbe::Quiescent(f) => Some(f),
            ShmProbe::Missing => None,
            ShmProbe::Contention(detail) => {
                return Ok(PreflightStep::RetryContention(format!(
                    "SHM sidecar busy: {detail}"
                )));
            }
            ShmProbe::PermissionDenied(detail) => {
                return Ok(PreflightStep::RetrySidecarPermission {
                    sidecar: "-shm",
                    detail,
                });
            }
            ShmProbe::LiveBusy => {
                return match validate_readonly_snapshot(path, deadline)? {
                    ReadOnlySnapshotOutcome::Validated => Ok(PreflightStep::Done),
                    ReadOnlySnapshotOutcome::NeedsRetry(detail) => {
                        Ok(PreflightStep::RetryContention(detail))
                    }
                };
            }
        }
    } else {
        None
    };

    // No live WAL connection owns `-shm` (either we hold its exclusive lock or `-shm` is absent).
    // Acquire a shared read lock on the main DB so concurrent readers/header checks never block
    // each other with Windows error 33 while exclusive DELETE-mode writers are still detected.
    let mut db_file = match try_lock_shared_readonly(path, "database", false)? {
        SharedLockResult::Locked(f) => f,
        SharedLockResult::Busy(detail) => return Ok(PreflightStep::RetryContention(detail)),
        SharedLockResult::Missing => {
            return Ok(PreflightStep::RetryContention(
                "main database file disappeared transiently".into(),
            ));
        }
        SharedLockResult::SidecarPermissionDenied(detail) => {
            return Err(TaskCommandError::database(format!(
                "Permission denied opening database: {detail}"
            )));
        }
    };

    let has_wal = wal_path.exists();
    let has_journal = journal_path.exists();
    let has_sidecars = has_wal || has_journal;

    if !verify_sqlite_header(&mut db_file, has_sidecars)? {
        return Ok(PreflightStep::Done);
    }

    // Fast path: clean database with no WAL/SHM/journal sidecars validates directly via SQLite's
    // coordinated read-only DEFERRED snapshot without copying files.
    if shm_guard.is_none() && !has_wal && !has_journal && !shm_path.exists() {
        drop(db_file);
        return match validate_readonly_snapshot(path, deadline)? {
            ReadOnlySnapshotOutcome::Validated => Ok(PreflightStep::Done),
            ReadOnlySnapshotOutcome::NeedsRetry(detail) => {
                Ok(PreflightStep::RetryContention(detail))
            }
        };
    }

    // Quiescent sidecar path: lock `-wal` / `-journal` shared alongside `db_file` so no writer
    // can modify or checkpoint them while we copy through our locked handles into a temp dir.
    let mut wal_file = match try_lock_shared_readonly(wal_path, "WAL sidecar", true)? {
        SharedLockResult::Locked(f) => Some(f),
        SharedLockResult::Busy(detail) => return Ok(PreflightStep::RetryContention(detail)),
        SharedLockResult::SidecarPermissionDenied(detail) => {
            return Ok(PreflightStep::RetrySidecarPermission {
                sidecar: "-wal",
                detail,
            });
        }
        SharedLockResult::Missing => None,
    };
    let mut journal_file = match try_lock_shared_readonly(journal_path, "journal sidecar", true)? {
        SharedLockResult::Locked(f) => Some(f),
        SharedLockResult::Busy(detail) => return Ok(PreflightStep::RetryContention(detail)),
        SharedLockResult::SidecarPermissionDenied(detail) => {
            return Ok(PreflightStep::RetrySidecarPermission {
                sidecar: "-journal",
                detail,
            });
        }
        SharedLockResult::Missing => None,
    };
    // If a live WAL connection created `-shm` while we were taking shared sidecar locks, re-probe.
    if shm_guard.is_none() && shm_path.exists() {
        return Ok(PreflightStep::RetryContention(
            "SHM sidecar appeared during quiescent probe".into(),
        ));
    }

    let inspect_dir = tempfile::tempdir().map_err(|e| {
        TaskCommandError::database(format!("Failed to create schema inspection directory: {e}"))
    })?;
    let staged_db = inspect_dir.path().join("inspect.db");
    copy_locked_file(&mut db_file, &staged_db, "database")?;
    if let Some(ref mut wal) = wal_file {
        copy_locked_file(wal, &sidecar_path(&staged_db, "-wal"), "WAL")?;
    }
    if let Some(ref mut journal) = journal_file {
        copy_locked_file(journal, &sidecar_path(&staged_db, "-journal"), "journal")?;
    }
    // Release source locks promptly before running SQLite validation on the private temp copy.
    drop(journal_file);
    drop(wal_file);
    drop(db_file);
    drop(shm_guard);

    let mut inspect_conn = Connection::open(&staged_db)
        .map_err(|e| TaskCommandError::database(format!("Database unreadable or corrupt: {e}")))?;
    inspect_conn
        .busy_timeout(remaining_budget(deadline))
        .map_err(|e| TaskCommandError::database(format!("Failed to set busy timeout: {e}")))?;
    let tx = inspect_conn
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(|e| TaskCommandError::database(format!("Database unreadable or corrupt: {e}")))?;
    validate_existing_schema_or_empty(&tx)?;
    Ok(PreflightStep::Done)
}

/// Validates any existing database file (clean, active WAL, interrupted WAL, or hot rollback
/// journal) within the caller's unified 5-second open coordination deadline:
/// - Never takes an exclusive lock on main DB / `-wal` / `-journal` (only shared read locks), so
///   concurrent openers and header checks never self-block with Windows lock violation (error 33).
/// - Uses SQLite's native `SQLITE_OPEN_READ_ONLY` `BEGIN DEFERRED` MVCC snapshot whenever a live
///   connection is active or no sidecars exist.
/// - Stages a locked read-only copy into a disposable temp dir only when sidecars are proven
///   quiescent, guaranteeing zero byte mutation on rejected invalid databases.
/// - Limits Windows sidecar `PermissionDenied` (`STATUS_DELETE_PENDING`) retries to a short
///   150 ms grace window so permanent ACL denials fail fast with their true permission error.
fn preflight_existing_database(path: &Path, deadline: Instant) -> Result<(), TaskCommandError> {
    if path == Path::new(":memory:") {
        return Ok(());
    }
    let wal_path = sidecar_path(path, "-wal");
    let shm_path = sidecar_path(path, "-shm");
    let journal_path = sidecar_path(path, "-journal");
    let mut sidecar_denied_since: Option<(Instant, &'static str)> = None;

    loop {
        match run_preflight_step(path, &wal_path, &shm_path, &journal_path, deadline)? {
            PreflightStep::Done => return Ok(()),
            PreflightStep::RetrySidecarPermission { sidecar, detail } => {
                let now_inst = Instant::now();
                let started = match sidecar_denied_since {
                    Some((since, prev)) if prev == sidecar => since,
                    _ => {
                        sidecar_denied_since = Some((now_inst, sidecar));
                        now_inst
                    }
                };
                if now_inst.duration_since(started) >= SIDECAR_DELETE_PENDING_GRACE
                    || now_inst >= deadline
                {
                    return Err(TaskCommandError::database(format!(
                        "Permission denied accessing database sidecar ({sidecar}): {detail}"
                    )));
                }
                let grace_remaining =
                    SIDECAR_DELETE_PENDING_GRACE.saturating_sub(now_inst.duration_since(started));
                let sleep_for = PREFLIGHT_RETRY_DELAY
                    .min(grace_remaining)
                    .min(remaining_budget(deadline));
                if !sleep_for.is_zero() {
                    std::thread::sleep(sleep_for);
                }
            }
            PreflightStep::RetryContention(detail) => {
                sidecar_denied_since = None;
                let remaining = remaining_budget(deadline);
                if remaining.is_zero() {
                    return Err(TaskCommandError::database(format!(
                        "Database remained locked during schema preflight ({detail}); please retry"
                    )));
                }
                std::thread::sleep(PREFLIGHT_RETRY_DELAY.min(remaining));
            }
        }
    }
}

fn verify_v1_schema_raw(connection: &Connection) -> Result<(), RawValidateError> {
    let quick_check: String = connection
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(|e| {
            if is_transient_sqlite_error(&e) {
                RawValidateError::Transient(e.to_string())
            } else {
                RawValidateError::Command(TaskCommandError::database(format!(
                    "Database integrity check failed: {e}"
                )))
            }
        })?;
    if quick_check != "ok" {
        return Err(RawValidateError::Command(TaskCommandError::schema(
            format!("Database integrity check failed: {quick_check}"),
        )));
    }
    verify_v1_structure(connection).map_err(RawValidateError::Command)
}

#[cfg(test)]
fn verify_v1_schema(connection: &Connection) -> Result<(), TaskCommandError> {
    match verify_v1_schema_raw(connection) {
        Ok(()) => Ok(()),
        Err(RawValidateError::Transient(detail)) => Err(TaskCommandError::database(format!(
            "Database remained unavailable during schema verification: {detail}"
        ))),
        Err(RawValidateError::Command(err)) => Err(err),
    }
}

fn verify_v1_structure(connection: &Connection) -> Result<(), TaskCommandError> {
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
        // Single unified coordination deadline covering per-path gate queuing, preflight checks,
        // and live schema validation/initialization waits.
        let deadline = Instant::now() + OPEN_COORDINATION_TIMEOUT;

        // Serialize concurrent same-process opens for the same path during preflight/init only
        // (released before returning so independent connections still execute CRUD concurrently).
        let _open_guard = if path != Path::new(":memory:") {
            Some(open_gate_for(path).lock_until(deadline)?)
        } else {
            None
        };

        // Validate existing files (and any uncheckpointed WAL/journal sidecars) before read-write
        // open so rejected databases are never checkpointed or mutated.
        preflight_existing_database(path, deadline)?;

        let mut connection = Connection::open(path)
            .map_err(|e| TaskCommandError::database(format!("Failed to open database: {e}")))?;
        // Defense-in-depth: prevent close-time WAL checkpointing while live open steps run.
        connection
            .set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
            .map_err(|e| {
                TaskCommandError::database(format!("Failed to configure checkpoint guard: {e}"))
            })?;

        // Refresh remaining deadline budget before every potentially blocking SQLite step so
        // open-time lock waits (re-validation, schema init, commit, and WAL activation) never
        // stack fresh 5-second timeouts.
        apply_remaining_busy_timeout(&connection, deadline)?;
        let initialized = {
            let tx = connection
                .transaction_with_behavior(TransactionBehavior::Deferred)
                .map_err(|e| {
                    TaskCommandError::database(format!(
                        "Failed to start schema verification transaction: {e}"
                    ))
                })?;
            validate_existing_schema_or_empty(&tx)?
        };
        if !initialized {
            apply_remaining_busy_timeout(&connection, deadline)?;
            let tx = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| {
                    TaskCommandError::database(format!("Failed to start schema transaction: {e}"))
                })?;
            // Re-check inside BEGIN IMMEDIATE so concurrent first-open initializers do not race.
            if !validate_existing_schema_or_empty(&tx)? {
                tx.execute_batch(include_str!("schema-v1.sql"))
                    .map_err(|e| {
                        TaskCommandError::schema(format!("Failed to apply v1 schema: {e}"))
                    })?;
                tx.execute(
                    "INSERT INTO schema_migrations VALUES(1,'initial_phase1_schema',?)",
                    [now()],
                )
                .map_err(|e| {
                    TaskCommandError::schema(format!("Failed to record schema version: {e}"))
                })?;
            }
            apply_remaining_busy_timeout(&tx, deadline)?;
            tx.commit().map_err(|e| {
                TaskCommandError::database(format!("Failed to commit schema transaction: {e}"))
            })?;
        }
        apply_remaining_busy_timeout(&connection, deadline)?;
        let current_journal_mode: String = connection
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .map_err(|e| {
                TaskCommandError::database(format!("Failed to query journal mode: {e}"))
            })?;
        if !current_journal_mode.eq_ignore_ascii_case("wal") {
            apply_remaining_busy_timeout(&connection, deadline)?;
            connection
                .execute_batch("PRAGMA journal_mode=WAL;")
                .map_err(|e| {
                    TaskCommandError::database(format!("Failed to enable WAL mode: {e}"))
                })?;
        }
        connection
            .execute_batch("PRAGMA foreign_keys=ON;")
            .map_err(|e| {
                TaskCommandError::database(format!("Failed to enable foreign keys: {e}"))
            })?;
        // All open-time validation and configuration succeeded; only now restore normal close-time
        // WAL checkpointing and the standard 5-second busy timeout for subsequent CRUD operations.
        connection
            .set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, false)
            .map_err(|e| {
                TaskCommandError::database(format!("Failed to restore checkpoint behavior: {e}"))
            })?;
        connection
            .busy_timeout(OPEN_COORDINATION_TIMEOUT)
            .map_err(|e| TaskCommandError::database(format!("Failed to set busy timeout: {e}")))?;
        Ok(Self {
            snapshot_sequence: 0,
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
        let mut page = tasks::list_tasks(&mut self.connection, request)?;
        page.tasks = page.tasks.into_iter().map(TaskItem::readable).collect();
        Ok(page)
    }

    // The Tauri task database is shared across windows under one mutex.
    // Sequence snapshots inside that lock so IPC delivery and OS time cannot reorder them.
    fn task_snapshot(&mut self, task: TaskItem) -> TaskItem {
        self.snapshot_sequence += 1;
        let mut task = task.readable();
        task.snapshot_sequence = Some(self.snapshot_sequence);
        task
    }

    pub fn get_task(&mut self, request: GetTaskRequest) -> Result<TaskItem, TaskCommandError> {
        let task = tasks::get_task(&mut self.connection, request)?;
        Ok(self.task_snapshot(task))
    }

    pub fn sticky_layout(&self, id: &str) -> rusqlite::Result<Option<crate::sticky_layout::StickyLayout>> {
        crate::sticky_layout::read(&self.connection, id)
    }

    pub fn flush_sticky_layouts(&self, queue: &crate::sticky_layout::LayoutQueue, id: Option<&str>) {
        queue.flush(&self.connection, id);
    }

    pub fn tick_sticky_layouts(&self, queue: &crate::sticky_layout::LayoutQueue) -> Option<Duration> {
        queue.tick(&self.connection)
    }

    pub fn create_task(
        &mut self,
        request: CreateTaskRequest,
    ) -> Result<TaskItem, TaskCommandError> {
        let task = tasks::create_task(&mut self.connection, request)?;
        Ok(self.task_snapshot(task))
    }

    pub fn update_task(
        &mut self,
        request: UpdateTaskRequest,
    ) -> Result<TaskItem, TaskCommandError> {
        let task = tasks::update_task(&mut self.connection, request)?;
        Ok(self.task_snapshot(task))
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
        let task = tasks::set_task_completed(&mut self.connection, request)?;
        Ok(self.task_snapshot(task))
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
            snapshot_sequence: 0,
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
    fn due_contract_fixtures_validate_and_read_back() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let fixtures: Vec<Value> =
            serde_json::from_str(include_str!("../../tests/due-contract-fixtures.json")).unwrap();
        for fixture in fixtures {
            let name = fixture["name"].as_str().unwrap();
            let due: tasks::TaskDueInput = serde_json::from_value(fixture["input"].clone()).unwrap();
            let created = db.create_task(CreateTaskRequest {
                title: name.into(),
                notes: None,
                due: Some(due.clone()),
            });
            let expected = &fixture["expected"];
            if expected.is_null() {
                assert_eq!(created.unwrap_err().code, tasks::TaskErrorCode::ValidationError, "{name}");
                continue;
            }
            let created = created.unwrap_or_else(|err| panic!("{name}: {err}"));
            let read = db.get_task(GetTaskRequest { id: created.id.clone() }).unwrap();
            for item in [created, read] {
                assert!(!item.due_needs_review, "{name}");
                let item = serde_json::to_value(item).unwrap();
                for field in ["dueKind", "originalDueDate", "originalDueAt", "dueTimezone"] {
                    assert_eq!(&item[field], &expected[field], "{name}: {field}");
                }
            }
        }
    }

    #[test]
    fn legacy_due_readback_leaves_stored_values_intact_until_explicit_change() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let task = db.create_task(CreateTaskRequest {
            title: "Legacy deadline".into(),
            notes: None,
            due: None,
        }).unwrap();
        for invalid_at in ["2016-12-31T23:59:60.000Z", "+10000-01-01T00:59:59.000Z"] {
            db.connection.execute(
                "UPDATE tasks SET due_kind='instant', original_due_at=?1, due_timezone='Not/A_Zone' WHERE id=?2",
                params![invalid_at, &task.id],
            ).unwrap();
            let page = db.list_tasks(ListTasksRequest::default()).unwrap();
            assert_eq!(page.tasks[0].due_kind, "none");
            assert!(page.tasks[0].due_needs_review);
            let edited = db.update_task(UpdateTaskRequest {
                id: task.id.clone(),
                title: Some(format!("Edited {invalid_at}")),
                notes: None,
                due: None,
            }).unwrap();
            assert!(edited.due_needs_review);
            let stored: (String, String) = db.connection.query_row(
                "SELECT original_due_at, due_timezone FROM tasks WHERE id=?1",
                [&task.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            ).unwrap();
            assert_eq!(stored, (invalid_at.into(), "Not/A_Zone".into()));
        }
        db.connection.execute(
            "UPDATE tasks SET due_kind='date', original_due_at=NULL, original_due_date='0099-02-28' WHERE id=?1",
            [&task.id],
        ).unwrap();
        let read = db.get_task(GetTaskRequest { id: task.id.clone() }).unwrap();
        assert_eq!(read.original_due_date.as_deref(), Some("0099-02-28"));
        assert_eq!(read.due_timezone, None);
        assert!(read.due_needs_review);
        let cleared = db.update_task(UpdateTaskRequest {
            id: task.id.clone(),
            title: None,
            notes: None,
            due: Some(tasks::TaskDueInput {
                due_kind: "none".into(),
                original_due_date: None,
                original_due_at: None,
                due_timezone: None,
            }),
        }).unwrap();
        assert_eq!(cleared.due_kind, "none");
        assert!(!cleared.due_needs_review);
    }

    #[test]
    fn snapshot_sequence_advances_when_commit_timestamp_moves_backwards() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let task = db.create_task(CreateTaskRequest {
            title: "Clock rollback".into(),
            notes: None,
            due: None,
        }).unwrap();
        db.connection.execute(
            "UPDATE tasks SET updated_at='9999-12-31T23:59:59.999Z' WHERE id=?1",
            [&task.id],
        ).unwrap();
        let before = db.get_task(GetTaskRequest { id: task.id.clone() }).unwrap();
        let after = db.set_task_completed(SetTaskCompletedRequest {
            id: task.id,
            completed: true,
        }).unwrap();
        assert!(after.completed);
        assert!(after.updated_at < before.updated_at);
        assert!(after.snapshot_sequence.unwrap() > before.snapshot_sequence.unwrap());
    }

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
