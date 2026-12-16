import type { TauriToastResult } from './tauriBridge';

// API acceptance and click evidence are distinct; neither guarantees foreground focus.
export function TauriToastStatus({ result }: { result: TauriToastResult }) {
  return <span className="status-badge status-warn">
    {result.activationSource === 'protocol' ? 'ACTIVATION RECEIVED / DISPLAY UNVERIFIED'
      : result.clicked && result.shown ? 'DISPLAY VERIFIED BY CLICK' : 'API ACCEPTED / DISPLAY UNVERIFIED'}
  </span>;
}
