import { Fragment, type Dispatch, type ReactNode, type SetStateAction, useCallback, useEffect, useRef, useState } from 'react';
import { tauriAvailable, runTauriSqliteProbe, runTauriBackupProbe, sendTauriToast, readTauriToast, type TauriToastResult } from './tauriBridge';
import { TauriToastStatus } from './TauriToastStatus';
import {
  APP_USER_MODEL_ID,
  type BackupRestoreProbeResult,
  type Phase1DiagnosticsSnapshot,
  type SafeStorageProbeResult,
  type SingleInstanceState,
  type SqliteProbeResult,
  type ThemePreference,
  type ToastProbeResult,
} from '../shared/types';

interface ProbeState<T> {
  running: boolean;
  result: T | null;
  callError: string | null;
}

interface DiagnosticField {
  label: string;
  value: string;
}

interface TokenSwatchSpec {
  id: 'emergency' | 'high' | 'done' | 'accent' | 'secondary' | 'muted';
  label: string;
  cssVar: string;
  className: string;
}

const INITIAL_PROBE_STATE = <T,>(): ProbeState<T> => ({
  running: false,
  result: null,
  callError: null,
});

const TOKEN_STRIP_ITEMS: readonly TokenSwatchSpec[] = [
  { id: 'emergency', label: 'Emergency', cssVar: '--emergency-text', className: 'token-emergency' },
  { id: 'high', label: 'High', cssVar: '--high-text', className: 'token-high' },
  { id: 'done', label: 'Done', cssVar: '--done-text', className: 'token-done' },
  { id: 'accent', label: 'Accent', cssVar: '--accent-text', className: 'token-accent' },
  { id: 'secondary', label: 'Secondary', cssVar: '--text-secondary', className: 'token-secondary' },
  { id: 'muted', label: 'Muted', cssVar: '--text-muted', className: 'token-muted' },
];

const SURFACE_CARDS = [
  { key: 'canvas', title: '--canvas Surface', surfaceClass: 'surface-canvas' },
  { key: 'row', title: '--row Surface', surfaceClass: 'surface-row' },
] as const;

function IconMonitor() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8" />
      <path d="M12 17v4" />
    </svg>
  );
}

function IconSun() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2" />
      <path d="M12 20v2" />
      <path d="m4.93 4.93 1.41 1.41" />
      <path d="m17.66 17.66 1.41 1.41" />
      <path d="M2 12h2" />
      <path d="M20 12h2" />
      <path d="m6.34 17.66-1.41 1.41" />
      <path d="m19.07 4.93-1.41 1.41" />
    </svg>
  );
}

function IconMoon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </svg>
  );
}

function IconCheckCircle() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function IconXCircle() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6" />
      <path d="m9 9 6 6" />
    </svg>
  );
}

function IconCircleDashed() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10.1 2.182a10 10 0 0 1 3.8 0" />
      <path d="M13.9 21.818a10 10 0 0 1-3.8 0" />
      <path d="M17.609 3.721a10 10 0 0 1 2.69 2.7" />
      <path d="M2.182 13.9a10 10 0 0 1 0-3.8" />
      <path d="M20.279 17.609a10 10 0 0 1-2.7 2.69" />
      <path d="M21.818 10.1a10 10 0 0 1 0 3.8" />
      <path d="M3.721 6.391a10 10 0 0 1 2.7-2.69" />
      <path d="M6.391 20.279a10 10 0 0 1-2.69-2.7" />
    </svg>
  );
}

function IconAlertTriangle() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}

function IconShieldCheck() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function IconRefresh() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </svg>
  );
}

function IconTokenKind({ id }: { id: TokenSwatchSpec['id'] }) {
  switch (id) {
    case 'emergency':
      return <IconAlertTriangle />;
    case 'high':
      return <IconCircleDashed />;
    case 'done':
      return <IconCheckCircle />;
    case 'accent':
      return <IconShieldCheck />;
    case 'secondary':
    case 'muted':
      return <IconMonitor />;
  }
}

function ProbeStatusBadge({ running, ok, hasError, notPorted = false }: { running: boolean; ok: boolean | null; hasError: boolean; notPorted?: boolean }) {
  if (notPorted) return <span className="status-badge status-warn">NOT PORTED</span>;
  if (running) {
    return (
      <span className="status-badge status-info">
        <IconCircleDashed />
        <span>RUNNING</span>
      </span>
    );
  }
  if (hasError || ok === false) {
    return (
      <span className="status-badge status-fail">
        <IconXCircle />
        <span>FAIL</span>
      </span>
    );
  }
  if (ok === true) {
    return (
      <span className="status-badge status-pass">
        <IconCheckCircle />
        <span>PASS</span>
      </span>
    );
  }
  return (
    <span className="status-badge status-idle">
      <IconCircleDashed />
      <span>NOT RUN</span>
    </span>
  );
}

function SecurityBadge({ label, ok }: { label: string; ok: boolean | null }) {
  const toneClass = ok === null ? 'status-idle' : ok ? 'status-pass' : 'status-fail';
  const icon = ok === null ? <IconCircleDashed /> : ok ? <IconShieldCheck /> : <IconXCircle />;
  return (
    <span className={`status-badge ${toneClass}`}>
      {icon}
      <span>{label}</span>
    </span>
  );
}

function DiagnosticList({ fields }: { fields: readonly DiagnosticField[] }) {
  return (
    <dl className="kv-list">
      {fields.map((field) => (
        <Fragment key={field.label}>
          <dt className="kv-label">{field.label}</dt>
          <dd className="kv-value">{field.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function ProbeCard({
  id,
  title,
  subtitle,
  buttonLabel,
  apiAvailable,
  running,
  ok,
  errorText,
  fields,
  onRun,
  notPorted = false,
  statusBadge,
}: {
  id: string;
  title: string;
  subtitle: string;
  buttonLabel: string;
  apiAvailable: boolean;
  running: boolean;
  ok: boolean | null;
  errorText: string | null;
  fields: readonly DiagnosticField[];
  onRun: () => void;
  notPorted?: boolean;
  statusBadge?: ReactNode;
}) {
  return (
    <article className="probe-card" aria-labelledby={id} aria-busy={running}>
      <div className="probe-top">
        <div className="probe-title-wrap">
          <h3 id={id} className="probe-title">
            {title}
          </h3>
          <p className="probe-subtitle">{subtitle}</p>
        </div>
        {statusBadge ?? <ProbeStatusBadge running={running} ok={ok} hasError={Boolean(errorText)} notPorted={notPorted} />}
      </div>

      <div className="probe-actions">
        <button type="button" className="btn btn-primary" disabled={notPorted || !apiAvailable || running} onClick={onRun}>
          {buttonLabel}
        </button>
      </div>

      {errorText && (
        <p className="probe-error" role="alert">
          {errorText}
        </p>
      )}

      <DiagnosticList fields={fields} />
    </article>
  );
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatBool(value: boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return '—';
  }
  return value ? 'YES' : 'NO';
}

async function executeProbe<T>(
  setState: Dispatch<SetStateAction<ProbeState<T>>>,
  runner: () => Promise<T>,
): Promise<void> {
  setState((prev) => ({ ...prev, running: true, callError: null }));
  try {
    const result = await runner();
    setState({ running: false, result, callError: null });
  } catch (err) {
    setState((prev) => ({ ...prev, running: false, callError: formatError(err) }));
  }
}

function Diagnostics({ children, notice }: { children: ReactNode; notice?: ReactNode }) {
  if (!notice) return <>{children}</>;
  return (
    <details className="task-diagnostics">
      <summary>Runtime diagnostics</summary>
      <div className="app-main">{notice}{children}</div>
    </details>
  );
}

export function App({ shellKind = 'electron', shellNotice, tasks }: {
  shellKind?: 'electron' | 'tauri';
  shellNotice?: ReactNode;
  tasks?: ReactNode;
}) {
  const isTauriShell = shellKind === 'tauri';
  const [theme, setTheme] = useState<ThemePreference>('system');
  const [apiAvailable] = useState<boolean>(() => typeof window !== 'undefined' && (isTauriShell ? tauriAvailable() : Boolean(window.reminderApi)));
  const [snapshot, setSnapshot] = useState<Phase1DiagnosticsSnapshot | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState<boolean>(!isTauriShell && apiAvailable);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);

  const [sqliteProbe, setSqliteProbe] = useState<ProbeState<SqliteProbeResult>>(INITIAL_PROBE_STATE);
  const [backupProbe, setBackupProbe] = useState<ProbeState<BackupRestoreProbeResult>>(INITIAL_PROBE_STATE);
  const [safeStorageProbe, setSafeStorageProbe] = useState<ProbeState<SafeStorageProbeResult>>(INITIAL_PROBE_STATE);
  const [toastProbe, setToastProbe] = useState<ProbeState<ToastProbeResult>>(INITIAL_PROBE_STATE);

  const liveSingleInstanceRef = useRef<SingleInstanceState | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.dataset.theme = theme;
    }
  }, [theme]);

  const applySnapshot = useCallback((next: Phase1DiagnosticsSnapshot) => {
    const latestLive = liveSingleInstanceRef.current;
    const mergedSingleInstance =
      latestLive && latestLive.secondInstanceFocusCount > next.singleInstance.secondInstanceFocusCount
        ? latestLive
        : next.singleInstance;

    setSnapshot({
      ...next,
      singleInstance: mergedSingleInstance,
    });

    if (next.lastSqliteProbe) {
      setSqliteProbe((prev) => ({ ...prev, result: next.lastSqliteProbe }));
    }
    if (next.lastBackupProbe) {
      setBackupProbe((prev) => ({ ...prev, result: next.lastBackupProbe }));
    }
    if (next.lastSafeStorageProbe) {
      setSafeStorageProbe((prev) => ({ ...prev, result: next.lastSafeStorageProbe }));
    }
    if (next.lastToastProbe) {
      setToastProbe((prev) => ({ ...prev, result: next.lastToastProbe }));
    }
  }, []);

  const refreshSnapshot = useCallback(async () => {
    if (isTauriShell) {
      setSnapshotLoading(true);
      try {
        const next = await readTauriToast();
        if (next) setToastProbe((prev) => {
          const current = prev.result as TauriToastResult | null;
          return !current || current.notificationId === next.notificationId ? { ...prev, result: next } : prev;
        });
        setSnapshotError(null);
      } catch (err) { setSnapshotError(formatError(err)); }
      finally { setSnapshotLoading(false); }
      return;
    }
    const api = window.reminderApi;
    if (isTauriShell || !api) {
      return;
    }
    setSnapshotLoading(true);
    setSnapshotError(null);
    try {
      const next = await api.getSnapshot();
      applySnapshot(next);
    } catch (err) {
      setSnapshotError(formatError(err));
    } finally {
      setSnapshotLoading(false);
    }
  }, [applySnapshot, isTauriShell]);

  useEffect(() => {
    const api = window.reminderApi;
    if (isTauriShell || !api) {
      return;
    }

    let cancelled = false;
    const unsubscribe = api.onSecondInstance((nextState) => {
      liveSingleInstanceRef.current = nextState;
      setSnapshot((prev) => (prev ? { ...prev, singleInstance: nextState } : prev));
    });

    setSnapshotLoading(true);
    setSnapshotError(null);
    api
      .getSnapshot()
      .then((next) => {
        if (!cancelled) {
          applySnapshot(next);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSnapshotError(formatError(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setSnapshotLoading(false);
        }
      });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [applySnapshot, isTauriShell]);

  const handleRunSqlite = useCallback(() => {
    if (isTauriShell) { void executeProbe(setSqliteProbe, runTauriSqliteProbe); return; }
    const api = window.reminderApi;
    if (!api) return;
    void executeProbe(setSqliteProbe, () => api.runSqliteProbe({ label: 'Phase 1 renderer write/read probe' }));
  }, [isTauriShell]);

  const handleRunBackup = useCallback(() => {
    if (isTauriShell) { void executeProbe(setBackupProbe, runTauriBackupProbe); return; }
    const api = window.reminderApi;
    if (!api) return;
    void executeProbe(setBackupProbe, () => api.runBackupProbe());
  }, [isTauriShell]);

  const handleRunSafeStorage = useCallback(() => {
    const api = window.reminderApi;
    if (!api) return;
    void executeProbe(setSafeStorageProbe, () => api.runSafeStorageProbe());
  }, []);

  const handleRunToast = useCallback(() => {
    if (isTauriShell) { void executeProbe<ToastProbeResult>(setToastProbe, () => sendTauriToast()); return; }
    const api = window.reminderApi;
    if (!api) return;
    void executeProbe(setToastProbe, () =>
      api.sendTestToast({
        title: 'Reminder Phase 1 Probe',
        body: 'Click to verify AppUserModelID focus handling.',
      }),
    );
  }, [isTauriShell]);

  const runtime = snapshot?.runtime ?? null;
  const singleInstance = snapshot?.singleInstance ?? null;
  const displayedAppUserModelId = isTauriShell ? 'com.vismed.reminder.tauri.preview' : runtime?.appUserModelId ?? APP_USER_MODEL_ID;
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  return (
    <div className="app-shell">
      <header className="shell-header">
        <div className="brand-block">
          <div className="brand-title-row">
            <h1 className="brand-title">Reminder</h1>
            {!isTauriShell && <span className="brand-subtitle">Phase 1 Feasibility Shell</span>}
          </div>
          {!isTauriShell && <div className="brand-meta">
            <span>AppUserModelID:</span>
            <code className="mono-code">{displayedAppUserModelId}</code>
          </div>}
        </div>

        <div className="header-controls">
          <div className="theme-switcher" role="group" aria-label="Theme selection">
            <button
              type="button"
              className="theme-btn"
              aria-pressed={theme === 'system'}
              onClick={() => setTheme('system')}
            >
              <IconMonitor />
              <span>System</span>
            </button>
            <button
              type="button"
              className="theme-btn"
              aria-pressed={theme === 'light'}
              onClick={() => setTheme('light')}
            >
              <IconSun />
              <span>Light</span>
            </button>
            <button
              type="button"
              className="theme-btn"
              aria-pressed={theme === 'dark'}
              onClick={() => setTheme('dark')}
            >
              <IconMoon />
              <span>Dark</span>
            </button>
          </div>
        </div>
      </header>

      {!isTauriShell && !apiAvailable && (
        <div className="notice-banner" role="status">
          <div className="notice-icon">
            <IconAlertTriangle />
          </div>
          <div className="notice-content">
            <div className="notice-title-row">
              <span className="status-badge status-warn">
                <IconAlertTriangle />
                <span>PRELOAD UNAVAILABLE</span>
              </span>
              <span className="notice-title">Running outside Electron preload bridge</span>
            </div>
            <p className="notice-body">
              <code>window.reminderApi</code> is not present in a standard browser context. Token contrast verification
              and theme switching remain interactive; runtime probes require launching inside the Electron shell.
            </p>
          </div>
        </div>
      )}

      {snapshotError && (
        <div className="notice-banner notice-banner-error" role="alert">
          <div className="notice-icon">
            <IconXCircle />
          </div>
          <div className="notice-content">
            <div className="notice-title-row">
              <span className="status-badge status-fail">
                <IconXCircle />
                <span>SNAPSHOT FAIL</span>
              </span>
              <span className="notice-title">Failed to load runtime diagnostics</span>
            </div>
            <p className="notice-body">{snapshotError}</p>
          </div>
        </div>
      )}

      <main className="app-main">
        {isTauriShell && tasks}
        <Diagnostics notice={isTauriShell && shellNotice}>
        <section className="panel-card" aria-labelledby="runtime-heading">
          <div className="panel-header">
            <div className="panel-title-group">
              <h2 id="runtime-heading" className="panel-title">
                Runtime &amp; Security Baseline
              </h2>
              <p className="panel-description">
                Pinned runtime versions, packaging status, sandboxed preload boundaries, and single-instance state
              </p>
            </div>
            <button
              type="button"
              className="btn"
              disabled={!apiAvailable || snapshotLoading}
              onClick={refreshSnapshot}
            >
              <IconRefresh />
              <span>{snapshotLoading ? 'Refreshing…' : 'Refresh Snapshot'}</span>
            </button>
          </div>

          <div className="runtime-grid">
            <div className="sub-block">
              <h3 className="sub-block-title">Versions &amp; Host</h3>
              <DiagnosticList
                fields={[
                  { label: 'Electron', value: runtime?.electronVersion ?? (isTauriShell ? 'N/A (Tauri)' : 'N/A (Preview)') },
                  { label: 'Node', value: runtime?.nodeVersion ?? 'N/A' },
                  { label: 'Chrome', value: runtime?.chromeVersion ?? 'N/A' },
                  { label: 'V8', value: runtime?.v8Version ?? 'N/A' },
                  {
                    label: 'isPackaged',
                    value: runtime ? (runtime.isPackaged ? 'true (Packaged)' : 'false (Unpackaged)') : 'N/A',
                  },
                  { label: 'Platform', value: runtime ? `${runtime.platform} (${runtime.arch})` : 'N/A' },
                  { label: 'System TZ', value: runtime?.systemTimezone ?? browserTimezone },
                ]}
              />
            </div>

            <div className="sub-block">
              <h3 className="sub-block-title">Security Baseline</h3>
              <div className="badge-row">
                <SecurityBadge
                  label={`Sandbox: ${runtime ? (runtime.securityBaseline.sandbox ? 'ON' : 'OFF') : 'N/A'}`}
                  ok={runtime ? runtime.securityBaseline.sandbox : null}
                />
                <SecurityBadge
                  label={`ContextIsolation: ${runtime ? (runtime.securityBaseline.contextIsolation ? 'ON' : 'OFF') : 'N/A'}`}
                  ok={runtime ? runtime.securityBaseline.contextIsolation : null}
                />
                <SecurityBadge
                  label={`No NodeIntegration: ${runtime ? (runtime.securityBaseline.nodeIntegration ? 'FAIL' : 'PASS') : 'N/A'}`}
                  ok={runtime ? !runtime.securityBaseline.nodeIntegration : null}
                />
                <SecurityBadge
                  label={`Preload Audit: ${runtime ? (runtime.securityBaseline.preloadRemovedGlobalsChecked ? 'PASS' : 'UNCHECKED') : 'N/A'}`}
                  ok={runtime ? runtime.securityBaseline.preloadRemovedGlobalsChecked : null}
                />
              </div>

              <DiagnosticList
                fields={[
                  { label: 'App', value: runtime ? `${runtime.appName} v${runtime.appVersion}` : isTauriShell ? 'Reminder (Tauri Preview)' : 'Reminder (Preview)' },
                  { label: 'DB Path', value: runtime?.dbPath ?? 'N/A' },
                  { label: 'Exe Path', value: runtime?.exePath ?? 'N/A' },
                ]}
              />
            </div>

            <div className="sub-block">
              <h3 className="sub-block-title">Single-Instance Lock</h3>
              <div className="badge-row">
                <SecurityBadge
                  label={`Lock: ${isTauriShell ? 'NOT PORTED' : singleInstance ? (singleInstance.lockAcquired ? 'ACQUIRED' : 'DENIED') : 'UNAVAILABLE'}`}
                  ok={singleInstance ? singleInstance.lockAcquired : null}
                />
              </div>

              <div className="focus-metric" aria-live="polite">
                <span className="focus-metric-label">secondInstanceFocusCount</span>
                <span className="focus-metric-count">{isTauriShell ? 'N/A' : singleInstance?.secondInstanceFocusCount ?? 0}</span>
              </div>

              <DiagnosticList
                fields={[
                  { label: 'Last Focused', value: singleInstance?.lastFocusedAt ?? 'None' },
                  {
                    label: 'Last Argv',
                    value:
                      singleInstance && singleInstance.lastArgvSummary.length > 0
                        ? singleInstance.lastArgvSummary.join(' ')
                        : 'None',
                  },
                ]}
              />
            </div>
          </div>
        </section>

        <section className="panel-card" aria-labelledby="probes-heading">
          <div className="panel-header">
            <div className="panel-title-group">
              <h2 id="probes-heading" className="panel-title">
                Interactive Feasibility Probes
              </h2>
              <p className="panel-description">
                Execute Phase 1 platform checks and inspect structured PASS/FAIL diagnostics
              </p>
            </div>
          </div>

          <div className="probes-grid">
            <ProbeCard
              id="probe-sqlite-title"
              title="SQLite Write/Read Probe"
              subtitle={isTauriShell ? "Isolated SQLite WAL write, readback, schema check" : "Bundled node:sqlite WAL write, reopen read, schema check"}
              buttonLabel="Run SQLite Write/Read Probe"
              apiAvailable={apiAvailable}
              notPorted={false}
              running={sqliteProbe.running}
              ok={sqliteProbe.result ? sqliteProbe.result.ok : null}
              errorText={sqliteProbe.callError ?? sqliteProbe.result?.error ?? null}
              onRun={handleRunSqlite}
              fields={[
                { label: 'Schema Version', value: sqliteProbe.result ? String(sqliteProbe.result.schemaVersion) : '—' },
                { label: 'Journal Mode', value: sqliteProbe.result?.journalMode ?? '—' },
                { label: 'Probe Task ID', value: sqliteProbe.result?.probeTaskId ?? '—' },
                { label: 'Persisted Title', value: sqliteProbe.result?.persistedTitle ?? '—' },
                { label: 'Total Tasks', value: sqliteProbe.result ? String(sqliteProbe.result.totalTasks) : '—' },
                { label: 'DB Path', value: sqliteProbe.result?.dbPath ?? '—' },
                { label: 'Timestamp', value: sqliteProbe.result?.timestamp ?? '—' },
              ]}
            />

            <ProbeCard
              id="probe-backup-title"
              title="Online Backup & Restore Probe"
              subtitle={isTauriShell ? "Online backup, isolated restore, integrity and row equivalence" : "node:sqlite backup(), integrity_check, and row equivalence"}
              buttonLabel="Run Online Backup & Restore Probe"
              apiAvailable={apiAvailable}
              notPorted={false}
              running={backupProbe.running}
              ok={backupProbe.result ? backupProbe.result.ok : null}
              errorText={backupProbe.callError ?? backupProbe.result?.error ?? null}
              onRun={handleRunBackup}
              fields={[
                {
                  label: 'Integrity Check',
                  value: backupProbe.result ? (backupProbe.result.integrityOk ? 'OK' : 'FAIL') : '—',
                },
                {
                  label: 'Schema Match',
                  value: backupProbe.result ? (backupProbe.result.schemaVersionMatch ? 'MATCH' : 'MISMATCH') : '—',
                },
                {
                  label: 'Records Equiv.',
                  value: backupProbe.result ? (backupProbe.result.recordsEquivalent ? 'EQUIVALENT' : 'MISMATCH') : '—',
                },
                {
                  label: 'Tasks (Src/Bak)',
                  value: backupProbe.result
                    ? `${backupProbe.result.taskCountSource} / ${backupProbe.result.taskCountBackup}`
                    : '—',
                },
                {
                  label: 'Settings (Src/Bak)',
                  value: backupProbe.result
                    ? `${backupProbe.result.settingsCountSource} / ${backupProbe.result.settingsCountBackup}`
                    : '—',
                },
                { label: 'Backup Path', value: backupProbe.result?.backupPath ?? '—' },
                { label: 'Timestamp', value: backupProbe.result?.timestamp ?? '—' },
              ]}
            />

            <ProbeCard
              id="probe-safestorage-title"
              title="Async safeStorage Probe"
              subtitle="Non-secret DPAPI round-trip via async Electron safeStorage"
              buttonLabel="Probe Async safeStorage"
              apiAvailable={apiAvailable}
              notPorted={isTauriShell}
              running={safeStorageProbe.running}
              ok={safeStorageProbe.result ? safeStorageProbe.result.ok : null}
              errorText={safeStorageProbe.callError ?? safeStorageProbe.result?.error ?? null}
              onRun={handleRunSafeStorage}
              fields={[
                { label: 'Async API', value: formatBool(safeStorageProbe.result?.asyncApiPresent) },
                { label: 'Encrypt Avail.', value: formatBool(safeStorageProbe.result?.asyncEncryptionAvailable) },
                { label: 'Round-Trip', value: formatBool(safeStorageProbe.result?.roundTripMatched) },
                { label: 'Backend Info', value: safeStorageProbe.result?.usedBackendInfo ?? '—' },
                { label: 'Timestamp', value: safeStorageProbe.result?.timestamp ?? '—' },
              ]}
            />

            <ProbeCard
              id="probe-toast-title"
              title="Windows Test Toast Probe"
              statusBadge={isTauriShell && !toastProbe.running && !toastProbe.callError && !toastProbe.result?.failedError && (toastProbe.result as TauriToastResult | null)?.accepted
                ? <TauriToastStatus result={toastProbe.result as TauriToastResult} /> : undefined}
              subtitle={isTauriShell ? "Windows API acceptance; banner visibility requires observation. Refresh after click." : "Installed AppUserModelID notification & click focus check"}
              buttonLabel="Send Windows Test Toast"
              apiAvailable={apiAvailable}
              notPorted={false}
              running={toastProbe.running}
              ok={toastProbe.result ? toastProbe.result.ok : null}
              errorText={toastProbe.callError ?? toastProbe.result?.failedError ?? null}
              onRun={handleRunToast}
              fields={[
                { label: 'Supported', value: formatBool(toastProbe.result?.supported) },
                { label: isTauriShell ? 'API Accepted' : 'Shown', value: formatBool(isTauriShell ? (toastProbe.result as TauriToastResult | null)?.accepted : toastProbe.result?.shown) },
                { label: isTauriShell ? 'Activation Received' : 'Clicked', value: formatBool(isTauriShell ? Boolean((toastProbe.result as TauriToastResult | null)?.activationSource) : toastProbe.result?.clicked) },
                ...(isTauriShell ? [
                  { label: 'Focus APIs Succeeded', value: formatBool((toastProbe.result as TauriToastResult | null)?.focusSucceeded) },
                  { label: 'Cold Start', value: formatBool((toastProbe.result as TauriToastResult | null)?.coldStart) },
                  { label: 'Preview Identity Registered', value: formatBool((toastProbe.result as TauriToastResult | null)?.identityRegistered) },
                  { label: 'Windows Notification Setting', value: (toastProbe.result as TauriToastResult | null)?.notificationSetting ?? '—' },
                  { label: 'Notification ID', value: (toastProbe.result as TauriToastResult | null)?.notificationId ?? '—' },
                ] : []),
                { label: 'AppUserModelID', value: toastProbe.result?.appUserModelId ?? displayedAppUserModelId },
                { label: 'Timestamp', value: toastProbe.result?.timestamp ?? '—' },
              ]}
            />
          </div>
        </section>

        <section className="panel-card" aria-labelledby="tokens-heading">
          <div className="panel-header">
            <div className="panel-title-group">
              <h2 id="tokens-heading" className="panel-title">
                Accessible Token Verification Strip
              </h2>
              <p className="panel-description">
                Intended WCAG AA text tokens with 4px structural urgency bars rendered across --canvas and --row surfaces
              </p>
            </div>
          </div>

          <div className="token-surfaces">
            {SURFACE_CARDS.map((surface) => (
              <div key={surface.key} className={`surface-box ${surface.surfaceClass}`}>
                <div className="surface-header">
                  <h3 className="surface-title">{surface.title}</h3>
                  <span className="status-badge status-idle">
                    <IconShieldCheck />
                    <span>AA TARGET</span>
                  </span>
                </div>

                <div className="token-list">
                  {TOKEN_STRIP_ITEMS.map((item) => (
                    <div key={`${surface.key}-${item.id}`} className={`token-item ${item.className}`}>
                      <span className="token-label-group">
                        <IconTokenKind id={item.id} />
                        <span>{item.label}</span>
                      </span>
                      <span className="token-name">{item.cssVar}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
        </Diagnostics>
      </main>
    </div>
  );
}
