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
#[derive(Default)]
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
        use tauri::Manager;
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
        let clicked_history = history.clone();
        let clicked_id = id.clone();
        let toast = tauri_winrt_notification::Toast::new(APP_ID)
            .title(&title)
            .text1(&body)
            .add_button("Open Reminder", &id)
            .on_activated(move |_| {
                let focused = app
                    .get_webview_window("main")
                    .map(|w| {
                        w.unminimize()
                            .and_then(|_| w.show())
                            .and_then(|_| w.set_focus())
                            .is_ok()
                    })
                    .unwrap_or(false);
                if let Ok(mut h) = clicked_history.lock() {
                    h.update(&clicked_id, "clicked", json!(true));
                    h.update(&clicked_id, "shown", json!(true));
                    h.update(&clicked_id, "ok", json!(true));
                    h.update(&clicked_id, "focusSucceeded", json!(focused));
                }
                Ok(())
            });
        let result = toast.show();
        let mut h = history
            .lock()
            .map_err(|_| "Notification state unavailable")?;
        match result {
            Ok(()) => {
                h.accepted(&id);
            }
            Err(e) => h.update(&id, "failedError", json!(e.to_string())),
        }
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
