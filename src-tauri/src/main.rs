#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod database;
mod notifier;
mod status;
mod tasks;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tauri::Manager;
struct NativeState {
    database: Mutex<Option<database::Database>>,
    task_database: Mutex<Option<database::Database>>,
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
    main_only_task(&window)?;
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
async fn create_task<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::CreateTaskRequest,
) -> Result<tasks::TaskItem, tasks::TaskCommandError> {
    with_task_db(window, app, move |db| db.create_task(request)).await
}

#[tauri::command]
async fn update_task<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::UpdateTaskRequest,
) -> Result<tasks::TaskItem, tasks::TaskCommandError> {
    with_task_db(window, app, move |db| db.update_task(request)).await
}

#[tauri::command]
async fn delete_task<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::DeleteTaskRequest,
) -> Result<tasks::DeleteTaskResult, tasks::TaskCommandError> {
    with_task_db(window, app, move |db| db.delete_task(request)).await
}

#[tauri::command]
async fn set_task_completed<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    app: tauri::AppHandle<R>,
    request: tasks::SetTaskCompletedRequest,
) -> Result<tasks::TaskItem, tasks::TaskCommandError> {
    with_task_db(window, app, move |db| db.set_task_completed(request)).await
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            notifier::activate(app, &args, false);
        }))
        .manage(NativeState {
            database: Mutex::new(None),
            task_database: Mutex::new(None),
            history: Arc::new(Mutex::new(notifier::ToastHistory::default())),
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
            create_task,
            update_task,
            delete_task,
            set_task_completed
        ])
        .run(tauri::generate_context!())
        .expect("failed to run the Reminder Tauri shell");
}
