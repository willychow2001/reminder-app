import { useEffect, useState } from 'react';
import { readShellStatus, type ShellStatus } from './tauriBridge';

export function TauriShellStatus() {
  const [status, setStatus] = useState<ShellStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    readShellStatus().then((result) => {
      if (!cancelled) setStatus(result);
    }).catch((reason: unknown) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="notice-banner" role="status">
      <div className="notice-content">
        <div className="notice-title-row">
          <span className="status-badge status-warn">TAURI PHASE 1 SHELL</span>
          <span className="notice-title">
            {error ? 'Rust bridge unavailable' : status ? 'Rust bridge connected' : 'Connecting to Rust…'}
          </span>
        </div>
        {status && <p className="notice-body">Reminder v{status.appVersion} · {status.platform} ({status.arch}) · protocol {status.protocolVersion}</p>}
        {error && <p className="probe-error">{error}</p>}
        <p className="notice-body">
          SQLite and backup/restore probes use isolated Tauri preview data. Windows toast reports API acceptance;
          visible banners and click focus require Windows verification. Refresh after clicking a toast.
          NOT PORTED: secret storage, single-instance focus and Electron security diagnostics. Electron data is never opened or migrated.
        </p>
      </div>
    </div>
  );
}
