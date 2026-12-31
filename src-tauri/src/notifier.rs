use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
pub const APP_ID: &str = "com.vismed.reminder.tauri.preview";

fn require_identity(registered: bool) -> Result<(), String> {
    if registered {
        Ok(())
    } else {
        Err("Preview notification identity missing; run scripts/preview-toast-identity.ps1 -Action Register explicitly before sending".into())
    }
}

#[cfg(windows)]
fn preview_identity_registered() -> bool {
    use windows::{
        core::{h, PCWSTR},
        Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ},
    };
    // Read only: registration is a separate, explicit owner operation.
    let key: Vec<u16> = format!("Software\\Classes\\AppUserModelId\\{APP_ID}\0")
        .encode_utf16()
        .collect();
    let mut name = [0u16; 256];
    let mut bytes = std::mem::size_of_val(&name) as u32;
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(key.as_ptr()),
            h!("DisplayName"),
            RRF_RT_REG_SZ,
            None,
            Some(name.as_mut_ptr().cast()),
            Some(&mut bytes),
        )
    };
    result.0 == 0 && name[0] != 0
}

#[cfg(windows)]
fn notification_preflight() -> Result<String, String> {
    use windows::{
        core::PCWSTR,
        Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ},
    };
    let key: Vec<u16> = "Software\\Classes\\reminder-tauri-preview\\shell\\open\\command\0"
        .encode_utf16()
        .collect();
    let mut command = [0u16; 32768];
    let mut bytes = std::mem::size_of_val(&command) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(key.as_ptr()),
            PCWSTR::null(),
            RRF_RT_REG_SZ,
            None,
            Some(command.as_mut_ptr().cast()),
            Some(&mut bytes),
        )
    };
    let end = command
        .iter()
        .position(|c| *c == 0)
        .unwrap_or(command.len());
    let actual = String::from_utf16_lossy(&command[..end]);
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if status.0 != 0 || actual != format!("\"{}\" \"%1\"", exe.display()) {
        return Err("Preview activation handler missing or points to another EXE; build with npm run tauri:bundle, install and launch the installed preview".into());
    }
    use windows::{core::HSTRING, UI::Notifications::ToastNotificationManager};
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))
        .map_err(|e| e.to_string())?;
    let setting = notifier.Setting().map_err(|e| e.to_string())?;
    require_setting_enabled(setting)?;
    Ok("Enabled".into())
}

#[cfg(windows)]
fn require_setting_enabled(
    setting: windows::UI::Notifications::NotificationSetting,
) -> Result<(), String> {
    if setting != windows::UI::Notifications::NotificationSetting::Enabled {
        return Err(format!("Windows blocks preview notifications: {setting:?}"));
    }
    Ok(())
}
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToastRequest {
    pub title: Option<String>,
    pub body: Option<String>,
}
pub fn bounded(value: Option<String>, fallback: &str) -> Result<String, String> {
    let value = value.unwrap_or_default();
    let value = value.trim();
    if value.chars().count() > 200 {
        return Err("Toast text exceeds 200 characters".into());
    }
    Ok(if value.is_empty() { fallback } else { value }.to_owned())
}
#[derive(Default, serde::Serialize, serde::Deserialize)]
pub struct ToastHistory {
    entries: VecDeque<Value>,
}
impl ToastHistory {
    fn accepted(&mut self, id: &str) {
        // Accepted is a transport result; only interaction verifies display.
        self.update(id, "accepted", json!(true));
    }
    pub fn insert(&mut self, entry: Value) {
        self.entries.push_back(entry);
        if self.entries.len() > 64 {
            self.entries.pop_front();
        }
    }
    pub fn update(&mut self, id: &str, field: &str, value: Value) {
        if let Some(entry) = self.entries.iter_mut().find(|e| e["notificationId"] == id) {
            entry[field] = value;
        }
    }
    pub fn latest(&self) -> Value {
        self.entries.back().cloned().unwrap_or(Value::Null)
    }
}
pub type History = Arc<Mutex<ToastHistory>>;

fn history_path<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("phase1-isolated")
        .join("toast-history.json"))
}

pub fn load_history<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    use tauri::Manager;
    let path = history_path(app)?;
    if path.exists() {
        // Diagnostic metadata only: no notification title/body or reminder data.
        let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
        if file.metadata().map_err(|e| e.to_string())?.len() > 256_000 {
            return Err("Preview notification history exceeds limit; left untouched".into());
        }
        let history: ToastHistory = serde_json::from_reader(file).map_err(|e| e.to_string())?;
        if history.entries.len() > 64 {
            return Err("Preview history exceeds 64 entries".into());
        }
        *app.state::<crate::NativeState>()
            .history
            .lock()
            .map_err(|_| "Notification state unavailable")? = history;
    }
    Ok(())
}

fn persist<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    history: &ToastHistory,
) -> Result<(), String> {
    use std::io::Write;
    let path = history_path(app)?;
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let mut temp =
        tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(|e| e.to_string())?;
    temp.write_all(&serde_json::to_vec(history).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn activation_id(arg: &str) -> Option<String> {
    let id = arg.strip_prefix("reminder-tauri-preview://toast/")?;
    let uuid = uuid::Uuid::parse_str(id).ok()?;
    (uuid.to_string() == id && uuid.get_version_num() == 4).then(|| id.to_owned())
}

pub fn activate<R: tauri::Runtime>(app: &tauri::AppHandle<R>, args: &[String], cold: bool) {
    use tauri::Manager;
    let state = app.state::<crate::NativeState>();
    let Ok(mut history) = state.history.lock() else {
        return;
    };
    let Some(id) = args.iter().filter_map(|arg| activation_id(arg)).find(|id| {
        history
            .entries
            .iter()
            .any(|entry| entry["notificationId"] == *id && entry["accepted"] == true)
    }) else {
        return;
    };
    let focused = app
        .get_webview_window("main")
        .map(|w| {
            w.unminimize()
                .and_then(|_| w.show())
                .and_then(|_| w.set_focus())
                .is_ok()
        })
        .unwrap_or(false);
    // A protocol URI can also be invoked manually. Do not manufacture display
    // or click evidence from receipt of a routable local URI.
    history.update(&id, "ok", json!(true));
    history.update(&id, "focusSucceeded", json!(focused));
    history.update(&id, "activationSource", json!("protocol"));
    history.update(&id, "coldStart", json!(cold));
    history.update(&id, "activationTimestamp", json!(crate::database::now()));
    history.update(&id, "activationPid", json!(std::process::id()));
    // URI activation is routable from other local apps; independent shell-click
    // observation is still necessary to establish a real user interaction.
    if let Err(error) = persist(app, &history) {
        history.update(&id, "failedError", json!(error));
    }
}

fn escape_xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn toast_xml(id: &str, title: &str, body: &str) -> String {
    let uri = format!("reminder-tauri-preview://toast/{id}");
    format!(
        r#"<toast activationType="protocol" launch="{uri}" duration="long"><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual><actions><action content="Open Reminder" activationType="protocol" arguments="{uri}"/></actions></toast>"#,
        escape_xml(title),
        escape_xml(body)
    )
}
pub fn send<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    history: History,
    req: ToastRequest,
) -> Result<Value, String> {
    let title = bounded(req.title, "Reminder Phase 1 Probe")?;
    let body = bounded(req.body, "Click Open Reminder to verify focus handling.")?;
    let id = uuid::Uuid::new_v4().to_string();
    let entry = json!({"notificationId":id,"ok":false,"supported":cfg!(windows),"accepted":false,"shown":false,"clicked":false,"focusSucceeded":false,"identityRegistered":false,"notificationSetting":null,"failedError":null,"appUserModelId":APP_ID,"timestamp":crate::database::now()});
    history
        .lock()
        .map_err(|_| "Notification state unavailable")?
        .insert(entry.clone());
    #[cfg(windows)]
    {
        let registered = preview_identity_registered();
        history
            .lock()
            .map_err(|_| "Notification state unavailable")?
            .update(&id, "identityRegistered", json!(registered));
        if let Err(error) = require_identity(registered) {
            let mut h = history
                .lock()
                .map_err(|_| "Notification state unavailable")?;
            h.update(&id, "failedError", json!(error));
            return Ok(h.latest());
        }
        match notification_preflight() {
            Ok(setting) => {
                let mut h = history
                    .lock()
                    .map_err(|_| "Notification state unavailable")?;
                h.update(&id, "notificationSetting", json!(setting));
            }
            Err(error) => {
                let mut h = history
                    .lock()
                    .map_err(|_| "Notification state unavailable")?;
                h.update(&id, "failedError", json!(error));
                return Ok(h.latest());
            }
        }
        // Persist before dispatch so a process exit cannot lose the request ID.
        persist(
            &app,
            &*history
                .lock()
                .map_err(|_| "Notification state unavailable")?,
        )?;
        let result = (|| -> windows::core::Result<()> {
            use windows::{
                core::HSTRING,
                Data::Xml::Dom::XmlDocument,
                UI::Notifications::{ToastNotification, ToastNotificationManager},
            };
            let xml = XmlDocument::new()?;
            xml.LoadXml(&HSTRING::from(toast_xml(&id, &title, &body)))?;
            let toast = ToastNotification::CreateToastNotification(&xml)?;
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))?
                .Show(&toast)
        })();
        let mut h = history
            .lock()
            .map_err(|_| "Notification state unavailable")?;
        match result {
            Ok(()) => {
                h.accepted(&id);
            }
            Err(e) => h.update(&id, "failedError", json!(e.to_string())),
        }
        persist(&app, &h)?;
        return Ok(h
            .entries
            .iter()
            .find(|e| e["notificationId"] == id)
            .cloned()
            .unwrap_or(entry));
    }
    #[cfg(not(windows))]
    {
        let _ = (app, title, body);
        let mut h = history
            .lock()
            .map_err(|_| "Notification state unavailable")?;
        h.update(
            &id,
            "failedError",
            json!("Windows notifications unavailable on this platform"),
        );
        Ok(h.latest())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn activation_only_accepts_exact_preview_uuid_v4_uri() {
        let id = "869d62ec-0849-4de2-986d-fce321152b21";
        assert_eq!(
            activation_id(&format!("reminder-tauri-preview://toast/{id}")),
            Some(id.into())
        );
        for arg in [
            "https://example.com",
            "reminder-tauri-preview://toast/../../../secret",
            "reminder-tauri-preview://toast/869d62ec-0849-4de2-986d-fce321152b21?x=1",
            "reminder-tauri-preview://toast/869d62ec-0849-1de2-986d-fce321152b21",
        ] {
            assert_eq!(activation_id(arg), None);
        }
    }
    #[test]
    fn protocol_activation_requires_a_known_accepted_request() {
        use tauri::Manager;
        let app = tauri::test::mock_builder()
            .manage(crate::NativeState {
                database: Mutex::new(None),
                task_database: Mutex::new(None),
                sticky: Default::default(),
                history: Default::default(),
            })
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        activate(
            app.handle(),
            &["reminder-tauri-preview://toast/869d62ec-0849-4de2-986d-fce321152b21".into()],
            true,
        );
        assert!(app
            .state::<crate::NativeState>()
            .history
            .lock()
            .unwrap()
            .latest()
            .is_null());
    }
    #[test]
    fn protocol_toast_escapes_text_and_routes_body_and_button() {
        let xml = toast_xml("test-id", "<&\"", "body & >");
        assert!(xml.contains("&lt;&amp;&quot;"));
        assert!(xml.contains("body &amp; &gt;"));
        assert_eq!(xml.matches("activationType=\"protocol\"").count(), 2);
        assert_eq!(
            xml.matches("reminder-tauri-preview://toast/test-id")
                .count(),
            2
        );
    }
    #[cfg(windows)]
    #[test]
    fn blocked_settings_fail_without_sending_or_changing_settings() {
        use windows::UI::Notifications::NotificationSetting;
        assert!(require_setting_enabled(NotificationSetting::Enabled).is_ok());
        for setting in [
            NotificationSetting::DisabledForApplication,
            NotificationSetting::DisabledForUser,
            NotificationSetting::DisabledByGroupPolicy,
            NotificationSetting::DisabledByManifest,
            NotificationSetting(99),
        ] {
            assert!(require_setting_enabled(setting)
                .unwrap_err()
                .contains("Windows blocks"));
        }
    }
    #[test]
    fn accepted_does_not_verify_display_and_history_stays_bounded() {
        let mut h = ToastHistory::default();
        for i in 0..70 {
            h.insert(
                json!({"notificationId":i.to_string(),"ok":false,"shown":false,"accepted":false}),
            );
        }
        h.accepted("69");
        assert_eq!(h.latest()["accepted"], true);
        assert_eq!(h.latest()["ok"], false);
        assert_eq!(h.latest()["shown"], false);
        assert_eq!(h.entries.len(), 64);
        h.accepted("68");
        assert_eq!(h.latest()["notificationId"], "69");
    }
    #[test]
    fn missing_identity_is_actionable_and_never_registers() {
        assert!(require_identity(false)
            .unwrap_err()
            .contains("-Action Register"));
        assert!(require_identity(true).is_ok());
    }
    #[test]
    fn overlapping_callbacks_do_not_replace_latest() {
        let mut h = ToastHistory::default();
        h.insert(json!({"notificationId":"a","clicked":false}));
        h.insert(json!({"notificationId":"b","clicked":false}));
        h.update("a", "clicked", json!(true));
        assert_eq!(h.latest()["notificationId"], "b");
        assert_eq!(h.latest()["clicked"], false);
    }
    #[test]
    fn request_validation() {
        assert!(bounded(Some("x".repeat(201)), "default").is_err());
        assert!(serde_json::from_value::<ToastRequest>(json!({"path":"C:/secret"})).is_err());
        assert_eq!(bounded(Some("  ".into()), "default").unwrap(), "default");
    }
}
