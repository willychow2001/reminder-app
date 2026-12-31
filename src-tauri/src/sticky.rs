//! M2.1 desktop sticky-note window tracking, validation, dirty guards, and safe physical placement.

use crate::{
    sticky_layout::{self, LayoutQueue, StickyLayout, WorkArea},
    tasks::{validate_task_id, TaskCommandError},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Runtime, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use uuid::Uuid;

pub const MAX_STICKY_WINDOWS: usize = 12;
pub const STICKY_WIDTH: f64 = 300.0;
pub const STICKY_HEIGHT: f64 = 308.0;
pub const STICKY_MIN_WIDTH: f64 = 240.0;
pub const STICKY_MIN_HEIGHT: f64 = 200.0;
pub const STICKY_TASK_PREFIX: &str = "sticky-task-";
pub const STICKY_NEW_PREFIX: &str = "sticky-new-";
pub const TASKS_CHANGED_EVENT: &str = "tasks://changed";
pub const STICKY_CHANGED_EVENT: &str = "sticky://changed";
pub const STICKY_CLOSE_REQUESTED_EVENT: &str = "sticky://close-requested";
pub const STICKY_MAIN_CLOSE_BLOCKED_EVENT: &str = "sticky://main-close-blocked";

const CASCADE_STEP_LOGICAL: f64 = 34.0;
const WORK_AREA_MARGIN_LOGICAL: f64 = 24.0;

#[derive(Debug, Default)]
struct StickyRegistry {
    bindings: HashMap<String, Option<String>>,
    in_flight: HashSet<String>,
    dirty: HashSet<String>,
    allow_close: HashSet<String>,
}

#[derive(Debug, Default)]
pub struct StickyState {
    inner: Mutex<StickyRegistry>,
    pub layouts: LayoutQueue,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReserveOutcome {
    Reserved { label: String, slot_index: usize },
    Existing { label: String, in_flight: bool },
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenStickyNoteRequest {
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenStickyNoteResult {
    pub label: String,
    pub task_id: Option<String>,
    pub focused_existing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenStickyNotesResponse {
    pub open_task_ids: Vec<String>,
    pub total_open: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickyContext {
    pub label: String,
    pub task_id: Option<String>,
    pub task: Option<crate::tasks::TaskItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetStickyDirtyRequest {
    pub dirty: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksChangedPayload {
    pub reason: &'static str,
    pub task_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StickyChangedPayload {
    pub open_task_ids: Vec<String>,
    pub total_open: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MainCloseBlockedPayload {
    pub dirty_count: usize,
}

pub fn is_sticky_label(label: &str) -> bool {
    if let Some(id) = label.strip_prefix(STICKY_TASK_PREFIX) {
        return validate_task_id(id).is_ok();
    }
    if let Some(id) = label.strip_prefix(STICKY_NEW_PREFIX) {
        return validate_task_id(id).is_ok();
    }
    false
}

pub fn make_task_sticky_label(task_id: &str) -> Result<String, TaskCommandError> {
    let valid = validate_task_id(task_id)?;
    Ok(format!("{STICKY_TASK_PREFIX}{valid}"))
}

pub fn make_new_sticky_label() -> String {
    format!("{STICKY_NEW_PREFIX}{}", Uuid::new_v4())
}

pub fn format_sticky_window_title(task_title: Option<&str>) -> String {
    match task_title.map(str::trim).filter(|s| !s.is_empty()) {
        Some(title) => {
            let mut chars = title.chars();
            let shortened: String = chars.by_ref().take(48).collect();
            let suffix = if chars.next().is_some() { "…" } else { "" };
            format!("{shortened}{suffix} — Sticky Note")
        }
        None => "New Sticky Note — Reminder".to_owned(),
    }
}

/// Computes cascade placement strictly in **physical virtual-desktop pixels** so
/// mixed-DPI multi-monitor setups never divide physical origins by a different monitor scale.
pub fn compute_cascade_position_physical(
    area_left: i32,
    area_top: i32,
    area_width: u32,
    area_height: u32,
    scale_factor: f64,
    index: usize,
) -> (i32, i32) {
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let win_w = (STICKY_WIDTH * scale).round() as i32;
    let win_h = (STICKY_HEIGHT * scale).round() as i32;
    let step = (CASCADE_STEP_LOGICAL * scale).round() as i32;
    let margin = (WORK_AREA_MARGIN_LOGICAL * scale).round() as i32;

    let area_right = area_left.saturating_add(area_width as i32);
    let area_bottom = area_top.saturating_add(area_height as i32);

    let min_x = area_left.saturating_add(margin).min(area_right.saturating_sub(win_w).max(area_left));
    let min_y = area_top.saturating_add(margin).min(area_bottom.saturating_sub(win_h).max(area_top));
    let max_x = area_right.saturating_sub(win_w).saturating_sub(margin).max(min_x);
    let max_y = area_bottom.saturating_sub(win_h).saturating_sub(margin).max(min_y);

    let anchor_x = area_right
        .saturating_sub(win_w)
        .saturating_sub((48.0 * scale).round() as i32)
        .saturating_sub((220.0 * scale).round() as i32)
        .clamp(min_x, max_x);
    let anchor_y = area_top
        .saturating_add((72.0 * scale).round() as i32)
        .clamp(min_y, max_y);

    let slot = (index % 8) as i32;
    let x = anchor_x.saturating_add(slot.saturating_mul(step)).clamp(min_x, max_x);
    let y = anchor_y.saturating_add(slot.saturating_mul(step)).clamp(min_y, max_y);
    (x, y)
}

impl StickyState {
    pub fn find_label_for_task(&self, task_id: &str) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        guard
            .bindings
            .iter()
            .find(|(_, bound)| bound.as_deref() == Some(task_id))
            .map(|(label, _)| label.clone())
    }

    pub fn get_binding(&self, label: &str) -> Result<Option<String>, TaskCommandError> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| TaskCommandError::database("Sticky window state unavailable."))?;
        Ok(guard.bindings.get(label).cloned().flatten())
    }

    pub fn layout_task_id(&self, label: &str) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        if guard.in_flight.contains(label) {
            return None;
        }
        guard.bindings.get(label).cloned().flatten()
    }

    /// Atomically checks for an existing window bound to `task_id` (including in-flight
    /// openings) and reserves a new slot without ever overwriting a live entry.
    pub fn reserve_task_window(
        &self,
        desired_label: String,
        task_id: String,
    ) -> Result<ReserveOutcome, TaskCommandError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| TaskCommandError::database("Sticky window state unavailable."))?;
        if let Some((existing_label, _)) = guard
            .bindings
            .iter()
            .find(|(_, bound)| bound.as_deref() == Some(task_id.as_str()))
        {
            let label = existing_label.clone();
            let in_flight = guard.in_flight.contains(&label);
            return Ok(ReserveOutcome::Existing { label, in_flight });
        }
        if guard.bindings.contains_key(&desired_label) {
            let in_flight = guard.in_flight.contains(&desired_label);
            return Ok(ReserveOutcome::Existing {
                label: desired_label,
                in_flight,
            });
        }
        if guard.bindings.len() >= MAX_STICKY_WINDOWS {
            return Err(TaskCommandError::validation(
                format!("Maximum of {MAX_STICKY_WINDOWS} sticky note windows are already open. Close one before opening another."),
                None,
            ));
        }
        let slot_index = guard.bindings.len();
        guard.bindings.insert(desired_label.clone(), Some(task_id));
        guard.in_flight.insert(desired_label.clone());
        Ok(ReserveOutcome::Reserved {
            label: desired_label,
            slot_index,
        })
    }

    /// Atomically reserves a new composer window slot (`sticky-new-<uuid>`).
    pub fn reserve_new_window(&self, label: String) -> Result<ReserveOutcome, TaskCommandError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| TaskCommandError::database("Sticky window state unavailable."))?;
        if guard.bindings.contains_key(&label) {
            let in_flight = guard.in_flight.contains(&label);
            return Ok(ReserveOutcome::Existing { label, in_flight });
        }
        if guard.bindings.len() >= MAX_STICKY_WINDOWS {
            return Err(TaskCommandError::validation(
                format!("Maximum of {MAX_STICKY_WINDOWS} sticky note windows are already open. Close one before opening another."),
                None,
            ));
        }
        let slot_index = guard.bindings.len();
        guard.bindings.insert(label.clone(), None);
        guard.in_flight.insert(label.clone());
        Ok(ReserveOutcome::Reserved { label, slot_index })
    }

    pub fn finish_opening(&self, label: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.in_flight.remove(label);
        }
    }

    #[cfg(test)]
    pub fn reserve_window_for_test(
        &self,
        label: String,
        task_id: Option<String>,
    ) -> Result<usize, TaskCommandError> {
        match task_id {
            Some(id) => match self.reserve_task_window(label, id)? {
                ReserveOutcome::Reserved { slot_index, .. } => Ok(slot_index),
                ReserveOutcome::Existing { label, .. } => Err(TaskCommandError::validation(
                    format!("Sticky window already reserved: {label}"),
                    None,
                )),
            },
            None => match self.reserve_new_window(label)? {
                ReserveOutcome::Reserved { slot_index, .. } => Ok(slot_index),
                ReserveOutcome::Existing { label, .. } => Err(TaskCommandError::validation(
                    format!("Sticky window already reserved: {label}"),
                    None,
                )),
            },
        }
    }

    pub fn bind_task(&self, label: &str, task_id: String) -> Result<bool, TaskCommandError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| TaskCommandError::database("Sticky window state unavailable."))?;
        // Avoid duplicating an active binding onto two windows.
        if guard
            .bindings
            .iter()
            .any(|(other, bound)| other != label && bound.as_deref() == Some(task_id.as_str()))
        {
            return Ok(false);
        }
        if let Some(slot) = guard.bindings.get_mut(label) {
            *slot = Some(task_id);
            return Ok(true);
        }
        Ok(false)
    }

    pub fn set_dirty(&self, label: &str, dirty: bool) -> Result<(), TaskCommandError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| TaskCommandError::database("Sticky window state unavailable."))?;
        if dirty {
            guard.dirty.insert(label.to_owned());
        } else {
            guard.dirty.remove(label);
        }
        Ok(())
    }

    pub fn is_dirty(&self, label: &str) -> bool {
        self.inner
            .lock()
            .map(|g| g.dirty.contains(label))
            .unwrap_or(false)
    }

    pub fn dirty_labels(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|g| {
                let mut out: Vec<String> = g.dirty.iter().cloned().collect();
                out.sort();
                out
            })
            .unwrap_or_default()
    }

    pub fn allow_next_close(&self, label: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.allow_close.insert(label.to_owned());
            guard.dirty.remove(label);
        }
    }

    pub fn consume_allow_close(&self, label: &str) -> bool {
        self.inner
            .lock()
            .map(|mut g| g.allow_close.remove(label))
            .unwrap_or(false)
    }

    pub fn remove_window(&self, label: &str) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        guard.in_flight.remove(label);
        guard.dirty.remove(label);
        guard.allow_close.remove(label);
        guard.bindings.remove(label).is_some()
    }

    pub fn snapshot(&self) -> OpenStickyNotesResponse {
        let Ok(guard) = self.inner.lock() else {
            return OpenStickyNotesResponse {
                open_task_ids: Vec::new(),
                total_open: 0,
            };
        };
        let mut open_task_ids: Vec<String> =
            guard.bindings.values().filter_map(|id| id.clone()).collect();
        open_task_ids.sort();
        open_task_ids.dedup();
        OpenStickyNotesResponse {
            open_task_ids,
            total_open: guard.bindings.len(),
        }
    }

    #[cfg(test)]
    pub fn open_labels(&self) -> Vec<String> {
        let Ok(guard) = self.inner.lock() else {
            return Vec::new();
        };
        guard.bindings.keys().cloned().collect()
    }
}

pub fn focus_window<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    window
        .unminimize()
        .and_then(|_| window.show())
        .and_then(|_| window.set_focus())
        .is_ok()
}

/// Closes every sticky window tracked in `StickyState` AND any live `sticky-*`
/// webview window known to Tauri, guaranteeing zero orphan windows on exit.
pub fn close_all_sticky_windows<R: Runtime>(app: &AppHandle<R>) {
    let mut labels: HashSet<String> = app
        .state::<crate::NativeState>()
        .sticky
        .inner
        .lock()
        .map(|g| g.bindings.keys().cloned().collect())
        .unwrap_or_default();
    for (label, _) in app.webview_windows() {
        if is_sticky_label(&label) {
            labels.insert(label);
        }
    }
    for label in labels {
        app.state::<crate::NativeState>()
            .sticky
            .allow_next_close(&label);
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.destroy();
        }
        app.state::<crate::NativeState>().sticky.remove_window(&label);
    }
}

pub fn open_sticky_window<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    task_title: Option<&str>,
    slot_index: usize,
    saved: Option<StickyLayout>,
) -> Result<WebviewWindow<R>, TaskCommandError> {
    let window_title = format_sticky_window_title(task_title);
    let url = WebviewUrl::App("sticky.html".into());

    let fallback = app
            .get_webview_window("main")
            .and_then(|w| w.current_monitor().ok().flatten())
            .or_else(|| app.primary_monitor().ok().flatten())
            .as_ref()
            .map(WorkArea::from_monitor)
            .unwrap_or(WorkArea { x: 0, y: 0, width: 1280, height: 800, scale: 1.0 });

    // Build hidden first, apply exact physical virtual-desktop position and logical size,
    // then show + focus to avoid mixed-DPI coordinate jumps or flashes.
    let builder = WebviewWindowBuilder::new(app, label, url)
        .title(&window_title)
        .inner_size(STICKY_WIDTH, STICKY_HEIGHT)
        .min_inner_size(STICKY_MIN_WIDTH, STICKY_MIN_HEIGHT)
        .decorations(false)
        .resizable(true)
        .maximizable(false)
        .shadow(true)
        .skip_taskbar(false)
        .visible(false)
        .focused(true)
        .disable_drag_drop_handler();

    #[cfg(not(debug_assertions))]
    let builder = builder.devtools(false);

    let window = builder
        .build()
        .map_err(|e| TaskCommandError::database(format!("Failed to create sticky note window: {e}")))?;

    if let Some(layout) = saved {
        let areas: Vec<_> = window.available_monitors().unwrap_or_default()
            .iter().map(WorkArea::from_monitor).collect();
        let (area, x, y) = sticky_layout::restore(layout, &areas, fallback, slot_index);
        let estimated = area.inner_size(layout, 0, 0);
        let (start_x, start_y) = area.clamp(x, y, estimated.0, estimated.1);
        let _ = window.set_position(PhysicalPosition::new(start_x, start_y));
        let frame = window.outer_size().ok().zip(window.inner_size().ok())
            .map(|(outer, inner)| (
                outer.width.saturating_sub(inner.width),
                outer.height.saturating_sub(inner.height),
            )).unwrap_or((0, 0));
        let (width, height) = area.inner_size(layout, frame.0, frame.1);
        let min_width = ((STICKY_MIN_WIDTH * area.scale).round() as u32).min(width);
        let min_height = ((STICKY_MIN_HEIGHT * area.scale).round() as u32).min(height);
        let _ = window.set_min_size(Some(PhysicalSize::new(min_width, min_height)));
        let _ = window.set_size(PhysicalSize::new(width, height));
        let outer = window.outer_size().unwrap_or(PhysicalSize::new(
            width.saturating_add(frame.0), height.saturating_add(frame.1),
        ));
        let (x, y) = area.clamp(x, y, outer.width, outer.height);
        let _ = window.set_position(PhysicalPosition::new(x, y));
    } else {
        let (x, y) = compute_cascade_position_physical(
            fallback.x, fallback.y, fallback.width, fallback.height, fallback.scale, slot_index,
        );
        let _ = window.set_position(PhysicalPosition::new(x, y));
        let _ = window.set_size(LogicalSize::new(STICKY_WIDTH, STICKY_HEIGHT));
    }
    let _ = window.show();
    let _ = window.set_focus();

    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_sticky_window_labels_strictly() {
        let valid_id = "550e8400-e29b-41d4-a716-446655440000";
        assert!(is_sticky_label(&format!("sticky-task-{valid_id}")));
        assert!(is_sticky_label(&format!("sticky-new-{valid_id}")));

        for invalid in [
            "main",
            "other",
            "sticky-",
            "sticky-task-not-a-uuid",
            "sticky-task-00000000-0000-0000-0000-000000000000",
            "sticky-task-550E8400-E29B-41D4-A716-446655440000",
            "sticky-admin-550e8400-e29b-41d4-a716-446655440000",
        ] {
            assert!(!is_sticky_label(invalid), "should reject {invalid}");
        }
    }

    #[test]
    fn computes_physical_cascade_positions_on_mixed_dpi_monitors() {
        // Primary 150% (3840x2160) + secondary 100% (1920x1080) placed at physical x=3840.
        let (sx0, sy0) = compute_cascade_position_physical(3840, 0, 1920, 1080, 1.0, 0);
        let (sx1, sy1) = compute_cascade_position_physical(3840, 0, 1920, 1080, 1.0, 1);
        assert!(sx0 >= 3840 && sx0 + STICKY_WIDTH as i32 <= 3840 + 1920);
        assert!(sy0 >= 0 && sy0 + STICKY_HEIGHT as i32 <= 1080);
        assert!(sx1 > sx0 && sy1 > sy0);

        // Primary 150% monitor
        let (px, py) = compute_cascade_position_physical(0, 0, 3840, 2100, 1.5, 7);
        assert!(px >= 0 && px + (STICKY_WIDTH * 1.5).round() as i32 <= 3840);
        assert!(py >= 0 && py + (STICKY_HEIGHT * 1.5).round() as i32 <= 2100);
    }

    #[test]
    fn prevents_concurrent_duplicate_task_reservations_and_tracks_dirty_flags() {
        let state = StickyState::default();
        let task_id = Uuid::new_v4().to_string();
        let label = make_task_sticky_label(&task_id).unwrap();

        let first = state.reserve_task_window(label.clone(), task_id.clone()).unwrap();
        assert_eq!(first, ReserveOutcome::Reserved { label: label.clone(), slot_index: 0 });

        // Concurrent second call for same taskId MUST return Existing(in_flight: true), never overwrite!
        let second = state.reserve_task_window(make_new_sticky_label(), task_id.clone()).unwrap();
        assert_eq!(second, ReserveOutcome::Existing { label: label.clone(), in_flight: true });

        state.finish_opening(&label);
        let third = state.reserve_task_window(label.clone(), task_id.clone()).unwrap();
        assert_eq!(third, ReserveOutcome::Existing { label: label.clone(), in_flight: false });

        // Dirty tracking + allow_next_close
        state.set_dirty(&label, true).unwrap();
        assert!(state.is_dirty(&label));
        assert_eq!(state.dirty_labels(), vec![label.clone()]);
        state.allow_next_close(&label);
        assert!(!state.is_dirty(&label));
        assert!(state.consume_allow_close(&label));
        assert!(!state.consume_allow_close(&label));
    }

    #[test]
    fn enforces_max_window_limit_and_tracks_rebind() {
        let state = StickyState::default();
        for idx in 0..MAX_STICKY_WINDOWS {
            let label = format!("sticky-new-{}", Uuid::new_v4());
            state
                .reserve_window_for_test(label, (idx % 2 == 0).then(|| Uuid::new_v4().to_string()))
                .unwrap();
        }
        let overflow = state.reserve_new_window(make_new_sticky_label());
        assert!(overflow.is_err());

        let labels = state.open_labels();
        state.remove_window(&labels[0]);
        let next_label = make_new_sticky_label();
        state.reserve_new_window(next_label.clone()).unwrap();
        let bound_id = Uuid::new_v4().to_string();
        assert!(state.bind_task(&next_label, bound_id.clone()).unwrap());
        assert_eq!(state.find_label_for_task(&bound_id).as_deref(), Some(next_label.as_str()));

        // Rebind to a new task ID (Save copy after external deletion)
        let new_id = Uuid::new_v4().to_string();
        assert!(state.bind_task(&next_label, new_id.clone()).unwrap());
        assert_eq!(state.find_label_for_task(&bound_id), None);
        assert_eq!(state.find_label_for_task(&new_id).as_deref(), Some(next_label.as_str()));
        assert_eq!(state.snapshot().total_open, MAX_STICKY_WINDOWS);
    }

    #[test]
    fn formats_and_truncates_sticky_window_title() {
        assert_eq!(format_sticky_window_title(None), "New Sticky Note — Reminder");
        assert_eq!(format_sticky_window_title(Some("  ")), "New Sticky Note — Reminder");
        assert_eq!(format_sticky_window_title(Some("Buy milk")), "Buy milk — Sticky Note");
        let long = "一".repeat(60);
        let formatted = format_sticky_window_title(Some(&long));
        assert!(formatted.contains('…'));
        assert!(formatted.ends_with(" — Sticky Note"));
    }
}
