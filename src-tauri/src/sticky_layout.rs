//! Per-task sticky window geometry in the existing SQLite settings table.

use crate::database::now;
use crate::sticky::{compute_cascade_position_physical, STICKY_MIN_HEIGHT, STICKY_MIN_WIDTH};
use crate::tasks::validate_task_id;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Runtime, WebviewWindow};

const KEY_PREFIX: &str = "sticky_layout_v1:";
const VERSION: u8 = 1;
const MAX_BYTES: usize = 256;
const MAX_DIP: f64 = 1200.0;
const DEBOUNCE: Duration = Duration::from_millis(450);
const RETRY_DELAYS_MS: [u64; 4] = [500, 1000, 2000, 4000];

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StickyLayout {
    version: u8,
    x: i32,
    y: i32,
    logical_width: f64,
    logical_height: f64,
}

impl StickyLayout {
    fn valid(self) -> bool {
        self.version == VERSION
            && (-29_999..=100_000).contains(&self.x)
            && (-29_999..=100_000).contains(&self.y)
            && (STICKY_MIN_WIDTH..=MAX_DIP).contains(&self.logical_width)
            && (STICKY_MIN_HEIGHT..=MAX_DIP).contains(&self.logical_height)
    }

    pub fn capture<R: Runtime>(window: &WebviewWindow<R>) -> Option<Self> {
        if !is_normal_window(window)? {
            return None;
        }
        let position = window.outer_position().ok()?;
        let size = window.inner_size().ok()?;
        let scale = window.scale_factor().ok()?;
        let layout = Self {
            version: VERSION,
            x: position.x,
            y: position.y,
            // Native pixel rounding can put an exact minimum a fraction below its DIP value.
            logical_width: (f64::from(size.width) / scale).round().min(MAX_DIP),
            logical_height: (f64::from(size.height) / scale).round().min(MAX_DIP),
        };
        (layout.valid() && is_normal_window(window)?).then_some(layout)
    }
}

#[cfg(windows)]
fn is_normal_window<R: Runtime>(window: &WebviewWindow<R>) -> Option<bool> {
    use windows::Win32::{
        Foundation::RECT,
        UI::WindowsAndMessaging::{
            GetWindowPlacement, GetWindowRect, IsIconic, IsWindowVisible, IsZoomed, SW_SHOWNORMAL,
            WINDOWPLACEMENT,
        },
    };
    let hwnd = window.hwnd().ok()?;
    let mut placement = WINDOWPLACEMENT {
        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    let mut current = RECT::default();
    // The HWND is owned by this window. Query Windows rather than Tao's cached state.
    unsafe {
        if IsIconic(hwnd).as_bool() || IsZoomed(hwnd).as_bool() || !IsWindowVisible(hwnd).as_bool()
        {
            return Some(false);
        }
        GetWindowPlacement(hwnd, &mut placement).ok()?;
        GetWindowRect(hwnd, &mut current).ok()?;
    }
    let normal = placement.rcNormalPosition;
    // Placement uses workspace coordinates for this window. Compare dimensions
    // only, to reject an intermediate frame during native show-state transitions.
    Some(
        placement.showCmd == SW_SHOWNORMAL.0 as u32
            && current.right - current.left == normal.right - normal.left
            && current.bottom - current.top == normal.bottom - normal.top,
    )
}

#[cfg(not(windows))]
fn is_normal_window<R: Runtime>(window: &WebviewWindow<R>) -> Option<bool> {
    Some(!window.is_minimized().ok()? && !window.is_maximized().ok()? && window.is_visible().ok()?)
}

pub fn read(conn: &Connection, id: &str) -> rusqlite::Result<Option<StickyLayout>> {
    let value = conn.query_row(
        "SELECT value_json FROM app_settings WHERE key = ?1 AND length(CAST(value_json AS BLOB)) <= ?2",
        params![format!("{KEY_PREFIX}{id}"), MAX_BYTES as i64],
        |row| row.get::<_, String>(0),
    ).optional();
    match value {
        Ok(value) => Ok(value
            .and_then(|json| serde_json::from_str::<StickyLayout>(&json).ok())
            .filter(|layout| layout.valid())),
        Err(
            rusqlite::Error::InvalidColumnType(..) | rusqlite::Error::FromSqlConversionFailure(..),
        ) => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn write(conn: &Connection, id: &str, layout: StickyLayout) -> rusqlite::Result<()> {
    if validate_task_id(id).is_err() || !layout.valid() {
        return Ok(());
    }
    let json = serde_json::to_string(&layout).expect("validated layout contains finite values");
    // Check the durable row in the same statement so a late timer cannot restore deleted settings.
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ?4 AND deleted_at IS NULL)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
         WHERE app_settings.value_json != excluded.value_json",
        params![format!("{KEY_PREFIX}{id}"), json, now(), id],
    )?;
    Ok(())
}

pub fn remove(conn: &Connection, id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM app_settings WHERE key = ?1",
        [format!("{KEY_PREFIX}{id}")],
    )?;
    Ok(())
}

#[derive(Default, Debug)]
pub struct LayoutQueue(Mutex<PendingLayouts>);

#[derive(Default, Debug)]
struct PendingLayouts {
    by_id: HashMap<String, StickyLayout>,
    deadline: Option<Instant>,
    retry: usize,
}

impl LayoutQueue {
    /// Returns true only when the caller needs to start a debounce worker.
    pub fn queue(&self, id: String, layout: StickyLayout) -> bool {
        let mut pending = self.0.lock().expect("sticky layout queue");
        let start_worker = pending.deadline.is_none();
        pending.by_id.insert(id, layout);
        pending.deadline = Some(Instant::now() + DEBOUNCE);
        pending.retry = 0;
        start_worker
    }

    pub fn discard(&self, id: &str) {
        self.0.lock().expect("sticky layout queue").by_id.remove(id);
    }

    pub fn pending(&self, id: &str) -> Option<StickyLayout> {
        self.0
            .lock()
            .expect("sticky layout queue")
            .by_id
            .get(id)
            .copied()
    }

    /// Called with the task database mutex already held, including on window close.
    pub fn flush(&self, conn: &Connection, id: Option<&str>) {
        let batch = {
            let mut pending = self.0.lock().expect("sticky layout queue");
            match id {
                Some(id) => pending
                    .by_id
                    .remove(id)
                    .map(|layout| (id.to_owned(), layout))
                    .into_iter()
                    .collect(),
                None => std::mem::take(&mut pending.by_id),
            }
        };
        self.write_batch(conn, batch);
    }

    /// The database lock serializes timer writes, close flushes, and task deletion.
    pub fn tick(&self, conn: &Connection) -> Option<Duration> {
        let (deadline, batch) = {
            let mut pending = self.0.lock().expect("sticky layout queue");
            let deadline = pending.deadline?;
            let delay = deadline.saturating_duration_since(Instant::now());
            if !delay.is_zero() {
                return Some(delay);
            }
            (deadline, std::mem::take(&mut pending.by_id))
        };
        self.write_batch(conn, batch);
        let mut pending = self.0.lock().expect("sticky layout queue");
        let now = Instant::now();
        // Captures during SQLite I/O share this worker and get a fresh debounce.
        if pending.deadline != Some(deadline) {
            return pending
                .deadline
                .map(|next| next.saturating_duration_since(now));
        }
        if !pending.by_id.is_empty() {
            if let Some(ms) = RETRY_DELAYS_MS.get(pending.retry) {
                let delay = Duration::from_millis(*ms);
                pending.retry += 1;
                pending.deadline = Some(now + delay);
                return Some(delay);
            }
        }
        pending.deadline = None;
        None
    }

    fn write_batch(&self, conn: &Connection, batch: HashMap<String, StickyLayout>) {
        for (id, layout) in batch {
            if let Err(err) = write(conn, &id, layout) {
                eprintln!("Could not persist sticky layout: {err}");
                self.0
                    .lock()
                    .expect("sticky layout queue")
                    .by_id
                    .entry(id)
                    .or_insert(layout);
            }
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct WorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

impl WorkArea {
    pub fn from_monitor(monitor: &tauri::Monitor) -> Self {
        let area = monitor.work_area();
        Self {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width,
            height: area.size.height,
            scale: monitor.scale_factor(),
        }
    }

    fn overlap(self, layout: StickyLayout) -> i64 {
        let (x, y) = (i64::from(self.x), i64::from(self.y));
        let (left, top) = (i64::from(layout.x), i64::from(layout.y));
        let right = left + (layout.logical_width * self.scale).round() as i64;
        let bottom = top + (layout.logical_height * self.scale).round() as i64;
        let w = (right.min(x + i64::from(self.width)) - left.max(x)).max(0);
        let h = (bottom.min(y + i64::from(self.height)) - top.max(y)).max(0);
        w.saturating_mul(h)
    }

    pub fn clamp(self, x: i32, y: i32, outer_width: u32, outer_height: u32) -> (i32, i32) {
        let max_x = i64::from(self.x) + i64::from(self.width.saturating_sub(outer_width));
        let max_y = i64::from(self.y) + i64::from(self.height.saturating_sub(outer_height));
        (
            i64::from(x).clamp(i64::from(self.x), max_x.min(i64::from(i32::MAX))) as i32,
            i64::from(y).clamp(i64::from(self.y), max_y.min(i64::from(i32::MAX))) as i32,
        )
    }

    pub fn inner_size(
        self,
        layout: StickyLayout,
        frame_width: u32,
        frame_height: u32,
    ) -> (u32, u32) {
        (
            ((layout.logical_width * self.scale).round() as u32)
                .min(self.width.saturating_sub(frame_width))
                .max(1),
            ((layout.logical_height * self.scale).round() as u32)
                .min(self.height.saturating_sub(frame_height))
                .max(1),
        )
    }
}

pub fn restore(
    layout: StickyLayout,
    monitors: &[WorkArea],
    fallback: WorkArea,
    slot: usize,
) -> (WorkArea, i32, i32) {
    if let Some(area) = monitors
        .iter()
        .copied()
        .filter(|area| area.overlap(layout) > 0)
        .max_by_key(|area| area.overlap(layout))
    {
        return (area, layout.x, layout.y);
    }
    let (x, y) = compute_cascade_position_physical(
        fallback.x,
        fallback.y,
        fallback.width,
        fallback.height,
        fallback.scale,
        slot,
    );
    (fallback, x, y)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{database::Database, tasks};
    use std::path::Path;

    fn layout(x: i32, y: i32) -> StickyLayout {
        StickyLayout {
            version: VERSION,
            x,
            y,
            logical_width: 400.0,
            logical_height: 320.0,
        }
    }

    fn area(x: i32, y: i32, width: u32, height: u32, scale: f64) -> WorkArea {
        WorkArea {
            x,
            y,
            width,
            height,
            scale,
        }
    }

    fn create_task(db: &mut Database) -> String {
        db.create_task(tasks::CreateTaskRequest {
            title: "Sticky layout test".into(),
            notes: None,
            due: None,
        })
        .unwrap()
        .id
    }

    #[test]
    fn restores_negative_origins_and_clamps_to_target_dpi_work_area() {
        let primary = area(0, 0, 1920, 1000, 1.0);
        let left = area(-1920, -200, 1920, 1040, 1.5);
        let saved = layout(-1910, 550);
        let (target, x, y) = restore(saved, &[primary, left], primary, 0);
        assert_eq!(target.x, -1920);
        assert_eq!(target.inner_size(saved, 16, 16), (600, 480));
        assert_eq!(target.clamp(x, y, 616, 496), (-1910, 344));
        let changed_dpi = area(-1920, -200, 1920, 1040, 2.0);
        let (target, x, y) = restore(saved, &[primary, changed_dpi], primary, 0);
        assert_eq!(target.inner_size(saved, 20, 20), (800, 640));
        assert_eq!(target.clamp(x, y, 820, 660), (-1910, 180));
    }

    #[test]
    fn falls_back_after_monitor_removal_and_fits_small_work_area() {
        let fallback = area(0, 30, 350, 255, 1.25);
        let saved = layout(6000, 80);
        let (target, x, y) = restore(saved, &[fallback], fallback, 7);
        assert_eq!(target.inner_size(saved, 18, 15), (332, 240));
        assert_eq!(target.clamp(x, y, 350, 255), (0, 30));
        assert!(!layout(-32000, -32000).valid());
        assert!(!layout(i32::MAX, 20).valid());
    }

    #[test]
    fn settings_survive_reopen_and_deleted_tasks_cannot_be_resurrected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layout.db");
        let mut db = Database::open(&path).unwrap();
        let id = create_task(&mut db);
        let other = create_task(&mut db);
        let saved = layout(-1500, 100);
        write(db.connection_mut(), &id, saved).unwrap();
        assert_eq!(read(db.connection_mut(), &other).unwrap(), None);
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(read(db.connection_mut(), &id).unwrap(), Some(saved));
        db.delete_task(tasks::DeleteTaskRequest { id: id.clone() })
            .unwrap();
        assert_eq!(read(db.connection_mut(), &id).unwrap(), None);
        write(db.connection_mut(), &id, saved).unwrap();
        write(db.connection_mut(), "not-a-task", saved).unwrap();
        assert_eq!(
            db.connection_mut()
                .query_row("SELECT COUNT(*) FROM app_settings", [], |row| row
                    .get::<_, i64>(0),)
                .unwrap(),
            0
        );
    }

    #[test]
    fn malformed_geometry_falls_back_and_can_be_replaced() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let id = create_task(&mut db);
        let key = format!("{KEY_PREFIX}{id}");
        let valid = layout(100, 90);
        for value in [
            "{".to_owned(),
            "a".repeat(MAX_BYTES + 1),
            r#"{"version":2,"x":1,"y":2,"logicalWidth":300,"logicalHeight":308}"#.into(),
            r#"{"version":1,"x":1,"y":2,"logicalWidth":9999999,"logicalHeight":308}"#.into(),
            r#"{"version":1,"x":1,"y":2,"logicalWidth":300,"logicalHeight":308,"extra":true}"#
                .into(),
        ] {
            db.connection_mut()
                .execute(
                    "INSERT OR REPLACE INTO app_settings VALUES (?1, ?2, 'now')",
                    params![key, value],
                )
                .unwrap();
            assert_eq!(read(db.connection_mut(), &id).unwrap(), None);
            write(db.connection_mut(), &id, valid).unwrap();
            assert_eq!(read(db.connection_mut(), &id).unwrap(), Some(valid));
        }
    }

    #[test]
    fn debounces_and_close_flushes_latest_geometry_without_waiting() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let id = create_task(&mut db);
        let other = create_task(&mut db);
        let queue = LayoutQueue::default();
        let latest = layout(42, 84);
        assert!(queue.queue(id.clone(), layout(10, 20)));
        assert!(!queue.queue(id.clone(), latest));
        assert!(!queue.queue(other.clone(), layout(50, 60)));
        assert!(queue.tick(db.connection_mut()).is_some());
        assert_eq!(read(db.connection_mut(), &id).unwrap(), None);
        queue.flush(db.connection_mut(), Some(&id));
        assert_eq!(read(db.connection_mut(), &id).unwrap(), Some(latest));
        assert_eq!(read(db.connection_mut(), &other).unwrap(), None);
        queue.0.lock().unwrap().deadline = Some(Instant::now());
        assert_eq!(queue.tick(db.connection_mut()), None);
        assert_eq!(
            read(db.connection_mut(), &other).unwrap(),
            Some(layout(50, 60))
        );
    }

    #[test]
    fn failed_writes_back_off_keep_latest_and_stop_after_the_retry_budget() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let id = create_task(&mut db);
        let conn = db.connection_mut();
        let old = layout(20, 40);
        let latest = layout(70, 80);
        write(conn, &id, old).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER reject_layout BEFORE UPDATE ON app_settings
             BEGIN SELECT RAISE(ABORT, 'temporary failure'); END;",
        )
        .unwrap();
        let queue = LayoutQueue::default();
        let expire = || queue.0.lock().unwrap().deadline = Some(Instant::now());
        assert!(queue.queue(id.clone(), layout(50, 60)));
        queue.flush(conn, Some(&id));
        assert!(!queue.queue(id.clone(), latest));
        for delay in RETRY_DELAYS_MS {
            expire();
            assert_eq!(queue.tick(conn), Some(Duration::from_millis(delay)));
        }
        expire();
        assert_eq!(queue.tick(conn), None);
        assert_eq!(queue.pending(&id), Some(latest));
        assert_eq!(read(conn, &id).unwrap(), Some(old));
        conn.execute_batch("DROP TRIGGER reject_layout").unwrap();
        // A subsequent geometry event starts a new worker after exhaustion.
        assert!(queue.queue(id.clone(), latest));
        expire();
        assert_eq!(queue.tick(conn), None);
        assert_eq!(queue.pending(&id), None);
        assert_eq!(read(conn, &id).unwrap(), Some(latest));
    }

    #[test]
    fn retry_recovers_without_a_new_event_and_does_not_recreate_deleted_geometry() {
        let mut db = Database::open(Path::new(":memory:")).unwrap();
        let active = create_task(&mut db);
        let deleted = create_task(&mut db);
        let old = layout(20, 40);
        let latest = layout(70, 80);
        let queue = LayoutQueue::default();
        for id in [&active, &deleted] {
            write(db.connection_mut(), id, old).unwrap();
            queue.queue(id.clone(), latest);
        }
        db.connection_mut()
            .execute_batch(
                "CREATE TRIGGER reject_layout BEFORE UPDATE ON app_settings
             BEGIN SELECT RAISE(ABORT, 'temporary failure'); END;",
            )
            .unwrap();
        queue.0.lock().unwrap().deadline = Some(Instant::now());
        assert_eq!(
            queue.tick(db.connection_mut()),
            Some(Duration::from_millis(500))
        );
        db.delete_task(tasks::DeleteTaskRequest {
            id: deleted.clone(),
        })
        .unwrap();
        db.connection_mut()
            .execute_batch("DROP TRIGGER reject_layout")
            .unwrap();
        queue.0.lock().unwrap().deadline = Some(Instant::now());
        assert_eq!(queue.tick(db.connection_mut()), None);
        assert_eq!(read(db.connection_mut(), &active).unwrap(), Some(latest));
        assert_eq!(read(db.connection_mut(), &deleted).unwrap(), None);
        assert_eq!(queue.pending(&deleted), None);
    }
}
