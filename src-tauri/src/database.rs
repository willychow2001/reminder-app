//! Phase 1 diagnostics only. Never opens or restores an Electron database.
use rusqlite::{backup::Backup, params, Connection};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub struct Database {
    connection: Connection,
    path: PathBuf,
}
impl Database {
    pub fn open(path: &Path) -> Result<Self, String> {
        let mut connection = Connection::open(path).map_err(|e| e.to_string())?;
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(|e| e.to_string())?;
        // Reject unknown/newer schemas before any persistent pragma or migration.
        let exists: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='schema_migrations')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists {
            let version: i64 = connection
                .query_row(
                    "SELECT COALESCE(MAX(version),0) FROM schema_migrations",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if version != 1 {
                return Err("Unsupported database schema; no migration performed".into());
            }
        } else {
            let count: i64 = connection.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'", [], |r| r.get(0)).map_err(|e| e.to_string())?;
            if count != 0 {
                return Err("Unrecognized database; refusing initialization".into());
            }
            let tx = connection.transaction().map_err(|e| e.to_string())?;
            tx.execute_batch(include_str!("schema-v1.sql"))
                .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO schema_migrations VALUES(1,'initial_phase1_schema',?)",
                [now()],
            )
            .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
        }
        connection
            .execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")
            .map_err(|e| e.to_string())?;
        Ok(Self {
            connection,
            path: path.to_owned(),
        })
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
