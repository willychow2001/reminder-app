//! M1.1 task data contract, input validation, and transactional SQLite CRUD.
//! Strictly compatible with the frozen v1 schema (`schema-v1.sql`).

use crate::database::now;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const TASK_SCHEMA_VERSION: i64 = 1;
pub const TASK_TITLE_MAX_CHARS: usize = 200;
pub const TASK_NOTES_MAX_CHARS: usize = 4000;
const TASK_TITLE_MAX_RAW_BYTES: usize = 4096;
const TASK_NOTES_MAX_RAW_BYTES: usize = 32_768;
pub const TASK_LIST_DEFAULT_LIMIT: i64 = 200;
pub const TASK_LIST_MAX_LIMIT: i64 = 500;
pub const TASK_LIST_MAX_OFFSET: i64 = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TaskErrorCode {
    ValidationError,
    InvalidId,
    NotFound,
    DatabaseError,
    SchemaError,
    PermissionDenied,
    RuntimeUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCommandError {
    pub code: TaskErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
}

impl TaskCommandError {
    pub fn validation(message: impl Into<String>, field: Option<&str>) -> Self {
        Self {
            code: TaskErrorCode::ValidationError,
            message: message.into(),
            field: field.map(ToOwned::to_owned),
        }
    }

    pub fn invalid_id() -> Self {
        Self {
            code: TaskErrorCode::InvalidId,
            message: "Task id must be a canonical lowercase UUID string.".into(),
            field: Some("id".into()),
        }
    }

    pub fn not_found(id: &str) -> Self {
        Self {
            code: TaskErrorCode::NotFound,
            message: format!("Task not found: {id}"),
            field: Some("id".into()),
        }
    }

    pub fn database(message: impl Into<String>) -> Self {
        Self {
            code: TaskErrorCode::DatabaseError,
            message: message.into(),
            field: None,
        }
    }

    pub fn schema(message: impl Into<String>) -> Self {
        Self {
            code: TaskErrorCode::SchemaError,
            message: message.into(),
            field: None,
        }
    }

    pub fn permission_denied(message: impl Into<String>) -> Self {
        Self {
            code: TaskErrorCode::PermissionDenied,
            message: message.into(),
            field: None,
        }
    }
}

impl std::fmt::Display for TaskCommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskItem {
    pub id: String,
    pub title: String,
    pub notes: String,
    pub status: String,
    pub completed: bool,
    pub completed_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskListFilter {
    #[default]
    All,
    Open,
    Completed,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListTasksRequest {
    pub filter: Option<TaskListFilter>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTasksResponse {
    pub tasks: Vec<TaskItem>,
    pub total: usize,
    pub limit: usize,
    pub offset: usize,
    pub has_more: bool,
    pub schema_version: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTaskRequest {
    pub title: String,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateTaskRequest {
    pub id: String,
    pub title: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteTaskRequest {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteTaskResult {
    pub id: String,
    pub deleted: bool,
    pub already_deleted: bool,
    pub deleted_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetTaskCompletedRequest {
    pub id: String,
    pub completed: bool,
}

pub fn normalize_line_endings(input: &str) -> String {
    input.replace("\r\n", "\n").replace('\r', "\n")
}

pub fn validate_task_id(id: &str) -> Result<String, TaskCommandError> {
    if id.len() != 36 {
        return Err(TaskCommandError::invalid_id());
    }
    let parsed = Uuid::parse_str(id).map_err(|_| TaskCommandError::invalid_id())?;
    if parsed.hyphenated().to_string() != id {
        return Err(TaskCommandError::invalid_id());
    }
    Ok(id.to_owned())
}

pub fn validate_task_title(raw: &str) -> Result<String, TaskCommandError> {
    if raw.len() > TASK_TITLE_MAX_RAW_BYTES {
        return Err(TaskCommandError::validation(
            format!("Task title exceeds {TASK_TITLE_MAX_CHARS} characters."),
            Some("title"),
        ));
    }
    if raw.contains('\0') {
        return Err(TaskCommandError::validation(
            "Task title contains disallowed control characters.",
            Some("title"),
        ));
    }
    let normalized = normalize_line_endings(raw);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Err(TaskCommandError::validation(
            "Task title cannot be empty.",
            Some("title"),
        ));
    }
    if trimmed.chars().count() > TASK_TITLE_MAX_CHARS {
        return Err(TaskCommandError::validation(
            format!("Task title exceeds {TASK_TITLE_MAX_CHARS} characters."),
            Some("title"),
        ));
    }
    Ok(trimmed.to_owned())
}

pub fn validate_task_notes(raw: &str) -> Result<String, TaskCommandError> {
    if raw.len() > TASK_NOTES_MAX_RAW_BYTES {
        return Err(TaskCommandError::validation(
            format!("Task notes exceed {TASK_NOTES_MAX_CHARS} characters."),
            Some("notes"),
        ));
    }
    if raw.contains('\0') {
        return Err(TaskCommandError::validation(
            "Task notes contain disallowed control characters.",
            Some("notes"),
        ));
    }
    let normalized = normalize_line_endings(raw);
    if normalized.chars().count() > TASK_NOTES_MAX_CHARS {
        return Err(TaskCommandError::validation(
            format!("Task notes exceed {TASK_NOTES_MAX_CHARS} characters."),
            Some("notes"),
        ));
    }
    Ok(normalized)
}

fn validate_list_bounds(
    request: ListTasksRequest,
) -> Result<(TaskListFilter, i64, i64), TaskCommandError> {
    let filter = request.filter.unwrap_or_default();
    let limit = request.limit.unwrap_or(TASK_LIST_DEFAULT_LIMIT);
    if !(1..=TASK_LIST_MAX_LIMIT).contains(&limit) {
        return Err(TaskCommandError::validation(
            format!("Task list limit must be an integer between 1 and {TASK_LIST_MAX_LIMIT}."),
            Some("limit"),
        ));
    }
    let offset = request.offset.unwrap_or(0);
    if !(0..=TASK_LIST_MAX_OFFSET).contains(&offset) {
        return Err(TaskCommandError::validation(
            format!("Task list offset must be an integer between 0 and {TASK_LIST_MAX_OFFSET}."),
            Some("offset"),
        ));
    }
    Ok((filter, limit, offset))
}

fn map_task_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskItem> {
    let status: String = row.get(3)?;
    let completed = status == "done";
    Ok(TaskItem {
        id: row.get(0)?,
        title: row.get(1)?,
        notes: row.get(2)?,
        status,
        completed,
        completed_at: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

fn db_err(error: rusqlite::Error) -> TaskCommandError {
    TaskCommandError::database(format!("Database operation failed: {error}"))
}

fn read_active_task(
    conn: &Connection,
    id: &str,
) -> Result<Option<(TaskItem, String)>, TaskCommandError> {
    conn.query_row(
        "SELECT id, title, notes, status, completed_at, created_at, updated_at, raw_input \
         FROM tasks WHERE id = ?1 AND deleted_at IS NULL",
        [id],
        |row| {
            let item = map_task_row(row)?;
            let raw_input: String = row.get(7)?;
            Ok((item, raw_input))
        },
    )
    .optional()
    .map_err(db_err)
}

pub fn list_tasks(
    connection: &mut Connection,
    request: ListTasksRequest,
) -> Result<ListTasksResponse, TaskCommandError> {
    let (filter, limit, offset) = validate_list_bounds(request)?;
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(db_err)?;

    let (count_sql, select_sql) = match filter {
        TaskListFilter::All => (
            "SELECT COUNT(*) FROM tasks WHERE deleted_at IS NULL",
            "SELECT id, title, notes, status, completed_at, created_at, updated_at \
             FROM tasks WHERE deleted_at IS NULL \
             ORDER BY created_at DESC, rowid DESC, id ASC \
             LIMIT ?1 OFFSET ?2",
        ),
        TaskListFilter::Open => (
            "SELECT COUNT(*) FROM tasks WHERE deleted_at IS NULL AND status = 'open'",
            "SELECT id, title, notes, status, completed_at, created_at, updated_at \
             FROM tasks WHERE deleted_at IS NULL AND status = 'open' \
             ORDER BY created_at DESC, rowid DESC, id ASC \
             LIMIT ?1 OFFSET ?2",
        ),
        TaskListFilter::Completed => (
            "SELECT COUNT(*) FROM tasks WHERE deleted_at IS NULL AND status = 'done'",
            "SELECT id, title, notes, status, completed_at, created_at, updated_at \
             FROM tasks WHERE deleted_at IS NULL AND status = 'done' \
             ORDER BY created_at DESC, rowid DESC, id ASC \
             LIMIT ?1 OFFSET ?2",
        ),
    };

    let total_i64: i64 = tx.query_row(count_sql, [], |r| r.get(0)).map_err(db_err)?;
    let total = usize::try_from(total_i64)
        .map_err(|_| TaskCommandError::database("Invalid negative task count."))?;

    let mut stmt = tx.prepare(select_sql).map_err(db_err)?;
    let rows = stmt
        .query_map(params![limit, offset], map_task_row)
        .map_err(db_err)?;
    let tasks = rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_err)?;
    drop(stmt);
    tx.commit().map_err(db_err)?;

    let limit_usize = limit as usize;
    let offset_usize = offset as usize;
    let has_more = offset_usize.saturating_add(tasks.len()) < total;

    Ok(ListTasksResponse {
        tasks,
        total,
        limit: limit_usize,
        offset: offset_usize,
        has_more,
        schema_version: TASK_SCHEMA_VERSION,
    })
}

pub fn create_task(
    connection: &mut Connection,
    request: CreateTaskRequest,
) -> Result<TaskItem, TaskCommandError> {
    let title = validate_task_title(&request.title)?;
    let notes = match request.notes {
        Some(raw) => validate_task_notes(&raw)?,
        None => String::new(),
    };

    let id = Uuid::new_v4().to_string();
    let timestamp = now();

    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_err)?;
    tx.execute(
        "INSERT INTO tasks (\
            id, title, raw_input, notes, urgency, status, due_kind, reminder_revision, \
            created_at, updated_at, completed_at, deleted_at\
         ) VALUES (?1, ?2, ?3, ?4, 'normal', 'open', 'none', 0, ?5, ?6, NULL, NULL)",
        params![&id, &title, &title, &notes, &timestamp, &timestamp],
    )
    .map_err(db_err)?;

    let (saved, _) = read_active_task(&tx, &id)?
        .ok_or_else(|| TaskCommandError::database("Failed to read back created task."))?;
    tx.commit().map_err(db_err)?;
    Ok(saved)
}

pub fn update_task(
    connection: &mut Connection,
    request: UpdateTaskRequest,
) -> Result<TaskItem, TaskCommandError> {
    let id = validate_task_id(&request.id)?;
    let next_title_opt = match request.title {
        Some(raw) => Some(validate_task_title(&raw)?),
        None => None,
    };
    let next_notes_opt = match request.notes {
        Some(raw) => Some(validate_task_notes(&raw)?),
        None => None,
    };

    if next_title_opt.is_none() && next_notes_opt.is_none() {
        return Err(TaskCommandError::validation(
            "Task update requires at least one of title or notes.",
            None,
        ));
    }

    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_err)?;

    let (existing, existing_raw_input) =
        read_active_task(&tx, &id)?.ok_or_else(|| TaskCommandError::not_found(&id))?;

    let final_title = next_title_opt.unwrap_or_else(|| existing.title.clone());
    let final_notes = next_notes_opt.unwrap_or_else(|| existing.notes.clone());

    if final_title == existing.title && final_notes == existing.notes {
        tx.commit().map_err(db_err)?;
        return Ok(existing);
    }

    let final_raw_input = if existing_raw_input == existing.title {
        final_title.clone()
    } else {
        existing_raw_input
    };
    let updated_at = now();

    let affected = tx
        .execute(
            "UPDATE tasks SET title = ?1, raw_input = ?2, notes = ?3, updated_at = ?4 \
             WHERE id = ?5 AND deleted_at IS NULL",
            params![
                &final_title,
                &final_raw_input,
                &final_notes,
                &updated_at,
                &id
            ],
        )
        .map_err(db_err)?;
    if affected != 1 {
        return Err(TaskCommandError::not_found(&id));
    }

    let (saved, _) = read_active_task(&tx, &id)?
        .ok_or_else(|| TaskCommandError::database("Failed to read back updated task."))?;
    tx.commit().map_err(db_err)?;
    Ok(saved)
}

pub fn set_task_completed(
    connection: &mut Connection,
    request: SetTaskCompletedRequest,
) -> Result<TaskItem, TaskCommandError> {
    let id = validate_task_id(&request.id)?;
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_err)?;

    let (existing, _) =
        read_active_task(&tx, &id)?.ok_or_else(|| TaskCommandError::not_found(&id))?;

    let (target_status, target_completed_at, needs_update) = if request.completed {
        if existing.status == "done" && existing.completed_at.is_some() {
            (
                existing.status.as_str(),
                existing.completed_at.clone(),
                false,
            )
        } else {
            ("done", Some(now()), true)
        }
    } else if existing.status == "open" && existing.completed_at.is_none() {
        (existing.status.as_str(), None, false)
    } else {
        ("open", None, true)
    };

    if !needs_update {
        tx.commit().map_err(db_err)?;
        return Ok(existing);
    }

    let updated_at = now();
    let affected = tx
        .execute(
            "UPDATE tasks SET status = ?1, completed_at = ?2, updated_at = ?3 \
             WHERE id = ?4 AND deleted_at IS NULL",
            params![target_status, &target_completed_at, &updated_at, &id],
        )
        .map_err(db_err)?;
    if affected != 1 {
        return Err(TaskCommandError::not_found(&id));
    }

    let (saved, _) = read_active_task(&tx, &id)?
        .ok_or_else(|| TaskCommandError::database("Failed to read back task completion state."))?;
    tx.commit().map_err(db_err)?;
    Ok(saved)
}

pub fn delete_task(
    connection: &mut Connection,
    request: DeleteTaskRequest,
) -> Result<DeleteTaskResult, TaskCommandError> {
    let id = validate_task_id(&request.id)?;
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_err)?;

    let existing_deleted: Option<Option<String>> = tx
        .query_row("SELECT deleted_at FROM tasks WHERE id = ?1", [&id], |row| {
            row.get(0)
        })
        .optional()
        .map_err(db_err)?;

    let Some(current_deleted_at) = existing_deleted else {
        return Err(TaskCommandError::not_found(&id));
    };

    if let Some(deleted_at) = current_deleted_at {
        tx.commit().map_err(db_err)?;
        return Ok(DeleteTaskResult {
            id,
            deleted: false,
            already_deleted: true,
            deleted_at,
        });
    }

    let timestamp = now();
    let affected = tx
        .execute(
            "UPDATE tasks SET deleted_at = ?1, updated_at = ?2 \
             WHERE id = ?3 AND deleted_at IS NULL",
            params![&timestamp, &timestamp, &id],
        )
        .map_err(db_err)?;
    if affected != 1 {
        return Err(TaskCommandError::not_found(&id));
    }
    tx.commit().map_err(db_err)?;

    Ok(DeleteTaskResult {
        id,
        deleted: true,
        already_deleted: false,
        deleted_at: timestamp,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;
    use rusqlite::Connection;
    use std::{
        sync::{Arc, Mutex},
        thread,
        time::Duration,
    };

    fn temp_db() -> (tempfile::TempDir, std::path::PathBuf, Database) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks-isolated.db");
        let db = Database::open_for_tasks(&path).unwrap();
        (dir, path, db)
    }

    #[test]
    fn validates_whitespace_overlong_nul_and_chinese_multiline() {
        let (_dir, path, mut db) = temp_db();

        // Empty / whitespace-only titles rejected (including full-width ideographic space).
        for bad_title in ["", "   ", "\t\r\n  ", "\u{3000}\u{00A0}"] {
            let err = db
                .create_task(CreateTaskRequest {
                    title: bad_title.into(),
                    notes: None,
                })
                .unwrap_err();
            assert_eq!(err.code, TaskErrorCode::ValidationError);
            assert_eq!(err.field.as_deref(), Some("title"));
        }

        // Overlong titles (ASCII, Chinese, emoji > 200 Unicode scalar chars) rejected.
        for overlong in ["a".repeat(201), "測".repeat(201), "📝".repeat(201)] {
            let err = db
                .create_task(CreateTaskRequest {
                    title: overlong,
                    notes: None,
                })
                .unwrap_err();
            assert_eq!(err.code, TaskErrorCode::ValidationError);
            assert_eq!(err.field.as_deref(), Some("title"));
        }

        // NUL bytes rejected in title and notes.
        let nul_title = db
            .create_task(CreateTaskRequest {
                title: "bad\0title".into(),
                notes: None,
            })
            .unwrap_err();
        assert_eq!(nul_title.code, TaskErrorCode::ValidationError);

        let nul_notes = db
            .create_task(CreateTaskRequest {
                title: "Valid".into(),
                notes: Some("line1\0line2".into()),
            })
            .unwrap_err();
        assert_eq!(nul_notes.code, TaskErrorCode::ValidationError);
        assert_eq!(nul_notes.field.as_deref(), Some("notes"));

        // Overlong notes (> 4000 chars) rejected.
        let overlong_notes = db
            .create_task(CreateTaskRequest {
                title: "Valid".into(),
                notes: Some("備".repeat(4001)),
            })
            .unwrap_err();
        assert_eq!(overlong_notes.code, TaskErrorCode::ValidationError);
        assert_eq!(overlong_notes.field.as_deref(), Some("notes"));

        // Exact boundary (200 emoji/Chinese chars title, 4000 Chinese chars notes) succeeds.
        let boundary_title = format!("{}{}", "中".repeat(100), "📝".repeat(100));
        let boundary_notes = "註".repeat(4000);
        let boundary = db
            .create_task(CreateTaskRequest {
                title: format!("  {boundary_title}  "),
                notes: Some(boundary_notes.clone()),
            })
            .unwrap();
        assert_eq!(boundary.title, boundary_title);
        assert_eq!(boundary.notes, boundary_notes);

        // Chinese multi-line notes normalize CRLF/CR -> LF and persist across close/reopen.
        let multiline = db
            .create_task(CreateTaskRequest {
                title: "  買牛奶與覆診清單  ".into(),
                notes: Some("第一行：全脂牛奶 🥛\r\n  第二行：帶病歷\r第三行\n\n第五行".into()),
            })
            .unwrap();
        assert_eq!(multiline.title, "買牛奶與覆診清單");
        assert_eq!(
            multiline.notes,
            "第一行：全脂牛奶 🥛\n  第二行：帶病歷\n第三行\n\n第五行"
        );
        assert!(!multiline.completed);
        assert_eq!(multiline.status, "open");
        assert!(multiline.completed_at.is_none());

        drop(db);
        let mut reopened = Database::open_for_tasks(&path).unwrap();
        let listed = reopened.list_tasks(ListTasksRequest::default()).unwrap();
        assert_eq!(listed.total, 2);
        assert_eq!(listed.tasks[0].id, multiline.id);
        assert_eq!(listed.tasks[0].notes, multiline.notes);
        assert_eq!(listed.tasks[1].id, boundary.id);
        assert_eq!(reopened.backup_probe().unwrap()["ok"], true);
    }

    #[test]
    fn rejects_invalid_and_missing_ids_and_empty_updates() {
        let (_dir, _path, mut db) = temp_db();
        let task = db
            .create_task(CreateTaskRequest {
                title: "Base task".into(),
                notes: Some("Notes".into()),
            })
            .unwrap();

        let malformed_ids = [
            "",
            "   ",
            "not-a-uuid",
            "../reminder.db",
            "'; DROP TABLE tasks; --",
            &task.id.to_uppercase(),
            &format!(" {} ", task.id),
        ];
        for bad_id in malformed_ids {
            assert_eq!(
                db.update_task(UpdateTaskRequest {
                    id: bad_id.into(),
                    title: Some("New".into()),
                    notes: None,
                })
                .unwrap_err()
                .code,
                TaskErrorCode::InvalidId
            );
            assert_eq!(
                db.delete_task(DeleteTaskRequest { id: bad_id.into() })
                    .unwrap_err()
                    .code,
                TaskErrorCode::InvalidId
            );
            assert_eq!(
                db.set_task_completed(SetTaskCompletedRequest {
                    id: bad_id.into(),
                    completed: true,
                })
                .unwrap_err()
                .code,
                TaskErrorCode::InvalidId
            );
        }

        // Valid UUID that does not exist returns NotFound.
        let missing_id = "00000000-0000-4000-8000-000000000000".to_string();
        assert_eq!(
            db.update_task(UpdateTaskRequest {
                id: missing_id.clone(),
                title: Some("Updated".into()),
                notes: None,
            })
            .unwrap_err()
            .code,
            TaskErrorCode::NotFound
        );
        assert_eq!(
            db.set_task_completed(SetTaskCompletedRequest {
                id: missing_id.clone(),
                completed: true,
            })
            .unwrap_err()
            .code,
            TaskErrorCode::NotFound
        );
        assert_eq!(
            db.delete_task(DeleteTaskRequest { id: missing_id })
                .unwrap_err()
                .code,
            TaskErrorCode::NotFound
        );

        // Update with neither title nor notes fails with ValidationError.
        let empty_update = db
            .update_task(UpdateTaskRequest {
                id: task.id.clone(),
                title: None,
                notes: None,
            })
            .unwrap_err();
        assert_eq!(empty_update.code, TaskErrorCode::ValidationError);

        // Update with whitespace-only title or overlong notes fails without mutating existing task.
        let ws_update = db
            .update_task(UpdateTaskRequest {
                id: task.id.clone(),
                title: Some("  \u{3000}\n ".into()),
                notes: None,
            })
            .unwrap_err();
        assert_eq!(ws_update.code, TaskErrorCode::ValidationError);
        assert_eq!(ws_update.field.as_deref(), Some("title"));

        let overlong_update = db
            .update_task(UpdateTaskRequest {
                id: task.id.clone(),
                title: None,
                notes: Some("長".repeat(4001)),
            })
            .unwrap_err();
        assert_eq!(overlong_update.code, TaskErrorCode::ValidationError);
        assert_eq!(overlong_update.field.as_deref(), Some("notes"));

        let intact = db.list_tasks(ListTasksRequest::default()).unwrap();
        assert_eq!(intact.tasks[0].title, "Base task");
        assert_eq!(intact.tasks[0].notes, "Notes");

        // List bounds validation.
        for bad_limit in [0, -5, 501] {
            let err = db
                .list_tasks(ListTasksRequest {
                    filter: None,
                    limit: Some(bad_limit),
                    offset: None,
                })
                .unwrap_err();
            assert_eq!(err.code, TaskErrorCode::ValidationError);
            assert_eq!(err.field.as_deref(), Some("limit"));
        }
        for bad_offset in [-1, 100_001] {
            let err = db
                .list_tasks(ListTasksRequest {
                    filter: None,
                    limit: None,
                    offset: Some(bad_offset),
                })
                .unwrap_err();
            assert_eq!(err.code, TaskErrorCode::ValidationError);
            assert_eq!(err.field.as_deref(), Some("offset"));
        }
    }

    #[test]
    fn supports_reversible_completion_idempotent_duplicates_and_pagination() {
        let (_dir, _path, mut db) = temp_db();

        // Identical titles allowed with distinct IDs.
        let t1 = db
            .create_task(CreateTaskRequest {
                title: "重複標題".into(),
                notes: Some("第一項".into()),
            })
            .unwrap();
        let t2 = db
            .create_task(CreateTaskRequest {
                title: "重複標題".into(),
                notes: Some("第二項".into()),
            })
            .unwrap();
        let t3 = db
            .create_task(CreateTaskRequest {
                title: "第三項".into(),
                notes: None,
            })
            .unwrap();
        assert_ne!(t1.id, t2.id);

        // No-op edit preserves updated_at.
        let same_edit = db
            .update_task(UpdateTaskRequest {
                id: t1.id.clone(),
                title: Some("重複標題".into()),
                notes: Some("第一項".into()),
            })
            .unwrap();
        assert_eq!(same_edit.updated_at, t1.updated_at);

        // Partial edit updates only notes while preserving title.
        let edited = db
            .update_task(UpdateTaskRequest {
                id: t1.id.clone(),
                title: None,
                notes: Some("更新後的備註\n第二行".into()),
            })
            .unwrap();
        assert_eq!(edited.title, "重複標題");
        assert_eq!(edited.notes, "更新後的備註\n第二行");

        // Complete -> idempotent repeat -> uncomplete -> idempotent repeat -> complete.
        let done1 = db
            .set_task_completed(SetTaskCompletedRequest {
                id: t1.id.clone(),
                completed: true,
            })
            .unwrap();
        assert!(done1.completed);
        assert_eq!(done1.status, "done");
        assert!(done1.completed_at.is_some());

        let done_repeat = db
            .set_task_completed(SetTaskCompletedRequest {
                id: t1.id.clone(),
                completed: true,
            })
            .unwrap();
        assert_eq!(done_repeat.completed_at, done1.completed_at);
        assert_eq!(done_repeat.updated_at, done1.updated_at);

        let reopened = db
            .set_task_completed(SetTaskCompletedRequest {
                id: t1.id.clone(),
                completed: false,
            })
            .unwrap();
        assert!(!reopened.completed);
        assert_eq!(reopened.status, "open");
        assert!(reopened.completed_at.is_none());

        let reopened_repeat = db
            .set_task_completed(SetTaskCompletedRequest {
                id: t1.id.clone(),
                completed: false,
            })
            .unwrap();
        assert_eq!(reopened_repeat.updated_at, reopened.updated_at);

        // Complete t2 for filter checks.
        db.set_task_completed(SetTaskCompletedRequest {
            id: t2.id.clone(),
            completed: true,
        })
        .unwrap();

        let open_list = db
            .list_tasks(ListTasksRequest {
                filter: Some(TaskListFilter::Open),
                limit: Some(10),
                offset: Some(0),
            })
            .unwrap();
        assert_eq!(open_list.total, 2);
        assert_eq!(open_list.tasks.len(), 2);
        assert!(open_list.tasks.iter().all(|t| !t.completed));

        let done_list = db
            .list_tasks(ListTasksRequest {
                filter: Some(TaskListFilter::Completed),
                limit: Some(10),
                offset: Some(0),
            })
            .unwrap();
        assert_eq!(done_list.total, 1);
        assert_eq!(done_list.tasks[0].id, t2.id);

        // Pagination check (limit 2 of 3 -> hasMore true, then offset 2 -> 1 item, hasMore false).
        let page1 = db
            .list_tasks(ListTasksRequest {
                filter: Some(TaskListFilter::All),
                limit: Some(2),
                offset: Some(0),
            })
            .unwrap();
        assert_eq!(page1.total, 3);
        assert_eq!(page1.tasks.len(), 2);
        assert!(page1.has_more);
        assert_eq!(page1.schema_version, 1);

        let page2 = db
            .list_tasks(ListTasksRequest {
                filter: Some(TaskListFilter::All),
                limit: Some(2),
                offset: Some(2),
            })
            .unwrap();
        assert_eq!(page2.total, 3);
        assert_eq!(page2.tasks.len(), 1);
        assert!(!page2.has_more);

        // Delete -> duplicate delete is idempotent -> update/complete on deleted fails with NotFound.
        let del1 = db
            .delete_task(DeleteTaskRequest { id: t3.id.clone() })
            .unwrap();
        assert!(del1.deleted);
        assert!(!del1.already_deleted);

        let del2 = db
            .delete_task(DeleteTaskRequest { id: t3.id.clone() })
            .unwrap();
        assert!(!del2.deleted);
        assert!(del2.already_deleted);
        assert_eq!(del2.deleted_at, del1.deleted_at);

        assert_eq!(
            db.update_task(UpdateTaskRequest {
                id: t3.id.clone(),
                title: Some("After delete".into()),
                notes: None,
            })
            .unwrap_err()
            .code,
            TaskErrorCode::NotFound
        );
        assert_eq!(
            db.set_task_completed(SetTaskCompletedRequest {
                id: t3.id.clone(),
                completed: true,
            })
            .unwrap_err()
            .code,
            TaskErrorCode::NotFound
        );

        let after_delete = db.list_tasks(ListTasksRequest::default()).unwrap();
        assert_eq!(after_delete.total, 2);
        assert!(after_delete.tasks.iter().all(|t| t.id != t3.id));
    }

    #[test]
    fn preserves_existing_v1_schema_columns_on_edit_toggle_and_delete() {
        let (_dir, _path, mut db) = temp_db();
        let id = Uuid::new_v4().to_string();
        let ts = now();

        // Insert a rich v1 row (simulating existing Electron/Phase 1/Phase 3 columns).
        db.connection_mut()
            .execute(
                "INSERT INTO tasks (\
                    id, title, raw_input, notes, urgency, status, planned_date, due_kind, \
                    original_due_date, due_timezone, reminder_at, reminder_timezone, \
                    reminder_revision, source_namespace, source_id, created_at, updated_at\
                 ) VALUES (\
                    ?1, 'Original', 'Original !high @2026-12-20', 'Note', 'emergency', 'open', \
                    '2026-12-20', 'date', '2026-12-20', 'Asia/Hong_Kong', \
                    '2026-12-20T09:00:00.000Z', 'Asia/Hong_Kong', 3, 'markdown:plan', 'item-1', \
                    ?2, ?2\
                 )",
                params![&id, &ts],
            )
            .unwrap();

        let edited = db
            .update_task(UpdateTaskRequest {
                id: id.clone(),
                title: Some("Renamed".into()),
                notes: Some("Updated note".into()),
            })
            .unwrap();
        assert_eq!(edited.title, "Renamed");

        db.set_task_completed(SetTaskCompletedRequest {
            id: id.clone(),
            completed: true,
        })
        .unwrap();

        let row: (String, String, String, String, String, i64, String, String) = db
            .connection_mut()
            .query_row(
                "SELECT raw_input, urgency, planned_date, due_kind, original_due_date, \
                 reminder_revision, source_namespace, source_id FROM tasks WHERE id = ?1",
                [&id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row.0, "Original !high @2026-12-20");
        assert_eq!(row.1, "emergency");
        assert_eq!(row.2, "2026-12-20");
        assert_eq!(row.3, "date");
        assert_eq!(row.4, "2026-12-20");
        assert_eq!(row.5, 3);
        assert_eq!(row.6, "markdown:plan");
        assert_eq!(row.7, "item-1");

        // Also ensure dropped v1 tasks can be reopened via set_task_completed(false).
        let dropped_id = Uuid::new_v4().to_string();
        db.connection_mut()
            .execute(
                "INSERT INTO tasks (id, title, raw_input, notes, urgency, status, due_kind, created_at, updated_at) \
                 VALUES (?1, 'Dropped task', 'Dropped task', '', 'low', 'dropped', 'none', ?2, ?2)",
                params![&dropped_id, &ts],
            )
            .unwrap();
        let reopened = db
            .set_task_completed(SetTaskCompletedRequest {
                id: dropped_id,
                completed: false,
            })
            .unwrap();
        assert_eq!(reopened.status, "open");
        assert!(!reopened.completed);
    }

    #[test]
    fn handles_rapid_concurrent_operations_without_losing_updates() {
        let (_dir, path, db) = temp_db();
        let shared = Arc::new(Mutex::new(db));

        let mut handles = Vec::new();
        for worker in 0..4 {
            let shared_clone = Arc::clone(&shared);
            handles.push(thread::spawn(move || {
                let mut created_ids = Vec::new();
                for idx in 0..10 {
                    let item = {
                        let mut guard = shared_clone.lock().unwrap();
                        guard
                            .create_task(CreateTaskRequest {
                                title: format!("快速任務 w{worker}-{idx}"),
                                notes: Some(format!("批次 {worker}\n項目 {idx}")),
                            })
                            .unwrap()
                    };
                    if idx % 2 == 0 {
                        let mut guard = shared_clone.lock().unwrap();
                        guard
                            .update_task(UpdateTaskRequest {
                                id: item.id.clone(),
                                title: Some(format!("已編輯 w{worker}-{idx}")),
                                notes: None,
                            })
                            .unwrap();
                        guard
                            .set_task_completed(SetTaskCompletedRequest {
                                id: item.id.clone(),
                                completed: true,
                            })
                            .unwrap();
                    }
                    created_ids.push(item.id);
                }
                // Delete the last 2 items per worker (8 deleted total, 32 active remain).
                for id in created_ids.into_iter().rev().take(2) {
                    let mut guard = shared_clone.lock().unwrap();
                    let res = guard.delete_task(DeleteTaskRequest { id }).unwrap();
                    assert!(res.deleted);
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        drop(shared);

        let mut reopened = Database::open_for_tasks(&path).unwrap();
        let all = reopened
            .list_tasks(ListTasksRequest {
                filter: Some(TaskListFilter::All),
                limit: Some(100),
                offset: Some(0),
            })
            .unwrap();
        assert_eq!(all.total, 32);
        assert_eq!(all.tasks.len(), 32);

        let completed = reopened
            .list_tasks(ListTasksRequest {
                filter: Some(TaskListFilter::Completed),
                limit: Some(100),
                offset: Some(0),
            })
            .unwrap();
        // Per worker: indices 0,2,4,6,8 completed; indices 8,9 deleted => 4 completed per worker = 16.
        assert_eq!(completed.total, 16);
    }

    #[test]
    fn handles_readonly_trigger_rollback_lock_and_incomplete_schema_errors() {
        let (dir, path, mut db) = temp_db();
        let task = db
            .create_task(CreateTaskRequest {
                title: "Initial".into(),
                notes: Some("Keep intact".into()),
            })
            .unwrap();

        // 1. Trigger-induced failure rolls back transaction and leaves original row intact.
        db.connection_mut()
            .execute_batch(
                "CREATE TRIGGER fail_task_update BEFORE UPDATE OF title ON tasks \
                 BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
            )
            .unwrap();
        let err = db
            .update_task(UpdateTaskRequest {
                id: task.id.clone(),
                title: Some("Should rollback".into()),
                notes: Some("Should not persist".into()),
            })
            .unwrap_err();
        assert_eq!(err.code, TaskErrorCode::DatabaseError);
        db.connection_mut()
            .execute_batch("DROP TRIGGER fail_task_update;")
            .unwrap();
        let after_abort = db.list_tasks(ListTasksRequest::default()).unwrap();
        assert_eq!(after_abort.tasks[0].title, "Initial");
        assert_eq!(after_abort.tasks[0].notes, "Keep intact");

        // 2. Read-only connection allows reads and rejects all writes cleanly.
        let mut ro = Database::open_read_only_for_test(&path).unwrap();
        assert_eq!(ro.list_tasks(ListTasksRequest::default()).unwrap().total, 1);
        assert_eq!(
            ro.create_task(CreateTaskRequest {
                title: "RO create".into(),
                notes: None,
            })
            .unwrap_err()
            .code,
            TaskErrorCode::DatabaseError
        );
        assert_eq!(
            ro.update_task(UpdateTaskRequest {
                id: task.id.clone(),
                title: Some("RO update".into()),
                notes: None,
            })
            .unwrap_err()
            .code,
            TaskErrorCode::DatabaseError
        );
        assert_eq!(
            ro.set_task_completed(SetTaskCompletedRequest {
                id: task.id.clone(),
                completed: true,
            })
            .unwrap_err()
            .code,
            TaskErrorCode::DatabaseError
        );
        assert_eq!(
            ro.delete_task(DeleteTaskRequest {
                id: task.id.clone(),
            })
            .unwrap_err()
            .code,
            TaskErrorCode::DatabaseError
        );
        drop(ro);

        // 3. External EXCLUSIVE lock causes clean DatabaseError after busy_timeout expires.
        db.set_busy_timeout_for_test(Duration::from_millis(50));
        let blocker = Connection::open(&path).unwrap();
        blocker.execute_batch("BEGIN EXCLUSIVE;").unwrap();
        let lock_err = db
            .create_task(CreateTaskRequest {
                title: "Blocked write".into(),
                notes: None,
            })
            .unwrap_err();
        assert_eq!(lock_err.code, TaskErrorCode::DatabaseError);
        blocker.execute_batch("ROLLBACK;").unwrap();
        drop(blocker);

        // 4. Incomplete v1 schema (schema_migrations=1 but missing tasks table) rejected with SchemaError.
        let incomplete_path = dir.path().join("incomplete-v1.db");
        let raw = Connection::open(&incomplete_path).unwrap();
        raw.execute_batch(
            "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT); \
             INSERT INTO schema_migrations VALUES (1, 'initial_phase1_schema', '2026-12-16T00:00:00.000Z');",
        )
        .unwrap();
        drop(raw);
        let schema_err = match Database::open_for_tasks(&incomplete_path) {
            Ok(_) => panic!("expected incomplete v1 schema to be rejected"),
            Err(err) => err,
        };
        assert_eq!(schema_err.code, TaskErrorCode::SchemaError);

        // 5. Unwritable path (parent is a regular file) fails cleanly with DatabaseError.
        let file_blocker = dir.path().join("not-a-dir");
        std::fs::write(&file_blocker, b"file").unwrap();
        let unwritable_err = match Database::open_for_tasks(&file_blocker.join("tasks.db")) {
            Ok(_) => panic!("expected unwritable path to fail"),
            Err(err) => err,
        };
        assert_eq!(unwritable_err.code, TaskErrorCode::DatabaseError);
    }
}
