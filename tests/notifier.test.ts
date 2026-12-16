import type { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToastProbeResult } from '../src/shared/types';

interface MockNotificationInstance extends EventEmitter {
  options: Record<string, unknown>;
  show: ReturnType<typeof vi.fn>;
}

const mockState = vi.hoisted(() => ({
  supported: true,
  instances: [] as MockNotificationInstance[],
}));

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events');

  class MockNotification extends NodeEventEmitter {
    readonly options: Record<string, unknown>;
    show = vi.fn();

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      mockState.instances.push(this);
    }

    static isSupported(): boolean {
      return mockState.supported;
    }
  }

  return {
    Notification: MockNotification,
  };
});

import { sendDiagnosticToast } from '../src/main/services/notifier';

describe('sendDiagnosticToast', () => {
  beforeEach(() => {
    mockState.supported = true;
    mockState.instances.length = 0;
  });

  it('updates click state through onClicked after a normal show-then-click sequence', async () => {
    const onFocusWindow = vi.fn();
    const updates: ToastProbeResult[] = [];

    const promise = sendDiagnosticToast(
      { title: 'Test Toast', body: 'Click me' },
      onFocusWindow,
      (updated) => {
        updates.push(updated);
      },
    );

    const notification = mockState.instances[0];
    expect(notification).toBeDefined();
    expect(notification?.show).toHaveBeenCalledTimes(1);

    notification?.emit('show');
    const initialResult = await promise;
    expect(initialResult).toMatchObject({
      ok: true,
      supported: true,
      shown: true,
      clicked: false,
      failedError: null,
    });
    expect(updates).toEqual([]);

    // Later click updates diagnostic state and focuses the window
    notification?.emit('click');
    expect(onFocusWindow).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      ok: true,
      supported: true,
      shown: true,
      clicked: true,
      failedError: null,
      timestamp: initialResult.timestamp,
    });
  });

  it('reports failed notifications cleanly', async () => {
    const onFocusWindow = vi.fn();
    const promise = sendDiagnosticToast({}, onFocusWindow);
    const notification = mockState.instances[0];
    notification?.emit('failed', new Event('failed'), 'Toast suppressed by OS');

    const result = await promise;
    expect(result).toMatchObject({
      ok: false,
      supported: true,
      shown: false,
      clicked: false,
      failedError: 'Toast suppressed by OS',
    });
    expect(onFocusWindow).not.toHaveBeenCalled();
  });

  it('returns unsupported when OS notifications are disabled', async () => {
    mockState.supported = false;
    const onFocusWindow = vi.fn();
    const result = await sendDiagnosticToast({}, onFocusWindow);

    expect(result).toMatchObject({
      ok: false,
      supported: false,
      shown: false,
      clicked: false,
    });
    expect(mockState.instances).toHaveLength(0);
    expect(onFocusWindow).not.toHaveBeenCalled();
  });
});
