use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewWindowBuilder,
};

fn request(command: &str, origin: &str) -> InvokeRequest {
    InvokeRequest {
        cmd: command.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: origin.parse().unwrap(),
        body: InvokeBody::default(),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.into(),
    }
}

#[test]
fn native_ipc_enforces_generated_capabilities() {
    // Uses the real compiled app manifest and capabilities with Tauri's mock
    // window runtime. All DB operations use a disposable temp directory.
    let dir = tempfile::tempdir().unwrap();
    let app = mock_builder()
        .manage(super::NativeState {
            database: std::sync::Mutex::new(Some(
                super::database::Database::open(&dir.path().join("ipc.db")).unwrap(),
            )),
            history: Default::default(),
        })
        .invoke_handler(tauri::generate_handler![
            super::get_shell_status,
            super::run_sqlite_probe,
            super::run_backup_probe,
            super::send_test_toast,
            super::get_toast_status
        ])
        .build(tauri::generate_context!())
        .unwrap();
    let main = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let response = get_ipc_response(&main, request("get_shell_status", "http://tauri.localhost"))
        .expect("bundled main window should have status permission")
        .deserialize::<serde_json::Value>()
        .unwrap();
    assert_eq!(response["runtime"], "tauri");
    assert_eq!(response["protocolVersion"], 1);
    assert_eq!(response["diagnostics"], "sqlite-toast");

    let other = WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .unwrap();
    assert!(get_ipc_response(
        &other,
        request("get_shell_status", "http://tauri.localhost")
    )
    .is_err());
    assert!(get_ipc_response(
        &main,
        request("get_shell_status", "https://example.invalid")
    )
    .is_err());
    assert!(get_ipc_response(
        &main,
        request("plugin:app|version", "http://tauri.localhost")
    )
    .is_err());
    for command in [
        "run_sqlite_probe",
        "run_backup_probe",
        "send_test_toast",
        "get_toast_status",
    ] {
        assert!(get_ipc_response(&other, request(command, "http://tauri.localhost")).is_err());
        assert!(get_ipc_response(&main, request(command, "https://example.invalid")).is_err());
    }
    for command in ["run_sqlite_probe", "run_backup_probe"] {
        let result = get_ipc_response(&main, request(command, "http://tauri.localhost"))
            .unwrap()
            .deserialize::<serde_json::Value>()
            .unwrap();
        assert_eq!(result["ok"], true);
    }
    let mut malformed = request("send_test_toast", "http://tauri.localhost");
    malformed.body = InvokeBody::Json(serde_json::json!({"request":{"path":"secret"}}));
    assert!(get_ipc_response(&main, malformed).is_err());
    assert!(get_ipc_response(&main, request("execute_sql", "http://tauri.localhost")).is_err());
}
