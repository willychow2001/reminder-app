//! M1.1 task data contract, input validation, and transactional SQLite CRUD.
//! Strictly compatible with the frozen v1 schema (`schema-v1.sql`).

use crate::database::now;
use chrono::Datelike;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, sync::OnceLock};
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
            message: "Task id must be a canonical lowercase UUID v4 string.".into(),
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
    pub due_kind: String,
    pub original_due_date: Option<String>,
    pub original_due_at: Option<String>,
    pub due_timezone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot_sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub due_needs_review: bool,
}

impl TaskItem {
    /// Project legacy due values for display without changing their SQLite columns.
    pub(crate) fn readable(mut self) -> Self {
        if self.due_timezone.as_deref().is_some_and(|zone| {
            self.due_kind == "none" || !is_iana_timezone(zone)
        }) {
            self.due_timezone = None;
            self.due_needs_review = true;
        }
        let valid = match self.due_kind.as_str() {
            "date" => self.original_due_date.as_deref().is_some_and(is_calendar_date),
            "instant" => {
                self.original_due_at = self.original_due_at.as_deref().and_then(normalize_due_instant);
                self.original_due_at.is_some()
            }
            "none" => true,
            _ => false,
        };
        if !valid {
            self.due_kind = "none".into();
            self.original_due_date = None;
            self.original_due_at = None;
            self.due_timezone = None;
            self.due_needs_review = true;
        }
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskDueInput {
    pub due_kind: String,
    pub original_due_date: Option<String>,
    pub original_due_at: Option<String>,
    pub due_timezone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ValidatedDue {
    due_kind: &'static str,
    original_due_date: Option<String>,
    original_due_at: Option<String>,
    due_timezone: Option<String>,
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
    pub due: Option<TaskDueInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateTaskRequest {
    pub id: String,
    pub title: Option<String>,
    pub notes: Option<String>,
    pub due: Option<TaskDueInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteTaskRequest {
    pub id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetTaskRequest {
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

/// Explicit shared trim predicate matching TypeScript (`TASK_TITLE_EDGE_TRIM_RE`):
/// Unicode `White_Space` (25 code points) union `U+FEFF` (BOM).
pub fn is_task_trim_char(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{0085}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

pub fn validate_task_id(id: &str) -> Result<String, TaskCommandError> {
    if id.len() != 36 {
        return Err(TaskCommandError::invalid_id());
    }
    let parsed = Uuid::parse_str(id).map_err(|_| TaskCommandError::invalid_id())?;
    if parsed.get_version() != Some(uuid::Version::Random)
        || parsed.get_variant() != uuid::Variant::RFC4122
        || parsed.hyphenated().to_string() != id
    {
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
    let trimmed = normalized.trim_matches(is_task_trim_char);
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

fn is_iana_timezone(zone: &str) -> bool {
    // Both writers use the same public-domain IANA names and backward links.
    static ZONES: OnceLock<HashSet<String>> = OnceLock::new();
    let zones = ZONES.get_or_init(|| {
        let names: Vec<&str> =
            serde_json::from_str(include_str!("../../src/shared/iana-timezones-2026a.json"))
                .expect("bundled IANA timezone names");
        names.into_iter().map(str::to_ascii_lowercase).collect()
    });
    zone.is_ascii() && zones.contains(&zone.to_ascii_lowercase())
}

fn validate_due_timezone(raw: Option<String>) -> Result<Option<String>, TaskCommandError> {
    if raw.as_deref().is_some_and(|zone| !is_iana_timezone(zone)) {
        return Err(TaskCommandError::validation(
            "Due timezone must be a valid IANA timezone identifier.",
            Some("due"),
        ));
    }
    Ok(raw)
}

fn is_calendar_date(value: &str) -> bool {
    value.len() == 10
        && chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok_and(|date| {
            (1..=9999).contains(&date.year()) && date.format("%Y-%m-%d").to_string() == value
        })
}

fn normalize_due_instant(value: &str) -> Option<String> {
    // Chrono also accepts lowercase separators, leap seconds and long fractions.
    // Check the wire grammar before delegating calendar and offset arithmetic.
    let (date, rest) = value.split_once('T')?;
    if !is_calendar_date(date) {
        return None;
    }
    let time = if let Some(time) = rest.strip_suffix('Z') {
        time
    } else {
        let (time, offset) = rest.split_at_checked(rest.len().checked_sub(6)?)?;
        let [b'+' | b'-', h1, h2, b':', m1, m2] = offset.as_bytes() else {
            return None;
        };
        if ![h1, h2, m1, m2].into_iter().all(u8::is_ascii_digit) {
            return None;
        }
        time
    };
    let (hms, fraction) = time.split_once('.').unwrap_or((time, ""));
    let [h1, h2, b':', m1, m2, b':', s1, s2] = hms.as_bytes() else {
        return None;
    };
    if ![h1, h2, m1, m2, s1, s2].into_iter().all(u8::is_ascii_digit)
        || *s1 > b'5'
        || (time.len() != hms.len()
            && (!(1..=9).contains(&fraction.len()) || !fraction.bytes().all(|b| b.is_ascii_digit())))
    {
        return None;
    }
    let utc = chrono::DateTime::parse_from_rfc3339(value).ok()?.to_utc();
    (1..=9999).contains(&utc.year()).then(|| {
        utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    })
}

fn validate_task_due(input: TaskDueInput) -> Result<ValidatedDue, TaskCommandError> {
    match input.due_kind.as_str() {
        "none" => {
            if input.original_due_date.is_some()
                || input.original_due_at.is_some()
                || input.due_timezone.is_some()
            {
                return Err(TaskCommandError::validation(
                    "Cleared due date must not include date, instant, or timezone fields.",
                    Some("due"),
                ));
            }
            Ok(ValidatedDue {
                due_kind: "none",
                original_due_date: None,
                original_due_at: None,
                due_timezone: None,
            })
        }
        "date" => {
            let date_str = input.original_due_date.ok_or_else(|| {
                TaskCommandError::validation(
                    "Due date must be a valid YYYY-MM-DD calendar date.",
                    Some("due"),
                )
            })?;
            if input.original_due_at.is_some() {
                return Err(TaskCommandError::validation(
                    "Date-only due value cannot include an instant timestamp.",
                    Some("due"),
                ));
            }
            if !is_calendar_date(&date_str) {
                return Err(TaskCommandError::validation(
                    "Due date must be a valid YYYY-MM-DD calendar date.",
                    Some("due"),
                ));
            }
            Ok(ValidatedDue {
                due_kind: "date",
                original_due_date: Some(date_str),
                original_due_at: None,
                due_timezone: validate_due_timezone(input.due_timezone)?,
            })
        }
        "instant" => {
            let raw_at = input.original_due_at.ok_or_else(|| {
                TaskCommandError::validation(
                    "Due date and time must be a valid ISO-8601 timestamp.",
                    Some("due"),
                )
            })?;
            if input.original_due_date.is_some() {
                return Err(TaskCommandError::validation(
                    "Timed due value cannot include a date-only field.",
                    Some("due"),
                ));
            }
            let normalized = normalize_due_instant(&raw_at).ok_or_else(|| {
                TaskCommandError::validation(
                    "Due date and time must be a valid ISO-8601 timestamp.",
                    Some("due"),
                )
            })?;
            Ok(ValidatedDue {
                due_kind: "instant",
                original_due_date: None,
                original_due_at: Some(normalized),
                due_timezone: validate_due_timezone(input.due_timezone)?,
            })
        }
        _ => Err(TaskCommandError::validation(
            "Due kind must be \"none\", \"date\", or \"instant\".",
            Some("due"),
        )),
    }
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
        due_kind: row.get(7)?,
        original_due_date: row.get(8)?,
        original_due_at: row.get(9)?,
        due_timezone: row.get(10)?,
        snapshot_sequence: None,
        due_needs_review: false,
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
        "SELECT id, title, notes, status, completed_at, created_at, updated_at, \
         due_kind, original_due_date, original_due_at, due_timezone, raw_input \
         FROM tasks WHERE id = ?1 AND deleted_at IS NULL",
        [id],
        |row| {
            let item = map_task_row(row)?;
            let raw_input: String = row.get(11)?;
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
            "SELECT id, title, notes, status, completed_at, created_at, updated_at, \
             due_kind, original_due_date, original_due_at, due_timezone \
             FROM tasks WHERE deleted_at IS NULL \
             ORDER BY created_at DESC, rowid DESC, id ASC \
             LIMIT ?1 OFFSET ?2",
        ),
        TaskListFilter::Open => (
            "SELECT COUNT(*) FROM tasks WHERE deleted_at IS NULL AND status = 'open'",
            "SELECT id, title, notes, status, completed_at, created_at, updated_at, \
             due_kind, original_due_date, original_due_at, due_timezone \
             FROM tasks WHERE deleted_at IS NULL AND status = 'open' \
             ORDER BY created_at DESC, rowid DESC, id ASC \
             LIMIT ?1 OFFSET ?2",
        ),
        TaskListFilter::Completed => (
            "SELECT COUNT(*) FROM tasks WHERE deleted_at IS NULL AND status = 'done'",
            "SELECT id, title, notes, status, completed_at, created_at, updated_at, \
             due_kind, original_due_date, original_due_at, due_timezone \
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

pub fn get_task(
    connection: &mut Connection,
    request: GetTaskRequest,
) -> Result<TaskItem, TaskCommandError> {
    let id = validate_task_id(&request.id)?;
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(db_err)?;
    let (item, _) = read_active_task(&tx, &id)?.ok_or_else(|| TaskCommandError::not_found(&id))?;
    tx.commit().map_err(db_err)?;
    Ok(item)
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
    let due = match request.due {
        Some(raw_due) => validate_task_due(raw_due)?,
        None => ValidatedDue {
            due_kind: "none",
            original_due_date: None,
            original_due_at: None,
            due_timezone: None,
        },
    };

    let id = Uuid::new_v4().to_string();
    let timestamp = now();

    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_err)?;
    tx.execute(
        "INSERT INTO tasks (\
            id, title, raw_input, notes, urgency, status, \
            due_kind, original_due_date, original_due_at, due_timezone, \
            reminder_revision, created_at, updated_at, completed_at, deleted_at\
         ) VALUES (?1, ?2, ?3, ?4, 'normal', 'open', ?5, ?6, ?7, ?8, 0, ?9, ?10, NULL, NULL)",
        params![
            &id,
            &title,
            &title,
            &notes,
            due.due_kind,
            &due.original_due_date,
            &due.original_due_at,
            &due.due_timezone,
            &timestamp,
            &timestamp
        ],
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
    let next_due_opt = match request.due {
        Some(raw_due) => Some(validate_task_due(raw_due)?),
        None => None,
    };

    if next_title_opt.is_none() && next_notes_opt.is_none() && next_due_opt.is_none() {
        return Err(TaskCommandError::validation(
            "Task update requires at least one of title, notes, or due.",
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
    let (final_due_kind, final_due_date, final_due_at, final_due_tz) = match next_due_opt {
        Some(d) => (
            d.due_kind.to_owned(),
            d.original_due_date,
            d.original_due_at,
            d.due_timezone,
        ),
        None => (
            existing.due_kind.clone(),
            existing.original_due_date.clone(),
            existing.original_due_at.clone(),
            existing.due_timezone.clone(),
        ),
    };

    if final_title == existing.title
        && final_notes == existing.notes
        && final_due_kind == existing.due_kind
        && final_due_date == existing.original_due_date
        && final_due_at == existing.original_due_at
        && final_due_tz == existing.due_timezone
    {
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
            "UPDATE tasks SET title = ?1, raw_input = ?2, notes = ?3, \
             due_kind = ?4, original_due_date = ?5, original_due_at = ?6, due_timezone = ?7, \
             updated_at = ?8 \
             WHERE id = ?9 AND deleted_at IS NULL",
            params![
                &final_title,
                &final_raw_input,
                &final_notes,
                &final_due_kind,
                &final_due_date,
                &final_due_at,
                &final_due_tz,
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
        crate::sticky_layout::remove(&tx, &id).map_err(db_err)?;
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
    crate::sticky_layout::remove(&tx, &id).map_err(db_err)?;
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

        // Empty / whitespace-only titles rejected (all 26 shared trim code points including U+0085 and U+FEFF).
        let shared_trim_chars = [
            '\u{0009}', '\u{000A}', '\u{000B}', '\u{000C}', '\u{000D}', '\u{0020}', '\u{0085}',
            '\u{00A0}', '\u{1680}', '\u{2000}', '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}',
            '\u{2005}', '\u{2006}', '\u{2007}', '\u{2008}', '\u{2009}', '\u{200A}', '\u{2028}',
            '\u{2029}', '\u{202F}', '\u{205F}', '\u{3000}', '\u{FEFF}',
        ];
        for ch in shared_trim_chars {
            let err = validate_task_title(&ch.to_string()).unwrap_err();
            assert_eq!(err.code, TaskErrorCode::ValidationError);
            assert_eq!(err.field.as_deref(), Some("title"));
            assert_eq!(validate_task_title(&format!("{ch}abc{ch}")).unwrap(), "abc");
        }
        for bad_title in [
            "",
            "   ",
            "\t\r\n  ",
            "\u{3000}\u{00A0}",
            "\u{0085}\u{FEFF}",
        ] {
            let err = db
                .create_task(CreateTaskRequest { due: None,
                    title: bad_title.into(),
                    notes: None,
                })
                .unwrap_err();
            assert_eq!(err.code, TaskErrorCode::ValidationError);
            assert_eq!(err.field.as_deref(), Some("title"));
        }
        assert_eq!(
            validate_task_title("\u{0085}\u{FEFF}  買牛奶  \u{FEFF}\u{0085}").unwrap(),
            "買牛奶"
        );

        // Overlong titles (ASCII, Chinese, emoji > 200 Unicode scalar chars) rejected.
        for overlong in ["a".repeat(201), "測".repeat(201), "📝".repeat(201)] {
            let err = db
                .create_task(CreateTaskRequest { due: None,
                    title: overlong,
                    notes: None,
                })
                .unwrap_err();
            assert_eq!(err.code, TaskErrorCode::ValidationError);
            assert_eq!(err.field.as_deref(), Some("title"));
        }

        // NUL bytes rejected in title and notes.
        let nul_title = db
            .create_task(CreateTaskRequest { due: None,
                title: "bad\0title".into(),
                notes: None,
            })
            .unwrap_err();
        assert_eq!(nul_title.code, TaskErrorCode::ValidationError);

        let nul_notes = db
            .create_task(CreateTaskRequest { due: None,
                title: "Valid".into(),
                notes: Some("line1\0line2".into()),
            })
            .unwrap_err();
        assert_eq!(nul_notes.code, TaskErrorCode::ValidationError);
        assert_eq!(nul_notes.field.as_deref(), Some("notes"));

        // Overlong notes (> 4000 chars) rejected.
        let overlong_notes = db
            .create_task(CreateTaskRequest { due: None,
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
            .create_task(CreateTaskRequest { due: None,
                title: format!("  {boundary_title}  "),
                notes: Some(boundary_notes.clone()),
            })
            .unwrap();
        assert_eq!(boundary.title, boundary_title);
        assert_eq!(boundary.notes, boundary_notes);

        // Chinese multi-line notes normalize CRLF/CR -> LF and persist across close/reopen.
        let multiline = db
            .create_task(CreateTaskRequest { due: None,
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
            .create_task(CreateTaskRequest { due: None,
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
            "00000000-0000-0000-0000-000000000000", // nil UUID
            "ffffffff-ffff-ffff-ffff-ffffffffffff", // max UUID
            "869d62ec-0849-1de2-986d-fce321152b21", // UUID v1
            "0190f8c0-0000-7000-8000-000000000000", // UUID v7
            "550e8400-e29b-41d4-0716-446655440000", // non-RFC4122 variant 0
            "550e8400-e29b-41d4-c716-446655440000", // non-RFC4122 variant c
            &task.id.to_uppercase(),
            &format!(" {} ", task.id),
        ];
        for bad_id in malformed_ids {
            assert_eq!(
                db.update_task(UpdateTaskRequest { due: None,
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
            db.update_task(UpdateTaskRequest { due: None,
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
            .update_task(UpdateTaskRequest { due: None,
                id: task.id.clone(),
                title: None,
                notes: None,
            })
            .unwrap_err();
        assert_eq!(empty_update.code, TaskErrorCode::ValidationError);

        // Update with whitespace-only title or overlong notes fails without mutating existing task.
        let ws_update = db
            .update_task(UpdateTaskRequest { due: None,
                id: task.id.clone(),
                title: Some("  \u{3000}\n ".into()),
                notes: None,
            })
            .unwrap_err();
        assert_eq!(ws_update.code, TaskErrorCode::ValidationError);
        assert_eq!(ws_update.field.as_deref(), Some("title"));

        let overlong_update = db
            .update_task(UpdateTaskRequest { due: None,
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
            .create_task(CreateTaskRequest { due: None,
                title: "重複標題".into(),
                notes: Some("第一項".into()),
            })
            .unwrap();
        let t2 = db
            .create_task(CreateTaskRequest { due: None,
                title: "重複標題".into(),
                notes: Some("第二項".into()),
            })
            .unwrap();
        let t3 = db
            .create_task(CreateTaskRequest { due: None,
                title: "第三項".into(),
                notes: None,
            })
            .unwrap();
        assert_ne!(t1.id, t2.id);

        // No-op edit preserves updated_at.
        let same_edit = db
            .update_task(UpdateTaskRequest { due: None,
                id: t1.id.clone(),
                title: Some("重複標題".into()),
                notes: Some("第一項".into()),
            })
            .unwrap();
        assert_eq!(same_edit.updated_at, t1.updated_at);

        // Partial edit updates only notes while preserving title.
        let edited = db
            .update_task(UpdateTaskRequest { due: None,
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
            db.update_task(UpdateTaskRequest { due: None,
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
        let project_id = Uuid::new_v4().to_string();
        let id = Uuid::new_v4().to_string();
        let ts = now();

        db.connection_mut()
            .execute(
                "INSERT INTO projects (id, name, status, created_at, updated_at) \
                 VALUES (?1, 'Work', 'active', ?2, ?2)",
                params![&project_id, &ts],
            )
            .unwrap();

        // Insert a rich v1 row covering all optional Phase 1/3 columns.
        db.connection_mut()
            .execute(
                "INSERT INTO tasks (\
                    id, title, raw_input, notes, project_id, urgency, status, planned_date, \
                    due_kind, original_due_date, original_due_at, due_timezone, reminder_at, \
                    reminder_timezone, reminder_revision, snoozed_until, source_namespace, \
                    source_id, source_revision, source_hash, source_text, source_provenance, \
                    source_state, created_at, updated_at\
                 ) VALUES (\
                    ?1, 'Original', 'Original !high @2026-12-20', 'Note', ?2, 'emergency', 'open', \
                    '2026-12-20', 'date', '2026-12-20', NULL, 'Asia/Hong_Kong', \
                    '2026-12-20T09:00:00.000Z', 'Asia/Hong_Kong', 3, '2026-12-20T09:15:00.000Z', \
                    'markdown:plan', 'item-1', 'rev-42', 'sha256:abc', '- [ ] Original', \
                    'plan.md:12', 'active', ?3, ?3\
                 )",
                params![&id, &project_id, &ts],
            )
            .unwrap();

        let edited = db
            .update_task(UpdateTaskRequest { due: None,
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
        db.set_task_completed(SetTaskCompletedRequest {
            id: id.clone(),
            completed: false,
        })
        .unwrap();
        let deleted = db
            .delete_task(DeleteTaskRequest { id: id.clone() })
            .unwrap();
        assert!(deleted.deleted);

        let preserved: (
            String,
            Option<String>,
            String,
            Option<String>,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            i64,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = db
            .connection_mut()
            .query_row(
                "SELECT raw_input, project_id, urgency, planned_date, due_kind, \
                 original_due_date, original_due_at, due_timezone, reminder_at, \
                 reminder_timezone, reminder_revision, snoozed_until, source_namespace, \
                 source_id, source_revision, source_hash, source_text, source_provenance, \
                 source_state FROM tasks WHERE id = ?1",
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
                        r.get(8)?,
                        r.get(9)?,
                        r.get(10)?,
                        r.get(11)?,
                        r.get(12)?,
                        r.get(13)?,
                        r.get(14)?,
                        r.get(15)?,
                        r.get(16)?,
                        r.get(17)?,
                        r.get(18)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(preserved.0, "Original !high @2026-12-20");
        assert_eq!(preserved.1.as_deref(), Some(project_id.as_str()));
        assert_eq!(preserved.2, "emergency");
        assert_eq!(preserved.3.as_deref(), Some("2026-12-20"));
        assert_eq!(preserved.4, "date");
        assert_eq!(preserved.5.as_deref(), Some("2026-12-20"));
        assert_eq!(preserved.6, None);
        assert_eq!(preserved.7.as_deref(), Some("Asia/Hong_Kong"));
        assert_eq!(preserved.8.as_deref(), Some("2026-12-20T09:00:00.000Z"));
        assert_eq!(preserved.9.as_deref(), Some("Asia/Hong_Kong"));
        assert_eq!(preserved.10, 3);
        assert_eq!(preserved.11.as_deref(), Some("2026-12-20T09:15:00.000Z"));
        assert_eq!(preserved.12.as_deref(), Some("markdown:plan"));
        assert_eq!(preserved.13.as_deref(), Some("item-1"));
        assert_eq!(preserved.14.as_deref(), Some("rev-42"));
        assert_eq!(preserved.15.as_deref(), Some("sha256:abc"));
        assert_eq!(preserved.16.as_deref(), Some("- [ ] Original"));
        assert_eq!(preserved.17.as_deref(), Some("plan.md:12"));
        assert_eq!(preserved.18.as_deref(), Some("active"));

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
                            .create_task(CreateTaskRequest { due: None,
                                title: format!("快速任務 w{worker}-{idx}"),
                                notes: Some(format!("批次 {worker}\n項目 {idx}")),
                            })
                            .unwrap()
                    };
                    if idx % 2 == 0 {
                        let mut guard = shared_clone.lock().unwrap();
                        guard
                            .update_task(UpdateTaskRequest { due: None,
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
            .create_task(CreateTaskRequest { due: None,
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
            .update_task(UpdateTaskRequest { due: None,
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
            ro.create_task(CreateTaskRequest { due: None,
                title: "RO create".into(),
                notes: None,
            })
            .unwrap_err()
            .code,
            TaskErrorCode::DatabaseError
        );
        assert_eq!(
            ro.update_task(UpdateTaskRequest { due: None,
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
            .create_task(CreateTaskRequest { due: None,
                title: "Blocked write".into(),
                notes: None,
            })
            .unwrap_err();
        assert_eq!(lock_err.code, TaskErrorCode::DatabaseError);
        blocker.execute_batch("ROLLBACK;").unwrap();
        drop(blocker);

        // 4. Incomplete v1 schema fixtures rejected with SchemaError BEFORE WAL mutation.
        // 4a. Missing tasks table despite schema_migrations=1.
        let incomplete_path = dir.path().join("incomplete-v1.db");
        let raw = Connection::open(&incomplete_path).unwrap();
        raw.execute_batch(
            "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT); \
             INSERT INTO schema_migrations VALUES (1, 'initial_phase1_schema', '2026-12-16T00:00:00.000Z');",
        )
        .unwrap();
        drop(raw);
        let before_bytes = std::fs::read(&incomplete_path).unwrap();
        let schema_err = match Database::open_for_tasks(&incomplete_path) {
            Ok(_) => panic!("expected incomplete v1 schema to be rejected"),
            Err(err) => err,
        };
        assert_eq!(schema_err.code, TaskErrorCode::SchemaError);
        assert_eq!(std::fs::read(&incomplete_path).unwrap(), before_bytes);

        // 4b. Partial tasks table (9 columns only, missing urgency/due_kind/reminder_revision)
        // and stub companion tables must be rejected without switching DELETE journal mode to WAL.
        let partial_path = dir.path().join("partial-v1-columns.db");
        let raw = Connection::open(&partial_path).unwrap();
        raw.execute_batch(
            "CREATE TABLE schema_migrations(version INTEGER); \
             INSERT INTO schema_migrations VALUES (1); \
             CREATE TABLE projects(id TEXT); \
             CREATE TABLE task_local_overrides(id TEXT); \
             CREATE TABLE reminder_deliveries(id TEXT); \
             CREATE TABLE app_settings(id TEXT); \
             CREATE TABLE tasks(id TEXT, title TEXT, raw_input TEXT, notes TEXT, status TEXT, \
               created_at TEXT, updated_at TEXT, completed_at TEXT, deleted_at TEXT);",
        )
        .unwrap();
        let initial_mode: String = raw
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(initial_mode.to_lowercase(), "delete");
        drop(raw);
        let partial_before_bytes = std::fs::read(&partial_path).unwrap();
        let partial_err = match Database::open_for_tasks(&partial_path) {
            Ok(_) => panic!("expected partial-column v1 schema to be rejected"),
            Err(err) => err,
        };
        assert_eq!(partial_err.code, TaskErrorCode::SchemaError);
        assert_eq!(std::fs::read(&partial_path).unwrap(), partial_before_bytes);
        assert!(!partial_path.with_extension("db-wal").exists());
        let ro_check =
            Connection::open_with_flags(&partial_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        let after_mode: String = ro_check
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(after_mode.to_lowercase(), "delete");
        drop(ro_check);

        // 4c. Full v1 tables but missing required index must also be rejected without mutating DB.
        let missing_idx_path = dir.path().join("missing-v1-index.db");
        let raw = Connection::open(&missing_idx_path).unwrap();
        raw.execute_batch(include_str!("schema-v1.sql")).unwrap();
        raw.execute(
            "INSERT INTO schema_migrations VALUES (1, 'initial_phase1_schema', '2026-12-16T00:00:00.000Z')",
            [],
        )
        .unwrap();
        raw.execute_batch("DROP INDEX idx_tasks_status_planned_date;")
            .unwrap();
        drop(raw);
        let idx_before_bytes = std::fs::read(&missing_idx_path).unwrap();
        let idx_err = match Database::open_for_tasks(&missing_idx_path) {
            Ok(_) => panic!("expected missing-index v1 schema to be rejected"),
            Err(err) => err,
        };
        assert_eq!(idx_err.code, TaskErrorCode::SchemaError);
        assert_eq!(std::fs::read(&missing_idx_path).unwrap(), idx_before_bytes);

        // 5. Unwritable path (parent is a regular file) fails cleanly with DatabaseError.
        let file_blocker = dir.path().join("not-a-dir");
        std::fs::write(&file_blocker, b"file").unwrap();
        let unwritable_err = match Database::open_for_tasks(&file_blocker.join("tasks.db")) {
            Ok(_) => panic!("expected unwritable path to fail"),
            Err(err) => err,
        };
        assert_eq!(unwritable_err.code, TaskErrorCode::DatabaseError);
    }

    #[test]
    fn handles_same_task_contention_across_threads() {
        let (_dir, path, mut db) = temp_db();
        let target = db
            .create_task(CreateTaskRequest { due: None,
                title: "共享任務".into(),
                notes: Some("初始備註".into()),
            })
            .unwrap();
        let shared = Arc::new(Mutex::new(db));
        let mut handles = Vec::new();
        for worker in 0..4 {
            let shared_clone = Arc::clone(&shared);
            let task_id = target.id.clone();
            handles.push(thread::spawn(move || {
                for step in 0..10 {
                    let mut guard = shared_clone.lock().unwrap();
                    guard
                        .update_task(UpdateTaskRequest { due: None,
                            id: task_id.clone(),
                            title: Some(format!("共享任務 w{worker}-{step}")),
                            notes: Some(format!("行1 w{worker}\n行2 {step}")),
                        })
                        .unwrap();
                    guard
                        .set_task_completed(SetTaskCompletedRequest {
                            id: task_id.clone(),
                            completed: step % 2 == 0,
                        })
                        .unwrap();
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        drop(shared);

        let mut reopened = Database::open_for_tasks(&path).unwrap();
        let listed = reopened.list_tasks(ListTasksRequest::default()).unwrap();
        assert_eq!(listed.total, 1);
        assert_eq!(listed.tasks[0].id, target.id);
        assert!(listed.tasks[0].title.starts_with("共享任務 w"));
        assert_eq!(listed.tasks[0].completed, listed.tasks[0].status == "done");
        assert_eq!(
            listed.tasks[0].completed,
            listed.tasks[0].completed_at.is_some()
        );
    }

    #[test]
    fn rejects_interrupted_wal_without_checkpointing_and_recovers_valid_wal() {
        use crate::database::sidecar_path;
        use rusqlite::config::DbConfig;

        let dir = tempfile::tempdir().unwrap();

        // 1. Rejected interrupted-WAL DB (missing required index committed in uncheckpointed WAL):
        //    must return SchemaError and leave main DB, -wal, and -shm byte-for-byte unchanged.
        let orphan_path = dir.path().join("orphan-interrupted.db");
        let wal_path = sidecar_path(&orphan_path, "-wal");
        let shm_path = sidecar_path(&orphan_path, "-shm");
        {
            let raw = Connection::open(&orphan_path).unwrap();
            raw.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
                .unwrap();
            raw.execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
                .unwrap();
            raw.execute_batch(include_str!("schema-v1.sql")).unwrap();
            raw.execute(
                "INSERT INTO schema_migrations VALUES (1, 'initial_phase1_schema', '2026-12-16T00:00:00.000Z')",
                [],
            )
            .unwrap();
            raw.execute_batch("DROP INDEX idx_tasks_status_planned_date;")
                .unwrap();
        }
        assert!(wal_path.exists(), "fixture must leave uncheckpointed WAL");
        let before_db = std::fs::read(&orphan_path).unwrap();
        let before_wal = std::fs::read(&wal_path).unwrap();
        assert!(
            before_wal.len() > before_db.len(),
            "expected uncheckpointed WAL frames larger than initial main DB"
        );
        let before_shm = shm_path.exists().then(|| std::fs::read(&shm_path).unwrap());

        let err = match Database::open_for_tasks(&orphan_path) {
            Ok(_) => panic!("expected interrupted incomplete WAL DB to be rejected"),
            Err(err) => err,
        };
        assert_eq!(err.code, TaskErrorCode::SchemaError);
        assert_eq!(
            std::fs::read(&orphan_path).unwrap(),
            before_db,
            "rejected interrupted WAL DB main file must not be checkpointed or mutated"
        );
        assert!(
            wal_path.exists(),
            "rejected interrupted WAL sidecar must not be removed"
        );
        assert_eq!(
            std::fs::read(&wal_path).unwrap(),
            before_wal,
            "rejected interrupted WAL sidecar bytes must remain unchanged"
        );
        assert_eq!(
            shm_path.exists().then(|| std::fs::read(&shm_path).unwrap()),
            before_shm,
            "rejected interrupted WAL -shm state must remain unchanged"
        );

        // Also test when -shm was absent before open (simulating orphaned DB + WAL pair only).
        if shm_path.exists() {
            std::fs::remove_file(&shm_path).unwrap();
        }
        let err_no_shm = match Database::open_for_tasks(&orphan_path) {
            Ok(_) => panic!("expected interrupted incomplete WAL DB without -shm to be rejected"),
            Err(err) => err,
        };
        assert_eq!(err_no_shm.code, TaskErrorCode::SchemaError);
        assert_eq!(std::fs::read(&orphan_path).unwrap(), before_db);
        assert_eq!(std::fs::read(&wal_path).unwrap(), before_wal);
        assert!(
            !shm_path.exists(),
            "rejecting orphaned DB + WAL must not create a -shm file"
        );

        // 2. Valid interrupted-WAL DB with committed task in uncheckpointed WAL must open,
        //    recover the task, and allow normal CRUD writes.
        let valid_path = dir.path().join("valid-interrupted.db");
        let valid_wal = sidecar_path(&valid_path, "-wal");
        let task_id = Uuid::new_v4().to_string();
        let ts = now();
        {
            let raw = Connection::open(&valid_path).unwrap();
            raw.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
                .unwrap();
            raw.execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
                .unwrap();
            raw.execute_batch(include_str!("schema-v1.sql")).unwrap();
            raw.execute(
                "INSERT INTO schema_migrations VALUES (1, 'initial_phase1_schema', ?1)",
                [&ts],
            )
            .unwrap();
            raw.execute(
                "INSERT INTO tasks (id, title, raw_input, notes, urgency, status, due_kind, \
                 reminder_revision, created_at, updated_at) \
                 VALUES (?1, '中斷前已提交的任務', '中斷前已提交的任務', '第一行\n第二行', \
                 'normal', 'open', 'none', 0, ?2, ?2)",
                params![&task_id, &ts],
            )
            .unwrap();
        }
        assert!(valid_wal.exists());

        let mut recovered = Database::open_for_tasks(&valid_path).unwrap();
        let listed = recovered.list_tasks(ListTasksRequest::default()).unwrap();
        assert_eq!(listed.total, 1);
        assert_eq!(listed.tasks[0].id, task_id);
        assert_eq!(listed.tasks[0].title, "中斷前已提交的任務");

        let created = recovered
            .create_task(CreateTaskRequest { due: None,
                title: "恢復後新增".into(),
                notes: None,
            })
            .unwrap();
        assert_eq!(created.title, "恢復後新增");
        assert_eq!(
            recovered
                .list_tasks(ListTasksRequest::default())
                .unwrap()
                .total,
            2
        );
    }

    #[test]
    fn supports_independent_connections_editing_disjoint_fields() {
        let (_dir, path, mut db_setup) = temp_db();
        let task = db_setup
            .create_task(CreateTaskRequest { due: None,
                title: "Initial title".into(),
                notes: Some("Initial notes".into()),
            })
            .unwrap();
        drop(db_setup);

        let path_a = path.clone();
        let path_b = path.clone();
        let id_a = task.id.clone();
        let id_b = task.id.clone();

        let thread_a = thread::spawn(move || {
            let mut conn = Database::open_for_tasks(&path_a).unwrap();
            for i in 0..20 {
                conn.update_task(UpdateTaskRequest { due: None,
                    id: id_a.clone(),
                    title: Some(format!("title-{i}")),
                    notes: None,
                })
                .unwrap();
            }
        });
        let thread_b = thread::spawn(move || {
            let mut conn = Database::open_for_tasks(&path_b).unwrap();
            for i in 0..20 {
                conn.update_task(UpdateTaskRequest { due: None,
                    id: id_b.clone(),
                    title: None,
                    notes: Some(format!("notes-{i}")),
                })
                .unwrap();
            }
        });
        thread_a.join().unwrap();
        thread_b.join().unwrap();

        let mut verify = Database::open_for_tasks(&path).unwrap();
        let listed = verify.list_tasks(ListTasksRequest::default()).unwrap();
        assert_eq!(listed.total, 1);
        assert_eq!(listed.tasks[0].title, "title-19");
        assert_eq!(listed.tasks[0].notes, "notes-19");
    }

    #[test]
    fn opens_cleanly_under_active_wal_writer_and_truncate_checkpoints() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("checkpoint-stress.db");
        {
            let mut db = Database::open_for_tasks(&path).unwrap();
            let conn = db.connection_mut();
            conn.execute_batch("PRAGMA wal_autocheckpoint = 0;")
                .unwrap();
            let tx = conn.transaction().unwrap();
            let payload = "x".repeat(8192);
            for n in 0..400 {
                tx.execute(
                    "INSERT INTO app_settings VALUES(?1, ?2, 'now')",
                    params![format!("bulk-{n}"), &payload],
                )
                .unwrap();
            }
            tx.commit().unwrap();
            let _: (i64, i64, i64) = conn
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .unwrap();
        }

        let stop = Arc::new(AtomicBool::new(false));
        let signal = Arc::clone(&stop);
        let writer_path = path.clone();
        let writer = thread::spawn(move || {
            let mut conn = Connection::open(&writer_path).unwrap();
            conn.busy_timeout(Duration::from_secs(5)).unwrap();
            conn.execute_batch("PRAGMA wal_autocheckpoint = 0;")
                .unwrap();
            let mut rounds = 0usize;
            while !signal.load(Ordering::Relaxed) && rounds < 40 {
                let tx = conn.transaction().unwrap();
                tx.execute("DELETE FROM app_settings WHERE key LIKE 'bulk-%'", [])
                    .unwrap();
                let payload = "y".repeat(if rounds % 2 == 0 { 16384 } else { 256 });
                for n in 0..400 {
                    tx.execute(
                        "INSERT INTO app_settings VALUES(?1, ?2, 'now')",
                        params![format!("bulk-{n}"), &payload],
                    )
                    .unwrap();
                }
                tx.commit().unwrap();
                let _: (i64, i64, i64) = conn
                    .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .unwrap();
                rounds += 1;
            }
            rounds
        });

        for iter in 0..40 {
            let mut opened = Database::open_for_tasks(&path)
                .unwrap_or_else(|e| panic!("concurrent open {iter} failed: {e:?}"));
            let listed = opened.list_tasks(ListTasksRequest::default()).unwrap();
            assert_eq!(listed.schema_version, 1);
        }

        stop.store(true, Ordering::Relaxed);
        let rounds = writer.join().unwrap();
        assert!(rounds > 0, "expected writer to complete checkpoint rounds");

        let mut verify = Database::open_for_tasks(&path).unwrap();
        let integrity: String = verify
            .connection_mut()
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(integrity, "ok");
    }

    #[test]
    fn handles_simultaneous_first_open_initialization_across_threads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("concurrent-init.db");
        let barrier = Arc::new(std::sync::Barrier::new(4));

        let mut handles = Vec::new();
        for idx in 0..4 {
            let p = path.clone();
            let b = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b.wait();
                let mut db = Database::open_for_tasks(&p).unwrap();
                db.create_task(CreateTaskRequest { due: None,
                    title: format!("同時初始化任務 {idx}"),
                    notes: None,
                })
                .unwrap()
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }

        let mut verify = Database::open_for_tasks(&path).unwrap();
        let listed = verify.list_tasks(ListTasksRequest::default()).unwrap();
        assert_eq!(listed.total, 4);
    }

    #[test]
    fn handles_simultaneous_quiescent_wal_opens_valid_and_invalid() {
        use crate::database::sidecar_path;
        use rusqlite::config::DbConfig;
        use std::sync::Barrier;

        let dir = tempfile::tempdir().unwrap();

        // 1. Valid multi-megabyte quiescent WAL+SHM database opened by 4 simultaneous threads
        //    across repeated rounds (reproducing Windows os error 33 header-read contention).
        for round in 0..4 {
            let path = dir.path().join(format!("quiescent-valid-{round}.db"));
            {
                let mut conn = Connection::open(&path).unwrap();
                conn.execute_batch(include_str!("schema-v1.sql")).unwrap();
                conn.execute_batch(
                    "INSERT INTO schema_migrations VALUES (1, 'initial_phase1_schema', 'now'); \
                     PRAGMA journal_mode = WAL; \
                     PRAGMA wal_autocheckpoint = 0;",
                )
                .unwrap();
                let tx = conn.transaction().unwrap();
                let payload = "x".repeat(32768);
                for n in 0..256 {
                    tx.execute(
                        "INSERT INTO app_settings VALUES (?1, ?2, 'now')",
                        params![format!("bulk-{n}"), &payload],
                    )
                    .unwrap();
                }
                tx.commit().unwrap();
                let _: (i64, i64, i64) = conn
                    .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .unwrap();
                conn.execute(
                    "INSERT INTO app_settings VALUES ('last', 'uncheckpointed', 'now')",
                    [],
                )
                .unwrap();
                conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
                    .unwrap();
            }

            let barrier = Arc::new(Barrier::new(4));
            let mut handles = Vec::new();
            for worker in 0..4 {
                let p = path.clone();
                let b = Arc::clone(&barrier);
                handles.push(thread::spawn(move || {
                    b.wait();
                    let mut db = Database::open_for_tasks(&p)
                        .unwrap_or_else(|e| panic!("round {round} worker {worker} failed: {e:?}"));
                    db.create_task(CreateTaskRequest { due: None,
                        title: format!("靜止並發 r{round}-w{worker}"),
                        notes: None,
                    })
                    .unwrap();
                }));
            }
            for handle in handles {
                handle.join().unwrap();
            }

            let mut verify = Database::open_for_tasks(&path).unwrap();
            assert_eq!(
                verify
                    .list_tasks(ListTasksRequest::default())
                    .unwrap()
                    .total,
                4
            );
            let integrity: String = verify
                .connection_mut()
                .query_row("PRAGMA integrity_check", [], |r| r.get(0))
                .unwrap();
            assert_eq!(integrity, "ok");
        }

        // 2. Invalid quiescent WAL+SHM database opened by 4 simultaneous threads: all 4 must
        //    return SchemaError and leave main DB, -wal, and -shm byte-for-byte unchanged.
        let bad_path = dir.path().join("quiescent-invalid.db");
        let bad_wal = sidecar_path(&bad_path, "-wal");
        let bad_shm = sidecar_path(&bad_path, "-shm");
        {
            let conn = Connection::open(&bad_path).unwrap();
            conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
                .unwrap();
            conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
                .unwrap();
            conn.execute_batch(include_str!("schema-v1.sql")).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations VALUES (1, 'initial_phase1_schema', 'now')",
                [],
            )
            .unwrap();
            conn.execute_batch("DROP INDEX idx_tasks_status_planned_date;")
                .unwrap();
        }
        let before_db = std::fs::read(&bad_path).unwrap();
        let before_wal = std::fs::read(&bad_wal).unwrap();
        let before_shm = bad_shm.exists().then(|| std::fs::read(&bad_shm).unwrap());

        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let p = bad_path.clone();
            let b = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b.wait();
                match Database::open_for_tasks(&p) {
                    Ok(_) => panic!("expected invalid quiescent WAL DB to be rejected"),
                    Err(err) => err.code,
                }
            }));
        }
        for handle in handles {
            assert_eq!(handle.join().unwrap(), TaskErrorCode::SchemaError);
        }
        assert_eq!(std::fs::read(&bad_path).unwrap(), before_db);
        assert_eq!(std::fs::read(&bad_wal).unwrap(), before_wal);
        assert_eq!(
            bad_shm.exists().then(|| std::fs::read(&bad_shm).unwrap()),
            before_shm
        );
    }

    #[cfg(windows)]
    #[test]
    fn fails_fast_with_permission_error_on_permanent_sidecar_acl_denial() {
        use crate::database::sidecar_path;
        use rusqlite::config::DbConfig;
        use std::{fs::File, path::PathBuf, process::Command, time::Instant};

        struct RestoreAclGuard {
            path: PathBuf,
            acl_sid: String,
        }
        impl Drop for RestoreAclGuard {
            fn drop(&mut self) {
                let _ = Command::new("icacls")
                    .arg(&self.path)
                    .args(["/remove:d", &self.acl_sid])
                    .output();
            }
        }

        let whoami = Command::new("whoami")
            .args(["/user", "/fo", "csv", "/nh"])
            .output()
            .expect("whoami /user should succeed");
        assert!(whoami.status.success());
        let line = String::from_utf8_lossy(&whoami.stdout);
        let sid = line
            .trim()
            .rsplit(',')
            .next()
            .expect("whoami CSV should contain SID")
            .trim_matches('"')
            .to_owned();
        assert!(sid.starts_with("S-1-"), "unexpected SID format");

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("perm-shm.db");
        drop(Database::open_for_tasks(&path).unwrap());
        {
            let conn = Connection::open(&path).unwrap();
            conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
                .unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL; \
                 INSERT INTO app_settings VALUES ('perm-sentinel', 'committed', 'now');",
            )
            .unwrap();
        }
        let shm = sidecar_path(&path, "-shm");
        let wal = sidecar_path(&path, "-wal");
        assert!(shm.exists());
        let before_db = std::fs::read(&path).unwrap();
        let before_wal = std::fs::read(&wal).unwrap();

        let acl_sid = format!("*{sid}");
        let deny_rule = format!("{acl_sid}:(R)");
        let deny = Command::new("icacls")
            .arg(&shm)
            .args(["/deny", &deny_rule])
            .output()
            .expect("icacls /deny should execute");
        assert!(
            deny.status.success(),
            "icacls /deny failed: {}",
            String::from_utf8_lossy(&deny.stderr)
        );
        let _restore = RestoreAclGuard {
            path: shm.clone(),
            acl_sid,
        };

        assert_eq!(
            File::open(&shm).unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );

        let started = Instant::now();
        let err = match Database::open_for_tasks(&path) {
            Ok(_) => panic!("expected permanent SHM ACL denial to fail"),
            Err(err) => err,
        };
        let elapsed = started.elapsed();

        assert_eq!(err.code, TaskErrorCode::DatabaseError);
        assert!(
            elapsed < Duration::from_secs(2),
            "permanent sidecar ACL denial must fail fast, took {elapsed:?}"
        );
        assert!(
            err.message.contains("Permission denied") && err.message.contains("-shm"),
            "expected preserved sidecar permission error, got: {}",
            err.message
        );
        assert!(
            !err.message.contains("remained locked"),
            "must not mask permanent ACL denial as lock contention: {}",
            err.message
        );
        assert_eq!(std::fs::read(&path).unwrap(), before_db);
        assert_eq!(std::fs::read(&wal).unwrap(), before_wal);
    }

    #[test]
    fn bounds_queued_openers_within_single_coordination_deadline() {
        use std::{fs::File, time::Instant};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("queued-timeout.db");
        drop(Database::open_for_tasks(&path).unwrap());

        let holder = File::open(&path).unwrap();
        holder.lock().unwrap();

        let mut handles = Vec::new();
        for worker in 0..2 {
            let p = path.clone();
            handles.push(thread::spawn(move || {
                let started = Instant::now();
                let err = match Database::open_for_tasks(&p) {
                    Ok(_) => panic!("worker {worker} unexpectedly opened exclusively locked DB"),
                    Err(err) => err,
                };
                (worker, started.elapsed(), err)
            }));
            thread::sleep(Duration::from_millis(100));
        }

        for handle in handles {
            let (worker, elapsed, err) = handle.join().unwrap();
            assert_eq!(err.code, TaskErrorCode::DatabaseError);
            assert!(
                elapsed <= Duration::from_secs(6),
                "worker {worker} exceeded unified 5s coordination deadline: {elapsed:?}"
            );
        }
        drop(holder);

        // Once the external lock is released, opening must succeed immediately.
        assert!(Database::open_for_tasks(&path).is_ok());
    }

    #[test]
    fn supports_due_time_create_edit_preserve_clear_and_validation() {
        let (_dir, _path, mut db) = temp_db();

        // Create without due -> none (no invented midnight/default)
        let plain = db
            .create_task(CreateTaskRequest {
                title: "No deadline".into(),
                notes: None,
                due: None,
            })
            .unwrap();
        assert_eq!(plain.due_kind, "none");
        assert_eq!(plain.original_due_date, None);
        assert_eq!(plain.original_due_at, None);
        assert_eq!(plain.due_timezone, None);

        // Set timed due via update_task (normalized to UTC millis)
        let with_due = db
            .update_task(UpdateTaskRequest {
                id: plain.id.clone(),
                title: None,
                notes: None,
                due: Some(TaskDueInput {
                    due_kind: "instant".into(),
                    original_due_date: None,
                    original_due_at: Some("2026-12-31T18:30:00+08:00".into()),
                    due_timezone: Some("Asia/Taipei".into()),
                }),
            })
            .unwrap();
        assert_eq!(with_due.due_kind, "instant");
        assert_eq!(
            with_due.original_due_at.as_deref(),
            Some("2026-12-31T10:30:00.000Z")
        );
        assert_eq!(with_due.due_timezone.as_deref(), Some("Asia/Taipei"));

        // Editing title/notes only and toggling completion must preserve due fields
        let renamed = db
            .update_task(UpdateTaskRequest {
                id: plain.id.clone(),
                title: Some("Renamed with due".into()),
                notes: Some("Keep deadline".into()),
                due: None,
            })
            .unwrap();
        assert_eq!(
            renamed.original_due_at.as_deref(),
            Some("2026-12-31T10:30:00.000Z")
        );
        let done = db
            .set_task_completed(SetTaskCompletedRequest {
                id: plain.id.clone(),
                completed: true,
            })
            .unwrap();
        assert_eq!(
            done.original_due_at.as_deref(),
            Some("2026-12-31T10:30:00.000Z")
        );

        // Clearing due explicitly resets all due columns
        let cleared = db
            .update_task(UpdateTaskRequest {
                id: plain.id.clone(),
                title: None,
                notes: None,
                due: Some(TaskDueInput {
                    due_kind: "none".into(),
                    original_due_date: None,
                    original_due_at: None,
                    due_timezone: None,
                }),
            })
            .unwrap();
        assert_eq!(cleared.due_kind, "none");
        assert_eq!(cleared.original_due_at, None);
        assert_eq!(cleared.original_due_date, None);
        assert_eq!(cleared.due_timezone, None);

        // Invalid combinations rejected
        assert_eq!(
            db.create_task(CreateTaskRequest {
                title: "Bad".into(),
                notes: None,
                due: Some(TaskDueInput {
                    due_kind: "instant".into(),
                    original_due_date: Some("2026-12-31".into()),
                    original_due_at: Some("2026-12-31T10:30:00.000Z".into()),
                    due_timezone: None,
                }),
            })
            .unwrap_err()
            .code,
            TaskErrorCode::ValidationError
        );
        // P2-3: Invalid traversal / malformed dueTimezone rejected
        for bad_tz in ["../../../etc/passwd", "/UTC", "Asia//Taipei", "UTC ", "a/b/c/d"] {
            assert_eq!(
                db.create_task(CreateTaskRequest {
                    title: "Bad tz".into(),
                    notes: None,
                    due: Some(TaskDueInput {
                        due_kind: "instant".into(),
                        original_due_date: None,
                        original_due_at: Some("2026-12-31T10:30:00.000Z".into()),
                        due_timezone: Some(bad_tz.into()),
                    }),
                })
                .unwrap_err()
                .code,
                TaskErrorCode::ValidationError,
                "should reject timezone {bad_tz}"
            );
        }
    }

    #[test]
    fn bounds_delete_to_wal_activation_within_remaining_open_deadline() {
        use std::{sync::Barrier, time::Instant};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("delete-to-wal-deadline.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(include_str!("schema-v1.sql")).unwrap();
            conn.execute_batch(
                "INSERT INTO schema_migrations VALUES (1, 'initial_phase1_schema', 'now');",
            )
            .unwrap();
        }

        // Active SHARED reader blocks switching from DELETE journal mode to WAL.
        let reader = Connection::open(&path).unwrap();
        reader
            .execute_batch("BEGIN; SELECT COUNT(*) FROM schema_migrations;")
            .unwrap();

        // Separate RESERVED writer consumes ~2.5s of the 5s open coordination budget first.
        let barrier = Arc::new(Barrier::new(2));
        let writer_barrier = Arc::clone(&barrier);
        let writer_path = path.clone();
        let writer = thread::spawn(move || {
            let conn = Connection::open(&writer_path).unwrap();
            conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
            writer_barrier.wait();
            thread::sleep(Duration::from_millis(2500));
            conn.execute_batch("ROLLBACK;").unwrap();
        });

        barrier.wait();
        let started = Instant::now();
        let err = match Database::open_for_tasks(&path) {
            Ok(_) => panic!("expected WAL activation under active reader to time out"),
            Err(err) => err,
        };
        let elapsed = started.elapsed();

        reader.execute_batch("ROLLBACK;").unwrap();
        writer.join().unwrap();

        assert_eq!(err.code, TaskErrorCode::DatabaseError);
        assert!(
            err.message.contains("WAL mode"),
            "expected WAL mode activation error, got: {}",
            err.message
        );
        assert!(
            elapsed <= Duration::from_secs(6),
            "DELETE-to-WAL activation exceeded unified 5s open deadline: {elapsed:?}"
        );

        let integrity: String = reader
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(integrity, "ok");
        drop(reader);

        // Once readers release, opening switches cleanly to WAL.
        assert!(Database::open_for_tasks(&path).is_ok());
    }
}
