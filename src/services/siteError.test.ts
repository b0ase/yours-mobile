/** A failed BRC-100 call tells the site what kind of failure it was (BRC-326), and nothing private (docs/BRC-100.md). */
import { describe, expect, test } from 'bun:test';
import { CWIEventName } from '@1sat/wallet-browser';
import {
  errorText,
  errorCode,
  NO_REASON,
  payFailure,
  siteFailure,
  STORE_EDITION_REFUSAL,
  withFailureFields,
} from './siteError';
import { answerLost, hasLastingEffect, isKnownCall, notDelivered } from './failureClass';
import { REFUSAL_CODES } from './refusalCodes';
import { PRE_APPROVAL_CODED } from './preApprovalTimeout';
import { STORE_MARKET_REFUSAL } from './storeMarketGate';
import { userDeniedError } from './userDenied';
import { COIN_HISTORY_MESSAGE, WALLET_INTERNAL_MESSAGE, siteActionError } from './siteActionError';
import { QUEUED_MESSAGE, repeatRefusal } from './repeatGuard';
import {
  DELIVERY_UNCONFIRMED_MESSAGE,
  DEVICE_NOT_ACTIVE_MESSAGE,
  DOUBLE_SPEND_PENDING_MESSAGE,
  MISSING_PARENT_MESSAGE,
  NETWORK_MAYBE_SENT_MESSAGE,
  OWN_COIN_OTHER_PAYMENT_MESSAGE,
  REFUSED_MAYBE_SENT_MESSAGE as MAYBE,
  REFUSED_NOT_SENT_MESSAGE,
  SPENT_ELSEWHERE_MESSAGE,
  SPENT_ELSEWHERE_STUCK_MESSAGE,
  ownPaymentOutMessage,
} from '../utils/sendErrors';

const coded = (message: string, code: string, more: object = {}) =>
  Object.assign(new Error(message), { code, ...more });
const PAY = { description: 'a payment', outputs: [{ lockingScript: '51', satoshis: 1, outputDescription: 'output' }] };

describe('a site can tell its failures apart', () => {
  const funds = coded('Insufficient funds in the available inputs.', 'WERR_INSUFFICIENT_FUNDS');
  const seen = {
    denied: siteFailure('createAction', userDeniedError()),
    funds: siteFailure('createAction', funds),
    locked: siteFailure('createAction', new Error('Wallet is locked')),
    uncertain: siteFailure('createAction', coded("We can't confirm whether this went out.", 'WERR_STORAGE_MAYBE_SENT')),
  };
  test('declined, not enough money, locked and unknown outcome', () => {
    expect(seen.denied).toMatchObject({ class: 'permission-denied', retry: 'unsafe', code: 'ERR_PERMISSION_DENIED' });
    expect(seen.funds).toMatchObject({ class: 'insufficient-funds', code: 'WERR_INSUFFICIENT_FUNDS' });
    expect(seen.locked).toMatchObject({ class: 'locked', retry: 'safe', code: 'LOCKED' });
    expect(seen.uncertain).toMatchObject({ class: 'uncertain-delivery', retry: 'check-first' });
    expect(new Set(Object.values(seen).map((s) => s.code)).size).toBe(4);
  });
  test('the sentence a site already reads is unchanged', () => {
    expect(seen.denied.error).toBe('Permission denied.');
    expect(seen.funds.error).toBe(funds.message);
    expect(seen.locked.error).toBe('Wallet is locked');
  });
  test('an unlock that timed out is locked, a wallet still starting is not', () => {
    const [notReady, lockedTimeout] = PRE_APPROVAL_CODED;
    expect(siteFailure('getPublicKey', new Error(lockedTimeout[0]), 'before')).toMatchObject({ class: 'locked' });
    expect(siteFailure('getPublicKey', new Error(notReady[0]), 'before')).toMatchObject({ class: 'unavailable' });
  });
  test('every code the wallet refuses with has a class', () => {
    for (const code of [...REFUSAL_CODES, ...PRE_APPROVAL_CODED.map(([, c]) => c)]) {
      const r = siteFailure('createAction', coded('x', code)) as { class?: string; code?: string };
      expect([code, r.code]).toEqual([code, code]);
      // Raised before anything is signed: never "it may have gone out".
      expect([code, r.class]).not.toEqual([code, 'uncertain-delivery']);
      expect(typeof r.class).toBe('string');
    }
  });
  test("the store edition's refusal is a policy, not an unknown outcome", () => {
    expect(STORE_EDITION_REFUSAL).toBe(STORE_MARKET_REFUSAL);
    expect(siteFailure('createAction', new Error(STORE_MARKET_REFUSAL))).toMatchObject({ class: 'policy-blocked' });
  });
});

describe('money: anything not proven unsent is uncertain', () => {
  test('a failure with no known meaning', () => {
    for (const call of ['createAction', 'signAction'])
      expect(siteFailure(call, new Error('boom'))).toMatchObject({
        class: 'uncertain-delivery',
        code: 'ERR_UNCERTAIN_DELIVERY',
      });
    expect(siteFailure('getPublicKey', new Error('boom'))).toMatchObject({ class: 'unavailable' });
  });
  test('a dropped connection or a timeout, whatever the words say', () => {
    expect(siteFailure('signAction', new Error('Failed to fetch'))).toMatchObject({ class: 'uncertain-delivery' });
    expect(siteFailure('internalizeAction', new Error('Failed to fetch'))).toMatchObject({
      class: 'uncertain-delivery',
    });
    expect(siteFailure('createAction', coded('late', 'ERR_WALLET_TIMEOUT'))).toMatchObject({
      class: 'uncertain-delivery',
    });
    expect(siteFailure('listOutputs', coded('late', 'ERR_WALLET_TIMEOUT'))).toMatchObject({ retry: 'safe' });
  });
  test('the toolbox internal error keeps its code and is uncertain', () => {
    const err = coded('An internal error has occurred.', 'WERR_INTERNAL');
    const reply = { type: 'createAction', success: false, ...siteActionError(err, err.message) };
    expect(payFailure('createAction', reply, PAY, true)).toMatchObject({
      error: WALLET_INTERNAL_MESSAGE,
      code: 'WERR_INTERNAL',
      class: 'uncertain-delivery',
    });
  });
  test('the same failure before the wallet started on it is not', () => {
    expect(payFailure('createAction', { success: false, error: 'boom' } as never, PAY, false)).toMatchObject({
      class: 'unavailable',
    });
  });
  test('an invalid argument is only called that when the arguments really are invalid', () => {
    const bad = { success: false, error: 'bad', code: 'WERR_INVALID_PARAMETER' };
    expect(payFailure('createAction', bad, { description: 'x' }, true)).toMatchObject({ class: 'invalid-request' });
    expect(payFailure('createAction', bad, PAY, true)).toMatchObject({ class: 'uncertain-delivery' });
  });
  test('a refused repeat and a queued send point at the payment already made', () => {
    for (const code of ['ERR_REPEAT_PAYMENT', 'ERR_SEND_QUEUED'])
      expect(withFailureFields('createAction', { success: false, error: 'x', code })).toMatchObject({
        class: 'uncertain-delivery',
        retry: 'check-first',
      });
  });
});

describe('what leaves the wallet', () => {
  test('only the sentence, code, status and parameter name', () => {
    const err = coded('The outputs parameter must be valid.', 'WERR_INVALID_PARAMETER', {
      parameter: 'outputs[0].satoshis',
      status: 400,
      details: { key: 'private' },
      sendWithResults: [{ txid: 'ab' }],
      moreSatoshisNeeded: 12345,
    });
    expect(siteFailure('listOutputs', err)).toEqual({
      type: 'listOutputs',
      success: false,
      error: err.message,
      code: 'WERR_INVALID_PARAMETER',
      status: 400,
      parameter: 'outputs[0].satoshis',
      class: 'invalid-request',
      fault: 'application',
      retry: 'unsafe',
    } as never);
  });
  test('a thrown object is never sent as JSON, nor a name that is not a code', () => {
    expect(errorText({ secret: 'abc' })).toBe(NO_REASON);
    expect(siteFailure('getPublicKey', { secret: 'abc' }).error).toBe(NO_REASON);
    expect(errorCode({ code: 'sk-123 not a code', name: 'TypeError' })).toBeUndefined();
    expect(
      JSON.stringify(siteFailure('encrypt', coded('x', 'WERR_X', { parameter: 'a value, with words' }))),
    ).not.toContain('with words');
  });
  test("successes, the wallet's other calls and classified replies pass through untouched", () => {
    const ok = { success: true, data: 1 };
    const swap = { success: false, error: 'Offer expired', code: 'EXPIRED' };
    const done = { success: false, error: 'x', class: 'locked' };
    expect(withFailureFields('createAction', ok)).toBe(ok);
    expect(withFailureFields('bwxSwapOffer', swap)).toBe(swap);
    expect(withFailureFields('createAction', done)).toBe(done);
  });
});

describe('calls and transports', () => {
  test('every BRC-100 call is known, and the ones that change something are marked', () => {
    const sites = Object.values(CWIEventName).filter((c) => !['getBalance', 'getReceiveAddress'].includes(c));
    for (const c of sites) expect([c, isKnownCall(c)]).toEqual([c, true]);
    expect(sites.filter(hasLastingEffect).sort()).toEqual([
      'abortAction',
      'acquireCertificate',
      'createAction',
      'internalizeAction',
      'relinquishCertificate',
      'relinquishOutput',
      'signAction',
    ]);
    expect(hasLastingEffect('somethingNew')).toBe(true);
  });
  test('no answer: uncertain for a payment, unreachable for a read; never sent is always unreachable', () => {
    expect(answerLost('createAction', 'x')).toMatchObject({ class: 'uncertain-delivery' });
    expect(answerLost('getHeight', 'x')).toMatchObject({ class: 'unreachable' });
    expect(notDelivered('x')).toMatchObject({ class: 'unreachable', retry: 'safe' });
  });
});

describe('the background uses it', () => {
  const src = async () => Bun.file(new URL('../background.ts', import.meta.url)).text();
  test('no BRC-100 handler answers a site with the message alone', async () => {
    const s = await src();
    const from = s.indexOf('const processCWIWaitForAuthentication');
    const handlers = s.slice(Math.min(...['const processCWI'].map((x) => s.indexOf(x))));
    expect(from).toBeGreaterThan(0);
    const bare = handlers.match(/type: CWIEventName\.(\w+),\s*success: false,\s*error: error instanceof Error/g) ?? [];
    expect(bare).toEqual([]);
    expect(s).toContain('answer(toSite ? withFailureFields(message?.action, coded) : coded)');
  });
  test('the arguments and the originator reach the wallet', async () => {
    const s = await src();
    expect(s).toContain('w.waitForAuthentication(message.params ?? {}, message.originator)');
    expect(s).toContain('w.getHeaderForHeight(message.params, message.originator)');
  });
  test('a declined Reconnect sheet is coded', async () => {
    expect(await src()).toMatch(/error: RECONNECT_DENIED_MESSAGE,\s*\.\.\.USER_DENIED_FIELDS/);
  });
});

describe('a payment that failed after its signed transaction reached storage', () => {
  const args = { description: 'a payment', outputs: [] };
  const fail = (error: string, code?: string) => ({
    type: 'createAction',
    success: false,
    error,
    ...(code ? { code } : {}),
  });
  const words = [
    'QuotaExceededError: the disk is full',
    'Could not establish connection. Receiving end does not exist.',
    'Wallet is locked',
    'something else',
    'Some of your coins were already spent from another device. Your balance is updated, so try again.',
  ];
  test('is uncertain whatever its words say, never unavailable', () => {
    for (const call of ['createAction', 'signAction'] as const)
      for (const error of words)
        for (const code of [undefined, 'WERR_SOMETHING_NEW', 'WERR_SPENT_ELSEWHERE'])
          expect(payFailure(call, fail(error, code), args, true, true)).toMatchObject({
            class: 'uncertain-delivery',
            retry: 'check-first',
          });
    expect(payFailure('createAction', fail(words[0]), args, true, true).code).toBe('ERR_UNCERTAIN_DELIVERY');
  });
  test('before that, nothing went out: the same failure is what it was', () => {
    expect(payFailure('createAction', fail(words[0]), args, true, false)).toMatchObject({
      code: 'ERR_WALLET_UNAVAILABLE',
      class: 'unavailable',
    });
  });
  test('a No, a refusal and missing funds stay what they are: another payment may have been stored meanwhile', () => {
    const kept = (error: string, code?: string) => payFailure('createAction', fail(error, code), args, true, true);
    expect(kept('Permission denied.')).toMatchObject({ class: 'permission-denied' });
    expect(kept('Permission denied.', 'ERR_PERMISSION_DENIED')).toMatchObject({ code: 'ERR_PERMISSION_DENIED' });
    expect(kept('Insufficient funds: need 5.', 'WERR_INSUFFICIENT_FUNDS')).toMatchObject({
      class: 'insufficient-funds',
    });
    for (const code of REFUSAL_CODES) expect(kept('refused', code)).toMatchObject({ code });
  });
  test('missing funds is believed only with its own code; the words alone may come from after the send', () => {
    for (const code of [undefined, 'WERR_INTERNAL'])
      expect(
        payFailure('createAction', fail('Insufficient funds: need 5. Nothing was sent.', code), args, true, true),
      ).toMatchObject({ class: 'uncertain-delivery', error: MAYBE });
    expect(payFailure('createAction', fail('insufficient funds'), args, true, false)).toMatchObject({
      code: 'WERR_INSUFFICIENT_FUNDS',
    });
  });
  test('an uncertain payment never says it was not sent, nor to try again', () => {
    const said = (error: string, code?: string, maySent = true) =>
      payFailure('createAction', fail(error, code), args, true, maySent);
    const promises = [
      COIN_HISTORY_MESSAGE,
      SPENT_ELSEWHERE_MESSAGE,
      SPENT_ELSEWHERE_STUCK_MESSAGE,
      REFUSED_NOT_SENT_MESSAGE,
      DEVICE_NOT_ACTIVE_MESSAGE,
      'The wallet is locked. Nothing was sent. Unlock it and try again.',
      'broadcast failed: 1 coin was already spent elsewhere (another device?); cleared — tap Send again.',
    ];
    for (const error of promises) expect(said(error)).toMatchObject({ class: 'uncertain-delivery', error: MAYBE });
    // Also when the class comes from the error itself, before storage is asked about.
    expect(said('service error: try again', undefined, false)).toMatchObject({
      class: 'uncertain-delivery',
      error: MAYBE,
    });
    expect(siteFailure('signAction', new Error('broadcast timed out, please retry'))).toMatchObject({
      class: 'uncertain-delivery',
      error: MAYBE,
    });
    // The wallet's own careful sentences stay whole.
    for (const error of [
      MAYBE,
      WALLET_INTERNAL_MESSAGE,
      NETWORK_MAYBE_SENT_MESSAGE,
      DOUBLE_SPEND_PENDING_MESSAGE,
      MISSING_PARENT_MESSAGE,
      OWN_COIN_OTHER_PAYMENT_MESSAGE,
      DELIVERY_UNCONFIRMED_MESSAGE,
      ownPaymentOutMessage(),
      QUEUED_MESSAGE,
      'QuotaExceededError: the disk is full',
    ])
      expect(said(error).error).toBe(error);
  });
  test('a payment made a moment ago keeps its own sentence: it is on its way, no need to pay again', () => {
    const error = repeatRefusal({ at: Date.now() - 60_000, txid: 'ab'.repeat(32) });
    expect(error).toMatch(/pay again/);
    const reply = { success: false, error, code: 'ERR_REPEAT_PAYMENT' };
    expect(withFailureFields('createAction', reply)).toMatchObject({ error, class: 'uncertain-delivery' });
  });
  test('refused because the coin went to a payment already mined: proven not sent, so it says so and to try again', () => {
    const reply = fail(REFUSED_NOT_SENT_MESSAGE, 'WERR_REVIEW_ACTIONS');
    // background.ts passes maySent false when the refusal is proven (spentRetry.ts refusalProven).
    const out = payFailure('createAction', reply, args, true, false);
    expect(out).toMatchObject({ error: REFUSED_NOT_SENT_MESSAGE, class: 'unavailable', retry: 'check-first' });
  });
  test('WERR_INTERNAL and WERR_REVIEW_ACTIONS keep their own code: the class says it is uncertain', () => {
    for (const code of ['WERR_INTERNAL', 'WERR_REVIEW_ACTIONS'])
      expect(payFailure('createAction', fail(WALLET_INTERNAL_MESSAGE, code), args, true, true)).toMatchObject({
        code,
        class: 'uncertain-delivery',
      });
  });
  test('background.ts passes what storage saw, for both calls', async () => {
    const bg = await Bun.file(new URL('../background.ts', import.meta.url)).text();
    expect(bg).toContain(
      "payFailure('createAction', failed, message.params, started, sentToStorage() && !refusalProven)",
    );
    expect(bg).toMatch(/payFailure\('signAction', [^;]+, message\.params, started, sentToStorage\(\)\)/);
  });
});
