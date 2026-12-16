import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readShellStatus } from '../src/renderer/tauriBridge';

const { invoke, isTauri } = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri }));

const validStatus = {
  protocolVersion: 1, runtime: 'tauri', appVersion: '0.1.0', platform: 'windows', arch: 'x86_64', diagnostics: 'not-ported',
};

describe('restricted Tauri bridge', () => {
  beforeEach(() => { vi.resetAllMocks(); isTauri.mockReturnValue(true); });

  it('invokes only the metadata command with no arguments', async () => {
    invoke.mockResolvedValue(validStatus);
    await expect(readShellStatus()).resolves.toEqual(validStatus);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('get_shell_status');
  });

  it('does not invoke native commands in a regular browser', async () => {
    isTauri.mockReturnValue(false);
    await expect(readShellStatus()).rejects.toThrow('Tauri runtime unavailable');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('propagates ACL/transport failures without manufacturing success', async () => {
    invoke.mockRejectedValue(new Error('command not allowed'));
    await expect(readShellStatus()).rejects.toThrow('command not allowed');
  });

  it.each([
    null, {}, { ...validStatus, protocolVersion: 2 }, { ...validStatus, runtime: 'electron' },
    { ...validStatus, diagnostics: 'passed' }, { ...validStatus, platform: '' },
    { ...validStatus, appVersion: 'x'.repeat(81) }, { ...validStatus, arch: 42 },
  ])('rejects malformed or unsupported metadata: %j', async (result) => {
    invoke.mockResolvedValue(result);
    await expect(readShellStatus()).rejects.toThrow(/shell status response/);
  });
});
