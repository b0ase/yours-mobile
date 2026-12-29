/**
 * A paired site says which account a payment is for (services/forAccount.ts). The real pairing code over a pretend
 * relay, and behind it the real permissions manager with the wallet's own last check on a pretend base wallet. Behind
 * the pairing, `background` below stands in for background.ts' dispatcher (its wiring is read from source at the end).
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Beef, MerklePath, P2PKH, PrivateKey, Script, Transaction } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { PAIR_VERSION, Sealer, deriveSession, pairUrl, type PairMessage } from '../../pair/protocol';
import { AccountAsks, forAccountRefusal, guardAccountAsks, isAnotherWallet } from '../../services/forAccount';
import { createActionKey } from '../../services/createActionDedupe';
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
let reached: { action: string; forAccount: unknown }[] = [];

/** background.ts: checked again once the wallet is open, noted while it runs, then the manager. */
sessions.setSiteCaller(async (origin, _url, action, params, _paired, _tap, forAccount) => {
  reached.push({ action, forAccount });
  const no = forAccountRefusal(forAccount, { key: open });
  if (no) return no as never;
  const originator = new URL(origin).host;
  const end = forAccount === undefined ? () => undefined : w.asks.begin(originator, forAccount);
  try {
    const call = action === 'signAction' ? w.manager.signAction : w.manager.createAction;
    return { success: true, data: await call.call(w.manager, params as never, originator) } as never;
  } catch (e) {
    const { message, code } = e as { message: string; code?: string };
    return { success: false, error: message, code: isAnotherWallet(e) ? 'ANOTHER_WALLET' : code } as never;
  } finally {
    end();
  }
});

const settle = () => new Promise<void>((r) => setTimeout(r, 15));
const until = async (cond: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await settle();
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
  const answer = async (id: string) => {
    let res: Extract<PairMessage, { t: 'res' }> | undefined;
    const end = Date.now() + 2_000;
    while (!res && Date.now() < end) {
      res = (await read()).find((m): m is Extract<PairMessage, { t: 'res' }> => m.t === 'res' && m.id === id);
      if (!res) await settle();
    }
    return res;
  };
  return { ws, channel, hello, read, ask, answer };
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
    await p.ask({ id: 'a', action: 'createAction', params: pay(), forAccount: KEY_A });
    await until(() => w.sheets.length > 0);
    expect(w.signed).toEqual([]);
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('a'))?.result).toHaveProperty('txid');
    expect(w.signed).toHaveLength(1);
    expect(reached).toEqual([{ action: 'createAction', forAccount: KEY_A }]);
    expect(w.asks.named(new URL('https://x').host)).toEqual([]);
  });

  test.each(['createAction', 'signAction'])(
    '%s for another account: refused before anything is asked',
    async (action) => {
      const p = await pair();
      await p.ask({ id: 'b', action, params: pay(), forAccount: KEY_B });
      const res = await p.answer('b');
      expect(res?.error).toMatchObject(ANOTHER);
      expect(res).not.toHaveProperty('result');
      expect(reached).toEqual([]);
      expect(w.sheets).toEqual([]);
    },
  );

  test('a switch while the sheet is up, then approved: not signed', async () => {
    const p = await pair();
    await p.ask({ id: 'c', action: 'createAction', params: pay(), forAccount: KEY_A });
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
    await p.ask({ id: 'd', action: 'createAction', params: pay(), forAccount: KEY_A });
    await until(() => w.sheets.length > 0);
    switchTo(B);
    switchTo(A);
    await w.manager.grantPermission({ requestID: w.sheets[0].requestID, ephemeral: true });
    expect((await p.answer('d'))?.result).toHaveProperty('txid');
    expect(p.ws.readyState).toBe(1);
  });

  test('the app reloads into the other account: the sheet is closed and the site is told', async () => {
    const p = await pair();
    await p.ask({ id: 'e', action: 'createAction', params: pay(), forAccount: KEY_A });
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
    await p.ask({ id: 'f', action: 'createAction', params: pay(), forAccount: KEY_A });
    await until(() => w.sheets.length > 0);
    const t0 = Date.now();
    await sessions.settleAccountAsks(B.toAddress(), 60);
    expect(Date.now() - t0).toBeLessThan(1_000);
    await w.manager.denyPermission(w.sheets[0].requestID);
    await p.answer('f');
  });

  test('a No on the sheet, with the same account open, is still a No', async () => {
    const p = await pair();
    await p.ask({ id: 'g', action: 'createAction', params: pay(), forAccount: KEY_A });
    await until(() => w.sheets.length > 0);
    await w.manager.denyPermission(w.sheets[0].requestID);
    expect((await p.answer('g'))?.error?.code).toBe('ERR_PERMISSION_DENIED');
  });

  test('built for one account and signed after a switch: refused', async () => {
    const p = await pair();
    const params = { ...pay(), options: { signAndProcess: false } };
    await p.ask({ id: 'h1', action: 'createAction', params, forAccount: KEY_A });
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
  ])('malformed (%s): refused before anything is asked', async (_name, forAccount) => {
    const p = await pair();
    await p.ask({ id: 'm', action: 'createAction', params: pay(), forAccount });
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
    expect(reached).toEqual([{ action: 'createAction', forAccount: undefined }]);
    switchTo(B);
    expect(p.ws.readyState).toBe(3); // another account's pairing is put aside at once, as before
  });

  test('on another call it is ignored', async () => {
    const p = await pair();
    await p.ask({ id: 'n', action: 'listOutputs', params: {}, forAccount: KEY_B });
    await p.answer('n');
    expect(reached).toEqual([{ action: 'listOutputs', forAccount: undefined }]);
  });

  test('a repeat of the same id gets the same answer and runs once', async () => {
    const p = await pair();
    await p.ask({ id: 'r', action: 'createAction', params: pay(), forAccount: KEY_B });
    await p.answer('r');
    const before = (await p.read()).length;
    await p.ask({ id: 'r', action: 'createAction', params: pay(), forAccount: KEY_B });
    await settle();
    await settle();
    expect((await p.read()).slice(before)).toEqual([(await p.answer('r'))!]);
    expect(reached).toEqual([]);
  });
});

test('a call that names an account joins only one that named the same', () => {
  const keys = [undefined, KEY_A, KEY_B].map((k) => createActionKey(HOST, pay(), k));
  expect(new Set(keys).size).toBe(3);
  expect(createActionKey(HOST, pay(), KEY_A)).toBe(keys[1]);
});

test('background.ts checks before it dispatches, and the check at signing is the first wrapper', () => {
  const bg = readFileSync(new URL('../../background.ts', import.meta.url), 'utf8');
  const check = bg.indexOf('forAccountRefusal(forAccount, { key: unlockedIdentityKey() })');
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
