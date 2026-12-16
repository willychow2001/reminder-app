# Reminder

A Windows feasibility prototype with an existing Electron implementation and an additive Rust + Tauri shell. Both use the same React interface and light/dark tokens. This repository does not yet implement the Phase 2 memo/reminder product.

## Runtime boundaries

- **Electron:** the original default entry and build, including SQLite, online backup, secret-storage and notification feasibility probes.
- **Tauri:** a separate preview identity and renderer build with narrow Rust commands for metadata, isolated SQLite write/read, online backup/restore diagnostics, Windows test notifications and notification status. Only bundled content in the `main` window has permission. No renderer filesystem, SQL, HTTP, process or shell access is enabled.
- Tauri secret storage, single-instance and Electron-specific diagnostics remain **NOT PORTED**. The SQLite/backup/toast buttons use Rust; the Electron path retains its original behavior and layout.
- No migration connects the two runtimes. The Tauri preview never opens the Electron reminder database or secret store. Its sample database is under the preview's local app-data directory, `phase1-isolated/reminder-probe.db`; backup restores target fresh temporary databases only.

## Development

Use Node.js with npm, then install the exact JavaScript dependencies:

```powershell
npm ci
npm run typecheck
npm test
```

### Electron

```powershell
npm run build
```

Outputs are `dist/renderer`, `dist/main` and `dist/preload`. The build audits the sandboxed preload for unsupported Node globals/imports. `npm run dev:renderer` is a browser-only preview with native probes unavailable.

`npm run dist:win` creates a local per-user NSIS installer; installation and native probes can write application data and should be run only in an intended test profile. Building does not install or publish the app.

### Rust + Tauri

On Windows, provide the [official Tauri prerequisites](https://v2.tauri.app/start/prerequisites/): an MSVC Rust toolchain, Microsoft C++ Build Tools/Windows SDK, and WebView2. User-local Rust installations are supported; [rustup documents custom toolchain/cache locations](https://rust-lang.github.io/rustup/installation/index.html#choosing-where-to-install).

```powershell
npm run tauri:check
npm run tauri:test
npm run tauri:dev
npm run tauri:build
npm run tauri:bundle
```

`Cargo.lock` is committed and checks/builds use `--locked`. `tauri:build` creates a native EXE; `tauri:bundle` also creates a current-user NSIS preview installer. WebView2 must already be installed. Both workflows use locally built assets rather than a frontend dev server. `npm run build:tauri-renderer` separately builds the Tauri renderer into `dist/tauri-renderer`.

The Tauri preview uses identifier `com.vismed.reminder.tauri.preview`, distinct from Electron's `com.vismed.reminder`. Electron packaging explicitly includes only its own renderer/main/preload output, even after a Tauri build.

For notifications, install and launch the NSIS preview. It registers only the preview's HKCU notification identity and `reminder-tauri-preview` URI scheme; Electron's identity, shortcuts and data remain separate. Existing foreign registrations are refused. Sending also checks that the URI handler points to the running EXE. The earlier `scripts/preview-toast-identity.ps1` helper only registers an unpackaged identity and cannot provide cold activation; it deliberately refuses to overwrite or remove an installer-owned icon path. Use the preview uninstaller to remove the installed registration. See [installed notification validation](docs/tauri-installed-notifications.md).

## Validation scope

JavaScript tests cover scheduling, SQLite behavior, tokens, Electron IPC/notification contracts, and the Tauri adapter/UI boundary. Rust tests cover disk persistence, online WAL backup and scratch restore, schema/corruption rejection, overlapping notification callbacks and compiled native IPC permissions. Another window, external origin, ungranted core commands, arbitrary SQL and malformed toast requests are denied.

Windows API acceptance, protocol activation, observed banner display and actual foreground focus are separate evidence. Both the toast body and **Open Reminder** action route through the installed URI handler; the single-instance plugin forwards activation to a running preview, or Windows starts it after exit. Use **Refresh Snapshot** to load the saved result, including after cold start. Only exact preview URIs containing known, accepted UUID v4 requests are handled. A local app can invoke the same URI, so activation never by itself marks a banner or click as verified. At most 64 diagnostic records are saved atomically beneath the preview's isolated app-data directory, without toast title/body or reminder contents. No release, updater or production deployment is configured for the Tauri shell.
