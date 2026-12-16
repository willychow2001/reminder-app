# Phase 1 shell validation

The SQLite/Windows notification extension is documented in [Tauri native probes](tauri-native-probes.md). The read-only-shell results below are historical and precede that extension.

Checked on Windows x64, 2026-12-16. This validates the additive Tauri shell, not the deferred native diagnostics or Phase 2 product.

| Check | Result |
| --- | --- |
| JavaScript/TypeScript typecheck | PASS |
| Vitest | PASS: 7 files, 106 tests |
| Existing Electron build | PASS, including sandboxed preload audit |
| Tauri renderer build | PASS, separate from Electron output |
| `cargo check --locked` | PASS |
| `cargo test --locked` | PASS: 2 Rust tests |
| Tauri production build with locked Cargo dependencies | PASS, Windows x64 EXE, no installer |
| Production EXE launch in WebView2 | PASS: actual `get_shell_status` response displayed as read-only bridge connected, protocol 1 |
| Native theme controls | Light and Dark selected successfully; accessibility state and rendered screens checked |
| Deferred native diagnostics | Four probe buttons and snapshot refresh disabled; NOT PORTED badges and unavailable single-instance metrics visible |

The toolchain used Rust/Cargo 1.100.1, existing MSVC 19.29 and Windows SDK 10.0.19041.0, plus WebView2 159.0.4402.55. Rust was installed into isolated user directories without a persistent PATH change; no Visual Studio repair was needed. Installer-based detection did not recognize the incomplete Visual Studio registration, but direct compiler/linker and SDK checks succeeded.

The Rust IPC test uses the actual compiled application manifest and capabilities with Tauri's mock window runtime. It verifies the allowed bundled-main-window metadata response and rejection of another window, an external origin, an ungranted core API and an unported probe. The production-window check separately verifies that real WebView2 rendering and allowed IPC work. This is not a comprehensive live hostile-content or CSP penetration test.

No Electron live diagnostic, reminder migration, real reminder database access, installer execution, release or production deployment formed part of the Tauri validation. The preview has its own application identity and may create its own WebView profile.

`npm audit` reports 13 findings in the existing development/tooling dependency tree (12 moderate, 1 high); production-only audit reports zero. Dependency remediation remains separate work. The unchanged Electron runtime dependencies have not been represented as having a new installed-runtime regression test.
