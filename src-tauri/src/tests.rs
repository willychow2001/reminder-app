use tauri::{ipc::{CallbackFn, InvokeBody}, test::{get_ipc_response, mock_builder, INVOKE_KEY}, webview::InvokeRequest, WebviewWindowBuilder};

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
    // window runtime. No WebView, external site, filesystem plugin or DB opens.
    let app = mock_builder()
        .invoke_handler(tauri::generate_handler![super::get_shell_status])
        .build(tauri::generate_context!())
        .unwrap();
    let main = WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
    let response = get_ipc_response(&main, request("get_shell_status", "http://tauri.localhost"))
        .expect("bundled main window should have status permission")
        .deserialize::<serde_json::Value>().unwrap();
    assert_eq!(response["runtime"], "tauri");
    assert_eq!(response["protocolVersion"], 1);
    assert_eq!(response["diagnostics"], "not-ported");

    let other = WebviewWindowBuilder::new(&app, "other", Default::default()).build().unwrap();
    assert!(get_ipc_response(&other, request("get_shell_status", "http://tauri.localhost")).is_err());
    assert!(get_ipc_response(&main, request("get_shell_status", "https://example.invalid")).is_err());
    assert!(get_ipc_response(&main, request("plugin:app|version", "http://tauri.localhost")).is_err());
    assert!(get_ipc_response(&main, request("run_sqlite_probe", "http://tauri.localhost")).is_err());
}
