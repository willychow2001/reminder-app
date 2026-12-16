import { Notification } from 'electron';
import type { ToastProbeRequest } from '../../shared/ipc';
import { APP_USER_MODEL_ID, type ToastProbeResult } from '../../shared/types';

export interface DiagnosticToastOptions extends ToastProbeRequest {
  iconPath?: string;
}

const TOAST_SETTLE_TIMEOUT_MS = 2500;
const activeNotifications = new Set<Notification>();

export function sendDiagnosticToast(
  options: DiagnosticToastOptions,
  onFocusWindow: () => void,
  onClicked?: (updated: ToastProbeResult) => void,
): Promise<ToastProbeResult> {
  const timestamp = new Date().toISOString();

  if (!Notification.isSupported()) {
    return Promise.resolve({
      ok: false,
      supported: false,
      shown: false,
      clicked: false,
      failedError: 'Desktop notifications are not supported on this system.',
      appUserModelId: APP_USER_MODEL_ID,
      timestamp,
    });
  }

  return new Promise<ToastProbeResult>((resolve) => {
    let settled = false;
    let shown = false;
    let clicked = false;
    let failedError: string | null = null;

    const notification = new Notification({
      title: options.title ?? 'Reminder — Phase 1 Toast Probe',
      body: options.body ?? 'Windows notification and AppUserModelID check.',
      ...(options.iconPath ? { icon: options.iconPath } : {}),
    });

    activeNotifications.add(notification);

    const finish = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        ok,
        supported: true,
        shown,
        clicked,
        failedError,
        appUserModelId: APP_USER_MODEL_ID,
        timestamp,
      });
    };

    const timer = setTimeout(() => {
      if (!shown && !failedError) {
        failedError =
          'Timed out after 2500ms waiting for Windows notification show/failed event.';
      }
      finish(shown && failedError === null);
    }, TOAST_SETTLE_TIMEOUT_MS);

    notification.once('show', () => {
      shown = true;
      finish(true);
    });

    notification.on('click', () => {
      clicked = true;
      shown = true;
      onFocusWindow();
      const updated: ToastProbeResult = {
        ok: true,
        supported: true,
        shown: true,
        clicked: true,
        failedError: null,
        appUserModelId: APP_USER_MODEL_ID,
        timestamp,
      };
      onClicked?.(updated);
      if (!settled) {
        finish(true);
      }
    });

    notification.once('failed', (_event, error) => {
      activeNotifications.delete(notification);
      failedError = error || 'Notification failed to display.';
      finish(false);
    });

    notification.once('close', () => {
      activeNotifications.delete(notification);
      if (!settled) {
        if (!shown && !failedError) {
          failedError = 'Notification closed before show event was emitted.';
        }
        finish(shown && failedError === null);
      }
    });

    try {
      notification.show();
    } catch (error) {
      activeNotifications.delete(notification);
      failedError = error instanceof Error ? error.message : String(error);
      finish(false);
    }
  });
}
