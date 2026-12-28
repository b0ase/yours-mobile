import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { BchatClient, setChatAccount, type HttpResponse } from '../chat/api';
import { leaveSignInPause, PAUSE_MS, pauseSignIn, signInPause } from '../chat/signInPause';
import { walletSigner } from '../chat/signer';
import { deletePaymail, PaymailUnsure, PaymailWaiting, type AgreedLoss } from '../names/paymail';
import { keepGlobals } from '../../testing/stubGlobals';
import {
  ACCOUNT_DELETE_KEY_ID,
  ACCOUNT_DELETE_PROTOCOL,
  accountDeleteMessage,
  collectAll,
  deleteAccount,
  deleteOnServer,
  deleteProgress,
  leaveDelete,
  removePaymail,
  DeleteStopped,
  MajorityHolderAsk,
  PaymentsWaiting,
  runDeleteSteps,
} from './deleteAccount';

/**
 * Delete account collects what is waiting, then asks the server, before it deletes anything. A refusal leaves the
 * paymail, the saved copy and the phone as they were, and every message says what was deleted and what wasn't.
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
afterEach(() => leaveSignInPause(null, false));
const caught = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('it went through');
};

/** bit-sign, as far as this uses it. `accounts`: is there one? `old`: a server that doesn't know `existing_only`. */
const bitsign = (
  answers: (HttpResponse | 'no answer')[],
  o: { none?: boolean; old?: boolean; down?: boolean; verify?: HttpResponse } = {},
) => {
  const asked: { path: string; body: Record<string, unknown>; auth?: string }[] = [];
  const state = { none: o.none === true };
  let sessions = 0;
  const http = async (r: { url: string; body?: unknown; headers?: Record<string, string> }): Promise<HttpResponse> => {
    const path = new URL(r.url).pathname;
    const body = (r.body ?? {}) as Record<string, unknown>;
    asked.push({ path, body, auth: r.headers?.Authorization });
    if (o.down) throw new Error('Network error');
    if (path.endsWith('/challenge'))
      return { status: 200, data: { nonce: 'n', message: 'sign in: n', ...(o.old ? {} : { existing_only: true }) } };
    if (path.endsWith('/verify')) {
      if (o.verify) return o.verify;
      if (!state.none) return { status: 200, data: { existing_only: true, token: `t${++sessions}`, handle: '$Alice' } };
      if (o.old) return { status: 200, data: { needs_handle: true, claim_token: 'CT' } };
      return { status: 200, data: { existing_only: true, no_account: true } };
    }
    if (path.endsWith('/account/delete')) {
      const a = answers.shift() ?? { status: 200, data: { status: 'done' } };
      if (a === 'no answer') throw new Error('Network error');
      if (a.status === 200) state.none = true;
      return a;
    }
    return { status: 200, data: {} };
  };
  const sent = () => asked.filter((a) => a.path.endsWith('/account/delete'));
  const verified = () => asked.filter((a) => a.path.endsWith('/verify')).map((a) => a.body);
  return { http, asked, sent, verified, state };
};
const DONE: HttpResponse = { status: 200, data: { status: 'done' } };
const REFUSAL = 'You hold more than half of the shares in Example Ltd. Nothing has been deleted.';
const majority: HttpResponse = {
  status: 409,
  data: { error: REFUSAL, code: 'majority_holder', companies: ['Example Ltd'] },
};
const PART_WAY: HttpResponse = {
  status: 503,
  data: { error: 'Could not finish deleting your account; nothing else was removed. Try again.' },
};

describe('asking the server', () => {
  // A session kept from a try that stopped part way is used up, so no test starts with another's.
  afterEach(() => deleteOnServer(ctx, KEY, { http: bitsign([DONE]).http }));

  test('the request is signed by this account, and says nothing about a majority', async () => {
    const s = bitsign([DONE]);
    expect(await deleteOnServer(ctx, KEY, { http: s.http })).toEqual({ handle: 'alice' });
    const { body } = s.sent()[0];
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

  test('it signs in only to an account that exists, and proves the identity key too', async () => {
    const s = bitsign([DONE]);
    await deleteOnServer(ctx, KEY, { http: s.http });
    const [body] = s.verified();
    expect(body).toMatchObject({ existing_only: true, identity_key: KEY });
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray('bit-sign|adopt-wallet-name|v1|nonce=n', 'utf8'),
      signature: Utils.toArray(String(body.identity_signature), 'hex'),
      protocolID: [2, 'bitsign handle claim'],
      keyID: '1',
      counterparty: KEY,
    });
    expect(valid).toBe(true);
  });

  test('a server that doesn’t know that flag is never sent the key proof, and its "unknown wallet" is no answer', async () => {
    const s = bitsign([DONE], { old: true, none: true });
    const e = await caught(deleteOnServer(ctx, KEY, { http: s.http }));
    expect(e).toBeInstanceOf(DeleteStopped);
    expect(e.message).toBe('bChat can’t tell right now whether this wallet has an account there. Nothing was deleted.');
    expect(Object.keys(s.verified()[0])).not.toContain('identity_key');
    expect(Object.keys(s.verified()[0])).not.toContain('existing_only');
    // An account it does find is deleted as before.
    expect(await deleteOnServer(ctx, KEY, { http: bitsign([DONE], { old: true }).http })).toEqual({ handle: 'alice' });
  });

  test('only a plain "no account" is one', async () => {
    const none = bitsign([], { none: true });
    expect(await deleteOnServer(ctx, KEY, { http: none.http })).toBeNull();
    expect(none.sent()).toEqual([]);
    for (const verify of [
      { status: 200, data: {} },
      { status: 200, data: { no_account: true } },
      { status: 503, data: { error: 'Could not check for your account.', code: 'could_not_check' } },
    ]) {
      const e = (await caught(deleteOnServer(ctx, KEY, { http: bitsign([], { verify }).http }))) as DeleteStopped;
      expect(e).toBeInstanceOf(DeleteStopped);
      expect(e.unsure).toBe(false);
    }
  });

  test('a majority holder is asked in the server’s own words, and only a yes sends majority_ok', async () => {
    const s = bitsign([majority, DONE]);
    const e = await caught(deleteOnServer(ctx, KEY, { http: s.http }));
    expect(e).toBeInstanceOf(MajorityHolderAsk);
    expect(e.message).toBe(REFUSAL);
    await deleteOnServer(ctx, KEY, { majorityOk: true, http: s.http });
    expect(s.sent().map((x) => x.body.majority_ok)).toEqual([undefined, true]);
  });

  test('a refusal is shown as the server put it, and is no question', async () => {
    for (const [status, data] of [
      [409, { error: 'This account has a wallet here that may hold funds.', code: 'has_wallet' }],
      [403, majority.data],
      [503, { error: 'Nothing was deleted. Try again.', code: 'register_not_updated' }],
    ] as const) {
      const e = (await caught(deleteOnServer(ctx, KEY, { http: bitsign([{ status, data }]).http }))) as DeleteStopped;
      expect(e).toBeInstanceOf(DeleteStopped);
      expect(e.message).toBe(`${(data as { error: string }).error} Your paymail hasn’t been touched.`);
      expect(e.unsure).toBe(false);
    }
  });

  test('no answer, a crash, or stopping part of the way is never called "nothing was deleted"', async () => {
    const crash = { status: 500, data: { error: 'Could not delete the account.' } };
    const odd = { status: 503, data: { error: 'x', code: 'something_new' } };
    for (const a of ['no answer', crash, PART_WAY, odd] as const) {
      const e = (await caught(deleteOnServer(ctx, KEY, { http: bitsign([a]).http }))) as DeleteStopped;
      expect(e.unsure).toBe(true);
      expect(e.message).toContain('it may have been');
    }
  });

  test('stopped part of the way: Try again uses the same session, because a new sign-in may not work any more', async () => {
    const s = bitsign([PART_WAY, DONE]);
    await caught(deleteOnServer(ctx, KEY, { http: s.http }));
    s.state.none = true;
    expect(await deleteOnServer(ctx, KEY, { http: s.http })).toEqual({ handle: 'alice' });
    expect(s.sent().map((x) => x.auth)).toEqual(['Bearer t1', 'Bearer t1']);
    expect(s.verified().length).toBe(1);
  });

  test('if that session has ended, it signs in again to find out', async () => {
    const ended = { status: 401, data: { error: 'Sign in first.' } };
    const s = bitsign(['no answer', ended, DONE]);
    await caught(deleteOnServer(ctx, KEY, { http: s.http }));
    expect(await deleteOnServer(ctx, KEY, { http: s.http })).toEqual({ handle: 'alice' });
    expect(s.sent().map((x) => x.auth)).toEqual(['Bearer t1', 'Bearer t1', 'Bearer t2']);
    const gone = bitsign(['no answer', ended]);
    await caught(deleteOnServer(ctx, KEY, { http: gone.http }));
    gone.state.none = true;
    expect(await deleteOnServer(ctx, KEY, { http: gone.http })).toBeNull();
  });

  test('when it couldn’t even be asked, nothing (more) was deleted', async () => {
    const s = bitsign([], { down: true });
    const e = (await caught(deleteOnServer(ctx, KEY, { http: s.http }))) as DeleteStopped;
    expect(e.message).toBe('Network error. Nothing was deleted.');
    expect(e.unsure).toBe(false);
    expect(s.sent()).toEqual([]);
    const again = await caught(deleteOnServer(ctx, KEY, { http: s.http, progress: 'unsure' }));
    expect(again.message).toBe('Network error. Nothing more was deleted.');
  });
});

describe('the order', () => {
  type Part = 'payments' | 'server' | 'copy' | 'paymail';
  /** What is there, and what each step does to it. `fails`: which one fails, once. */
  const world = (fails?: Part, why: Error = new Error('It broke')) => {
    const there = new Set(['account', 'copy', 'paymail']);
    const steps: string[] = [];
    let left = fails;
    const step = (name: Part, what: string) => async () => {
      if (left === name) {
        left = undefined;
        throw why;
      }
      return there.delete(what);
    };
    const run = (progress: 'done' | 'unsure' | null = null) =>
      runDeleteSteps({
        progress,
        payments: step('payments', 'nothing'),
        server: async () => ((await step('server', 'account')()) ? { handle: 'alice' } : null),
        savedCopy: step('copy', 'copy'),
        paymail: async () => ((await step('paymail', 'paymail')()) ? 'alice@example.test' : null),
        onStep: (s) => steps.push(s),
      });
    return { there, steps, run };
  };

  test('waiting payments, then the server, then the saved copy, then the paymail', async () => {
    const w = world();
    expect(await w.run()).toEqual({ paymail: 'alice@example.test', bchatHandle: 'alice', note: undefined });
    expect(w.steps).toEqual(['payments', 'bchat', 'copy', 'paymail']);
    expect([...w.there]).toEqual([]);
  });

  test('payments that can’t be collected stop it before the server is asked', async () => {
    const agree = { satoshis: 1, references: ['r'] };
    const w = world('payments', new PaymentsWaiting('One is waiting.', 1, agree));
    const e = (await caught(w.run())) as PaymentsWaiting;
    expect([e.constructor, e.message, e.count]).toEqual([PaymentsWaiting, 'One is waiting. Nothing was deleted.', 1]);
    expect(e.agree).toBe(agree);
    expect(w.steps).toEqual(['payments']);
    expect(w.there.size).toBe(3);
    for (const p of ['done', 'unsure'] as const)
      expect((await caught(world('payments').run(p))).message).toBe('It broke. Nothing more was deleted.');
  });

  test('when the server refuses, nothing at all is deleted, and its own error comes through', async () => {
    for (const why of [new MajorityHolderAsk(REFUSAL), new DeleteStopped('No.')]) {
      const w = world('server', why);
      expect(await caught(w.run())).toBe(why);
      expect([...w.there]).toEqual(['account', 'copy', 'paymail']);
      expect(w.steps).toEqual(['payments', 'bchat']);
    }
  });

  test('a paymail that can’t be deleted afterwards is said to be there still, and Try again finishes it', async () => {
    const w = world('paymail');
    const e = await caught(w.run());
    expect(e.message).toBe('Your bChat account is deleted, but your paymail isn’t yet. It broke.');
    expect([...w.there]).toEqual(['paymail']);
    expect(await w.run('done')).toEqual({ paymail: 'alice@example.test', bchatHandle: null, note: undefined });
    expect([...w.there]).toEqual([]);
  });

  test('payments that turn up by then are asked about too, saying what is gone already', async () => {
    const agree = { satoshis: 1, references: ['r'] };
    const e = (await caught(
      world('paymail', new PaymentsWaiting('One is waiting.', 2, agree)).run(),
    )) as PaymentsWaiting;
    expect(e.agree).toBe(agree);
    expect(e).toBeInstanceOf(PaymentsWaiting);
    expect([e.count, e.message]).toEqual([
      2,
      'Your bChat account is deleted, but your paymail isn’t yet. One is waiting.',
    ]);
  });

  test('the same for the saved copy; and what an earlier try deleted is still said', async () => {
    const none = (progress: 'done' | null) =>
      runDeleteSteps({
        progress,
        payments: async () => undefined,
        server: async () => null,
        paymail: () => Promise.reject(new Error('It broke.')),
      });
    expect((await caught(world('copy').run())).message).toBe(
      'Your bChat account is deleted, but the saved copy of your accounts and your paymail aren’t yet. It broke.',
    );
    expect((await caught(none(null))).message).toBe('Your paymail isn’t yet. It broke.');
    expect((await caught(none('done'))).message).toBe(
      'Your bChat account is deleted, but your paymail isn’t yet. It broke.',
    );
  });
});

describe('the paymail', () => {
  /** An inbox of `n` payments, 50 listed at a time; the first `stuck` of them can't be taken in. */
  const paymail = (
    o: {
      state?: 'name' | 'none' | 'unknown';
      n?: number;
      stuck?: number;
      inbox?: Error;
      gone?: boolean;
      refuse?: Error;
    } = {},
  ) => {
    const did: string[] = [];
    const stuck = o.stuck ?? 0;
    let good = (o.n ?? 0) - stuck;
    const refs = Array.from({ length: stuck }, (_, i) => `r${i}`);
    const run = (lose?: AgreedLoss) =>
      removePaymail(
        {
          lookup: async () =>
            o.state === 'none' || o.state === 'unknown'
              ? { state: o.state }
              : { state: 'name', paymail: 'alice@example.test' },
          collect: async () => {
            did.push('collect');
            if (o.inbox) throw o.inbox;
            const listed = Math.min(50 - stuck, good);
            good -= listed;
            return { collected: listed, left: refs, leftSatoshis: stuck * 1500 };
          },
          remove: async (agreed) => {
            did.push(agreed ? `delete anyway ${agreed.references}` : 'delete');
            if (o.refuse) throw o.refuse;
            return { alias: o.gone ? null : 'alice' };
          },
        },
        lose,
      );
    return { did, run };
  };

  test('the inbox is collected until it is empty, then it is deleted', async () => {
    const p = paymail({ n: 120 });
    expect(await p.run()).toBe('alice@example.test');
    expect(p.did).toEqual(['collect', 'collect', 'collect', 'collect', 'delete']);
    await expect(collectAll(async () => ({ collected: 1, left: [], leftSatoshis: 0 }))).rejects.toThrow(
      'still coming in',
    );
  });

  test('only a definite "none" skips it: when the look-up can’t tell, it is asked for anyway', async () => {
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

  test('one that can’t be collected keeps the paymail, and says how much it is', async () => {
    const down = paymail({ inbox: new Error('HTTP 503') });
    expect((await caught(down.run())).message).toBe('Payments waiting for you couldn’t be collected. HTTP 503.');
    const one = paymail({ n: 3, stuck: 1 });
    const e = (await caught(one.run())) as PaymentsWaiting;
    expect(e).toBeInstanceOf(PaymentsWaiting);
    expect([e.count, e.message]).toEqual([
      1,
      'A payment of 0.000015 BSV hasn’t reached this wallet yet. Try again in a few minutes.',
    ]);
    expect((await caught(paymail({ n: 2, stuck: 2 }).run())).message).toBe(
      '2 payments, 0.00003 BSV in all, haven’t reached this wallet yet. Try again in a few minutes.',
    );
    expect([down.did, one.did]).toEqual([['collect'], ['collect', 'collect']]);
  });

  test('"delete anyway" is sent only after a yes, for the very payments shown', async () => {
    const p = paymail({ n: 2, stuck: 2 });
    const e = (await caught(p.run())) as PaymentsWaiting;
    expect(e.agree).toEqual({ satoshis: 3000, references: ['r0', 'r1'] });
    // Another one has taken a place among them.
    expect(await caught(p.run({ ...e.agree!, references: ['r0', 'r9'] }))).toBeInstanceOf(PaymentsWaiting);
    expect(await p.run({ ...e.agree!, references: ['r0', 'r1', 'r9'] })).toBe('alice@example.test');
    expect(p.did).toEqual(['collect', 'collect', 'collect', 'delete anyway r0,r1,r9']);
  });

  test('what the paymail server still holds is asked about in the same way', async () => {
    const agree = { satoshis: 5, references: ['a'] };
    const ask = async (waiting: number, satoshis: number, a: AgreedLoss | null = agree) =>
      (await caught(paymail({ refuse: new PaymailWaiting('x', waiting, satoshis, a) }).run())) as PaymentsWaiting;
    const one = await ask(1, 100_000_000);
    expect([one.count, one.message, one.agree]).toEqual([
      1,
      'A payment of 1 BSV hasn’t reached this wallet yet. Try again in a few minutes.',
      agree,
    ]);
    expect((await ask(600, 5, null)).agree).toBeNull();
    const other = paymail({ refuse: new Error('This name still has payment records.') });
    expect((await caught(other.run())).message).toBe('This name still has payment records.');
  });

  test('the request names what was agreed, and the answer is read for what it is', async () => {
    const wallet = new ProtoWallet(key);
    const go = async (status: number | 'lost', body: unknown, agreed?: AgreedLoss) => {
      let sent: Record<string, string> = {};
      const f = async (_u: string, i?: RequestInit) => {
        sent = JSON.parse(String(i?.body)).fields;
        if (status === 'lost') throw new Error('Load failed');
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
      };
      const out = await deletePaymail(f, wallet, agreed).catch((e) => e as Error);
      return { out, sent };
    };
    const plain = await go(200, { deleted: true, alias: 'ann' });
    expect(plain.out).toEqual({ alias: 'ann' });
    expect('deleteAnyway' in plain.sent).toBe(false);
    const agreed = { satoshis: 12, references: ['a', 'b'] };
    expect((await go(200, { deleted: true }, agreed)).sent.deleteAnyway).toBe('12;a,b');
    const waiting = { error: 'x', code: 'payments_waiting', waiting: 2, satoshis: 12 };
    const listed = await go(409, { ...waiting, references: ['a', 'b'] });
    expect(listed.out).toBeInstanceOf(PaymailWaiting);
    expect(listed.out).toMatchObject({ waiting: 2, satoshis: 12, agree: agreed });
    expect((await go(409, { ...waiting, references: null })).out).toMatchObject({ agree: null });
    for (const [status, body] of [
      ['lost', null],
      [500, { error: 'server-error' }],
      [504, 'gateway'],
      [200, 'not json'],
    ] as const)
      expect((await go(status, body)).out).toBeInstanceOf(PaymailUnsure);
    for (const [status, body] of [
      [503, { error: 'Not now.', code: 'delete_unavailable' }],
      [401, { error: 'Signature expired' }],
      [429, 'slow down'],
    ] as const) {
      const { out } = await go(status, body);
      expect(out).toBeInstanceOf(Error);
      expect(out).not.toBeInstanceOf(PaymailUnsure);
    }
  });
});

/** The paymail server: `ann` with `inbox` payments that can't be read, and what `delete` answers. */
const paymailServer = (o: { name?: boolean; inbox?: number; del?: [number | 'lost', unknown][] } = {}) => {
  const asked: { op: string; fields?: Record<string, string> }[] = [];
  const f = async (u: string, i?: RequestInit) => {
    const op = new URL(u).pathname.split('/').at(-1)!;
    const fields = i?.body ? (JSON.parse(String(i.body)).fields as Record<string, string>) : undefined;
    asked.push({ op, fields });
    const out = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (op === 'lookup') return o.name ? out(200, { paymail: 'ann@example.test' }) : out(404, { error: 'not-found' });
    if (op === 'inbox')
      return out(200, {
        payments: Array.from({ length: o.inbox ?? 0 }, (_, n) => ({
          reference: `r${n}`,
          txid: 'bad',
          outputs: [{ satoshis: 700, vout: 0 }],
        })),
      });
    const [status, body] = o.del?.shift() ?? [200, { deleted: true, alias: 'ann' }];
    if (status === 'lost') throw new Error('Load failed');
    return out(status, body);
  };
  return { f, asked, ops: () => asked.map((a) => a.op) };
};
const WAITING = { error: 'x', code: 'payments_waiting', waiting: 1, satoshis: 900, references: ['held'] };
const NOTE = `bwallet.kyc.summary.${KEY}`;

describe('the whole of it', () => {
  const quiet = console.warn;
  beforeEach(() => {
    console.warn = () => undefined;
    localStorage.setItem(NOTE, 'x');
  });
  afterEach(() => void (console.warn = quiet));

  test('it all goes: the server, then the paymail, then this phone’s records', async () => {
    const s = bitsign([DONE]);
    const p = paymailServer({ name: true });
    const r = await deleteAccount(ctx, { f: p.f, http: s.http });
    expect(r).toEqual({ paymail: 'ann@example.test', bchatHandle: 'alice', notes: [] });
    expect(p.ops()).toEqual(['lookup', 'inbox', 'lookup', 'inbox', 'delete']);
    expect('deleteAnyway' in p.asked.at(-1)!.fields!).toBe(false);
    expect(localStorage.getItem(NOTE)).toBeNull();
    expect(deleteProgress(KEY)).toBeNull();
  });

  test('a payment that can’t be collected stops it before the server is asked', async () => {
    const s = bitsign([DONE]);
    const p = paymailServer({ name: true, inbox: 1 });
    const e = (await caught(deleteAccount(ctx, { f: p.f, http: s.http }))) as PaymentsWaiting;
    expect(e.message).toBe(
      'A payment of 0.000007 BSV hasn’t reached this wallet yet. Try again in a few minutes. Nothing was deleted.',
    );
    expect([s.asked.length, e.count, localStorage.getItem(NOTE)]).toEqual([0, 1, 'x']);
    await deleteAccount(ctx, { f: p.f, http: s.http, lose: e.agree! });
    expect(p.asked.at(-1)).toMatchObject({ op: 'delete', fields: { confirm: 'DELETE', deleteAnyway: '700;r0' } });
  });

  test('the paymail server stops it: the phone keeps everything, and closing the app forgets nothing', async () => {
    const s = bitsign([DONE]);
    const p = paymailServer({
      name: true,
      del: [
        [409, WAITING],
        [503, { error: 'Not now.', code: 'x' }],
      ],
    });
    const e = (await caught(deleteAccount(ctx, { f: p.f, http: s.http }))) as PaymentsWaiting;
    expect(e).toBeInstanceOf(PaymentsWaiting);
    expect(e.message).toStartWith(
      'Your bChat account is deleted, but your paymail isn’t yet. A payment of 0.000009 BSV',
    );
    expect([deleteProgress(KEY), localStorage.getItem(NOTE)]).toEqual(['done', 'x']);
    expect((await caught(deleteAccount(ctx, { f: p.f, http: s.http }))).message).toBe(
      'Your bChat account is deleted, but your paymail isn’t yet. Not now.',
    );
    expect((await deleteAccount(ctx, { f: p.f, http: s.http })).notes).toEqual([]);
  });

  test('after an unclear answer, "no account" says so at the end, also when the app was closed in between', async () => {
    const s = bitsign(['no answer', { status: 401, data: {} }]);
    const p = paymailServer();
    await caught(deleteAccount(ctx, { f: p.f, http: s.http }));
    expect([deleteProgress(KEY), localStorage.getItem(NOTE)]).toEqual(['unsure', 'x']);
    s.state.none = true;
    const r = await deleteAccount(ctx, { f: p.f, http: s.http });
    expect(r.notes.join()).toMatch(/no clear answer/);
    expect([deleteProgress(KEY), localStorage.getItem(NOTE)]).toEqual([null, null]);
  });

  test('closing the app while bChat is being asked is remembered; a clear refusal is not held against it', async () => {
    let during: unknown;
    const s = bitsign([majority, DONE]);
    const http: typeof s.http = (r) => {
      if (r.url.endsWith('/account/delete')) during = deleteProgress(KEY);
      return s.http(r);
    };
    await caught(deleteAccount(ctx, { f: paymailServer().f, http }));
    expect([during, deleteProgress(KEY)]).toEqual(['unsure', null]);
    // The app closed at that moment, and next time the paymail server is down.
    localStorage.setItem(`bwallet.delete.progress.${KEY}`, 'unsure');
    const down = async () => new Response('', { status: 503 });
    expect((await caught(deleteAccount(ctx, { f: down, http }))).message).toEndWith('Nothing more was deleted.');
    // A refusal after an unclear try leaves it unclear.
    await caught(deleteAccount(ctx, { f: paymailServer().f, http: bitsign([majority]).http }));
    expect(deleteProgress(KEY)).toBe('unsure');
  });

  test('when the paymail’s answer is lost, it may be deleted or not, and Try again finds out', async () => {
    const s = bitsign([DONE]);
    const p = paymailServer({ name: true, del: [['lost', null]] });
    expect((await caught(deleteAccount(ctx, { f: p.f, http: s.http }))).message).toBe(
      'Your bChat account is deleted, but your paymail may not be. Load failed.',
    );
    expect((await deleteAccount(ctx, { f: paymailServer().f, http: s.http })).notes).toEqual([]);
  });

  test('a wallet bChat has no account for is told so', async () => {
    const r = await deleteAccount(ctx, { f: paymailServer().f, http: bitsign([], { none: true }).http });
    expect(r.notes).toEqual(['bChat has no account this wallet can open, so there was nothing to delete there.']);
  });

  test('an unclear answer followed by a clear one needs no note', async () => {
    const s = bitsign([PART_WAY, DONE]);
    await caught(deleteAccount(ctx, { f: paymailServer().f, http: s.http }));
    expect((await deleteAccount(ctx, { f: paymailServer().f, http: s.http })).notes).toEqual([]);
  });
});

describe('no sign-in to bChat meanwhile', () => {
  const address = key.toPublicKey().toAddress();
  const signIn = (http: ReturnType<typeof bitsign>['http']) => new BchatClient(http, null).signIn(walletSigner(ctx));

  test('from the start of a delete, a sign-in in the background is refused, before and half way through', async () => {
    setChatAccount(address);
    const s = bitsign([DONE]);
    await deleteAccount(ctx, { f: paymailServer().f, http: s.http });
    const before = s.asked.length;
    await expect(signIn(s.http)).rejects.toThrow('being deleted');
    await expect(new BchatClient(s.http, null).claimHandle('CT', 'ann', address)).rejects.toThrow('being deleted');
    expect(s.asked.length).toBe(before);
    leaveDelete(KEY);
    const half = bitsign([]);
    const http: typeof half.http = async (r) => {
      const out = await half.http(r);
      if (r.url.endsWith('/challenge')) pauseSignIn(address);
      return out;
    };
    await expect(signIn(http)).rejects.toThrow('being deleted');
    expect(half.verified()).toEqual([]);
    leaveDelete(KEY);
    expect((await signIn(bitsign([]).http)).handle).toBe('$Alice');
  });

  test('with bChat’s part done and the paymail still there, it stays off after leaving, and says what to do', async () => {
    setChatAccount(address);
    const s = bitsign([DONE]);
    await caught(deleteAccount(ctx, { f: paymailServer({ name: true, del: [[409, WAITING]] }).f, http: s.http }));
    leaveDelete(KEY);
    for (const later of [0, 100 * PAUSE_MS])
      expect(signInPause(address, Date.now() + later)).toBe(
        'Your bChat account is deleted, but your paymail isn’t yet. To finish, go to Settings › Delete account.',
      );
    leaveDelete(null); // left again before the screen knew whose it was
    await expect(signIn(s.http)).rejects.toThrow('To finish');
    await deleteAccount(ctx, { f: paymailServer({ name: true }).f, http: s.http });
    leaveDelete(KEY);
    expect(signInPause(address)).toBeNull();
  });

  test('the app closed half way: it is off from the moment bChat’s part is done, not only once the screen is left', async () => {
    setChatAccount(address);
    const seen: (string | null)[] = [];
    // What is saved at each step is all that is left if the app is closed there.
    const saved = () => {
      const s = localStorage.getItem(`bwallet.delete.signInPaused.${address}`);
      seen.push(s && (JSON.parse(s).why as string));
    };
    await deleteAccount(ctx, {
      f: paymailServer({ name: true }).f,
      http: bitsign([DONE]).http,
      savedCopy: async () => saved(),
      onStep: saved,
    });
    //                    payments, bchat, copy, the copy itself, paymail, local
    expect(seen).toEqual(['running', 'running', 'half-done', 'half-done', 'half-done', 'running']);

    // The next try, in an app opened afresh, begins and ends the same way.
    await caught(
      deleteAccount(ctx, { f: paymailServer({ name: true, del: [[409, WAITING]] }).f, http: bitsign([DONE]).http }),
    );
    leaveSignInPause(null, false); // closed
    expect(signInPause(address, Date.now() + 100 * PAUSE_MS)).toContain('your paymail isn’t yet');
    seen.length = 0;
    await deleteAccount(ctx, { f: paymailServer({ name: true }).f, http: bitsign([]).http, onStep: saved });
    expect(seen).toEqual(['half-done', 'half-done', 'half-done', 'running']);
  });

  test('leaving after an unclear answer lets it sign in again: that is how to find out', async () => {
    await caught(deleteAccount(ctx, { f: paymailServer().f, http: bitsign(['no answer']).http }));
    expect(deleteProgress(KEY)).toBe('unsure');
    leaveDelete(KEY);
    expect(signInPause(address)).toBeNull();
  });

  test('another account is not held up; another tab is, for a while, without saying it is being deleted', () => {
    pauseSignIn('1Ann', false, 1000);
    expect([signInPause('1Ann'), signInPause('1Bob'), signInPause(null)]).toEqual([
      'This account is being deleted.',
      null,
      null,
    ]);
    leaveSignInPause(null, false); // the app was closed: only what was saved is left
    expect(signInPause('1Ann', 1001)).toBe('bChat sign-in is paused for this account. Try again in a few minutes.');
    expect(signInPause('1Ann', 1000 + PAUSE_MS)).toBeNull();
    leaveSignInPause('1Ann', false);
    expect(signInPause('1Ann', 1001)).toBeNull();
  });
});

describe('the screen', () => {
  const screen = readFileSync(new URL('./DeleteAccountScreen.tsx', import.meta.url), 'utf8');
  test('asks, and says yes for nobody', () => {
    expect(screen).toContain('if (e instanceof MajorityHolderAsk) return setAsk(e.message);');
    expect(screen.split('majorityOk.current = true').length).toBe(2);
    expect(screen).toContain('Keep my account');
    expect(screen.split('run(waiting.agree').length).toBe(2);
    expect(screen).toContain('if (!target.current) leaveDelete(identityKey.current);');
    expect(screen).toContain('Delete anyway. I may lose this payment');
    // Too many to agree to: somebody to write to instead.
    expect(screen).toContain('{waiting.agree ? (');
    expect(screen).toContain('If they never arrive, email {SUPPORT_EMAIL}.');
  });
  test('says what is kept of a payment on its way', () => {
    expect(screen).toContain(
      'Details needed to recover payments sent to your paymail are kept for up to 12 months after your last paymail is deleted.',
    );
  });
  test('says at the start that both the recovery phrase and the backup are needed, as it does at the end', () => {
    expect(screen.split('BACK_UP}').length).toBe(3);
    expect(screen).toMatch(/BACK_UP =\s*'[^']*you need your recovery phrase and this wallet’s backup/);
  });
});
