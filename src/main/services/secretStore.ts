import { safeStorage } from 'electron';
import type { SafeStorageProbeResult } from '../../shared/types';

const PROBE_CONSTANT = 'reminder-phase1-probe-v1';

function describeStorageBackend(): string {
  if (process.platform === 'win32') {
    return 'win32-dpapi-async';
  }
  if (typeof safeStorage.getSelectedStorageBackend === 'function') {
    try {
      return safeStorage.getSelectedStorageBackend();
    } catch {
      return `${process.platform}-unknown`;
    }
  }
  return `${process.platform}-async`;
}

export async function probeAsyncSafeStorage(): Promise<SafeStorageProbeResult> {
  const timestamp = new Date().toISOString();
  const usedBackendInfo = describeStorageBackend();
  const asyncApiPresent =
    typeof safeStorage.isAsyncEncryptionAvailable === 'function' &&
    typeof safeStorage.encryptStringAsync === 'function' &&
    typeof safeStorage.decryptStringAsync === 'function';

  if (!asyncApiPresent) {
    return {
      ok: false,
      asyncApiPresent: false,
      asyncEncryptionAvailable: null,
      roundTripMatched: false,
      usedBackendInfo,
      error: 'Async safeStorage APIs are not available on this Electron build.',
      timestamp,
    };
  }

  let asyncEncryptionAvailable: boolean | null = null;

  try {
    asyncEncryptionAvailable = await safeStorage.isAsyncEncryptionAvailable();
    if (!asyncEncryptionAvailable) {
      return {
        ok: false,
        asyncApiPresent: true,
        asyncEncryptionAvailable: false,
        roundTripMatched: false,
        usedBackendInfo,
        error: 'Async safeStorage encryption is temporarily unavailable.',
        timestamp,
      };
    }

    const encrypted = await safeStorage.encryptStringAsync(PROBE_CONSTANT);
    let decrypted: { shouldReEncrypt: boolean; result: string };
    try {
      decrypted = await safeStorage.decryptStringAsync(encrypted);
    } finally {
      encrypted.fill(0);
    }
    const roundTripMatched = decrypted.result === PROBE_CONSTANT;

    return {
      ok: roundTripMatched,
      asyncApiPresent: true,
      asyncEncryptionAvailable,
      roundTripMatched,
      usedBackendInfo: decrypted.shouldReEncrypt
        ? `${usedBackendInfo} (re-encrypt advised)`
        : usedBackendInfo,
      error: roundTripMatched ? null : 'safeStorage round-trip value mismatch.',
      timestamp,
    };
  } catch (error) {
    return {
      ok: false,
      asyncApiPresent: true,
      asyncEncryptionAvailable,
      roundTripMatched: false,
      usedBackendInfo,
      error: error instanceof Error ? error.message : String(error),
      timestamp,
    };
  }
}
