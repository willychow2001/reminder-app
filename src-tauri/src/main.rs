#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod database;
mod notifier;
mod status;
mod sticky;
mod sticky_layout;
mod tasks;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
struct NativeState {
    database: Mutex<Option<database::Database>>,
    task_database: Mutex<Option<database::Database>>,
    sticky: sticky::StickyState,
    history: notifier::History,
}

fn main_only<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Restricted to main window".into());
    }
    Ok(())
}
#[tauri::command]
async fn run_sqlite_probe<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
) -> Result<Value, String> {
    main_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<NativeState>();
        let mut guard = state
            .database
            .lock()
            .map_err(|_| "Database state unavailable")?;
        if guard.is_none() {
            let root = app
                .path()
                .app_local_data_dir()
                .map_err(|e| e.to_string())?
                .join("phase1-isolated");
            std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
            *guard = Some(database::Database::open(&root.join("reminder-probe.db"))?);
        }
        guard
            .as_mut()
            .unwrap()
            .probe("Phase 1 renderer write/read probe")
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn run_backup_probe<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
) -> Result<Value, String> {
    main_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<NativeState>();
        let guard = state
            .database
            .lock()
            .map_err(|_| "Database state unavailable")?;
        guard
            .as_ref()
            .ok_or("Run SQLite probe first")?
            .backup_probe()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn send_test_toast<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: notifier::ToastRequest,
) -> Result<Value, String> {
    main_only(&window)?;
    let history = app.state::<NativeState>().history.clone();
    notifier::send(app, history, request)
}
#[tauri::command]
fn get_toast_status<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    state: tauri::State<NativeState>,
) -> Result<Value, String> {
    main_only(&window)?;
    Ok(state
        .history
        .lock()
        .map_err(|_| "Notification state unavailable")?
        .latest())
}
#[cfg(test)]
mod tests;

#[tauri::command]
fn get_shell_status<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
) -> Result<status::ShellStatus, &'static str> {
    if window.label() != "main" {
        return Err("shell status is restricted to the main window");
    }
    Ok(status::shell_status())
}

fn main_only_task<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> Result<(), tasks::TaskCommandError> {
    if window.label() != "main" {
        return Err(tasks::TaskCommandError::permission_denied(
            "Task commands are restricted to the main window.",
        ));
    }
    Ok(())
}

fn main_or_sticky_task<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> Result<(), tasks::TaskCommandError> {
    if window.label() == "main" || sticky::is_sticky_label(window.label()) {
        return Ok(());
    }
    Err(tasks::TaskCommandError::permission_denied(
        "Task commands are restricted to the main and sticky note windows.",
    ))
}

fn sticky_only_task<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> Result<(), tasks::TaskCommandError> {
    if sticky::is_sticky_label(window.label()) {
        return Ok(());
    }
    Err(tasks::TaskCommandError::permission_denied(
        "This command is restricted to sticky note windows.",
    ))
}

fn emit_tasks_changed<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    reason: &'static str,
    task_id: &str,
) {
    let _ = app.emit(
        sticky::TASKS_CHANGED_EVENT,
        sticky::TasksChangedPayload {
            reason,
            task_id: task_id.to_owned(),
        },
    );
}

fn emit_sticky_changed<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let snap = app.state::<NativeState>().sticky.snapshot();
    let _ = app.emit(
        sticky::STICKY_CHANGED_EVENT,
        sticky::StickyChangedPayload {
            open_task_ids: snap.open_task_ids,
            total_open: snap.total_open,
        },
    );
}

fn capture_sticky_layout<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> Option<String> {
    let app = window.app_handle();
    let state = app.state::<NativeState>();
    let id = state.sticky.layout_task_id(window.label())?;
    if let Some(layout) = sticky_layout::StickyLayout::capture(window) {
        if state.sticky.layouts.queue(id.clone(), layout) {
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || loop {
                let state = app.state::<NativeState>();
                let delay = state.task_database.lock().ok().and_then(|database| {
                    database.as_ref()?.tick_sticky_layouts(&state.sticky.layouts)
                });
                let Some(delay) = delay else { break };
                std::thread::sleep(delay);
            });
        }
    }
    Some(id)
}

fn flush_sticky_layouts<R: tauri::Runtime>(app: &tauri::AppHandle<R>, id: Option<&str>) {
    let state = app.state::<NativeState>();
    let Ok(database) = state.task_database.lock() else {
        return;
    };
    if let Some(database) = database.as_ref() {
        database.flush_sticky_layouts(&state.sticky.layouts, id);
    }
}

async fn with_task_db_for_window<R, T, F>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    allow_sticky: bool,
    operation: F,
) -> Result<T, tasks::TaskCommandError>
where
    R: tauri::Runtime,
    T: Send + 'static,
    F: FnOnce(&mut database::Database) -> Result<T, tasks::TaskCommandError> + Send + 'static,
{
    if allow_sticky {
        main_or_sticky_task(&window)?;
    } else {
        main_only_task(&window)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<NativeState>();
        let mut guard = state
            .task_database
            .lock()
            .map_err(|_| tasks::TaskCommandError::database("Task database state unavailable."))?;
        if guard.is_none() {
            let root = app
                .path()
                .app_local_data_dir()
                .map_err(|e| {
                    tasks::TaskCommandError::database(format!(
                        "App data directory unavailable: {e}"
                    ))
                })?
                .join("tasks");
            std::fs::create_dir_all(&root).map_err(|e| {
                tasks::TaskCommandError::database(format!(
                    "Failed to prepare task data directory: {e}"
                ))
            })?;
            *guard = Some(database::Database::open_for_tasks(
                &root.join("reminder-tasks.db"),
            )?);
        }
        operation(guard.as_mut().unwrap())
    })
    .await
    .map_err(|e| tasks::TaskCommandError::database(format!("Task worker failed: {e}")))?
}

async fn with_task_db<R, T, F>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    operation: F,
) -> Result<T, tasks::TaskCommandError>
where
    R: tauri::Runtime,
    T: Send + 'static,
    F: FnOnce(&mut database::Database) -> Result<T, tasks::TaskCommandError> + Send + 'static,
{
    with_task_db_for_window(window, app, false, operation).await
}

#[tauri::command]
async fn list_tasks<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: Option<tasks::ListTasksRequest>,
) -> Result<tasks::ListTasksResponse, tasks::TaskCommandError> {
    let request = request.unwrap_or_default();
    with_task_db(window, app, move |db| db.list_tasks(request)).await
}

#[tauri::command]
async fn get_task<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::GetTaskRequest,
) -> Result<tasks::TaskItem, tasks::TaskCommandError> {
    with_task_db_for_window(window, app, true, move |db| db.get_task(request)).await
}

#[tauri::command]
async fn create_task<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::CreateTaskRequest,
) -> Result<tasks::TaskItem, tasks::TaskCommandError> {
    let label = window.label().to_owned();
    let is_sticky = sticky::is_sticky_label(&label);
    let current_binding = if is_sticky {
        app.state::<NativeState>().sticky.get_binding(&label)?
    } else {
        None
    };
    let caller_window = window.clone();
    let app_handle = app.clone();
    let (created, should_bind) =
        with_task_db_for_window(window, app, true, move |db| {
            let bind_needed = if is_sticky {
                match current_binding {
                    None => true,
                    Some(existing_id) => matches!(
                        db.get_task(tasks::GetTaskRequest { id: existing_id }),
                        Err(err) if err.code == tasks::TaskErrorCode::NotFound
                    ),
                }
            } else {
                false
            };
            let created = db.create_task(request)?;
            Ok((created, bind_needed))
        })
        .await?;
    if should_bind {
        let state = app_handle.state::<NativeState>();
        if state
            .sticky
            .bind_task(&label, created.id.clone())
            .unwrap_or(false)
        {
            let _ =
                caller_window.set_title(&sticky::format_sticky_window_title(Some(&created.title)));
            let capture_window = caller_window.clone();
            let _ = caller_window.run_on_main_thread(move || {
                capture_sticky_layout(&capture_window);
            });
            emit_sticky_changed(&app_handle);
        }
    }
    emit_tasks_changed(&app_handle, "created", &created.id);
    Ok(created)
}

#[tauri::command]
async fn update_task<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::UpdateTaskRequest,
) -> Result<tasks::TaskItem, tasks::TaskCommandError> {
    let app_handle = app.clone();
    let windows = app.clone();
    let updated = with_task_db_for_window(window, app, true, move |db| {
        let updated = db.update_task(request)?;
        if let Some(sticky_label) = windows
            .state::<NativeState>()
            .sticky
            .find_label_for_task(&updated.id)
        {
            if let Some(sticky_win) = windows.get_webview_window(&sticky_label) {
                let _ =
                    sticky_win.set_title(&sticky::format_sticky_window_title(Some(&updated.title)));
            }
        }
        Ok(updated)
    })
    .await?;
    emit_tasks_changed(&app_handle, "updated", &updated.id);
    Ok(updated)
}

#[tauri::command]
async fn delete_task<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::DeleteTaskRequest,
) -> Result<tasks::DeleteTaskResult, tasks::TaskCommandError> {
    let app_handle = app.clone();
    let result =
        with_task_db_for_window(window, app, true, move |db| db.delete_task(request)).await?;
    app_handle.state::<NativeState>().sticky.layouts.discard(&result.id);
    if result.deleted {
        emit_tasks_changed(&app_handle, "deleted", &result.id);
    }
    Ok(result)
}

#[tauri::command]
async fn set_task_completed<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::SetTaskCompletedRequest,
) -> Result<tasks::TaskItem, tasks::TaskCommandError> {
    let app_handle = app.clone();
    let updated =
        with_task_db_for_window(window, app, true, move |db| db.set_task_completed(request))
            .await?;
    emit_tasks_changed(&app_handle, "completed", &updated.id);
    Ok(updated)
}

#[tauri::command]
async fn open_sticky_note<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: Option<sticky::OpenStickyNoteRequest>,
) -> Result<sticky::OpenStickyNoteResult, tasks::TaskCommandError> {
    main_or_sticky_task(&window)?;
    let request = request.unwrap_or_default();

    let (task_id, task_title) = match request.task_id {
        Some(raw_id) => {
            let id = tasks::validate_task_id(&raw_id)?;
            let id_for_db = id.clone();
            let task = with_task_db_for_window(window.clone(), app.clone(), true, move |db| {
                db.get_task(tasks::GetTaskRequest { id: id_for_db })
            })
            .await?;
            (Some(id), Some(task.title))
        }
        None => (None, None),
    };

    // Atomically check existing binding and reserve slot (never overwrites an active or in-flight window).
    let outcome = match &task_id {
        Some(id) => {
            let desired_label = sticky::make_task_sticky_label(id)?;
            app.state::<NativeState>()
                .sticky
                .reserve_task_window(desired_label, id.clone())?
        }
        None => app
            .state::<NativeState>()
            .sticky
            .reserve_new_window(sticky::make_new_sticky_label())?,
    };

    let (label, slot_index) = match outcome {
        sticky::ReserveOutcome::Existing { label, in_flight } => {
            if let Some(existing_win) = app.get_webview_window(&label) {
                sticky::focus_window(&existing_win);
                return Ok(sticky::OpenStickyNoteResult {
                    label,
                    task_id,
                    focused_existing: true,
                });
            }
            if in_flight {
                return Ok(sticky::OpenStickyNoteResult {
                    label,
                    task_id,
                    focused_existing: true,
                });
            }
            // Stale binding whose OS window no longer exists: clean up and retry atomically once.
            app.state::<NativeState>().sticky.remove_window(&label);
            let retry = match &task_id {
                Some(id) => app
                    .state::<NativeState>()
                    .sticky
                    .reserve_task_window(sticky::make_task_sticky_label(id)?, id.clone())?,
                None => app
                    .state::<NativeState>()
                    .sticky
                    .reserve_new_window(sticky::make_new_sticky_label())?,
            };
            match retry {
                sticky::ReserveOutcome::Reserved { label, slot_index } => (label, slot_index),
                sticky::ReserveOutcome::Existing { label, .. } => {
                    if let Some(existing_win) = app.get_webview_window(&label) {
                        sticky::focus_window(&existing_win);
                    }
                    return Ok(sticky::OpenStickyNoteResult {
                        label,
                        task_id,
                        focused_existing: true,
                    });
                }
            }
        }
        sticky::ReserveOutcome::Reserved { label, slot_index } => (label, slot_index),
    };

    // Read after reservation so the previous window's close flush has already settled.
    let saved_layout = if let Some(id) = task_id.clone() {
        let layouts = app.clone();
        with_task_db_for_window(window, app.clone(), true, move |db| {
            if let Some(layout) = layouts.state::<NativeState>().sticky.layouts.pending(&id) {
                return Ok(Some(layout));
            }
            db.sticky_layout(&id).map_err(|err| tasks::TaskCommandError::database(err.to_string()))
        }).await.unwrap_or_else(|err| {
            eprintln!("Could not read sticky layout: {err}");
            None
        })
    } else {
        None
    };

    // Only WE own `label` (Reserved); clean up only our own reservation if window creation fails.
    match sticky::open_sticky_window(&app, &label, task_title.as_deref(), slot_index, saved_layout) {
        Ok(_) => {
            app.state::<NativeState>().sticky.finish_opening(&label);
            emit_sticky_changed(&app);
            Ok(sticky::OpenStickyNoteResult {
                label,
                task_id,
                focused_existing: false,
            })
        }
        Err(err) => {
            app.state::<NativeState>().sticky.remove_window(&label);
            emit_sticky_changed(&app);
            Err(err)
        }
    }
}

#[tauri::command]
fn get_open_sticky_notes<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    state: tauri::State<NativeState>,
) -> Result<sticky::OpenStickyNotesResponse, tasks::TaskCommandError> {
    main_only_task(&window)?;
    Ok(state.sticky.snapshot())
}

#[tauri::command]
async fn get_sticky_context<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
) -> Result<sticky::StickyContext, tasks::TaskCommandError> {
    sticky_only_task(&window)?;
    let label = window.label().to_owned();
    let task_id = app.state::<NativeState>().sticky.get_binding(&label)?;
    let task = match task_id.clone() {
        Some(id) => {
            match with_task_db_for_window(window, app, true, move |db| {
                db.get_task(tasks::GetTaskRequest { id })
            })
            .await
            {
                Ok(item) => Some(item),
                Err(err) if err.code == tasks::TaskErrorCode::NotFound => None,
                Err(err) => return Err(err),
            }
        }
        None => None,
    };
    Ok(sticky::StickyContext {
        label,
        task_id,
        task,
    })
}

#[tauri::command]
fn start_sticky_drag<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
) -> Result<(), tasks::TaskCommandError> {
    sticky_only_task(&window)?;
    window
        .start_dragging()
        .map_err(|e| tasks::TaskCommandError::database(format!("Failed to drag window: {e}")))
}

#[tauri::command]
fn set_sticky_dirty<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    state: tauri::State<NativeState>,
    request: sticky::SetStickyDirtyRequest,
) -> Result<(), tasks::TaskCommandError> {
    sticky_only_task(&window)?;
    state.sticky.set_dirty(window.label(), request.dirty)
}

#[tauri::command]
fn close_sticky_note<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    state: tauri::State<NativeState>,
) -> Result<(), tasks::TaskCommandError> {
    sticky_only_task(&window)?;
    // Explicitly confirmed close from sticky UI bypasses OS CloseRequested dirty interception.
    state.sticky.allow_next_close(window.label());
    window
        .close()
        .map_err(|e| tasks::TaskCommandError::database(format!("Failed to close window: {e}")))
}

#[tauri::command]
fn focus_main_window<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
) -> Result<(), tasks::TaskCommandError> {
    sticky_only_task(&window)?;
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| tasks::TaskCommandError::not_found("main"))?;
    sticky::focus_window(&main);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            notifier::activate(app, &args, false);
        }))
        .manage(NativeState {
            database: Mutex::new(None),
            task_database: Mutex::new(None),
            sticky: sticky::StickyState::default(),
            history: Arc::new(Mutex::new(notifier::ToastHistory::default())),
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                let app = window.app_handle();
                let dirty = app.state::<NativeState>().sticky.dirty_labels();
                if !dirty.is_empty() {
                    api.prevent_close();
                    if let Some(first_label) = dirty.first() {
                        if let Some(first_win) = app.get_webview_window(first_label) {
                            sticky::focus_window(&first_win);
                        }
                    }
                    for label in &dirty {
                        let _ = app.emit_to(label.as_str(), sticky::STICKY_CLOSE_REQUESTED_EVENT, ());
                    }
                    let _ = app.emit_to(
                        "main",
                        sticky::STICKY_MAIN_CLOSE_BLOCKED_EVENT,
                        sticky::MainCloseBlockedPayload {
                            dirty_count: dirty.len(),
                        },
                    );
                } else {
                    for (label, sticky) in app.webview_windows() {
                        if sticky::is_sticky_label(&label) {
                            capture_sticky_layout(&sticky);
                        }
                    }
                    flush_sticky_layouts(app, None);
                    sticky::close_all_sticky_windows(app);
                }
            }
            tauri::WindowEvent::CloseRequested { api, .. }
                if sticky::is_sticky_label(window.label()) =>
            {
                let app = window.app_handle();
                let label = window.label();
                let sticky_state = &app.state::<NativeState>().sticky;
                let allowed = sticky_state.consume_allow_close(label);
                if !allowed && sticky_state.is_dirty(label) {
                    api.prevent_close();
                    if let Some(win) = app.get_webview_window(label) {
                        sticky::focus_window(&win);
                    }
                    let _ = app.emit_to(label, sticky::STICKY_CLOSE_REQUESTED_EVENT, ());
                } else if let Some(sticky) = app.get_webview_window(label) {
                    if let Some(id) = capture_sticky_layout(&sticky) {
                        flush_sticky_layouts(app, Some(&id));
                    }
                }
            }
            tauri::WindowEvent::Moved(_)
            | tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. }
                if sticky::is_sticky_label(window.label()) =>
            {
                if let Some(sticky) = window.app_handle().get_webview_window(window.label()) {
                    capture_sticky_layout(&sticky);
                }
            }
            tauri::WindowEvent::Destroyed if sticky::is_sticky_label(window.label()) => {
                let app = window.app_handle();
                if app
                    .state::<NativeState>()
                    .sticky
                    .remove_window(window.label())
                {
                    emit_sticky_changed(app);
                }
            }
            _ => {}
        })
        .setup(|app| {
            notifier::load_history(app.handle())?;
            notifier::activate(app.handle(), &std::env::args().collect::<Vec<_>>(), true);
            Ok(())
        })
        // Narrow commands only: no renderer SQL, paths, shell, or plugin access.
        .invoke_handler(tauri::generate_handler![
            get_shell_status,
            run_sqlite_probe,
            run_backup_probe,
            send_test_toast,
            get_toast_status,
            list_tasks,
            get_task,
            create_task,
            update_task,
            delete_task,
            set_task_completed,
            open_sticky_note,
            get_open_sticky_notes,
            get_sticky_context,
            start_sticky_drag,
            set_sticky_dirty,
            close_sticky_note,
            focus_main_window
        ])
        .run(tauri::generate_context!())
        .expect("failed to run the Reminder Tauri shell");
}
