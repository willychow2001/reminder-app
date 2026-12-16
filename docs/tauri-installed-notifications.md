# Installed Windows preview notification validation

Checked on Windows x64 on 2026-12-16. This is a local feasibility preview, not a production reminder service or published installer.

## Build and isolation

Run `npm run tauri:bundle` with the MSVC Rust toolchain, Windows SDK and WebView2 available. The current-user NSIS installer is created beneath `src-tauri/target/release/bundle/nsis/`. WebView2 installation is deliberately skipped; this preview requires the existing runtime.

The preview uses product name **Reminder Tauri Preview**, AUMID `com.vismed.reminder.tauri.preview`, a separate installation directory, Start Menu shortcut and app-data directory. The installer registers the dedicated `reminder-tauri-preview` URI handler in HKCU. It accepts the preceding owned preview registration but refuses a different owner. Uninstallation removes the preview registration only when it still points to that installed EXE. No Electron identity, user database, shortcut or settings are migrated.

Toast body and **Open Reminder** use Windows protocol activation. A single-instance plugin forwards the second process's arguments to the running preview; with no preview process, Windows starts the installed EXE. The application accepts only exact `reminder-tauri-preview://toast/<UUID-v4>` arguments matching a known API-accepted request. Unknown schemes, extra query strings and arbitrary paths are ignored. Sending refuses a missing URI handler or one pointing to another EXE.

At most 64 diagnostic records are stored atomically in the preview's `phase1-isolated/toast-history.json`. They contain IDs, timestamps and results, without toast title/body or reminder contents. Startup loads the bounded history; malformed or oversized history is rejected without deletion. **Refresh Snapshot** loads persisted results even when the new renderer has no prior toast state. A late activation updates its own record and cannot replace the newest request.

## Final build evidence

| Check | Observed result |
| --- | --- |
| TypeScript | `npm run typecheck` passed |
| JavaScript | `npm test`: 8 files, 111 tests passed |
| Rust | `cargo test --manifest-path src-tauri/Cargo.toml --locked`: 13 tests passed |
| Rust format | `cargo fmt --manifest-path src-tauri/Cargo.toml --check` passed |
| Electron build | `npm run build` passed, including sandboxed preload audit |
| Installer build | `npm run tauri:bundle` passed; local NSIS bundle, approximately 2.64 MiB |
| Installer SHA256 | `5753DE46791F8ABADD85576F9F0967B6DBB353E92791D55A4408D34F234E6AF9` |
| Installed EXE SHA256 | `24E1FF95C9F4F31B6737CE3B4D4C9B6C538BD7782C4FA162FC7ABF09BE6D7710` |
| Actual installation | Silent current-user install returned exit 0; installed EXE and preview Start Menu shortcut present |
| Shortcut identity | Preview AUMID matched the notification identity; Electron retained its separate AUMID and unchanged shortcut SHA256 |
| API acceptance | Final requests persisted `accepted=true`, Windows setting `Enabled`; display remained unverified in app state |
| Actual banner | Desktop captures visually showed preview name, probe title, body and **Open Reminder** action |
| Running-process activation | Minimized preview PID 41656 was restored by invoking the notification-center body at 09:18:12 UTC; independent Win32 read at 09:18:12.578 showed the same PID/HWND foreground, visible and not minimized |
| Complete process exit | After a fresh notification, normal window close exited PID 41656; at 09:18:29.098 UTC there were zero `reminder-tauri-shell` processes |
| Actual cold activation | Notification-center **Open Reminder** invoked at 09:18:38.370 UTC; Windows launched installed PID 26372; independent Win32 read at 09:18:38.835 showed the new main HWND foreground, visible and not minimized |
| Cold-state correlation | UUID `9cb958de-1e6b-4312-9b66-adf769ad1291`, sent 09:18:26.185 UTC, persisted activation at 09:18:38.777 with `coldStart=true`, `activationPid=26372` and `focusSucceeded=true` |
| Rendered cold-state result | Refresh displayed the matching UUID, **Activation Received YES**, **Cold Start YES**, **Focus APIs Succeeded YES**, and **ACTIVATION RECEIVED / DISPLAY UNVERIFIED**; visually inspected |

## Evidence boundaries

`accepted` means the Windows Show API returned successfully. It does not prove delivery or display. `activationSource=protocol` means this process received the URI; another local program can invoke that URI, so the application deliberately leaves `shown` and `clicked` false and labels display unverified. `focusSucceeded` means the window API calls succeeded; the separate Win32 foreground read above supplies actual focus evidence. The desktop banner captures and notification-center UI Automation actions supply separate display and interaction evidence. These are observations from this local test, not guarantees for every Windows configuration.

Orca Computer Use drove the installed WebView UI. Its app inventory could not target the Windows notification-center host, so the owner-authorized foreground keyboard shortcut opened Notification Center and native UI Automation invoked the specific preview notification's body/button. No synthetic URI launch was substituted for the shell interaction. No foreground mouse input was used for these notification-center actions. Future foreground interactions follow the owner's newer instruction to request their manual click.

An earlier exploratory warm run produced multiple preview notifications during other desktop activity, so it is not treated as a single-send experiment. The final run removed only the preview identity's test notifications before the fresh cold-start request; its UUID, zero-process checkpoint, shell action and new process were correlated. Raw desktop captures, local UI helpers and diagnostics remain ignored local artifacts, because captures can include unrelated desktop content.

This does not verify restart across a Windows reboot, future scheduled notifications while the app is stopped, production reminder scheduling, unattended notification delivery, installer signing/SmartScreen reputation, exhaustive activation races or every asynchronous Windows failure event. WebView2 must be preinstalled. General second-launch focus metrics in the shared Phase 1 UI remain unported; the tested single-instance path is notification activation. The preview remains installed with diagnostic data for independent review. There is no merge, release, installer upload or production deployment.

## Reproduce

1. Install the locally built NSIS preview into its own directory and launch the installed EXE. Confirm the preview shortcut identity and that Electron remains separate.
2. Send one test toast. Record its UUID and API result; visually observe its banner separately. Minimize the preview, click the notification body, and independently check that the same process becomes foreground. Refresh the app's diagnostic result.
3. Send a fresh toast, record its UUID, then close the preview normally. Confirm its PID exited and zero preview processes remain. Open Notification Center and click the matching preview's **Open Reminder** action. Record the new installed PID and actual foreground window before refreshing the persisted cold-state result.

If automation needs a foreground click, identify its location and wait for the owner to perform it. Do not change global notification or focus settings to force a pass.

Platform references: [Tauri single-instance plugin](https://v2.tauri.app/plugin/single-instance/), [Tauri NSIS installer configuration](https://v2.tauri.app/reference/config/), and [Windows protocol toast actions](https://learn.microsoft.com/en-us/uwp/schemas/tiles/toastschema/element-action).
