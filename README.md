# Reminder

A Windows feasibility prototype with an existing Electron implementation and an additive Rust + Tauri shell. Both use the same React interface and light/dark tokens. This repository does not yet implement the Phase 2 memo/reminder product.

## Runtime boundaries

- **Electron:** the original default entry and build, including SQLite, online backup, secret-storage and notification feasibility probes.
- **Tauri:** a separate preview identity and renderer build, exposing only the read-only `get_shell_status` command to bundled content in the `main` window. No filesystem, SQL, HTTP, process, shell or notification plugins are enabled.
- Tauri's SQLite, backup, secret storage, notification, single-instance and Electron-specific diagnostics are **NOT PORTED**. Their UI remains disabled; a successful metadata response does not imply these features work.
- No migration connects the two runtimes. The Tauri preview never opens the Electron reminder database or secret store.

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
```

`Cargo.lock` is committed and checks/builds use `--locked`. The production build creates a native EXE without creating an installer. Both native dev and production workflows use locally built assets rather than a frontend dev server. `npm run build:tauri-renderer` separately builds the Tauri renderer into `dist/tauri-renderer`.

The Tauri preview uses identifier `com.vismed.reminder.tauri.preview`, distinct from Electron's `com.vismed.reminder`. Electron packaging explicitly includes only its own renderer/main/preload output, even after a Tauri build.

## Validation scope

JavaScript tests cover scheduling, SQLite behavior, tokens, Electron IPC/notification contracts, and the Tauri adapter/UI boundary. Rust tests cover the metadata contract and native IPC dispatch using the compiled capability manifest with Tauri's mock window runtime: bundled main-window metadata is allowed; another window, an external origin, ungranted core commands and an unported probe are denied.

These automated tests do not claim that Tauri's unported platform features are implemented. No release, updater or production deployment is configured for the Tauri shell.
