import { describe, expect, test } from 'bun:test';
import { forwardCwiCall, RELOAD_PAGE_ERROR, type ForwardRuntime } from './cwiForward';
import { UNCERTAIN, UNREACHABLE } from './failureClass';

const reload = { success: false, error: RELOAD_PAGE_ERROR, code: 'ERR_WALLET_UNREACHABLE', ...UNREACHABLE };

const collect = () => {
  const got: unknown[] = [];
  return { got, answer: (d: unknown) => got.push(d) };
};

describe('forwardCwiCall', () => {
  test('passes the background answer through', () => {
    const { got, answer } = collect();
    const rt: ForwardRuntime = { id: 'x', sendMessage: (_m, cb) => cb({ success: true, data: 1 }) };
    forwardCwiCall(rt, { action: 'getPublicKey' }, answer);
    expect(got).toEqual([{ success: true, data: 1 }]);
  });

  test('a closed channel (worker restarted mid-call) answers with an error', () => {
    const { got, answer } = collect();
    const rt: ForwardRuntime = {
      id: 'x',
      lastError: null,
      sendMessage: (_m, cb) => {
        rt.lastError = { message: 'The message port closed before a response was received.' };
        cb(undefined);
      },
    };
    // It may have run: a payment is uncertain, a read can simply be asked again.
    forwardCwiCall(rt, { action: 'createAction' }, answer);
    forwardCwiCall(rt, { action: 'getPublicKey' }, answer);
    const error = 'The message port closed before a response was received.';
    expect(got).toEqual([
      { success: false, error, code: 'ERR_UNCERTAIN_DELIVERY', ...UNCERTAIN },
      { success: false, error, code: 'ERR_WALLET_UNREACHABLE', ...UNREACHABLE },
    ]);
  });

  test('the extension is reloaded after it took the message: a payment is uncertain', () => {
    const { got, answer } = collect();
    const rt: ForwardRuntime = {
      id: 'x',
      sendMessage: (_m, cb) => {
        rt.lastError = { message: 'Extension context invalidated.' };
        cb(undefined);
      },
    };
    forwardCwiCall(rt, { action: 'createAction' }, answer);
    expect(got).toEqual([
      { success: false, error: 'Extension context invalidated.', code: 'ERR_UNCERTAIN_DELIVERY', ...UNCERTAIN },
    ]);
  });

  test('the worker never got the message: nothing happened, whatever the call', () => {
    const { got, answer } = collect();
    const rt: ForwardRuntime = {
      id: 'x',
      sendMessage: (_m, cb) => {
        rt.lastError = { message: 'Could not establish connection. Receiving end does not exist.' };
        cb(undefined);
      },
    };
    forwardCwiCall(rt, { action: 'createAction' }, answer);
    expect(got).toMatchObject([{ code: 'ERR_WALLET_UNREACHABLE', class: 'unreachable', retry: 'safe' }]);
  });

  test('an empty answer to a payment is uncertain, never a plain failure', () => {
    const { got, answer } = collect();
    forwardCwiCall({ id: 'x', sendMessage: (_m, cb) => cb(undefined) }, { action: 'signAction' }, answer);
    expect(got).toMatchObject([{ error: 'No response from service worker', class: 'uncertain-delivery' }]);
  });

  test('extension reloaded: sendMessage throws, the page still gets an answer', () => {
    const { got, answer } = collect();
    const rt: ForwardRuntime = {
      id: 'x',
      sendMessage: () => {
        throw new Error('Extension context invalidated.');
      },
    };
    expect(() => forwardCwiCall(rt, {}, answer)).not.toThrow();
    expect(got).toEqual([reload]);
  });

  test('runtime gone (id undefined) answers without calling sendMessage', () => {
    const { got, answer } = collect();
    let called = false;
    forwardCwiCall({ sendMessage: () => (called = true) }, {}, answer);
    forwardCwiCall(undefined, {}, answer);
    expect(called).toBe(false);
    expect(got).toEqual([reload, reload]);
  });

  test('answers once even if the callback fires after a throw', () => {
    const { got, answer } = collect();
    const rt: ForwardRuntime = {
      id: 'x',
      sendMessage: (_m, cb) => {
        cb({ success: true });
        throw new Error('late');
      },
    };
    forwardCwiCall(rt, {}, answer);
    expect(got).toEqual([{ success: true }]);
  });
});
