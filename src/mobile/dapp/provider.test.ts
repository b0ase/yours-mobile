/**
 * The in-app browser's page side (dapp/provider.ts), end to end with the wallet side (dappBrowser.ts
 * answerBrowserRequest): a failed call rejects with the wallet's code, sentence and class (docs/BRC-100.md).
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { stubGlobals } from '../../testing/stubGlobals';

const ORIGIN = 'https://shop.example';
let bridge: (payload: string) => Promise<string> = async () => '{}';
let walletSays: () => unknown = () => undefined;

const target = new EventTarget();
stubGlobals({
  self: target,
  window: Object.assign(target, {
    webkit: { messageHandlers: { yours: { postMessage: (p: string) => bridge(p) } } },
    location: new URL(`${ORIGIN}/cart`),
  }),
  location: new URL(`${ORIGIN}/cart`),
});

type Failure = Error & Record<string, unknown>;
let CWI: Record<string, (args?: unknown) => Promise<unknown>>;
const failure = (call: string, args: unknown = {}) =>
  CWI[call](args).then(
    () => undefined,
    (e: Failure) => e,
  );

beforeAll(async () => {
  const browser = (await import('../dappBrowser?provider' as string)) as typeof import('../dappBrowser');
  browser.__setSiteGateForTests({ check: async () => null, lastVerification: () => null } as never);
  browser.initDappBrowser(() => ({ runtime: { sendMessage: async () => walletSays() } }));
  bridge = (payload) => browser.answerBrowserRequest({ origin: ORIGIN, url: `${ORIGIN}/cart`, payload });
  CWI = ((await import('../../cwi?provider' as string)) as { CWI: never }).CWI;
  await import('./provider?provider' as string);
});

describe('in-app browser: a failed call', () => {
  test('keeps the code and sentence the wallet answered with, and gains the class', async () => {
    walletSays = () => ({ success: false, error: 'Insufficient funds: need 5.', code: 'WERR_INSUFFICIENT_FUNDS' });
    expect(await failure('createAction')).toMatchObject({
      message: 'Insufficient funds: need 5.',
      description: 'Insufficient funds: need 5.',
      code: 'WERR_INSUFFICIENT_FUNDS',
      class: 'insufficient-funds',
      retry: 'check-first',
    });
    walletSays = () => ({ success: false, error: 'Wallet is locked' });
    expect(await failure('getPublicKey')).toMatchObject({ code: 'LOCKED', class: 'locked' });
    walletSays = () => ({ success: false, error: 'Permission denied.' });
    expect(await failure('getPublicKey')).toMatchObject({ code: 'ERR_PERMISSION_DENIED', class: 'permission-denied' });
  });

  test('no answer from the wallet: a payment is uncertain, a read is not', async () => {
    walletSays = () => undefined;
    expect(await failure('createAction')).toMatchObject({ class: 'uncertain-delivery', retry: 'check-first' });
    expect(await failure('getHeight')).toMatchObject({ class: 'unreachable', retry: 'safe' });
  });

  test('the bridge dropping after it was handed a payment is uncertain', async () => {
    const real = bridge;
    bridge = async () => {
      throw new Error('bridge closed');
    };
    expect(await failure('createAction')).toMatchObject({ message: 'bridge closed', class: 'uncertain-delivery' });
    bridge = real;
  });

  test('a call the wallet does not know is refused with a code', async () => {
    const browser = (await import('../dappBrowser?provider' as string)) as typeof import('../dappBrowser');
    const ask = async (origin: string, type: string) =>
      JSON.parse(await browser.answerBrowserRequest({ origin, payload: JSON.stringify({ type }) }));
    expect(await ask(ORIGIN, 'noSuchCall')).toMatchObject({
      code: 'ERR_UNSUPPORTED_REQUEST',
      class: 'invalid-request',
    });
    expect(await ask('http://shop.example', 'getPublicKey')).toMatchObject({
      code: 'ERR_ORIGIN_NOT_ALLOWED',
      class: 'policy-blocked',
    });
  });
});
