# Tauri SQLite and Windows notification probes

The installed-preview activation work supersedes the unpackaged notification path and the cold-start gap below. See [installed notification validation](tauri-installed-notifications.md) for current build instructions, observed results and limitations. The following remains the historical running-process verification record.

Checked on Windows x64, 2026-12-16. This extends the Phase 1 feasibility shell; it does not implement the Phase 2 reminder product.

## Data and permissions

Rust uses pinned `rusqlite` with bundled SQLite and its online backup API. A mutex serializes database operations, and blocking work runs outside the WebView thread. The frozen schema matches the Electron v1 migration; a test checks for drift. WAL, foreign keys and a five-second busy timeout are enabled. Unsupported, unrecognized and corrupt databases are rejected without reset or migration.

The SQLite button lazily opens only the preview's local app-data `phase1-isolated/reminder-probe.db` and inserts a diagnostic sample with a UUID. It never opens the Electron database or secret store. Backup and restore use fresh temporary files; they check integrity, foreign keys, schema and row equivalence across all six tables, then remove the scratch files after closing connections. An uninitialized backup request returns `Run SQLite probe first`. No restore targets a live database, and backup steps have a ten-second deadline.

Only local bundled content in the `main` window may invoke the five fixed commands. The renderer has no general SQL, file-path, shell, filesystem or HTTP access. Toast text is bounded and unknown request fields are rejected. Native IPC tests exercise the compiled capabilities with Tauri's mock runtime and disposable SQLite files. They do not display notifications.

## Preview notification identity

Windows notifications use `com.vismed.reminder.tauri.preview`, separate from Electron's identity. Sending checks for a user-level preview registration and an enabled Windows notification setting; it never registers an identity or changes notification settings automatically.

From the repository root:

```powershell
powershell.exe -NoProfile -File scripts/preview-toast-identity.ps1 -Action Status
powershell.exe -NoProfile -File scripts/preview-toast-identity.ps1 -Action Plan
powershell.exe -NoProfile -File scripts/preview-toast-identity.ps1 -Action Register -WhatIf
powershell.exe -NoProfile -File scripts/preview-toast-identity.ps1 -Action Register
```

Register explicitly creates only `HKCU\Software\Classes\AppUserModelId\com.vismed.reminder.tauri.preview`, with the preview display name, local icon path and ownership marker. It is idempotent and refuses foreign contents. The icon path depends on this checkout staying in place. `-Action Unregister`, also supporting `-WhatIf`, removes only a matching owned registration and refuses modified or extra contents. It does not remove application data or Windows-managed notification history/settings. This unpackaged identity registration is not an installer, Start Menu shortcut or cold-start activation registration.

Each toast has a UUID; the latest 64 results are retained. Callbacks update their own request, so an older click cannot replace the latest result. The activated callback attempts to unminimize, show and focus the running main window. The renderer refreshes callback evidence only after **Refresh Snapshot**.

## Evidence and limitations

| Check | Actual result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm test` | PASS, 8 files / 110 tests |
| `npm run build` | PASS, including sandboxed Electron preload audit |
| `npm run build:tauri-renderer` | PASS |
| `cargo test --manifest-path src-tauri/Cargo.toml --locked --offline` | PASS, 10 tests |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check` | PASS |
| Existing native release build | SHA256 `70B62583329403C645789F129D2270A8D1DE0B71821D46BB944D392C7A0AB6E6`, matching the preceding successful native build |
| Actual native WebView2 SQLite/backup diagnostics | Previously observed schema 1, WAL, persisted sample and equivalent online backup/scratch restore |
| Preview identity and Windows setting | Registered / Enabled in the running app |
| New live notification dispatch | API accepted; app correctly reported display unverified |
| Actual desktop banner | Visually observed with preview name, probe title, body and **Open Reminder** button |
| Actual click callback and foreground focus | PASS: notification-center **Open Reminder** restored the minimized preview and made it the Windows foreground window; refresh showed **Clicked YES**, **Focus Succeeded YES** and **DISPLAY VERIFIED BY CLICK** |
| Installed Tauri/Start Menu identity and cold-start activation | **UNVERIFIED**; no Tauri installer or shortcut was installed |

API acceptance proves that dispatch returned successfully. It does not prove that Windows displayed the notification. The UI keeps **API ACCEPTED / DISPLAY UNVERIFIED** until an activated callback provides interaction evidence; only then does it show **DISPLAY VERIFIED BY CLICK**. `focusSucceeded` currently records the success of the unminimize/show/focus API calls, not an independent observation of the Windows foreground window. Asynchronous platform failure events are not exposed by the current wrapper and may remain unverified.

During the final live attempt, the original preview process exited independently; the same release EXE was relaunched in the background. A new request at `2026-12-16T08:29:48.351Z`, UUID `869d62ec-0849-4de2-986d-fce321152b21`, had a visually observed banner. A second request at `2026-12-16T08:30:45.745Z`, UUID `d3fc204e-62cf-4728-a0a5-0c9e9da5971d`, was API accepted; background UI Automation did not find its button. These two sends alone did not establish a click.

After the owner authorized brief foreground interaction, the preview was minimized and Windows Notification Center was opened. Orca could not target that system window or focus the taskbar, so Windows native input opened the center and UI Automation addressed its actual window handle. At `2026-12-16T08:35:18.228Z`, the existing latest preview notification's **Open Reminder** button was invoked through the Windows shell's `InvokePattern`. Immediately afterward, independent Win32 reads showed the preview's HWND and PID were the foreground window, it was visible and no longer minimized. Refreshing the app showed **DISPLAY VERIFIED BY CLICK**, **Clicked YES**, **Focus Succeeded YES**, registration YES and Windows setting Enabled for UUID `6556d34c-85ea-48ce-befb-c5de98e37d34`, sent at `2026-12-16T08:31:35.659Z`. A later foreground read confirmed the same window remained foreground. The rendered diagnostic fields were visually inspected.

Other manual activity was present during this session; the clicked latest notification was sent during that activity, rather than one of the two automation-controlled sends above. The shell action, callback result and actual foreground observation are verified, but this was not an isolated single-send A/B experiment. The registered unpackaged preview identity was sufficient for this running-process check; no installer was needed or tested. No code repair was required after this successful activation check. No global notification settings, real reminder data, registry values or installed shortcuts were changed by this verification pass. Desktop captures and raw local diagnostics are kept outside the published source.

## Repeating the completed running-process check

With the preview running, use the newest preview notification in Windows Notification Center, or send one test notification if needed. Minimize the preview, click **Open Reminder**, and confirm that its window becomes visible and foreground. Click **Refresh Snapshot** and record the matching UUID, **Clicked YES** and **Focus Succeeded YES**, separately from the observed window behavior. A successful API result alone does not close this check. Foreground automation requires the owner's agreement to the screen interaction; that agreement was obtained for the verification above.

Secret storage, single-instance focus, Electron security diagnostics, user-data migration, installed-app activation and activation after process exit remain separate work. No installer, release or production deployment is included.
