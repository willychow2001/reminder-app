import { describe, expect, it } from 'vitest';
import {
  IPC_CHANNELS,
  validateSqliteProbeRequest,
  validateToastRequest,
} from '../src/shared/ipc';

describe('Phase 1 IPC channel contract', () => {
  it('exposes exactly the approved channel names', () => {
    expect(IPC_CHANNELS).toEqual({
      getSnapshot: 'phase1:get-snapshot',
      runSqliteProbe: 'phase1:run-sqlite-probe',
      runBackupProbe: 'phase1:run-backup-probe',
      runSafeStorageProbe: 'phase1:run-safestorage-probe',
      sendTestToast: 'phase1:send-test-toast',
      secondInstance: 'phase1:second-instance',
    });
  });
});

class CustomPayload {}

for (const [name, validate, fields] of [
  ['SQLite probe', validateSqliteProbeRequest, ['label']],
  ['toast', validateToastRequest, ['title', 'body']],
] as const) {
  describe(`${name} IPC payload security`, () => {
    it('accepts an absent payload and an empty plain object', () => {
      expect(validate(undefined)).toEqual({});
      expect(validate({})).toEqual({});
    });

    it.each([
      ['null', null],
      ['string', 'hello'],
      ['number', 123],
      ['boolean true', true],
      ['boolean false', false],
      ['array', []],
      ['Date', new Date()],
      ['custom class', new CustomPayload()],
    ])('rejects a %s payload', (_name, payload) => {
      expect(() => validate(payload)).toThrow();
    });

    it('rejects unexpected keys even alongside a valid field', () => {
      expect(() => validate({ unexpected: 'hello' })).toThrow();
      expect(() => validate({ [fields[0]]: 'hello', unexpected: 'value' })).toThrow();
    });

    it.each(['__proto__', 'constructor', 'prototype'])(
      'rejects the prototype-polluting key %s',
      (key) => {
        // JSON.parse preserves __proto__ as an own key, unlike an object literal.
        const payload: unknown = JSON.parse(`{"${key}":{}}`);
        expect(() => validate(payload)).toThrow();
      },
    );

    for (const field of fields) {
      it(`trims valid ${field} strings`, () => {
        expect(validate({ [field]: '  hello  ' })).toEqual({ [field]: 'hello' });
      });

      it(`omits whitespace-only ${field} strings`, () => {
        expect(validate({ [field]: ' \t\r\n ' })).toEqual({});
      });

      it.each([123, null, {}, [], true])(`rejects non-string ${field}: %j`, (value) => {
        expect(() => validate({ [field]: value })).toThrow();
      });

      it(`bounds ${field} at 200 characters after trimming`, () => {
        const boundary = 'x'.repeat(200);
        expect(validate({ [field]: boundary })).toEqual({ [field]: boundary });
        expect(validate({ [field]: `  ${boundary}  ` })).toEqual({ [field]: boundary });
        expect(() => validate({ [field]: 'x'.repeat(201) })).toThrow();
        expect(() => validate({ [field]: `  ${'x'.repeat(201)}  ` })).toThrow();
      });
    }
  });
}

it('validates both toast fields together and omits only blank fields', () => {
  expect(validateToastRequest({ title: '  hello  ', body: '  world  ' })).toEqual({
    title: 'hello', body: 'world',
  });
  expect(validateToastRequest({ title: '  ', body: '  hello  ' })).toEqual({ body: 'hello' });
  expect(() => validateToastRequest({ title: 'hello', body: {} })).toThrow();
});
