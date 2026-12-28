import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import type { HttpResponse } from '../chat/api';
import { keepGlobals } from '../../testing/stubGlobals';
import {
  ACCOUNT_DELETE_KEY_ID,
  ACCOUNT_DELETE_PROTOCOL,
  accountDeleteMessage,
  deleteAccount,
  deleteOnServer,
  removePaymail,
  DeleteStopped,
  MajorityHolderAsk,
  runDeleteSteps,
} from './deleteAccount';

/**
 * Delete account asks the server before it deletes anything. A refusal leaves the paymail, the saved copy and the phone
 * as they were, and every message says what was deleted and what wasn't.
 */
keepGlobals('localStorage');
beforeEach(() => {
  const m = new Map<string, string>();
  (globalThis as unknown as { localStorage: unknown }).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
});

const key = PrivateKey.fromRandom();
const KEY = key.toPublicKey().toString();
const ctx = { wallet: new ProtoWallet(key) } as unknown as OneSatContext;
const caught = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('it went through');
};

/** The paymail server's definite "no name for this key". */
const noPaymail = async () => new Response(JSON.stringify({ error: 'not-found' }), { status: 404 });

/** bit-sign, as far as this uses it. `none`: this wallet has no account there. */
const bitsign = (answer: HttpResponse | 'no answer', o: { none?: boolean; down?: boolean } = {}) => {
  const asked: { path: string; body: Record<string, unknown> }[] = [];
  const http = async (r: { url: string; body?: unknown }): Promise<HttpResponse> => {
    const path = new URL(r.url).pathname;
    asked.push({ path, body: (r.body ?? {}) as Record<string, unknown> });
    if (o.down) throw new Error('Network error');
    if (path.endsWith('/challenge')) return { status: 200, data: { nonce: 'n', message: 'sign in: n' } };
    if (path.endsWith('/verify'))
      return {
        status: 200,
        data: o.none ? { needs_handle: true, claim_token: 'CT' } : { token: 't', handle: '$Alice' },
      };
    if (path.endsWith('/account/delete')) {
      if (answer === 'no answer') throw new Error('Network error');
      return answer;
    }
    return { status: 200, data: {} };
  };
  return { http, asked, sent: () => asked.filter((a) => a.path.endsWith('/account/delete')).map((a) => a.body) };
};
const REFUSAL = 'You hold more than half of the shares in Example Ltd. Nothing has been deleted.';
const majority: HttpResponse = {
  status: 409,
  data: { error: REFUSAL, code: 'majority_holder', companies: ['Example Ltd'] },
};

describe('asking the server', () => {
  test('the request is signed by this account, and says nothing about a majority', async () => {
    const s = bitsign({ status: 200, data: { status: 'done' } });
    expect(await deleteOnServer(ctx, KEY, false, s.http)).toEqual({ handle: 'alice' });
    const [body] = s.sent();
    expect(Object.keys(body).sort()).toEqual(['confirm', 'identity_key', 'signature', 'timestamp']);
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(accountDeleteMessage('alice', KEY, String(body.timestamp)), 'utf8'),
      signature: Utils.toArray(String(body.signature), 'hex'),
      protocolID: ACCOUNT_DELETE_PROTOCOL,
      keyID: ACCOUNT_DELETE_KEY_ID,
      counterparty: KEY,
    });
    expect(valid).toBe(true);
  });

  test('a majority holder is asked in the server’s own words, and only a yes sends majority_ok', async () => {
    const s = bitsign(majority);
    const e = await caught(deleteOnServer(ctx, KEY, false, s.http));
    expect(e).toBeInstanceOf(MajorityHolderAsk);
    expect(e.message).toBe(REFUSAL);
    expect('majority_ok' in s.sent()[0]).toBe(false);
    const yes = bitsign({ status: 200, data: { status: 'done' } });
    await deleteOnServer(ctx, KEY, true, yes.http);
    expect(yes.sent()[0].majority_ok).toBe(true);
  });

  test('any other refusal is shown as the server put it, and is no question', async () => {
    const other = bitsign({
      status: 409,
      data: { error: 'This account has a wallet here that may hold funds.', code: 'has_wallet' },
    });
    const e = await caught(deleteOnServer(ctx, KEY, false, other.http));
    expect(e).toBeInstanceOf(DeleteStopped);
    expect(e.message).toBe('This account has a wallet here that may hold funds. Your paymail hasn’t been touched.');
    const notAsked = bitsign({ ...majority, status: 403 });
    expect(await caught(deleteOnServer(ctx, KEY, false, notAsked.http))).toBeInstanceOf(DeleteStopped);
    const busy = bitsign({
      status: 503,
      data: { error: 'Nothing was deleted. Try again.', code: 'register_not_updated' },
    });
    const b = (await caught(deleteOnServer(ctx, KEY, false, busy.http))) as DeleteStopped;
    expect(b.message).toBe('Nothing was deleted. Try again. Your paymail hasn’t been touched.');
    expect(b.unsure).toBe(false);
  });

  test('no answer, or a crash, is never called "nothing was deleted"', async () => {
    for (const a of ['no answer', { status: 500, data: { error: 'Could not delete the account.' } }] as const) {
      const e = (await caught(deleteOnServer(ctx, KEY, false, bitsign(a).http))) as DeleteStopped;
      expect(e.unsure).toBe(true);
      expect(e.message).toContain('it may have been');
      expect(e.message).not.toMatch(/nothing was/i);
    }
  });

  test('when it couldn’t even be asked, nothing was deleted', async () => {
    const s = bitsign('no answer', { down: true });
    const e = (await caught(deleteOnServer(ctx, KEY, false, s.http))) as DeleteStopped;
    expect(e.message).toBe('Network error. Nothing was deleted.');
    expect(e.unsure).toBe(false);
    expect(s.sent()).toEqual([]);
  });

  test('a wallet with no account there, or whose account is deleted already, has nothing to delete, and never makes a new one', async () => {
    const s = bitsign('no answer', { none: true });
    expect(await deleteOnServer(ctx, KEY, false, s.http)).toBeNull();
    expect(s.asked.map((a) => a.path.split('/').at(-1))).toEqual(['challenge', 'verify']);
    expect('identity_key' in s.asked[1].body).toBe(false);
  });
});

describe('the order', () => {
  /** What is there, and what each step does to it. `fails`: which one fails, once. */
  const world = (fails?: 'server' | 'copy' | 'paymail', why: Error = new Error('It broke')) => {
    const there = new Set(['account', 'copy', 'paymail']);
    const steps: string[] = [];
    let left = fails;
    const step = (name: 'server' | 'copy' | 'paymail', what: string) => async () => {
      if (left === name) {
        left = undefined;
        throw why;
      }
      return there.delete(what);
    };
    const run = () =>
      runDeleteSteps({
        server: async () => ((await step('server', 'account')()) ? { handle: 'alice' } : null),
        savedCopy: step('copy', 'copy'),
        paymail: async () => ((await step('paymail', 'paymail')()) ? 'alice@example.test' : null),
        onStep: (s) => steps.push(s),
      });
    return { there, steps, run };
  };

  test('the server first, then the saved copy, then the paymail', async () => {
    const w = world();
    expect(await w.run()).toEqual({ paymail: 'alice@example.test', bchatHandle: 'alice', note: undefined });
    expect(w.steps).toEqual(['bchat', 'copy', 'paymail']);
    expect([...w.there]).toEqual([]);
  });

  test('when the server refuses, nothing at all is deleted, and its own error comes through', async () => {
    for (const why of [new MajorityHolderAsk(REFUSAL), new DeleteStopped('No.')]) {
      const w = world('server', why);
      expect(await caught(w.run())).toBe(why);
      expect([...w.there]).toEqual(['account', 'copy', 'paymail']);
      expect(w.steps).toEqual(['bchat']);
    }
  });

  test('a paymail that can’t be deleted afterwards is said to be there still, and Try again finishes it', async () => {
    const w = world('paymail');
    const e = await caught(w.run());
    expect(e.message).toBe('Your bChat account is deleted, but your paymail isn’t yet. It broke.');
    expect([...w.there]).toEqual(['paymail']);
    expect(await w.run()).toEqual({ paymail: 'alice@example.test', bchatHandle: null, note: undefined });
    expect([...w.there]).toEqual([]);
  });

  test('the same for the saved copy; and with no account on the server, none is said to be deleted', async () => {
    const w = world('copy');
    expect((await caught(w.run())).message).toBe(
      'Your bChat account is deleted, but the saved copy of your accounts and your paymail aren’t yet. It broke.',
    );
    const none = runDeleteSteps({ server: async () => null, paymail: () => Promise.reject(new Error('It broke.')) });
    expect((await caught(none)).message).toBe('Your paymail isn’t yet. It broke.');
  });
});

describe('the paymail', () => {
  const paymail = (o: { state?: 'name' | 'none' | 'unknown'; left?: number; inbox?: Error; gone?: boolean } = {}) => {
    const did: string[] = [];
    const run = () =>
      removePaymail({
        lookup: async () =>
          o.state === 'none' || o.state === 'unknown'
            ? { state: o.state }
            : { state: 'name', paymail: 'alice@example.test' },
        collect: async () => {
          did.push('collect');
          if (o.inbox) throw o.inbox;
          return { left: o.left ?? 0 };
        },
        remove: async () => {
          did.push('delete');
          return { alias: o.gone ? null : 'alice' };
        },
      });
    return { did, run };
  };

  test('what is waiting comes in first, then it is deleted', async () => {
    const p = paymail();
    expect(await p.run()).toBe('alice@example.test');
    expect(p.did).toEqual(['collect', 'delete']);
  });

  test('only a definite "none" skips it: when the lookup can’t tell, it is asked for anyway', async () => {
    const none = paymail({ state: 'none' });
    expect(await none.run()).toBeNull();
    expect(none.did).toEqual([]);
    const there = paymail({ state: 'unknown' });
    expect(await there.run()).toBe('alice');
    const gone = paymail({ state: 'unknown', gone: true });
    expect(await gone.run()).toBeNull();
    expect([there.did, gone.did]).toEqual([
      ['collect', 'delete'],
      ['collect', 'delete'],
    ]);
  });

  test('a payment that couldn’t be collected keeps the paymail, and it says why', async () => {
    const down = paymail({ inbox: new Error('HTTP 503') });
    expect((await caught(down.run())).message).toBe('Payments waiting there couldn’t be collected first. HTTP 503.');
    const one = paymail({ left: 1 });
    expect((await caught(one.run())).message).toBe('A payment sent to it hasn’t reached this wallet yet.');
    expect((await caught(paymail({ left: 2 }).run())).message).toMatch(/^2 payments/);
    expect([down.did, one.did]).toEqual([['collect'], ['collect']]);
  });

  test('collecting says how many it had to leave', () => {
    const src = readFileSync(new URL('../names/paymail.ts', import.meta.url), 'utf8');
    expect(src).toContain('left: (inbox.payments ?? []).length - done.length');
  });
});

describe('the whole of it', () => {
  test('a refusal leaves this phone’s data alone, and a second go after an unclear answer says so', async () => {
    localStorage.setItem(`bwallet.kyc.summary.${KEY}`, 'x');
    await caught(deleteAccount(ctx, { f: noPaymail, http: bitsign(majority).http }));
    expect(localStorage.getItem(`bwallet.kyc.summary.${KEY}`)).toBe('x');
    const r = await deleteAccount(ctx, {
      f: noPaymail,
      http: bitsign('no answer', { none: true }).http,
      unsureBefore: true,
    });
    expect(r.notes.join()).toMatch(/no clear answer/);
    expect(localStorage.getItem(`bwallet.kyc.summary.${KEY}`)).toBeNull();
    expect((await deleteAccount(ctx, { f: noPaymail, http: bitsign('no answer', { none: true }).http })).notes).toEqual(
      [],
    );
  });

  test('the screen asks, and says yes for nobody', () => {
    const screen = readFileSync(new URL('./DeleteAccountScreen.tsx', import.meta.url), 'utf8');
    expect(screen).toContain('if (e instanceof MajorityHolderAsk) return setAsk(e.message);');
    expect(screen.split('run(true)').length).toBe(2);
    expect(screen).toContain('Keep my account');
    expect(screen).toContain('run = async (majorityOk = false)');
  });
});
