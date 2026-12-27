/**
 * b-Aware (Limenelo, 13 Nov 2026, HIGH): one tap on a pre-ticked "Prove it's you" line gave a site a standing grant,
 * and then it could mint sign-in tokens other services accept (BitPlan: [1, 'bitcoin auth'], keyID = a timestamp,
 * counterparty 'anyone') with no sheet. Now every such signature asks, and the answer covers that one signature.
 *
 * Real LocalWalletPermissionsManager over a ProtoWallet with an in-memory grant store, wrapped as initWallet.ts wraps
 * it (reserved protocols → cross-site → shared-key signing). The sheet is the callback, answering the way
 * background.ts does: a "once:" request with oneUseGrant, anything else with a standing grant (Remember on).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { oneUseGrant } from './oneShotGrant';
import { guardCrossSiteSigning } from './crossSiteSignGuard';
import { guardReservedProtocols } from './reservedProtocols';
import {
  guardSharedKeySigning,
  isBearerSignature,
  ANYONE_PUBLIC_KEY,
  isOneTapSignIn,
  isOneUseHmac,
  isSignInShapedName,
  isOneUseRequestID,
  isTimeKeyID,
} from './sharedKeySigning';

const ADMIN = 'admin.bwalletx.invalid';
const SITE = 'evil.example';
const NOW_S = '1763040000'; // a unix-seconds keyID, BitPlan's shape
const enc = (t: string) => Array.from(new TextEncoder().encode(t));

type Req = { requestID: string; protocolID: [number, string]; counterparty?: string; oneUse?: boolean };

const setup = (opts: { guard?: boolean; answer?: (r: Req, n: number) => boolean } = {}) => {
  const store = new InMemoryPermissionStore();
  const keys = new ProtoWallet(PrivateKey.fromRandom());
  const underlying = {
    createSignature: (a: never, o?: string) => keys.createSignature(a, o),
    verifySignature: (a: never, o?: string) => keys.verifySignature(a, o),
    getPublicKey: (a: never, o?: string) => keys.getPublicKey(a, o),
    listOutputs: async () => ({ outputs: [], totalOutputs: 0 }), // no on-chain permission tokens
  };
  const mgr = new LocalWalletPermissionsManager(underlying as never, ADMIN, {}, { store });
  const sheets: Req[] = [];
  const answer = opts.answer ?? (() => true);
  mgr.bindCallback('onProtocolPermissionRequested', (async (r: Req) => {
    sheets.push(r);
    if (!answer(r, sheets.length)) return void (await mgr.denyPermission(r.requestID));
    // What background.ts's bundle answer does (processBundlePermissionResponse).
    await mgr.grantPermission(
      isOneUseRequestID(r.requestID) ? oneUseGrant(r.requestID) : { requestID: r.requestID, expiry: 0 },
    );
  }) as never);
  const inner = opts.guard === false ? mgr : guardSharedKeySigning(mgr, { adminOriginator: ADMIN });
  const wallet = guardReservedProtocols(guardCrossSiteSigning(inner, ADMIN), ADMIN) as unknown as {
    createSignature: (a: unknown, o?: string) => Promise<{ signature: number[] }>;
    verifySignature: (a: unknown, o?: string) => Promise<{ valid: boolean }>;
  };
  return { mgr, store, keys, wallet, sheets };
};

const bitplan = (keyID = NOW_S, data = enc(`${keyID}`)) => ({
  protocolID: [1, 'bitcoin auth'] as [1, string],
  keyID,
  counterparty: 'anyone',
  data,
});

describe('sign-in tokens other services accept: one approval per signature', () => {
  test('control, the old wiring: one tap, then the site mints a second token with no sheet', async () => {
    const { wallet, sheets } = setup({ guard: false });
    await wallet.createSignature(bitplan(NOW_S), SITE);
    await wallet.createSignature(bitplan('1763040060'), SITE);
    expect(sheets.length).toBe(1); // the hole this fix closes
  });

  test('BitPlan shape: every token asks, and a No refuses the second one', async () => {
    const { wallet, sheets } = setup({ answer: (_r, n) => n === 1 });
    const first = await wallet.createSignature(bitplan(NOW_S), SITE);
    expect(first.signature.length).toBeGreaterThan(0);
    await expect(wallet.createSignature(bitplan('1763040060'), SITE)).rejects.toThrow('Permission denied');
    expect(sheets.length).toBe(2);
    expect(sheets.every((s) => isOneUseRequestID(s.requestID))).toBe(true);
  });

  test('the token is a real signature anyone can check with the identity key', async () => {
    const { wallet, keys } = setup();
    const { signature } = await wallet.createSignature(bitplan(NOW_S), SITE);
    const anyone = new ProtoWallet('anyone');
    const { publicKey } = await keys.getPublicKey({ identityKey: true });
    const { valid } = await anyone.verifySignature({
      protocolID: [1, 'bitcoin auth'],
      keyID: NOW_S,
      counterparty: publicKey,
      data: enc(NOW_S),
      signature,
    });
    expect(valid).toBe(true);
  });

  test('the one-use answer stores nothing at all', async () => {
    const { wallet, store } = setup();
    await wallet.createSignature(bitplan(NOW_S), SITE);
    const g = await store.findGrant({
      type: 'protocol',
      originator: SITE,
      privileged: false,
      protocolLevel: 1,
      protocolName: 'bitcoin auth',
      counterparty: '',
    } as never);
    expect(g).toBeFalsy();
  });

  test('a standing grant the site already holds (approved for a self-sign) does not cover a token', async () => {
    const { wallet, sheets } = setup();
    // Level 1 ignores the counterparty: this one approval used to cover every 'anyone' token after it.
    await wallet.createSignature({ ...bitplan('my-own-key'), counterparty: 'self' }, SITE);
    await wallet.createSignature({ ...bitplan('my-own-key-2'), counterparty: 'self' }, SITE);
    expect(sheets.length).toBe(1); // ordinary use keeps its grant
    await wallet.createSignature(bitplan(NOW_S), SITE);
    expect(sheets.length).toBe(2);
    expect(isOneUseRequestID(sheets[1].requestID)).toBe(true);
  });

  test("BRC-77 [2, 'message signing'] and a time keyID under any name ask every time", async () => {
    const { wallet, sheets } = setup();
    const msg = (keyID: string) => ({ protocolID: [2, 'message signing'], keyID, counterparty: 'anyone', data: [1] });
    await wallet.createSignature(msg('a1b2c3d4e5f6'), SITE);
    await wallet.createSignature(msg('f6e5d4c3b2a1'), SITE);
    const feed = (keyID: string) => ({ protocolID: [2, 'acme feed'], keyID, counterparty: 'anyone', data: [1] });
    await wallet.createSignature(feed('2026-11-13T10:00:00Z'), SITE);
    await wallet.createSignature(feed('2026-11-13T10:00:01Z'), SITE);
    expect(sheets.length).toBe(4);
  });

  test('two tokens at once are two requests: one answer never releases the other', async () => {
    const { wallet, sheets } = setup({ answer: (r) => r === sheets[0] });
    const both = await Promise.allSettled([
      wallet.createSignature(bitplan(NOW_S), SITE),
      wallet.createSignature(bitplan('1763040001'), SITE),
    ]);
    expect(sheets.length).toBe(2);
    expect(new Set(sheets.map((s) => s.requestID)).size).toBe(2);
    expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  test('a refused call never raises a sheet: cross-site text and reserved names are refused first', async () => {
    const { wallet, sheets } = setup();
    await expect(
      wallet.createSignature(bitplan(NOW_S, enc('Sign in to bitplan.example\nNonce: 1')), SITE),
    ).rejects.toThrow(/different site/);
    await expect(
      wallet.createSignature(
        { protocolID: [2, 'bwalletx auth'], keyID: NOW_S, counterparty: 'anyone', data: [1] },
        SITE,
      ),
    ).rejects.toThrow(/reserved/);
    expect(sheets.length).toBe(0);
  });

  test("the wallet's own calls are not touched", async () => {
    const { wallet, sheets } = setup();
    await wallet.createSignature(bitplan(NOW_S), ADMIN);
    expect(sheets.length).toBe(0);
  });
});

describe('level-0 signatures (LOW, bsvarcade.com, 30 Nov 2026): one sheet per signature, never silent', () => {
  // LOW's sign-in (its public bundle): [0, 'low signin'], a random hex nonce as keyID, counterparty 'anyone'.
  const low = (keyID = 'ab'.repeat(16), data = enc(`LOW|sign in|${keyID}|1764460800000`)) => ({
    protocolID: [0, 'low signin'] as [0, string],
    keyID,
    counterparty: 'anyone',
    data,
  });

  test('control, without the guard: the manager signs level 0 with no sheet at all', async () => {
    const { wallet, sheets } = setup({ guard: false });
    await wallet.createSignature(low(), SITE);
    expect(sheets.length).toBe(0); // why level 0 was refused outright before
  });

  test('every signature asks, names the protocol, and verifies the way LOW checks it', async () => {
    const { wallet, keys, sheets } = setup();
    const args = low();
    const { signature } = await wallet.createSignature(args, SITE);
    await wallet.createSignature(low('cd'.repeat(16)), SITE);
    expect(sheets.length).toBe(2);
    expect(sheets.every((s) => isOneUseRequestID(s.requestID))).toBe(true);
    expect(sheets[0].protocolID).toEqual([0, 'low signin']);
    expect(sheets[0].counterparty).toBe('anyone');
    const { publicKey } = await keys.getPublicKey({ identityKey: true });
    const verifier = new ProtoWallet('anyone');
    const { valid } = await verifier.verifySignature({
      data: args.data,
      signature,
      protocolID: args.protocolID,
      keyID: args.keyID,
      counterparty: publicKey,
    });
    expect(valid).toBe(true);
  });

  test('a No refuses it, and the Yes stores nothing', async () => {
    const { wallet, store } = setup({ answer: (_r, n) => n === 1 });
    await wallet.createSignature(low(), SITE);
    await expect(wallet.createSignature(low('cd'.repeat(16)), SITE)).rejects.toThrow('Permission denied');
    const grants = await store.listGrants({ type: 'protocol' } as never);
    expect(grants.length).toBe(0);
  });

  test("refused with no sheet: a raw hash, 32 bytes of data (a sighash), the wallet's own level-0 keys", async () => {
    const { wallet, sheets } = setup();
    const h = Array.from({ length: 32 }, (_, i) => i);
    await expect(
      wallet.createSignature({ protocolID: [0, 'low signin'], keyID: 'k', hashToDirectlySign: h }, SITE),
    ).rejects.toThrow(/raw hash/);
    await expect(wallet.createSignature({ ...low(), data: h }, SITE)).rejects.toThrow(/hash the wallet cannot read/);
    await expect(
      wallet.createSignature({ protocolID: [0, 'onesat'], keyID: 'k', counterparty: 'self', data: [1] }, SITE),
    ).rejects.toThrow(/reserved/);
    // Module names at level 0, any case or spacing: [0, 'p 1sat'] is the legacy 1Sat funds key (review of PR 571).
    for (const name of ['p 1sat', 'P 1sat', ' p lock', 'p bsv21', 'p opns'])
      await expect(
        wallet.createSignature({ protocolID: [0, name], keyID: 'k', counterparty: 'self', data: [1, 2, 3] }, SITE),
      ).rejects.toThrow(/Level-0 keys|asset-module keys/);
    expect(sheets.length).toBe(0);
  });

  test('verifying and the public key stay as they were (no sheet)', async () => {
    const { wallet, sheets } = setup();
    const { signature } = await wallet.createSignature(low(), ADMIN);
    const { valid } = await wallet.verifySignature({ ...low(), signature, forSelf: true }, SITE);
    expect(valid).toBe(true);
    expect(sheets.length).toBe(0);
  });
});

describe('regression: sign-ins that kept their one tap still do (one sheet, then remembered)', () => {
  const twice = async (args: (n: number) => unknown) => {
    const { wallet, sheets } = setup();
    await wallet.createSignature(args(1), SITE);
    await wallet.createSignature(args(2), SITE);
    return sheets;
  };
  test("Sign in with bWalletX [2, 'bwallet sign in'] (bChatX, bit-sign), even with a digits-only nonce", async () => {
    const sheets = await twice((n) => ({
      protocolID: [2, 'bwallet sign in'],
      keyID: `176304000${n}`,
      counterparty: 'anyone',
      data: enc(`Sign in to ${SITE} with bWallet\nNonce: ${n}`),
    }));
    expect(sheets.length).toBe(1);
    expect(isOneUseRequestID(sheets[0].requestID)).toBe(false);
  });
  test("bAds sign-in [2, 'bads session'] (badvertisingx.com)", async () => {
    const sheets = await twice((n) => ({
      protocolID: [2, 'bads session'],
      keyID: `0123456789abcdef0123456789abcde${n}`,
      counterparty: 'anyone',
      data: enc(`Sign in to bAdvertisingX (bAds)\nNonce: ${n}`),
    }));
    expect(sheets.length).toBe(1);
  });
  test("BRC-103/104 mutual auth [2, 'auth message signature'] to a server's key", async () => {
    const server = (await new ProtoWallet(PrivateKey.fromRandom()).getPublicKey({ identityKey: true })).publicKey;
    const sheets = await twice((n) => ({
      protocolID: [2, 'auth message signature'],
      keyID: `nonce-a-${n} nonce-b-${n}`,
      counterparty: server,
      data: [n],
    }));
    expect(sheets.length).toBe(1);
  });
});

describe('a login made for one named service', () => {
  const SERVICE = PrivateKey.fromRandom().toPublicKey().toString();
  const login = (over: object = {}) => ({
    protocolID: [2, 'acme login'] as [2, string],
    keyID: 'k',
    counterparty: SERVICE,
    data: enc('log me in'),
    ...over,
  });

  test('asks every time: one Allow is never a standing right to log in there', async () => {
    const { wallet, sheets } = setup({ answer: (_r, n) => n === 1 });
    await wallet.createSignature(login(), SITE);
    await expect(wallet.createSignature(login({ keyID: 'k2' }), SITE)).rejects.toThrow('Permission denied');
    expect(sheets.map((s) => [isOneUseRequestID(s.requestID), s.counterparty])).toEqual([
      [true, SERVICE],
      [true, SERVICE],
    ]);
  });

  test('BRC-103 (it signs every request) and keys shared for anything else keep their one Allow', async () => {
    for (const protocolID of [
      [2, 'auth message signature'],
      [2, 'acme deals'],
    ]) {
      const { wallet, sheets } = setup();
      await wallet.createSignature(login({ protocolID, keyID: `a ${NOW_S}` }), SITE);
      await wallet.createSignature(login({ protocolID, keyID: `b ${NOW_S}` }), SITE);
      expect(sheets).toHaveLength(1);
      expect(isOneUseRequestID(sheets[0].requestID)).toBe(false);
    }
  });

  test('however the login is named; ordinary words that only look like it keep their one Allow', () => {
    // The same names whoever the login is for: one service, anyone, or nobody named (which signs for anyone).
    const asks = (name: string) => {
      const said = [SERVICE, 'anyone', ANYONE_PUBLIC_KEY, undefined, null].map((counterparty) =>
        isBearerSignature(login({ protocolID: [2, name], counterparty })),
      );
      expect([name, new Set(said).size]).toEqual([name, 1]);
      // An HMAC counts for a named service (a missing counterparty is 'self' there).
      expect([name, isOneUseHmac(login({ protocolID: [2, name] }))]).toEqual([name, said[0]]);
      expect([name, isSignInShapedName(name)]).toEqual([name, said[0]]); // what the sheet and the upgrade go by
      return said[0];
    };
    for (const name of [
      'acme session',
      'acme sessions',
      'user session',
      'game login session',
      'acme session token',
      'acme session key',
      'acme session v2',
      'session notes',
      'chat session',
      'video session',
      'acme game session',
      'game session token',
      'game session key',
      'game session id',
      'game session cookie',
      'game session code',
      'game session v2',
      'game session 2',
      'acme logon',
      'acme log on',
      'acmelogin',
      'login2 acme',
      'loginacme',
      'Acme OAuth',
      'oauth2 acme',
      'acmeauth',
      'acme signin',
      'acmesignin',
      'acme sign on',
      'acme sso',
      'acme authenticate',
      'acme auth',
    ])
      expect([name, asks(name)]).toEqual([name, true]);
    for (const name of [
      'acme deals',
      'blog index',
      'blogindex',
      'blog in review',
      'author profile',
      'authority list',
      'authentic goods',
      'possession record',
      'obsession club',
      'design in colour',
      'dialog on screen',
      'catalog only',
      'signing records',
      'logo ink',
      'game session',
      'Game Session',
      'obsessions',
    ])
      expect([name, asks(name)]).toEqual([name, false]);
  });

  test('our own one-tap sign-ins keep their grant, whoever they are for', () => {
    for (const name of ['bwallet sign in', 'bads session', 'auth message signature'])
      for (const counterparty of [SERVICE, 'anyone', undefined]) {
        expect(isOneTapSignIn([2, name])).toBe(true);
        expect(isBearerSignature(login({ protocolID: [2, name], counterparty }))).toBe(false);
      }
  });

  test('the wallet’s own music session key (its own, for itself) asks nothing', () => {
    const own = login({ protocolID: [2, 'bmusic session'], counterparty: 'self' });
    expect([isBearerSignature(own), isOneUseHmac(own)]).toEqual([false, false]);
    expect(isOneUseHmac({ ...own, counterparty: undefined })).toBe(false);
  });

  test('one Allow for anyone is not a standing right either', async () => {
    const { wallet, sheets } = setup();
    for (const keyID of ['k', 'k2'])
      await wallet.createSignature(login({ protocolID: [2, 'acme session'], keyID, counterparty: undefined }), SITE);
    expect(sheets.map((s) => isOneUseRequestID(s.requestID))).toEqual([true, true]);
  });

  test('login codes (HMAC) the same way', () => {
    expect(isOneUseHmac(login())).toBe(true);
    expect(isOneUseHmac(login({ counterparty: 'self' }))).toBe(false);
    expect(isOneUseHmac(login({ counterparty: undefined }))).toBe(false);
    expect(isOneUseHmac(login({ protocolID: [2, 'acme deals'] }))).toBe(false);
  });
});

describe('isBearerSignature', () => {
  const sig = (protocolID: unknown, keyID = 'k1', counterparty = 'anyone') => ({ protocolID, keyID, counterparty });
  test('sign-in names, BRC-77 and time keyIDs with anyone', () => {
    expect(isBearerSignature(sig([1, 'bitcoin auth']))).toBe(true);
    expect(isBearerSignature(sig([2, 'message signing']))).toBe(true);
    expect(isBearerSignature(sig([2, 'acme login']))).toBe(true);
    expect(isBearerSignature(sig([2, 'acme feed'], '1763040000123'))).toBe(true);
  });
  test('not: other counterparties, our one-tap sign-ins, ordinary anyone signatures, module names, level 0', () => {
    expect(isBearerSignature(sig([1, 'bitcoin auth'], NOW_S, 'self'))).toBe(false);
    // Level 1 to a named counterparty: asks every time (consent polish), so a level-1 grant only signs as 'self'.
    expect(isBearerSignature(sig([1, 'bitcoin auth'], NOW_S, '02'.padEnd(66, 'a')))).toBe(true);
    expect(isBearerSignature(sig([2, 'bwallet sign in'], NOW_S))).toBe(false);
    expect(isBearerSignature(sig([2, 'Auth Message Signature'], NOW_S))).toBe(false);
    expect(isBearerSignature(sig([2, 'bads session'], 'abcdef0123456789'))).toBe(false);
    expect(isBearerSignature(sig([2, 'p auth'], NOW_S))).toBe(false);
  });
  test('level 0: every signature, whatever the name, keyID or counterparty (module names excepted)', () => {
    expect(isBearerSignature(sig([0, 'bitcoin auth'], NOW_S))).toBe(true);
    expect(isBearerSignature(sig([0, 'low signin'], 'ab'.repeat(16)))).toBe(true);
    expect(isBearerSignature(sig([0, 'some app'], 'k', 'self'))).toBe(true);
    expect(isBearerSignature(sig([0, 'p 1sat'], 'k'))).toBe(false);
  });
  test('isTimeKeyID', () => {
    for (const k of [
      '1763040000',
      '1763040000123',
      '1763040000.5',
      '2026-11-13T10:00:00Z',
      '2026-11-13 10:00',
      '20261113T100000Z',
      '176304000',
      '17630400001',
      'ts-1763040000-a1b2',
      'nonce-1763040000',
    ])
      expect(isTimeKeyID(k)).toBe(true);
    for (const k of ['123', 'a1b2c3d4e5f6', '0123456789abcdef0123456789abcdef', 'abc1763040000def', undefined])
      expect(isTimeKeyID(k)).toBe(false);
  });
});

describe('wiring', () => {
  const root = join(import.meta.dir, '..');
  const bg = readFileSync(join(root, 'background.ts'), 'utf8');
  const init = readFileSync(join(root, 'initWallet.ts'), 'utf8');
  test("the bundle answer grants a one-signature request with oneUseGrant, never the sheet's standing expiry", () => {
    const fn = bg.slice(bg.indexOf('const processBundlePermissionResponse'));
    const grant = fn.slice(fn.indexOf("if (!wallet) throw new Error('Wallet is locked');"));
    expect(grant.slice(0, grant.indexOf('pending.resolve();'))).toContain(
      'isOneUseRequestID(r.requestID) ? oneUseGrant(r.requestID) : { requestID: r.requestID, expiry }',
    );
  });
  test('initWallet installs the guard inside the reserved-protocol and cross-site refusals', () => {
    const reserved = init.indexOf('guardReservedProtocols(\n');
    const cross = init.indexOf('guardCrossSiteSigning(\n');
    const shared = init.indexOf('guardSharedKeySigning(\n');
    expect(reserved).toBeGreaterThan(0);
    expect(cross).toBeGreaterThan(reserved);
    expect(shared).toBeGreaterThan(cross);
    expect(shared).toBeLessThan(init.indexOf('preserveOriginalErrors(\n'));
  });
  test('the guard refuses to install on a manager without the members it relies on', () => {
    expect(() => guardSharedKeySigning({ createSignature: async () => ({}) }, { adminOriginator: ADMIN })).toThrow(
      /missing/,
    );
  });
});
