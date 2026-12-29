/**
 * A paired site says which account a payment is for (services/forAccount.ts). The real pairing code over a pretend
 * relay, and behind it the real permissions manager with the wallet's own last check on a pretend base wallet. Behind
 * the pairing, `background` below stands in for background.ts' dispatcher (its wiring is read from source at the end).
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { Beef, MerklePath, P2PKH, PrivateKey, Script, Transaction } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { PAIR_VERSION, Sealer, deriveSession, pairUrl, type PairMessage } from '../../pair/protocol';
import { AccountAsks, accountAskRefusal, accountAskReply, guardAccountAsks } from '../../services/forAccount';
import { stubGlobals } from '../../testing/stubGlobals';

class FakeWS {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeWS[] = [];
  readyState = 1;
  sent: string[] = [];
  onmessage: ((ev: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWS.all.push(this);
  }
  send(d: string) {
    if (this.readyState !== 1) throw new Error('closed');
    this.sent.push(d);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  deliver(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

const mem = new Map<string, string>();
stubGlobals({
  WebSocket: FakeWS,
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
  document: { visibilityState: 'visible', addEventListener: () => undefined },
  chrome: { storage: { local: { set: async () => undefined } } },
});

const sessions = (await import('./sessions?forAccount' as string)) as typeof import('./sessions');
afterAll(() => {
  for (const s of sessions.pairedSites()) sessions.forget(s.c, false);
  sessions.__resetPairingForTests();
});
sessions.setPairRevoker(async () => true);

// Two throwaway accounts.
const A = PrivateKey.fromRandom().toPublicKey();
const B = PrivateKey.fromRandom().toPublicKey();
const KEY_A = A.toString();
const KEY_B = B.toString();
const ADMIN = 'admin.bwalletx.invalid';
const HOST = 'https://shop.example';

let open = KEY_A;
/** Seconds the phone's clock runs ahead of the test's. */
let ahead = 0;
const realNow = Date.now;
Date.now = () => realNow() + ahead * 1000;
afterAll(() => {
  Date.now = realNow;
});
const soon = () => Math.floor(realNow() / 1000) + 300;
/** The switch as storage sees it, then (page: true) as the page learns of it. */
const switchTo = (key: typeof A, page = true) => {
  open = key.toString();
  if (!page) return;
  tellPage(key);
  sessions.pairedSites(); // any look at the pairings puts another account's aside
};
const tellPage = (key: typeof A) =>
  sessions.setAgentPairDeps({
    ctx: undefined,
    currentId: key.toAddress(),
    accountCount: 2,
    accountIds: [A.toAddress(), B.toAddress()],
  });

const FUNDS = 100_000;
const source = new Transaction();
source.addInput({
  sourceTXID: '11'.repeat(32),
  sourceOutputIndex: 0,
  unlockingScript: new Script(),
  sequence: 0xffffffff,
});
source.addOutput({ lockingScript: new P2PKH().lock(new PrivateKey(5).toAddress()), satoshis: FUNDS });
source.merklePath = new MerklePath(900_000, [[{ offset: 0, hash: source.id('hex'), txid: true }]]);

const makeWallet = () => {
  const signed: string[] = [];
  const aborted: string[] = [];
  const txs = new Map<string, number[]>();
  const base = {
    createAction: async (args: { outputs?: { lockingScript: string; satoshis: number }[] }) => {
      const tx = new Transaction();
      tx.addInput({
        sourceTransaction: source,
        sourceOutputIndex: 0,
        unlockingScript: new Script(),
        sequence: 0xffffffff,
      });
      let out = 0;
      for (const o of args.outputs ?? []) {
        tx.addOutput({ lockingScript: Script.fromHex(o.lockingScript), satoshis: o.satoshis });
        out += o.satoshis;
      }
      tx.addOutput({ lockingScript: new P2PKH().lock(new PrivateKey(6).toAddress()), satoshis: FUNDS - out - 2 });
      const beef = new Beef();
      beef.mergeTransaction(tx);
      const atomic = beef.toBinaryAtomic(tx.id('hex'));
      const reference = `ref-${txs.size + 1}`;
      txs.set(reference, atomic);
      return { signableTransaction: { tx: atomic, reference } };
    },
    signAction: async ({ reference }: { reference: string }) => {
      signed.push(reference);
      const tx = txs.get(reference)!;
      return { txid: Transaction.fromAtomicBEEF(tx).id('hex'), tx };
    },
    abortAction: async ({ reference }: { reference: string }) => {
      aborted.push(reference);
      return { aborted: true };
    },
    listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
    listActions: async () => ({ actions: [], totalActions: 0 }),
    encrypt: async ({ plaintext }: { plaintext: number[] }) => ({ ciphertext: plaintext }),
  };
  const asks = new AccountAsks();
  guardAccountAsks(base, { asks, ownKey: KEY_A, openKey: () => open });
  const manager = new LocalWalletPermissionsManager(
    base as never,
    ADMIN,
    { seekPermissionsForActionLabels: false, encryptWalletMetadata: false } as never,
    { store: new InMemoryPermissionStore() },
  );
  const sheets: { requestID: string }[] = [];
  manager.bindCallback('onSpendingAuthorizationRequested', (async (r: { requestID: string }) => {
    sheets.push(r);
  }) as never);
  return { manager, asks, sheets, signed, aborted };
};
let w = makeWallet();
/** Every call that got past the pairing. */
let reached: { action: string; ask: unknown }[] = [];

/** background.ts: checked again once the wallet is open, noted while it runs, then the manager. */
const background: Parameters<typeof sessions.setSiteCaller>[0] = async (
  origin,
  _url,
  action,
  params,
  _paired,
  _tap,
  ask,
) => {
  reached.push({ action, ask });
  const no = ask && accountAskRefusal(ask, { key: open });
  if (no) return no as never;
  const originator = new URL(origin).host;
  const end = ask ? w.asks.begin(originator, ask, params) : () => undefined;
  try {
    const call = action === 'signAction' ? w.manager.signAction : w.manager.createAction;
    return { success: true, data: await call.call(w.manager, params as never, originator) } as never;
  } catch (e) {
    const { message, code } = e as { message: string; code?: string };
    return (accountAskReply(e) ?? { success: false, error: message, code }) as never;
  } finally {
    end();
  }
};
sessions.setSiteCaller(background);

const settle = () => new Promise<void>((r) => setTimeout(r, 15));
const until = async (cond: () => boolean, ms = 2_000) => {
  const end = realNow() + ms;
  while (!cond() && realNow() < end) await settle();
};

let channels = 0;
const pair = async () => {
  const channel = `FORACCOUNT${String(++channels).padStart(12, 'A')}`;
  const siteKey = PrivateKey.fromRandom();
  const pending = sessions.beginPairing(
    pairUrl({
      v: PAIR_VERSION,
      r: 'relay.bwallet.space',
      c: channel,
      k: siteKey.toPublicKey().toString(),
      o: HOST,
      e: Math.floor(Date.now() / 1000) + 120,
    }),
  );
  const ws = FakeWS.all.at(-1)!;
  ws.deliver({ t: 'relay', verifiedOrigin: HOST });
  await (await pending).confirm();
  await settle();
  const hello = JSON.parse(ws.sent[0]) as { k: string };
  const { key } = await deriveSession(siteKey, hello.k, channel);
  const site = new Sealer(key, 'site');
  const got: PairMessage[] = [];
  let at = 1;
  const read = async () => {
    for (; at < ws.sent.length; at++) {
      const f = JSON.parse(ws.sent[at]);
      const m = 's' in f ? await site.open(f) : null;
      if (m) got.push(m);
    }
    return got;
  };
  const ask = async (msg: Record<string, unknown>) =>
    ws.deliver(await site.seal({ t: 'req', ...msg } as unknown as PairMessage));
  /** A payment for one account. */
  const askFor = (id: string, forAccount: unknown, over: Record<string, unknown> = {}) =>
    ask({ id, action: 'createActionFor', params: pay(), forAccount, until: soon(), ...over });
  const answer = async (id: string) => {
    let res: Extract<PairMessage, { t: 'res' }> | undefined;
    const end = realNow() + 2_000;
    while (!res && realNow() < end) {
      res = (await read()).find((m): m is Extract<PairMessage, { t: 'res' }> => m.t === 'res' && m.id === id);
      if (!res) await settle();
    }
    return res;
  };
  return { ws, channel, hello, read, ask, askFor, answer };
};

const pay = () => ({
  description: 'a small payment',
  outputs: [
    {
      lockingScript: new P2PKH().lock(new PrivateKey(99).toAddress()).toHex(),
      satoshis: 1000,
      outputDescription: 'payment',
    },
  ],
});
const ANOTHER = { code: 'ANOTHER_WALLET', class: 'unavailable', fault: 'wallet', retry: 'check-first' };

beforeEach(() => {
  w = makeWallet();
  reached = [];
  ahead = 0;
  switchTo(B); // ends a switch the test before left half done
  switchTo(A);
  sessions.setSheetCloser(async () => undefined);
});

describe('forAccount', () => {
  test('the wallet says it checks, in the sealed ready only', async () => {
    const p = await pair();
    expect((await p.read()).find((m) => m.t === 'ready')).toMatchObject({ t: 'ready', forAccount: 1 });
    expect(p.hello).not.toHaveProperty('forAccount');
    p.ws.deliver({ t: 'relay', peer: 'joined', role: 'site' });
    await settle();
    const all = (await p.read()).filter((m) => m.t === 'ready');
    expect(all.length).toBeGreaterThan(1);
    expect(all.every((m) => (m as { forAccount?: unknown }).forAccount === 1)).toBe(true);
  });

  test('the right account: one sheet, then paid', async () => {
    const p = await pair();
    await p.askFor('a', KEY_A);
    await until(() => w.sheets.length > 0);
    expect(w.signed).toEqual([]);
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('a'))?.result).toHaveProperty('txid');
    expect(w.signed).toHaveLength(1);
    expect(reached).toEqual([{ action: 'createAction', ask: { forAccount: KEY_A, until: expect.any(Number) } }]);
    expect(w.asks.signing('ref-1', undefined)).toEqual([]);
  });

  test.each(['createActionFor', 'signActionFor'])(
    '%s for another account: refused before anything is asked',
    async (action) => {
      const p = await pair();
      await p.askFor('b', KEY_B, { action });
      const res = await p.answer('b');
      expect(res?.error).toMatchObject(ANOTHER);
      expect(res).not.toHaveProperty('result');
      expect(reached).toEqual([]);
      expect(w.sheets).toEqual([]);
    },
  );

  test('a switch while the sheet is up, then approved: not signed', async () => {
    const p = await pair();
    await p.askFor('c', KEY_A);
    await until(() => w.sheets.length > 0);
    switchTo(B);
    expect(p.ws.readyState).toBe(1); // it still owes the site an answer
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('c'))?.error).toMatchObject(ANOTHER);
    expect(w.signed).toEqual([]);
    expect(w.aborted).toEqual(['ref-1']);
    await until(() => p.ws.readyState === 3);
    expect(p.ws.readyState).toBe(3); // and only then is the other account's pairing put aside
  });

  test('switched there and back while the sheet is up: paid from the account it was for', async () => {
    const p = await pair();
    await p.askFor('d', KEY_A);
    await until(() => w.sheets.length > 0);
    switchTo(B);
    switchTo(A);
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('d'))?.result).toHaveProperty('txid');
    expect(p.ws.readyState).toBe(1);
  });

  test('the app reloads into the other account: the sheet is closed and the site is told', async () => {
    const p = await pair();
    await p.askFor('e', KEY_A);
    await until(() => w.sheets.length > 0);
    const closed: string[] = [];
    sessions.setSheetCloser(async (o) => {
      closed.push(o);
      await w.manager.denyPermission(w.sheets[0].requestID);
    });
    switchTo(B, false); // the page doesn't know yet
    await sessions.settleAccountAsks(B.toAddress());
    expect((await p.answer('e'))?.error).toMatchObject(ANOTHER);
    expect(closed).toHaveLength(1);
    expect(w.signed).toEqual([]);
  });

  test('a payment that never ends holds the switch up for its limit only', async () => {
    const p = await pair();
    await p.askFor('f', KEY_A);
    await until(() => w.sheets.length > 0);
    const t0 = Date.now();
    await sessions.settleAccountAsks(B.toAddress(), 60);
    expect(Date.now() - t0).toBeLessThan(1_000);
    await w.manager.denyPermission(w.sheets[0].requestID);
    await p.answer('f');
  });

  test('a No on the sheet, with the same account open, is still a No', async () => {
    const p = await pair();
    await p.askFor('g', KEY_A);
    await until(() => w.sheets.length > 0);
    await w.manager.denyPermission(w.sheets[0].requestID);
    expect((await p.answer('g'))?.error?.code).toBe('ERR_PERMISSION_DENIED');
  });

  test('built for one account and signed after a switch: refused', async () => {
    const p = await pair();
    const params = { ...pay(), options: { signAndProcess: false } };
    await p.askFor('h1', KEY_A, { params });
    await until(() => w.sheets.length > 0);
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    const built = (await p.answer('h1'))?.result as { signableTransaction: { reference: string } };
    open = KEY_B; // storage has switched, the page has not heard; and this call names nobody
    const { reference } = built.signableTransaction;
    await p.ask({ id: 'h2', action: 'signAction', params: { reference, spends: {} } });
    expect((await p.answer('h2'))?.error).toMatchObject(ANOTHER);
    expect(w.signed).toEqual([]);
  });

  const offCurve = `02${'ff'.repeat(32)}`; // past the field's end
  const notOnCurve = `02${'00'.repeat(31)}05`;
  test.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['a number', 7],
    ['an object', { key: KEY_A }],
    ['uppercase', KEY_A.toUpperCase()],
    ['too short', KEY_A.slice(0, 64)],
    ['with a space', `${KEY_A} `],
    ['an address', A.toAddress()],
    ['uncompressed', A.encode(false, 'hex')],
    ['no such key', offCurve],
    ['not on the curve', notOnCurve],
  ])('malformed account (%s): refused before anything is asked', async (_name, forAccount) => {
    const p = await pair();
    await p.askFor('m', forAccount);
    expect((await p.answer('m'))?.error).toMatchObject({
      code: 'ERR_INVALID_REQUEST',
      class: 'invalid-request',
      fault: 'application',
      retry: 'unsafe',
    });
    expect(reached).toEqual([]);
  });

  test('an old site, or one that leaves it out: as before', async () => {
    const p = await pair();
    await p.ask({ id: 'o', action: 'createAction', params: pay() });
    await until(() => w.sheets.length > 0);
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('o'))?.result).toHaveProperty('txid');
    expect(reached).toEqual([{ action: 'createAction', ask: undefined }]);
    switchTo(B);
    expect(p.ws.readyState).toBe(3); // another account's pairing is put aside at once, as before
  });

  test('on another call it is ignored', async () => {
    const p = await pair();
    await p.ask({ id: 'n', action: 'listOutputs', params: {}, forAccount: KEY_B, until: 1 });
    await p.answer('n');
    expect(reached).toEqual([{ action: 'listOutputs', ask: undefined }]);
  });

  test('on a plain createAction both fields are ignored: asked and paid as before', async () => {
    const p = await pair();
    await p.ask({ id: 'pl', action: 'createAction', params: pay(), forAccount: KEY_B, until: 'whenever' });
    await until(() => w.sheets.length > 0);
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('pl'))?.result).toHaveProperty('txid');
    expect(reached).toEqual([{ action: 'createAction', ask: undefined }]);
  });

  const now = () => Math.floor(realNow() / 1000);
  test.each([
    ['missing', () => undefined],
    ['null', () => null],
    ['text', () => String(soon())],
    ['a fraction', () => soon() + 0.5],
    ['zero', () => 0],
    ['negative', () => -soon()],
    ['milliseconds', () => soon() * 1000],
    ['over an hour ahead', () => now() + 3610],
  ])('malformed time (%s): refused before anything is asked', async (_name, at) => {
    const p = await pair();
    await p.askFor('u', KEY_A, { until: at() });
    expect((await p.answer('u'))?.error).toMatchObject({ code: 'ERR_INVALID_REQUEST', class: 'invalid-request' });
    expect(reached).toEqual([]);
  });

  const EXPIRED = { ...ANOTHER, code: 'EXPIRED' };
  test('past its time when it arrives: nothing is asked; clocks may differ by a minute', async () => {
    const p = await pair();
    await p.askFor('x1', KEY_A, { until: now() - 65 });
    expect((await p.answer('x1'))?.error).toMatchObject(EXPIRED);
    expect(reached).toEqual([]);
    await p.askFor('x2', KEY_A, { until: now() - 50 });
    await until(() => w.sheets.length > 0);
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('x2'))?.result).toHaveProperty('txid');
    await p.askFor('x3', KEY_A, { until: now() + 3590 }); // just under an hour
    await until(() => reached.length === 2);
    expect(reached).toHaveLength(2);
    await until(() => w.sheets.length > 1);
    await w.manager.denyPermission(w.sheets[1].requestID);
    await p.answer('x3');
  });

  test('approved too late: not signed', async () => {
    const p = await pair();
    await p.askFor('y', KEY_A);
    await until(() => w.sheets.length > 0);
    ahead = 361;
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('y'))?.error).toMatchObject(EXPIRED);
    expect(w.signed).toEqual([]);
    expect(w.aborted).toEqual(['ref-1']);
  });

  test('signActionFor: in time it signs, late it does not', async () => {
    const p = await pair();
    const build = async (id: string) => {
      const n = w.sheets.length;
      await p.askFor(id, KEY_A, { params: { ...pay(), options: { signAndProcess: false } } });
      await until(() => w.sheets.length > n);
      await w.manager.grantPermission({ requestID: w.sheets[n].requestID, ephemeral: true });
      const r = (await p.answer(id))?.result as { signableTransaction: { reference: string } };
      return { reference: r.signableTransaction.reference, spends: {} };
    };
    const first = await build('s1');
    await p.askFor('s2', KEY_A, { action: 'signActionFor', params: first });
    expect((await p.answer('s2'))?.result).toHaveProperty('txid');
    expect(w.signed).toEqual([first.reference]);
    const second = await build('s3');
    ahead = 361;
    await p.askFor('s4', KEY_A, { action: 'signActionFor', params: second });
    expect((await p.answer('s4'))?.error).toMatchObject(EXPIRED);
    expect(w.signed).toEqual([first.reference]);
  });

  test('a plain payment of the same site, up beside one that runs out, is still paid', async () => {
    const p = await pair();
    await p.askFor('z1', KEY_A);
    await until(() => w.sheets.length > 0);
    const plain = { ...pay(), description: 'another payment' };
    plain.outputs[0].satoshis = 2000;
    await p.ask({ id: 'z2', action: 'createAction', params: plain });
    await until(() => w.sheets.length > 1);
    ahead = 361;
    for (const r of [...w.sheets].reverse())
      await w.manager.grantPermission({ requestID: r.requestID, ephemeral: true });
    expect((await p.answer('z1'))?.error).toMatchObject(EXPIRED);
    expect((await p.answer('z2'))?.result).toHaveProperty('txid');
    expect(w.signed).toHaveLength(1);
  });

  test('a repeat of the same id gets the same answer and runs once', async () => {
    const p = await pair();
    await p.askFor('r', KEY_B);
    await p.answer('r');
    const before = (await p.read()).length;
    await p.askFor('r', KEY_B);
    await settle();
    await settle();
    expect((await p.read()).slice(before)).toEqual([(await p.answer('r'))!]);
    expect(reached).toEqual([]);
  });
});

/**
 * No guard, permission, limit, log or payment step may miss the two calls because it compares action names. They can't:
 * the pairing turns the names into the plain ones before anything else reads the action. Both halves are proven here.
 */
describe('nothing downstream sees the two names', () => {
  const NAMES = /createActionFor|signActionFor/;
  const root = new URL('../../', import.meta.url);
  const files = (readdirSync(root, { recursive: true }) as string[]).filter(
    (f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f),
  );
  const read = (f: string) => readFileSync(new URL(f, root), 'utf8');
  const code = (f: string) => read(f).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

  test('in all of src the names are written in one file', () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.filter((f) => NAMES.test(read(f)))).toEqual(['services/forAccount.ts']);
  });

  test('every file that names a payment action is behind the pairing, which passes the plain name on', () => {
    const naming = files.filter((f) => /['"`](createAction|signAction)['"`]|\b(CREATE|SIGN)_ACTION\b/.test(code(f)));
    expect(naming.length).toBeGreaterThan(30);
    expect(naming).toContain('background.ts');
    expect(naming).toContain('mobile/siteGate.ts');
    // The pairing itself compares neither name, so it has no list to miss them in…
    expect(naming).not.toContain('mobile/pair/sessions.ts');
    const body = code('mobile/pair/sessions.ts');
    const from = body.indexOf('async function onRequest(');
    const all = body.slice(from, body.indexOf('\nfunction attach(', from));
    const turn = 'const action = plainActionOf(asked) ?? asked;';
    const at = all.indexOf(turn);
    expect(at).toBeGreaterThan(0);
    // …and reads the asked name once before turning it (an agent's calls are another list), never after.
    expect(all.slice(0, at).match(/\basked\b/g)).toHaveLength(2);
    expect(all.slice(0, at)).toContain('return onAgentRequest(l, l.stored.agent, id, asked, params);');
    expect(all.slice(at + turn.length)).not.toMatch(/\basked\b/);
    // The only caller of onRequest hands the name straight over.
    expect(body.match(/\bonRequest\(/g)).toHaveLength(3);
  });

  test.each([
    ['createActionFor', 'createAction'],
    ['signActionFor', 'signAction'],
  ])('%s goes through the real site bridge exactly as %s: same gate, limit and message', async (named, plain) => {
    const dapp = await import('../dappBrowser');
    const { gateFor, siteCallTimeoutFor } = await import('../siteGate');
    const seen: unknown[] = [];
    dapp.__setSiteGateForTests(
      {
        check: async (_origin: string, call: string) => {
          seen.push(['gate', call, gateFor(call)]);
          return null;
        },
        lastVerification: () => null,
      } as never,
      (call) => {
        seen.push(['limit', call]);
        return siteCallTimeoutFor(call);
      },
    );
    dapp.initDappBrowser(() => ({
      runtime: {
        sendMessage: async (m: Record<string, unknown>) => {
          seen.push(['message', m]);
          return { success: true, data: { txid: 'ab' } };
        },
      },
    }));
    sessions.setSiteCaller(null);
    try {
      const p = await pair();
      const params = pay();
      await p.ask({ id: 'plain', action: plain, params });
      const a = await p.answer('plain');
      const before = seen.splice(0);
      const at = soon();
      await p.askFor('named', KEY_A, { action: named, params, until: at });
      const b = await p.answer('named');
      expect(b?.result).toEqual(a?.result as never);
      const after = seen.splice(0) as [string, Record<string, unknown>][];
      const message = after.find(([k]) => k === 'message')![1];
      expect(message.accountAsk).toEqual({ forAccount: KEY_A, until: at });
      delete message.accountAsk;
      expect(after as unknown[]).toEqual(before);
      expect(before.length).toBeGreaterThan(1);
      expect(JSON.stringify(after)).not.toMatch(NAMES);
    } finally {
      sessions.setSiteCaller(background);
    }
  });

  test('everywhere but a pairing the names are unknown calls, refused before the wallet', async () => {
    const dapp = await import('../dappBrowser');
    const sent: unknown[] = [];
    dapp.initDappBrowser(() => ({ runtime: { sendMessage: async (m: unknown) => void sent.push(m) } }));
    for (const call of ['createActionFor', 'signActionFor'])
      await expect(dapp.handleSiteCall(HOST, HOST, call, pay())).rejects.toMatchObject({
        code: 'ERR_UNSUPPORTED_REQUEST',
      });
    expect(sent).toEqual([]);
  });
});

test('background.ts checks before it dispatches, and the check at signing is the first wrapper', () => {
  const bg = readFileSync(new URL('../../background.ts', import.meta.url), 'utf8');
  const check = bg.indexOf('accountAskRefusal(accountAsk, { key: unlockedIdentityKey() })');
  expect(check).toBeGreaterThan(0);
  expect(bg.indexOf('case CWIEventName.CREATE_ACTION: {', check)).toBeGreaterThan(check);
  expect(bg.indexOf('runDappRequest(processCWICreateAction(message, respond)')).toBeGreaterThan(check);
  const init = readFileSync(new URL('../../initWallet.ts', import.meta.url), 'utf8');
  const guard = init.indexOf('guardAccountAsks(baseWallet');
  expect(guard).toBeGreaterThan(0);
  for (const later of [
    'guardSpending(baseWallet)',
    'requireLocalStoreForChange(baseWallet',
    'forceLegacyActionBatch(baseWallet)',
  ])
    expect(init.indexOf(later)).toBeGreaterThan(guard);
});
