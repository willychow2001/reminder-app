fn main() {
    // Custom commands otherwise bypass capability restrictions by default.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["get_shell_status"]),
        ),
    )
    .expect("failed to build the restricted Reminder shell");
}
