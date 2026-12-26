import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Glob } from 'bun';
import { keepGlobals } from '../testing/stubGlobals';
import { makeResilientTransport } from '../utils/resilientChromeTransport';
import { classifySendError } from '../utils/sendErrors';
import { BEFORE_SIGNING_CODES, isNotSentProof, provenNotSent, watchSend, type NotSentProof } from './notSent';

keepGlobals('localStorage');
const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};
const { reserveSpend, resetSessionSpend, spentThisSession } = await import('../mobile/chat/roomSpend');
const { loadSpend, recordSpend, spentToday, takeBackSpend } = await import('../mobile/agent/agentPrefs');
const { bookAgentSpend, ledgerSpentToday, markAgentAccount, releaseAgentSpend } =
  await import('../mobile/agents/agentAccounts');
const { makeMintLimits, releaseMint, reserveMint } = await import('../mobile/pair/mintScope');
const { giveBackGrant } = await import('../mobile/drops/store');
const { failPayment, holdPayment, startMeter } = await import('../mobile/calls/rateCard');
const { emptyStreamState, settleHold } = await import('./streamGrants');
const { EnvelopeStore } = await import('./envelopes');

type Call = (a?: unknown) => Promise<unknown>;
/** Run `steps` on a watched wallet whose calls answer as given; is it proven that nothing went out? */
const proven = async (wallet: Record<string, Call>, steps: (w: Record<string, Call>) => Promise<unknown>) => {
  const { ctx, watch } = watchSend({ wallet });
  await steps(ctx.wallet).catch(() => undefined);
  return provenNotSent({ by: 'watch', watch }) !== null;
};
const fails = (e: unknown): Record<string, Call> => ({
  createAction: () => Promise.reject(e),
  signAction: () => Promise.reject(e),
});
const err = (message: string, fields: object = {}) => Object.assign(new Error(message), fields);
const create = (w: Record<string, Call>) => w.createAction({});

describe('proof that a payment did not go out', () => {
  test('the words of an error are never proof, whatever they say', async () => {
    for (const m of [
      'The wallet is locked. Nothing was sent.',
      'Insufficient funds: need 5 sats',
      'USER_DENIED',
      'Payment refused: x. Nothing was sent.',
      'The network refused this payment because a coin in it was already spent by another payment, so nothing was sent.',
      'QuotaExceededError: storage is full',
    ]) {
      // The words shown to people do say so: that is why they can't decide a limit.
      expect([m, classifySendError(m).moneyMoved]).toEqual([m, 'no']);
      expect([m, await proven(fails(err(m)), create)]).toEqual([m, false]);
    }
  });

  test("the wallet's own codes from before signing are, and nothing else", async () => {
    for (const code of BEFORE_SIGNING_CODES)
      expect([code, await proven(fails(err('x', { code })), create)]).toEqual([code, true]);
    for (const code of [
      'WERR_INTERNAL',
      'WERR_REVIEW_ACTIONS',
      'QuotaExceededError',
      'ERR_SEND_QUEUED',
      'ERR_INTERNAL',
      '',
    ])
      expect([code, await proven(fails(err('x', { code })), create)]).toEqual([code, false]);
  });

  test("so is the background's own record, only when it is exactly true", async () => {
    expect(await proven(fails(err('x', { notSent: true })), create)).toBe(true);
    expect(await proven(fails(err('x', { notSent: 'true' })), create)).toBe(false);
  });

  test('a wallet that never opened for the call (locked, starting) says so to our own pages', async () => {
    const bg = readFileSync('src/background.ts', 'utf8');
    const begin = bg.indexOf('The wallet never opened for this call');
    expect(begin).toBeGreaterThan(0);
    expect(bg.slice(begin, begin + 500)).toContain('error: unavailable, notSent: true }');
    // The answer as a page gets it, through the real transport.
    const answer = { success: false, error: 'Wallet not available', notSent: true };
    const rt = { id: 'x', sendMessage: (_m: unknown, cb: (r: unknown) => void) => cb(answer) };
    const send = makeResilientTransport(() => rt as never);
    expect(await proven({ createAction: () => send('createAction', {}) }, create)).toBe(true);
  });

  test('the wallet never asked, or only asked to build: nothing went out', async () => {
    expect(await proven(fails('x'), async () => Promise.reject(new Error('host down')))).toBe(true);
    const build = (w: Record<string, Call>) => w.createAction({ options: { signAndProcess: false } });
    expect(await proven(fails(err('x')), build)).toBe(true);
    expect(await proven({ createAction: async () => ({ signableTransaction: {} }) }, build)).toBe(true);
  });

  test('one payment out, one still running, or a bare signature: not proven', async () => {
    const locked = err('x', { code: 'ERR_WALLET_LOCKED' });
    let n = 0;
    const second = { createAction: () => (n++ ? Promise.reject(locked) : Promise.resolve({ txid: 'a' })) };
    expect(await proven(second, async (w) => (await create(w), create(w)))).toBe(false);
    expect(await proven({ createAction: () => new Promise(() => undefined) }, async (w) => void create(w))).toBe(false);
    expect(await proven({ createSignature: async () => ({}) }, (w) => w.createSignature())).toBe(false);
  });

  test('no wallet to watch: not proven', () => {
    expect(provenNotSent({ by: 'watch', watch: watchSend({}).watch })).toBeNull();
  });

  test('a handed-over payment, an abort and a stream call need the strong answer', () => {
    const ok = (e: Parameters<typeof provenNotSent>[0]) => provenNotSent(e) !== null;
    expect(ok({ by: 'release', outcome: { kind: 'aborted', aborted: true } })).toBe(true);
    expect(ok({ by: 'release', outcome: { kind: 'aborted' } as never })).toBe(false);
    expect(ok({ by: 'release', outcome: { kind: 'kept', reason: 'not-a-txid' } })).toBe(false);
    expect(ok({ by: 'abort', aborted: true })).toBe(true);
    expect(ok({ by: 'abort', aborted: 'yes' })).toBe(false);
    expect(ok({ by: 'storage', processStarted: false, refusalProven: false })).toBe(true);
    expect(ok({ by: 'storage', processStarted: true, refusalProven: false })).toBe(false);
    expect(ok({ by: 'storage', processStarted: true, refusalProven: true })).toBe(true);
  });
});

describe('every limit gives an amount back only for a real proof', () => {
  const real = provenNotSent({ by: 'unsigned' })!;
  const forged = [null, {}, true, { ...real }, Object.create(real)] as (NotSentProof | null)[];
  beforeEach(() => mem.clear());
  /** [what is left counted with this proof] for each limit; the real proof must bring every one to 0. */
  const limits: Record<string, (p: NotSentProof | null) => number | Promise<number>> = {
    rooms: (p) => {
      resetSessionSpend();
      const back = reserveSpend('r', {
        rule: 'r',
        charges: [{ unit: 'sats', amount: '5', to: 'x' }],
        unenforced: null,
        exempt: false,
      });
      back(p);
      const left = Number(spentThisSession('r', { unit: 'sats' }));
      resetSessionSpend();
      return left;
    },
    'ask b': (p) => {
      recordSpend(5, 1000);
      takeBackSpend(5, 1000, p);
      return spentToday(loadSpend(), 1000);
    },
    agents: (p) => {
      markAgentAccount('1A', []);
      releaseAgentSpend('1A', bookAgentSpend('1A', { at: Date.now(), detail: 'x', usd: 5 }), p);
      return ledgerSpentToday('1A');
    },
    mints: (p) => {
      const l = reserveMint(makeMintLimits(5, 50), { id: 'h', at: 1, name: 'x', usd: 5 });
      return releaseMint(l, 'h', p).spentUsd;
    },
    drops: (p) => {
      const g = { dropId: 'd', grantedAt: 1, remainingCount: 0 } as never;
      const s = giveBackGrant({ grants: [g] } as never, g, 5, p);
      return 5 - s.grants[0].remainingCount;
    },
    calls: (p) => {
      const d = { ok: true as const, units: 5, seq: 1, throughS: 9 };
      const card = { asset: { kind: 'mnee' }, amount: 5, per: 'call' } as never;
      return failPayment(holdPayment(startMeter(card, 5), d, 1), d, p).heldUnits ?? 0;
    },
    streams: (p) => {
      const st = { ...emptyStreamState(), grants: [{ id: 'g', spends: [{ at: 1, sats: 5, hold: 'h' }] }] } as never;
      return settleHold(st, 'g', 'h', p as NotSentProof).grants[0].spends.reduce((n, s) => n + s.sats, 0);
    },
    envelopes: async (p) => {
      let data: unknown = {
        envelopes: {
          'a.com': {
            originator: 'a.com',
            balanceSats: 0,
            spentSats: 5,
            holds: { ref: { sats: 5, at: 1 } },
            events: [],
            perPaymentSats: 5,
          },
        },
      };
      const store = new EnvelopeStore({ load: async () => data, save: async (v) => void (data = v) });
      return 5 - (await store.refundHold('a.com', 'ref', p));
    },
  };
  for (const [name, left] of Object.entries(limits))
    test(name, async () => {
      for (const p of forged) {
        mem.clear();
        expect(await left(p)).toBe(5);
      }
      mem.clear();
      expect(await left(real)).toBe(0);
    });
  test('the proof is only what provenNotSent made', () => {
    expect(isNotSentProof(real)).toBe(true);
    for (const p of forged) expect(isNotSentProof(p)).toBe(false);
  });
});

describe('nobody goes round it', () => {
  const files = [...new Glob('src/**/*.{ts,tsx}').scanSync('.')].filter((f) => !/\.test\.tsx?$/.test(f));
  const code = new Map(files.map((f) => [f, readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')]));
  const using = (re: RegExp) => files.filter((f) => re.test(code.get(f)!)).sort();

  test('no file casts something into a proof', () => {
    expect(using(/as (unknown as )?NotSentProof|<NotSentProof>/)).toEqual(['src/services/notSent.ts']);
  });

  // Evidence a caller states itself (no watch, no outcome to read): a new file here needs a look by a person.
  test('stated evidence is used only where it was checked', () => {
    expect(using(/by: 'unsigned'/)).toEqual([
      'src/mobile/spaces/paidListen.ts',
      'src/mobile/tabs/ChatPage.tsx',
      'src/services/notSent.ts',
    ]);
    expect(using(/by: 'abort'/)).toEqual(['src/services/envelopes.ts', 'src/services/notSent.ts']);
    expect(using(/by: 'storage'/)).toEqual(['src/services/notSent.ts', 'src/services/streamGrants.ts']);
  });

  test('no limit reads the words of an error to decide', () => {
    const limitFiles = using(/provenNotSent|isNotSentProof|NotSentProof/);
    expect(limitFiles.length).toBeGreaterThan(12);
    const reads = limitFiles.filter(
      (f) => f !== 'src/background.ts' && /classifySendError|moneyMoved|nothingWasSent/.test(code.get(f)!),
    );
    expect(reads).toEqual([]);
  });

  test('every total a limit keeps is lowered only in its own module', () => {
    expect(using(/sessionSpent\.(set|delete|clear)/)).toEqual(['src/mobile/chat/roomSpend.ts']);
    expect(using(/bwallet\.agent\.spend/)).toEqual(['src/mobile/agent/agentPrefs.ts']);
    expect(using(/heldUnits:/)).toEqual(['src/mobile/calls/rateCard.ts']);
    expect(using(/unbook\(/)).toEqual(['src/mobile/agents/agentAccounts.ts']);
    expect(using(/remainingCount: /)).toEqual(['src/mobile/drops/store.ts']);
    expect(using(/spentSats: Math\.max\(0/)).toEqual(['src/mobile/names/opnsBatch.ts', 'src/services/envelopes.ts']);
  });
});
