# M1.1 Task Data Contract and Rust CRUD

Status: Implemented on working branch (pending independent verification). Scope is M1.1 backend and shared TypeScript contract only; sticky-note UI (`M1.2` / `M2.x`) and background reminder scheduling (`M3.x`) are out of scope.

## Schema version and compatibility

- Uses the existing frozen SQLite v1 schema (`src-tauri/src/schema-v1.sql`, `schema_migrations.version = 1`), kept equivalent to `src/main/db/migrations.ts` and verified by automated drift tests.
- Database initialization runs inside an explicit `BEGIN IMMEDIATE` transaction (`TransactionBehavior::Immediate`) with `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, and a 5-second `busy_timeout`.
- Opening an existing database enforces a single unified 5-second coordination deadline from entry through successful return (never resetting the timeout budget until every open-time step succeeds):
  1. **Per-path gate wait (`OpenGate::lock_until(deadline)`)**: Condvar-bounded in-process open gate (released before returning so independent connections still execute CRUD concurrently).
  2. **Preflight (`preflight_existing_database(path, deadline)`)**:
     - **SHM-first probe (`probe_shm_state`)**: if `-shm` exists, preflight probes `-shm` *before* touching or locking the main DB file so Windows mandatory locks never collide with a live SQLite WAL checkpoint's `WriteFile`:
       - `LiveBusy` (`try_lock()` returns `WouldBlock` -> a live SQLite WAL connection holds `-shm`): validates directly inside a `SQLITE_OPEN_READ_ONLY` `BEGIN DEFERRED` MVCC snapshot using `remaining_budget(deadline)` (zero file copies, immune to `PRAGMA wal_checkpoint(TRUNCATE)` and active `WAL_WRITE_LOCK` writers).
       - `PermissionDenied` (`os error 5` on `-shm`, `-wal`, or `-journal`): allows only a short 150 ms grace window (also capped by `deadline`) for Windows NTFS `STATUS_DELETE_PENDING` while a closing SQLite connection unlinks a sidecar; persistent access denial fails fast with the preserved permission error rather than waiting 5 seconds or masking it as lock contention.
       - `Quiescent` (`try_lock()` succeeds -> no live WAL connection exists): holds `-shm` exclusive while locking main DB / `-wal` / `-journal` with **shared** read locks (`try_lock_shared()`), checks the 16-byte SQLite header on that locked handle, copies bytes through those locked handles into a disposable temp dir, releases locks, and validates the private copy using `remaining_budget(deadline)`.
     - **No-SHM path**: acquires a shared read lock (`try_lock_shared()`) on the main DB (never exclusive, so concurrent openers and header checks never self-block with Windows error 33), validates the 16-byte SQLite header, uses `SQLITE_OPEN_READ_ONLY` `BEGIN DEFERRED` with `remaining_budget(deadline)` when no `-wal`/`-journal` sidecars exist, or copies through shared-locked handles into a disposable temp dir when quiescent sidecars exist.
  3. **Live validation, initialization & WAL activation**: refreshes `busy_timeout(remaining_budget(deadline))` immediately before every potentially blocking SQLite step on the live handle (`BEGIN DEFERRED` re-validation, `BEGIN IMMEDIATE` first-open schema creation and `COMMIT`, `PRAGMA journal_mode` query, and `PRAGMA journal_mode = WAL;` activation), keeping `SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE` enabled throughout.
  4. **Post-open restoration**: only *after* validation, initialization, `PRAGMA journal_mode = WAL`, and `PRAGMA foreign_keys = ON` all succeed are `SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE = false` and the standard 5-second CRUD `busy_timeout` restored.
  - Validation executes `PRAGMA quick_check`, checks `schema_migrations` (`COUNT(*) = 1`, `MIN(version) = MAX(version) = 1`), all six frozen v1 tables with every v1 column, and all eight v1 indexes.
  - Tradeoff: the 5-second deadline strictly bounds lock/gate/busy-timeout waiting across all open-time steps (not arbitrary large-file disk I/O or CPU scan time); quiescent sidecar inspection still uses a disposable copy so rejected interrupted-WAL / hot-journal files remain byte-for-byte unmodified, and deterministic `SCHEMA_ERROR` / invalid-header rejections fail immediately without retry.
- M1.1 task storage uses a dedicated isolated file (`<app_local_data_dir>/tasks/reminder-tasks.db` beneath the Tauri preview identity `com.vismed.reminder.tauri.preview`). It is separate from both the Electron database and the Phase 1 diagnostic probe database (`phase1-isolated/reminder-probe.db`).
- All writes (`create_task`, `update_task`, `delete_task`, `set_task_completed`) execute inside `BEGIN IMMEDIATE` transactions on Tauri's blocking thread pool behind a serialized `Mutex`; `list_tasks` reads a consistent snapshot (`count` + page rows) inside a `DEFERRED` read transaction.
- Editing, completing, uncompleting, or soft-deleting a task updates only its owned columns and preserves all pre-existing v1 fields (`raw_input` when previously distinct from `title`, `project_id`, `urgency`, `planned_date`, `due_kind`, `original_due_*`, `reminder_*`, `source_*`).

## Shared contract (`src/shared/tasks.ts` <-> `src-tauri/src/tasks.rs`)

### `TaskItem`
- `id`: canonical lowercase RFC 4122 UUID v4 string (`xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx`; non-v4 / nil / wrong-variant / uppercase IDs are rejected with `INVALID_ID` in both TypeScript and Rust)
- `title`: non-empty string (`1..=200` Unicode scalar characters, `\r\n`/`\r` normalized to `\n`, leading/trailing edges trimmed by the explicit shared 26-code-point set `Unicode White_Space ∪ {U+FEFF}`, no NUL or lone surrogates)
- `notes`: string (`0..=4000` Unicode scalar characters, `\r\n`/`\r` normalized to `\n`, internal indentation and blank lines preserved, no NUL or lone surrogates)
- `status`: `'open' | 'done' | 'dropped'`
- `completed`: boolean (`status === 'done'`)
- `completedAt`: ISO-8601 UTC millisecond string when completed, otherwise `null`
- `createdAt` / `updatedAt`: ISO-8601 UTC millisecond strings

### Restricted Tauri IPC commands (`allow-task-crud`, local `main` window only)
1. `list_tasks({ filter?: 'all' | 'open' | 'completed', limit?: 1..=500, offset?: 0..=100000 })` -> `{ tasks, total, limit, offset, hasMore, schemaVersion }` (excludes `deleted_at IS NOT NULL`; ordered `created_at DESC, rowid DESC, id ASC`)
2. `create_task({ title, notes? })` -> `TaskItem`
3. `update_task({ id, title?, notes? })` -> `TaskItem` (requires at least one of `title` or `notes`; no-op edit preserves `updatedAt`)
4. `delete_task({ id })` -> `{ id, deleted, alreadyDeleted, deletedAt }` (soft-delete; non-existent ID returns `NOT_FOUND`; repeated delete of an already soft-deleted ID returns `deleted: false, alreadyDeleted: true` without altering `deletedAt`)
5. `set_task_completed({ id, completed })` -> `TaskItem` (reversible `open <-> done`; repeated identical state is idempotent and preserves timestamps)

### Structured error codes (`TaskCommandError`)
`VALIDATION_ERROR`, `INVALID_ID`, `NOT_FOUND`, `DATABASE_ERROR`, `SCHEMA_ERROR`, `PERMISSION_DENIED`, `RUNTIME_UNAVAILABLE`.
- Application-level validation, domain, schema, and database failures return structured `TaskCommandError` JSON (`{ code, message, field? }`).
- Direct IPC calls with unknown fields or wrong JSON types are rejected by Tauri's serde extractor (`#[serde(deny_unknown_fields)]`) before handler execution; `tauriBridge.ts` validates requests upfront and normalizes both Rust `TaskCommandError` payloads and Tauri transport/ACL rejections into `TaskContractError`.

## Security boundary
- All five task commands are registered in `src-tauri/build.rs`, grouped under `allow-task-crud` in `src-tauri/permissions/shell.toml`, and granted solely to the local `main` window in `src-tauri/capabilities/main.json`.
- Every command enforces `window.label() == "main"` and `#[serde(deny_unknown_fields)]`.
- No arbitrary SQL, filesystem, shell, HTTP, or path parameters are accepted or exposed to the frontend.

## Known limits (by design for M1.1)
- No task management UI (`M1.2`), sticky-note window (`M2.x`), reminder scheduling (`M3.x`), or Electron user-data migration (`M4.2`) is wired yet.
- Soft-deleted rows remain in SQLite (`deleted_at IS NOT NULL`) to support future undo/audit flows; permanent purge is not part of M1.1.
- Full-package NSIS installer build and real-user GUI launch were not executed for this backend-only milestone.
