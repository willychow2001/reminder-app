import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TauriToastStatus } from '../src/renderer/TauriToastStatus';
import type { TauriToastResult } from '../src/renderer/tauriBridge';

const accepted: TauriToastResult = {
  ok: false, supported: true, accepted: true, shown: false, clicked: false,
  focusSucceeded: false, identityRegistered: true, notificationSetting: 'Enabled',
  failedError: null, appUserModelId: 'com.vismed.reminder.tauri.preview', notificationId: 'test', timestamp: 'test',
};
describe('Tauri toast evidence', () => {
  it('does not treat a routable protocol activation as independent display proof', () => {
    const html = renderToStaticMarkup(createElement(TauriToastStatus, {
      result: { ...accepted, activationSource: 'protocol', coldStart: true, clicked: true, shown: true },
    }));
    expect(html).toContain('ACTIVATION RECEIVED / DISPLAY UNVERIFIED');
    expect(html).not.toContain('DISPLAY VERIFIED BY CLICK');
  });
  it('never labels accepted without interaction as display success', () => {
    const html = renderToStaticMarkup(createElement(TauriToastStatus, { result: accepted }));
    expect(html).toContain('API ACCEPTED / DISPLAY UNVERIFIED');
    expect(html).not.toContain('PASS');
    expect(html).not.toContain('DISPLAY VERIFIED');
  });
  it('requires both shown and click evidence and does not claim focus', () => {
    for (const result of [{ ...accepted, shown: true }, { ...accepted, clicked: true }]) {
      expect(renderToStaticMarkup(createElement(TauriToastStatus, { result }))).toContain('DISPLAY UNVERIFIED');
    }
    const html = renderToStaticMarkup(createElement(TauriToastStatus, { result: { ...accepted, shown: true, clicked: true } }));
    expect(html).toContain('DISPLAY VERIFIED BY CLICK');
    expect(html).not.toContain('FOCUS');
  });
});
