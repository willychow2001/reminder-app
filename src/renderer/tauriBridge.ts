import { invoke, isTauri } from '@tauri-apps/api/core';

export interface ShellStatus {
  protocolVersion: 1;
  runtime: 'tauri';
  appVersion: string;
  platform: string;
  arch: string;
  diagnostics: 'not-ported';
}

// Keep the transport private. Callers cannot choose commands or send arguments.
export async function readShellStatus(): Promise<ShellStatus> {
  if (!isTauri()) throw new Error('Tauri runtime unavailable; open the native Tauri shell.');
  const result: unknown = await invoke('get_shell_status');
  if (!result || typeof result !== 'object') throw new Error('Invalid shell status response.');
  const status = result as Record<string, unknown>;
  if (
    status.protocolVersion !== 1 || status.runtime !== 'tauri' || status.diagnostics !== 'not-ported' ||
    !['appVersion', 'platform', 'arch'].every((key) =>
      typeof status[key] === 'string' && status[key].length > 0 && status[key].length <= 80)
  ) throw new Error('Unsupported shell status response.');
  return status as unknown as ShellStatus;
}
