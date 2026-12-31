import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../src/renderer/App';
import { TauriShellStatus } from '../src/renderer/TauriShellStatus';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('Tauri shell boundary', () => {
  it('keeps the Rust schema equivalent to the frozen Electron migration', () => {
    const source = read('src/main/db/migrations.ts');
    const sql = source.match(/upSql: `([\s\S]*?)`/)?.[1];
    expect(read('src-tauri/src/schema-v1.sql').trim()).toBe(sql?.trim());
  });
  it('ports three diagnostics while retaining unported safeStorage and browser gating', () => {
    const html = renderToStaticMarkup(createElement(App, { shellKind: 'tauri', shellNotice: createElement(TauriShellStatus) }));
    expect(html).toContain('TAURI PHASE 1 SHELL');
    expect(html).toContain('Connecting to Rust');
    expect(html).not.toContain('Rust bridge connected');
    expect(html.match(/>NOT PORTED<\/span>/g)).toHaveLength(1);
    expect(html.match(/class="btn btn-primary" disabled=""/g)).toHaveLength(4);
    expect(html).toContain('Lock: NOT PORTED');
    expect(html).not.toContain('PRELOAD UNAVAILABLE');
    expect(html).not.toContain('ACQUIRED');
  });

  it('preserves the Electron/browser default UI path', () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('PRELOAD UNAVAILABLE');
    expect(html).not.toContain('TAURI PHASE 1 SHELL');
    expect(html.match(/>NOT RUN<\/span>/g)).toHaveLength(4);
  });

  it('grants separate local main and sticky-note capabilities and keeps builds separate', () => {
    const config = JSON.parse(read('src-tauri/tauri.conf.json'));
    const capability = JSON.parse(read('src-tauri/capabilities/main.json'));
    const stickyCapability = JSON.parse(read('src-tauri/capabilities/sticky.json'));
    expect(config.app.security.capabilities).toEqual(['main-shell', 'sticky-note']);
    expect(config.app.withGlobalTauri).toBe(false);
    expect(config.app.windows).toHaveLength(1);
    expect(config.app.windows[0].label).toBe('main');
    expect(capability.windows).toEqual(['main']);
    expect(capability.local).toBe(true);
    expect(capability.remote).toBeUndefined();
    expect(capability.permissions).toEqual([
      'allow-shell-status',
      'allow-phase1-probes',
      'allow-task-crud',
      'allow-sticky-launch',
      'core:event:allow-listen',
      'core:event:allow-unlisten',
    ]);
    expect(stickyCapability.windows).toEqual(['sticky-*']);
    expect(stickyCapability.local).toBe(true);
    expect(stickyCapability.remote).toBeUndefined();
    expect(stickyCapability.permissions).toEqual([
      'allow-sticky-note',
      'core:event:allow-listen',
      'core:event:allow-unlisten',
    ]);
    const shellToml = read('src-tauri/permissions/shell.toml');
    expect(shellToml).toContain('commands.allow = ["get_shell_status"]');
    expect(shellToml).toContain(
      'commands.allow = ["list_tasks", "create_task", "update_task", "delete_task", "set_task_completed"]',
    );
    expect(shellToml).toContain(
      'commands.allow = ["open_sticky_note", "get_open_sticky_notes"]',
    );
    expect(shellToml).toContain(
      'commands.allow = ["get_task", "create_task", "update_task", "delete_task", "set_task_completed", "get_sticky_context", "open_sticky_note", "start_sticky_drag", "set_sticky_dirty", "close_sticky_note", "focus_main_window"]',
    );
    expect(shellToml).not.toMatch(/fs:|sql:|shell:|http:/i);
    for (const command of [
      'get_shell_status',
      'run_sqlite_probe',
      'run_backup_probe',
      'send_test_toast',
      'get_toast_status',
      'list_tasks',
      'get_task',
      'create_task',
      'update_task',
      'delete_task',
      'set_task_completed',
      'open_sticky_note',
      'get_open_sticky_notes',
      'get_sticky_context',
      'start_sticky_drag',
      'set_sticky_dirty',
      'close_sticky_note',
      'focus_main_window',
    ]) {
      expect(read('src-tauri/build.rs')).toContain(`"${command}"`);
    }
    expect(config.build.frontendDist).toBe('../dist/tauri-renderer');
    expect(config.build.devUrl).toBeUndefined();
    expect(config.identifier).not.toBe('com.vismed.reminder');
    expect(config.bundle.active).toBe(true);
    expect(config.bundle.targets).toEqual(['nsis']);
    expect(config.bundle.windows.nsis.installMode).toBe('currentUser');
    expect(read('electron-builder.yml')).not.toContain('  - dist/**/*');
    expect(config.app.security.csp).toContain('connect-src ipc: http://ipc.localhost;');
    expect(config.app.security.csp).toContain("frame-src 'none'");
    expect(config.app.security.csp).not.toMatch(/unsafe-|\*/);
    expect(read('index.html')).toContain("connect-src 'none'");
    expect(read('tauri-shell/index.html')).not.toContain('http-equiv="Content-Security-Policy"');
  });
});
