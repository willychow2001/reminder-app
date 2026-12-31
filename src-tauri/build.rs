fn main() {
    // Custom commands otherwise bypass capability restrictions by default.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_shell_status",
            "run_sqlite_probe",
            "run_backup_probe",
            "send_test_toast",
            "get_toast_status",
            "list_tasks",
            "get_task",
            "create_task",
            "update_task",
            "delete_task",
            "set_task_completed",
            "open_sticky_note",
            "get_open_sticky_notes",
            "get_sticky_context",
            "start_sticky_drag",
            "set_sticky_dirty",
            "close_sticky_note",
            "focus_main_window",
        ]),
    ))
    .expect("failed to build the restricted Reminder shell");
}
