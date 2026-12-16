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

fn json_request(command: &str, origin: &str, body: serde_json::Value) -> InvokeRequest {
    let mut req = request(command, origin);
    req.body = InvokeBody::Json(body);
    req
}

#[test]
fn native_ipc_enforces_generated_capabilities() {
    // Uses the real compiled app manifest and capabilities with Tauri's mock
    // window runtime. All DB operations use disposable temp directories.
    let dir = tempfile::tempdir().unwrap();
    let app = mock_builder()
        .manage(super::NativeState {
            database: std::sync::Mutex::new(Some(
                super::database::Database::open(&dir.path().join("ipc-probe.db")).unwrap(),
            )),
            task_database: std::sync::Mutex::new(Some(
                super::database::Database::open_for_tasks(&dir.path().join("ipc-tasks.db"))
                    .unwrap(),
            )),
            history: Default::default(),
        })
        .invoke_handler(tauri::generate_handler![
            super::get_shell_status,
            super::run_sqlite_probe,
            super::run_backup_probe,
            super::send_test_toast,
            super::get_toast_status,
            super::list_tasks,
            super::create_task,
            super::update_task,
            super::delete_task,
            super::set_task_completed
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
        "list_tasks",
        "create_task",
        "update_task",
        "delete_task",
        "set_task_completed",
    ] {
        assert!(
            get_ipc_response(&other, request(command, "http://tauri.localhost")).is_err(),
            "other window must be denied {command}"
        );
        assert!(
            get_ipc_response(&main, request(command, "https://example.invalid")).is_err(),
            "external origin must be denied {command}"
        );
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
    for forbidden in [
        "execute_sql",
        "plugin:sql|execute",
        "plugin:fs|read_text_file",
        "plugin:fs|write_text_file",
        "plugin:shell|execute",
    ] {
        assert!(
            get_ipc_response(&main, request(forbidden, "http://tauri.localhost")).is_err(),
            "forbidden command {forbidden} must be denied"
        );
    }

    // Probe database writes must not appear in the isolated M1.1 task database.
    let initial_list = get_ipc_response(&main, request("list_tasks", "http://tauri.localhost"))
        .expect("main window should list tasks")
        .deserialize::<serde_json::Value>()
        .unwrap();
    assert_eq!(initial_list["total"], 0);
    assert_eq!(initial_list["schemaVersion"], 1);

    // Full M1.1 CRUD lifecycle over native Tauri IPC.
    let created = get_ipc_response(
        &main,
        json_request(
            "create_task",
            "http://tauri.localhost",
            serde_json::json!({
                "request": {
                    "title": "  交稅提醒  ",
                    "notes": "第一行\r\n第二行"
                }
            }),
        ),
    )
    .expect("create_task should succeed")
    .deserialize::<serde_json::Value>()
    .unwrap();
    let task_id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(created["title"], "交稅提醒");
    assert_eq!(created["notes"], "第一行\n第二行");
    assert_eq!(created["completed"], false);
    assert_eq!(created["status"], "open");

    let updated = get_ipc_response(
        &main,
        json_request(
            "update_task",
            "http://tauri.localhost",
            serde_json::json!({
                "request": {
                    "id": task_id,
                    "title": "交稅提醒（已核對）",
                    "notes": "已完成準備\n下週遞交"
                }
            }),
        ),
    )
    .expect("update_task should succeed")
    .deserialize::<serde_json::Value>()
    .unwrap();
    assert_eq!(updated["title"], "交稅提醒（已核對）");
    assert_eq!(updated["notes"], "已完成準備\n下週遞交");

    let completed = get_ipc_response(
        &main,
        json_request(
            "set_task_completed",
            "http://tauri.localhost",
            serde_json::json!({
                "request": { "id": task_id, "completed": true }
            }),
        ),
    )
    .expect("set_task_completed(true) should succeed")
    .deserialize::<serde_json::Value>()
    .unwrap();
    assert_eq!(completed["completed"], true);
    assert_eq!(completed["status"], "done");
    assert!(completed["completedAt"].is_string());

    let reopened = get_ipc_response(
        &main,
        json_request(
            "set_task_completed",
            "http://tauri.localhost",
            serde_json::json!({
                "request": { "id": task_id, "completed": false }
            }),
        ),
    )
    .expect("set_task_completed(false) should succeed")
    .deserialize::<serde_json::Value>()
    .unwrap();
    assert_eq!(reopened["completed"], false);
    assert_eq!(reopened["status"], "open");
    assert!(reopened["completedAt"].is_null());

    let deleted = get_ipc_response(
        &main,
        json_request(
            "delete_task",
            "http://tauri.localhost",
            serde_json::json!({ "request": { "id": task_id } }),
        ),
    )
    .expect("delete_task should succeed")
    .deserialize::<serde_json::Value>()
    .unwrap();
    assert_eq!(deleted["deleted"], true);
    assert_eq!(deleted["alreadyDeleted"], false);

    let duplicate_delete = get_ipc_response(
        &main,
        json_request(
            "delete_task",
            "http://tauri.localhost",
            serde_json::json!({ "request": { "id": task_id } }),
        ),
    )
    .expect("duplicate delete_task should be idempotent")
    .deserialize::<serde_json::Value>()
    .unwrap();
    assert_eq!(duplicate_delete["deleted"], false);
    assert_eq!(duplicate_delete["alreadyDeleted"], true);

    // Structured validation error (malformed ID, nil non-v4 UUID, U+0085/U+FEFF empty title)
    // and unknown-field rejection on task commands.
    for bad_id in ["../bad-id", "00000000-0000-0000-0000-000000000000"] {
        let bad_id_err = get_ipc_response(
            &main,
            json_request(
                "delete_task",
                "http://tauri.localhost",
                serde_json::json!({ "request": { "id": bad_id } }),
            ),
        )
        .unwrap_err();
        assert_eq!(bad_id_err["code"], "INVALID_ID");
    }
    for blank_title in ["\u{0085}", "\u{FEFF}"] {
        let blank_err = get_ipc_response(
            &main,
            json_request(
                "create_task",
                "http://tauri.localhost",
                serde_json::json!({ "request": { "title": blank_title } }),
            ),
        )
        .unwrap_err();
        assert_eq!(blank_err["code"], "VALIDATION_ERROR");
        assert_eq!(blank_err["field"], "title");
    }
    let trimmed_edge = get_ipc_response(
        &main,
        json_request(
            "create_task",
            "http://tauri.localhost",
            serde_json::json!({ "request": { "title": "\u{0085}\u{FEFF}abc\u{FEFF}\u{0085}" } }),
        ),
    )
    .expect("shared Unicode trim should normalize U+0085 and U+FEFF edges")
    .deserialize::<serde_json::Value>()
    .unwrap();
    assert_eq!(trimmed_edge["title"], "abc");
    get_ipc_response(
        &main,
        json_request(
            "delete_task",
            "http://tauri.localhost",
            serde_json::json!({ "request": { "id": trimmed_edge["id"] } }),
        ),
    )
    .expect("cleanup trimmed_edge task");

    // Rapid sequential IPC operations and restricted pagination.
    for idx in 0..12 {
        let item = get_ipc_response(
            &main,
            json_request(
                "create_task",
                "http://tauri.localhost",
                serde_json::json!({
                    "request": { "title": format!("快速項目 {idx}") }
                }),
            ),
        )
        .expect("rapid create_task should succeed")
        .deserialize::<serde_json::Value>()
        .unwrap();
        if idx % 3 == 0 {
            let id = item["id"].as_str().unwrap().to_owned();
            get_ipc_response(
                &main,
                json_request(
                    "set_task_completed",
                    "http://tauri.localhost",
                    serde_json::json!({ "request": { "id": id, "completed": true } }),
                ),
            )
            .expect("rapid set_task_completed should succeed");
        }
    }
    let page = get_ipc_response(
        &main,
        json_request(
            "list_tasks",
            "http://tauri.localhost",
            serde_json::json!({ "request": { "filter": "all", "limit": 5, "offset": 0 } }),
        ),
    )
    .expect("paginated list_tasks should succeed")
    .deserialize::<serde_json::Value>()
    .unwrap();
    assert_eq!(page["total"], 12);
    assert_eq!(page["tasks"].as_array().unwrap().len(), 5);
    assert_eq!(page["hasMore"], true);

    for (cmd, bad_body) in [
        (
            "list_tasks",
            serde_json::json!({ "request": { "sql": "SELECT * FROM tasks" } }),
        ),
        (
            "create_task",
            serde_json::json!({ "request": { "title": "x", "dbPath": "C:/secret.db" } }),
        ),
        (
            "update_task",
            serde_json::json!({ "request": { "id": task_id, "title": "x", "path": "C:/a" } }),
        ),
        (
            "delete_task",
            serde_json::json!({ "request": { "id": task_id, "query": "DROP TABLE tasks" } }),
        ),
        (
            "set_task_completed",
            serde_json::json!({ "request": { "id": task_id, "completed": true, "extra": 1 } }),
        ),
    ] {
        assert!(
            get_ipc_response(&main, json_request(cmd, "http://tauri.localhost", bad_body)).is_err(),
            "unknown field must be rejected for {cmd}"
        );
    }
}
