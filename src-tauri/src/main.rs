#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod status;
#[cfg(test)]
mod tests;

#[tauri::command]
fn get_shell_status<R: tauri::Runtime>(window: tauri::WebviewWindow<R>) -> Result<status::ShellStatus, &'static str> {
    if window.label() != "main" {
        return Err("shell status is restricted to the main window");
    }
    Ok(status::shell_status())
}

fn main() {
    tauri::Builder::default()
        // No filesystem, shell, HTTP, SQL, notification or other plugins.
        .invoke_handler(tauri::generate_handler![get_shell_status])
        .run(tauri::generate_context!())
        .expect("failed to run the Reminder Tauri shell");
}
