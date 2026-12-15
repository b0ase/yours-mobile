/**
 * Independent review of ae664e79 (13 Nov 2026): the reviewer's proofs of concept, as repo tests. Each one minted
 * BitPlan-valid tokens (level-1 'bitcoin auth', counterparty 'anyone', keyID = a time) with no sheet on ae664e79:
 *  - a missing (or null) counterparty: the SDK signs with `counterparty ?? 'anyone'`, the manager checked 'self';
 *  - the 'anyone' public key written out (compressed, upper-case, uncompressed);
 *  - a standing level-1 grant from a manifest (grouped) sheet, or stored before the fix;
 *  - a level-1 'anyone' signature whose name has no sign-in word and whose keyID is a nonce.
 * Plus: a one-signature answer leaves a standing grant alone (review item 4), and the upgrade removes stored
 * shared-key grants once (item 1b).
 *
 * Real LocalWalletPermissionsManager over a ProtoWallet, wrapped as initWallet.ts wraps it; every token is checked
 * with ProtoWallet('anyone') against the identity key, exactly as a service such as BitPlan would.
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
  ANYONE_PUBLIC_KEY,
  canonicalCounterparty,
  guardSharedKeySigning,
  isAnyoneCounterparty,
  isLevel0KeyUse,
  isOneUseKeyUse,
  isOneUseHmac,
  isOneUseRequestID,
  isSharedKeyGrant,
  revokeSharedKeyGrants,
  revokeSharedKeyGrantsOnce,
} from './sharedKeySigning';

const ADMIN = 'admin.bwalletx.invalid';
const SITE = 'evil.example';
const enc = (t: string) => Array.from(new TextEncoder().encode(t));
const G = new PrivateKey(1).toPublicKey().toString();
const G_UNCOMPRESSED = new PrivateKey(1).toPublicKey().toDER('hex') as string;
const AUTH_KEY = {
  type: 'protocol',
  originator: SITE,
  privileged: false,
  protocolLevel: 1,
  protocolName: 'bitcoin auth',
  counterparty: '',
};

type Req = { requestID: string; protocolID: [number, string]; counterparty?: string };

const setup = (
  opts: { manifest?: boolean; answer?: (r: Req, n: number) => boolean; standingForOnce?: boolean } = {},
) => {
  const store = new InMemoryPermissionStore();
  const keys = new ProtoWallet(PrivateKey.fromRandom());
  const underlying = {
    createSignature: (a: never, o?: string) => keys.createSignature(a, o),
    verifySignature: (a: never, o?: string) => keys.verifySignature(a, o),
    getPublicKey: (a: never, o?: string) => keys.getPublicKey(a, o),
    listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
  };
  const mgr = new LocalWalletPermissionsManager(underlying as never, ADMIN, {}, { store });
  if (opts.manifest)
    // A site's manifest asking for level-1 'bitcoin auth' (a calm "wants to sign you in" Connect sheet).
    (mgr as unknown as { manifestCache: Map<string, unknown> }).manifestCache.set(SITE, {
      groupPermissions: {
        description: 'Sign in',
        protocolPermissions: [{ protocolID: [1, 'bitcoin auth'], description: 'Sign in' }],
      },
      counterpartyPermissions: null,
      fetchedAt: Date.now(),
    });
  const sheets: Req[] = [];
  const grouped: string[] = [];
  const answer = opts.answer ?? (() => true);
  mgr.bindCallback('onProtocolPermissionRequested', (async (r: Req) => {
    sheets.push(r);
    if (!answer(r, sheets.length)) return void (await mgr.denyPermission(r.requestID));
    await mgr.grantPermission(
      isOneUseRequestID(r.requestID) && !opts.standingForOnce
        ? oneUseGrant(r.requestID)
        : { requestID: r.requestID, expiry: 0 },
    );
  }) as never);
  mgr.bindCallback('onGroupedPermissionRequested', (async (r: { requestID: string; permissions: unknown }) => {
    grouped.push(r.requestID);
    await mgr.grantGroupedPermission({ requestID: r.requestID, granted: r.permissions } as never);
  }) as never);
  const wallet = guardReservedProtocols(
    guardCrossSiteSigning(guardSharedKeySigning(mgr, { adminOriginator: ADMIN }), ADMIN),
    ADMIN,
  ) as unknown as { createSignature: (a: unknown, o?: string) => Promise<{ signature: number[] }> };
  /** A valid BitPlan-style token: checks with the identity key as 'anyone'. */
  const validToken = async (keyID: string, data: number[], signature: number[]) => {
    const { publicKey } = await keys.getPublicKey({ identityKey: true });
    return (
      await new ProtoWallet('anyone').verifySignature({
        protocolID: [1, 'bitcoin auth'],
        keyID,
        counterparty: publicKey,
        data,
        signature,
      })
    ).valid;
  };
  return { mgr, store, keys, wallet, sheets, grouped, validToken };
};

const ts = (i: number) => new Date(Date.UTC(2026, 10, 13, 10, 0, i)).toISOString();
const token = (keyID: string, counterparty?: unknown) => ({
  protocolID: [1, 'bitcoin auth'],
  keyID,
  ...(counterparty === undefined ? {} : { counterparty }),
  data: enc(`https://gateway.bitplan.dev/v1${keyID}`),
});

describe("every spelling of 'anyone' asks once per signature", () => {
  const spellings: [string, unknown][] = [
    ['missing', undefined],
    ['null', null],
    ['the word', 'anyone'],
    ['the anyone key, compressed', G],
    ['the anyone key, upper case', G.toUpperCase()],
    ['the anyone key, uncompressed', G_UNCOMPRESSED],
  ];
  for (const [label, cp] of spellings)
    test(`${label}: a valid token, but each one needs its own approval`, async () => {
      const { wallet, sheets, validToken } = setup({ answer: (_r, n) => n === 1 });
      const first = await wallet.createSignature(token(ts(0), cp), SITE);
      expect(await validToken(ts(0), token(ts(0)).data, first.signature)).toBe(true);
      await expect(wallet.createSignature(token(ts(1), cp), SITE)).rejects.toThrow('Permission denied');
      expect(sheets.length).toBe(2);
      expect(sheets.every((s) => isOneUseRequestID(s.requestID))).toBe(true);
    });

  test('canonicalCounterparty / isAnyoneCounterparty', () => {
    expect(ANYONE_PUBLIC_KEY).toBe(G);
    expect(canonicalCounterparty('createSignature', undefined)).toBe('anyone');
    expect(canonicalCounterparty('createSignature', null)).toBe('anyone');
    expect(canonicalCounterparty('encrypt', undefined)).toBe(undefined); // the SDK defaults these to 'self'
    expect(canonicalCounterparty('encrypt', G_UNCOMPRESSED.toUpperCase())).toBe('anyone');
    expect(canonicalCounterparty('createSignature', 'self')).toBe('self');
    const other = new PrivateKey(2).toPublicKey().toString();
    expect(canonicalCounterparty('createSignature', other)).toBe(other);
    expect(isAnyoneCounterparty('03' + G.slice(2))).toBe(false); // the other y: a different point
    expect(isAnyoneCounterparty('zz')).toBe(false);
  });

  test("a level-2 signature with no counterparty is checked as 'anyone', not 'self'", async () => {
    const { wallet, sheets } = setup();
    await wallet.createSignature({ protocolID: [2, 'acme feed'], keyID: 'a1b2c3d4', data: [1] }, SITE);
    expect(sheets[0].counterparty).toBe('anyone');
  });
});

describe('stored grants never answer a token', () => {
  test('the manifest route: a Connect grant for level-1 bitcoin auth, then 5 tokens = 5 approvals', async () => {
    const { wallet, sheets, grouped, validToken } = setup({ manifest: true });
    for (let i = 0; i < 5; i++) {
      const t = token(ts(i));
      const { signature } = await wallet.createSignature(t, SITE);
      expect(await validToken(ts(i), t.data, signature)).toBe(true);
    }
    expect(sheets.filter((s) => isOneUseRequestID(s.requestID)).length).toBe(5);
    expect(grouped.length).toBe(0); // the one-signature request never goes through the manifest flow
  });

  test('a grant stored before the fix: tokens with or without a counterparty still ask', async () => {
    const { wallet, sheets, store } = setup();
    await store.putGrant({ key: AUTH_KEY, expiry: 0, grantedAt: Date.now() } as never);
    await wallet.createSignature(token(ts(0)), SITE);
    await wallet.createSignature(token(ts(1), 'anyone'), SITE);
    expect(sheets.length).toBe(2);
  });

  test('item 4: approving a one-signature request leaves the standing grant as it was', async () => {
    const { wallet, sheets, store } = setup();
    await store.putGrant({ key: AUTH_KEY, expiry: 0, grantedAt: 1 } as never);
    await wallet.createSignature(token(ts(0), 'anyone'), SITE);
    expect(sheets.length).toBe(1);
    const g = (await store.findGrant(AUTH_KEY as never)) as { expiry: number; grantedAt: number } | null;
    expect(g).toEqual(expect.objectContaining({ expiry: 0, grantedAt: 1 }));
    // A self-signature under it still needs no sheet.
    await wallet.createSignature({ ...token('my-key'), counterparty: 'self' }, SITE);
    expect(sheets.length).toBe(1);
  });

  test('a stray standing answer to a "once:" request (any caller, any expiry) stores nothing', async () => {
    // Answer the one-signature request with a never-expiring grant, as an old code path might.
    const { wallet, sheets, store } = setup({ standingForOnce: true });
    await wallet.createSignature(token(ts(0), 'anyone'), SITE);
    expect(await store.findGrant(AUTH_KEY as never)).toBeFalsy();
    await wallet.createSignature(token(ts(1), 'anyone'), SITE);
    expect(sheets.filter((s) => isOneUseRequestID(s.requestID)).length).toBe(2);
  });
});

describe('item 2: every level-1 anyone signature asks, whatever the name or keyID', () => {
  const keyIDs = ['a1b2c3d4e5f6', '20261113T100000Z', '176304000', '17630400001', 'ts-nonce'];
  for (const keyID of keyIDs)
    test(`level-1 'acme feed', keyID ${keyID}`, async () => {
      const { wallet, sheets } = setup();
      const sig = { protocolID: [1, 'acme feed'], keyID, counterparty: 'anyone', data: [1] };
      await wallet.createSignature(sig, SITE);
      await wallet.createSignature(sig, SITE);
      expect(sheets.length).toBe(2);
    });
  test("'bcal record' (bChatX calendar records) keeps its grant only on the hosts that publish them", async () => {
    const twice = async (host: string) => {
      const { wallet, sheets } = setup();
      for (const id of ['evt-1', 'evt-2'])
        await wallet.createSignature(
          { protocolID: [1, 'bcal record'], keyID: id, counterparty: 'anyone', data: [1] },
          host,
        );
      return sheets.length;
    };
    for (const host of ['bchatx.com', 'chat.bwalletx.com', 'bit-sign.online', 'bcalx.com', 'www.bcalx.com'])
      expect(await twice(host)).toBe(1);
    // Any other site (review of 1020b69c: fake scheduled Spaces as the user): every record asks.
    for (const host of [SITE, 'bchatx.com.evil.example', 'evilbchatx.com']) expect(await twice(host)).toBe(2);
  });

  test('level 1 to a named counterparty asks every time too; as self it keeps its grant', async () => {
    const other = new PrivateKey(7).toPublicKey().toString();
    const { wallet, sheets } = setup();
    const sig = (keyID: string, counterparty: string) => ({
      protocolID: [1, 'acme feed'],
      keyID,
      counterparty,
      data: [1],
    });
    await wallet.createSignature(sig('a', 'self'), SITE);
    await wallet.createSignature(sig('b', 'self'), SITE);
    expect(sheets.length).toBe(1);
    await wallet.createSignature(sig('c', other), SITE);
    await wallet.createSignature(sig('d', other), SITE);
    expect(sheets.filter((x) => isOneUseRequestID(x.requestID)).length).toBe(2);
  });
});

describe('review of fc614295: level-1 HMACs for a named service ask every time', () => {
  const hmacSetup = (answer: (r: Req, n: number) => boolean = () => true) => {
    const store = new InMemoryPermissionStore();
    const keys = new ProtoWallet(PrivateKey.fromRandom());
    const underlying = {
      createHmac: (a: never, o?: string) => keys.createHmac(a, o),
      createSignature: (a: never, o?: string) => keys.createSignature(a, o),
      getPublicKey: (a: never, o?: string) => keys.getPublicKey(a, o),
      listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
    };
    const mgr = new LocalWalletPermissionsManager(underlying as never, ADMIN, {}, { store });
    const sheets: Req[] = [];
    mgr.bindCallback('onProtocolPermissionRequested', (async (r: Req) => {
      sheets.push(r);
      if (!answer(r, sheets.length)) return void (await mgr.denyPermission(r.requestID));
      await mgr.grantPermission(
        isOneUseRequestID(r.requestID) ? oneUseGrant(r.requestID) : { requestID: r.requestID, expiry: 0 },
      );
    }) as never);
    const wallet = guardReservedProtocols(
      guardCrossSiteSigning(guardSharedKeySigning(mgr, { adminOriginator: ADMIN }), ADMIN),
      ADMIN,
    ) as unknown as { createHmac: (a: unknown, o?: string) => Promise<{ hmac: number[] }> };
    return { wallet, sheets, keys, store };
  };
  test('3 HMACs to a service key = 3 approvals, and the service can check each one', async () => {
    const { wallet, sheets, keys } = hmacSetup();
    const svc = PrivateKey.fromRandom();
    const C = svc.toPublicKey().toString();
    const macs: number[][] = [];
    for (let i = 0; i < 3; i++)
      macs.push(
        (await wallet.createHmac({ protocolID: [1, 'acme api'], keyID: `k${i}`, counterparty: C, data: [i] }, SITE))
          .hmac,
      );
    expect(sheets.filter((x) => isOneUseRequestID(x.requestID)).length).toBe(3); // was 1 sheet for 3 in fc614295
    const { publicKey } = await keys.getPublicKey({ identityKey: true });
    const ok = await new ProtoWallet(svc).verifyHmac({
      protocolID: [1, 'acme api'],
      keyID: 'k0',
      counterparty: publicKey,
      data: [0],
      hmac: macs[0],
    });
    expect(ok.valid).toBe(true);
  });
  test("HMACs as 'self' (or with no counterparty, the SDK's 'self') keep their standing grant", async () => {
    const { wallet, sheets } = hmacSetup();
    await wallet.createHmac({ protocolID: [1, 'acme api'], keyID: 'a', counterparty: 'self', data: [1] }, SITE);
    await wallet.createHmac({ protocolID: [1, 'acme api'], keyID: 'b', data: [1] }, SITE);
    expect(sheets.length).toBe(1);
    expect(isOneUseHmac({ protocolID: [1, 'acme api'], keyID: 'b', counterparty: 'anyone' })).toBe(true);
    expect(isOneUseHmac({ protocolID: [2, 'acme api'], keyID: 'b', counterparty: '02'.padEnd(66, 'a') })).toBe(false);
  });

  // b-Aware, 8 Dec 2026: the manager never asks for level 0, so a site's level-0 HMAC needed no sheet at all. Same
  // rule as a level-0 signature (30 Nov 2026): every one asks, whatever the counterparty, and stores nothing.
  test('level 0: every HMAC asks, whatever the counterparty, and is the HMAC the key really makes', async () => {
    const { wallet, sheets, keys } = hmacSetup();
    const svc = PrivateKey.fromRandom().toPublicKey().toString();
    const args = (keyID: string, counterparty?: string) => ({
      protocolID: [0, 'acme api'],
      keyID,
      data: [1, 2, 3],
      ...(counterparty === undefined ? {} : { counterparty }),
    });
    const calls = [args('a', 'self'), args('b'), args('c', 'anyone'), args('d', svc), args('a', 'self')];
    const macs: number[][] = [];
    for (const c of calls) macs.push((await wallet.createHmac(c, SITE)).hmac);
    expect(sheets.length).toBe(calls.length); // was 0: no sheet at level 0
    expect(sheets.every((x) => isOneUseRequestID(x.requestID))).toBe(true);
    expect(sheets.map((x) => x.protocolID)).toEqual(calls.map(() => [0, 'acme api']));
    // The sheet names the counterparty used: a missing one is the SDK's 'self'.
    expect(sheets.map((x) => x.counterparty)).toEqual(['self', 'self', 'anyone', svc, 'self']);
    const own = await keys.createHmac({ protocolID: [0, 'acme api'], keyID: 'b', data: [1, 2, 3] });
    expect(macs[1]).toEqual(own.hmac);
  });

  test('level 0: a No refuses it, and a Yes stores no grant', async () => {
    const { wallet, sheets, store } = hmacSetup((_r, n) => n === 1);
    const args = { protocolID: [0, 'acme api'], keyID: 'a', counterparty: 'self', data: [1] };
    await wallet.createHmac(args, SITE);
    await expect(wallet.createHmac(args, SITE)).rejects.toThrow('Permission denied');
    expect(sheets.length).toBe(2);
    expect((await store.listGrants({ type: 'protocol' } as never)).length).toBe(0);
  });

  test("level 0: module names stay refused with no sheet; the wallet's own HMACs are not touched", async () => {
    const { wallet, sheets } = hmacSetup();
    for (const name of ['p 1sat', 'P 1sat', ' p lock'])
      await expect(
        wallet.createHmac({ protocolID: [0, name], keyID: 'k', counterparty: 'self', data: [1] }, SITE),
      ).rejects.toThrow(/asset-module keys/);
    expect(sheets.length).toBe(0);
    await wallet.createHmac({ protocolID: [0, 'acme api'], keyID: 'k', data: [1] }, ADMIN);
    expect(sheets.length).toBe(0);
    for (const counterparty of ['self', undefined, 'anyone', G])
      expect(isOneUseHmac({ protocolID: [0, 'acme api'], keyID: 'k', counterparty })).toBe(true);
    expect(isOneUseHmac({ protocolID: [0, 'p 1sat'], keyID: 'k', counterparty: 'self' })).toBe(false);
  });
});

// b-Aware 870 (bayusetiono27, 9 Dec 2026; 879 a duplicate): the manager passes level 0 with no sheet, so any site
// decrypted what a level-0 app (BRC-100's [0, 'todo list'] example) had saved for the user, or checked codes against
// the user's key. Same rule as a level-0 signature or HMAC: every one asks, whatever the counterparty, and stores nothing.
describe('b-Aware 870: level-0 decrypts and code checks ask every time', () => {
  type Ops = {
    decrypt: (a: unknown, o?: string) => Promise<{ plaintext: number[] }>;
    verifyHmac: (a: unknown, o?: string) => Promise<{ valid: boolean }>;
    encrypt: (a: unknown, o?: string) => Promise<{ ciphertext: number[] }>;
  };
  const revealSetup = (answer: (r: Req, n: number) => boolean = () => true) => {
    const store = new InMemoryPermissionStore();
    const keys = new ProtoWallet(PrivateKey.fromRandom());
    const underlying = {
      encrypt: (a: never, o?: string) => keys.encrypt(a, o),
      decrypt: (a: never, o?: string) => keys.decrypt(a, o),
      createHmac: (a: never, o?: string) => keys.createHmac(a, o),
      verifyHmac: (a: never, o?: string) => keys.verifyHmac(a, o),
      createSignature: (a: never, o?: string) => keys.createSignature(a, o),
      getPublicKey: (a: never, o?: string) => keys.getPublicKey(a, o),
      listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
    };
    const mgr = new LocalWalletPermissionsManager(underlying as never, ADMIN, {}, { store });
    const sheets: (Req & { usageType?: string; oneUseCall?: string })[] = [];
    mgr.bindCallback('onProtocolPermissionRequested', (async (r: Req) => {
      sheets.push(r);
      if (!answer(r, sheets.length)) return void (await mgr.denyPermission(r.requestID));
      await mgr.grantPermission(
        isOneUseRequestID(r.requestID) ? oneUseGrant(r.requestID) : { requestID: r.requestID, expiry: 0 },
      );
    }) as never);
    const wallet = guardReservedProtocols(
      guardCrossSiteSigning(guardSharedKeySigning(mgr, { adminOriginator: ADMIN }), ADMIN),
      ADMIN,
    ) as unknown as Ops;
    return { wallet, sheets, keys, store };
  };
  const TODO = [0, 'todo list'];
  const secret = enc('pick up the kids at 3');

  test('control, without the guard: the manager decrypts level 0 for a site with no sheet', async () => {
    const keys = new ProtoWallet(PrivateKey.fromRandom());
    const mgr = new LocalWalletPermissionsManager(
      { decrypt: (a: never, o?: string) => keys.decrypt(a, o) } as never,
      ADMIN,
      {},
      { store: new InMemoryPermissionStore() },
    );
    let asked = 0;
    mgr.bindCallback('onProtocolPermissionRequested', (async () => void asked++) as never);
    const { ciphertext } = await keys.encrypt({ protocolID: TODO as never, keyID: '1', plaintext: secret });
    const { plaintext } = await mgr.decrypt({ protocolID: TODO as never, keyID: '1', ciphertext }, SITE);
    expect(plaintext).toEqual(secret); // the leak 870 reports
    expect(asked).toBe(0);
  });

  test("every site decrypt asks, names the call, and returns the user's plaintext only after Allow", async () => {
    const { wallet, sheets, keys } = revealSetup();
    const svc = PrivateKey.fromRandom().toPublicKey().toString();
    const items: { keyID: string; counterparty?: string }[] = [
      { keyID: '1' },
      { keyID: '2', counterparty: 'self' },
      { keyID: '3', counterparty: 'anyone' },
      { keyID: '4', counterparty: svc },
      { keyID: '1' },
    ];
    for (const it of items) {
      const { ciphertext } = await keys.encrypt({ protocolID: TODO as never, plaintext: secret, ...it });
      const { plaintext } = await wallet.decrypt({ protocolID: TODO, ciphertext, ...it }, SITE);
      expect(plaintext).toEqual(secret);
    }
    expect(sheets.length).toBe(items.length); // was 0
    expect(sheets.every((x) => isOneUseRequestID(x.requestID))).toBe(true);
    expect(sheets.every((x) => x.usageType === 'encrypting' && x.oneUseCall === 'decrypt')).toBe(true);
    expect(sheets.map((x) => x.counterparty)).toEqual(['self', 'self', 'anyone', svc, 'self']);
  });

  test('a No refuses the decrypt with ERR_PERMISSION_DENIED, and a Yes stores no grant', async () => {
    const { wallet, sheets, keys, store } = revealSetup((_r, n) => n === 1);
    const { ciphertext } = await keys.encrypt({ protocolID: TODO as never, keyID: '1', plaintext: secret });
    await wallet.decrypt({ protocolID: TODO, keyID: '1', ciphertext }, SITE);
    const refused = await wallet.decrypt({ protocolID: TODO, keyID: '1', ciphertext }, SITE).catch((e) => e);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as { code?: string }).code).toBe('ERR_PERMISSION_DENIED');
    expect(sheets.length).toBe(2);
    expect((await store.listGrants({ type: 'protocol' } as never)).length).toBe(0);
  });

  test('level-0 code checks ask every time too, and a No refuses', async () => {
    const { wallet, sheets, keys } = revealSetup((_r, n) => n !== 2);
    const { hmac } = await keys.createHmac({ protocolID: TODO as never, keyID: '1', data: secret });
    const args = { protocolID: TODO, keyID: '1', data: secret, hmac };
    expect((await wallet.verifyHmac(args, SITE)).valid).toBe(true);
    await expect(wallet.verifyHmac(args, SITE)).rejects.toThrow('Permission denied');
    expect((await wallet.verifyHmac(args, SITE)).valid).toBe(true);
    expect(sheets.length).toBe(3);
    expect(sheets.every((x) => isOneUseRequestID(x.requestID) && x.oneUseCall === 'verifyHmac')).toBe(true);
  });

  test("the wallet's own calls, module names, levels 1-2 and level-0 encrypt keep their old path", async () => {
    const { wallet, sheets, keys } = revealSetup();
    const { ciphertext } = await keys.encrypt({ protocolID: TODO as never, keyID: '1', plaintext: secret });
    // The wallet itself (admin originator): no sheet.
    expect((await wallet.decrypt({ protocolID: TODO, keyID: '1', ciphertext }, ADMIN)).plaintext).toEqual(secret);
    const { hmac } = await keys.createHmac({ protocolID: TODO as never, keyID: '1', data: secret });
    expect((await wallet.verifyHmac({ protocolID: TODO, keyID: '1', data: secret, hmac }, ADMIN)).valid).toBe(true);
    // Encrypting reveals nothing: still no sheet at level 0.
    await wallet.encrypt({ protocolID: TODO, keyID: '1', plaintext: secret }, SITE);
    expect(sheets.length).toBe(0);
    // Module names stay refused with no sheet.
    for (const name of ['p 1sat', ' P lock'])
      await expect(
        wallet.decrypt({ protocolID: [0, name], keyID: 'k', counterparty: 'self', ciphertext }, SITE),
      ).rejects.toThrow(/asset-module keys/);
    expect(sheets.length).toBe(0);
    // Level 2: the manager's standing grant, one sheet then remembered.
    const L2 = [2, 'acme notes'];
    const { ciphertext: c2 } = await keys.encrypt({ protocolID: L2 as never, keyID: '1', plaintext: secret });
    await wallet.decrypt({ protocolID: L2, keyID: '1', ciphertext: c2 }, SITE);
    await wallet.decrypt({ protocolID: L2, keyID: '1', ciphertext: c2 }, SITE);
    expect(sheets.length).toBe(1);
    expect(isOneUseRequestID(sheets[0].requestID)).toBe(false);
    for (const counterparty of ['self', undefined, 'anyone', G])
      expect(isLevel0KeyUse({ protocolID: [0, 'todo list'], keyID: 'k', counterparty })).toBe(true);
    expect(isLevel0KeyUse({ protocolID: [0, 'p 1sat'], keyID: 'k' })).toBe(false);
    expect(isLevel0KeyUse({ protocolID: [1, 'todo list'], keyID: 'k' })).toBe(false);
    expect(isLevel0KeyUse({ protocolID: [2, 'todo list'], keyID: 'k' })).toBe(false);
  });
});

describe('b-Aware 967: level-1 decrypts and code checks for a counterparty ask every time', () => {
  const setup = (answer: (n: number) => boolean = () => true) => {
    const store = new InMemoryPermissionStore();
    const keys = new ProtoWallet(PrivateKey.fromRandom());
    const underlying = {
      decrypt: (a: never, o?: string) => keys.decrypt(a, o),
      verifyHmac: (a: never, o?: string) => keys.verifyHmac(a, o),
      createHmac: (a: never, o?: string) => keys.createHmac(a, o),
      listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
    };
    const mgr = new LocalWalletPermissionsManager(underlying as never, ADMIN, {}, { store });
    const sheets: (Req & { oneUseCall?: string })[] = [];
    mgr.bindCallback('onProtocolPermissionRequested', (async (r: Req) => {
      sheets.push(r);
      if (!answer(sheets.length)) return void (await mgr.denyPermission(r.requestID));
      await mgr.grantPermission(
        isOneUseRequestID(r.requestID) ? oneUseGrant(r.requestID) : { requestID: r.requestID, expiry: 0 },
      );
    }) as never);
    const wallet = guardReservedProtocols(
      guardCrossSiteSigning(guardSharedKeySigning(mgr, { adminOriginator: ADMIN }), ADMIN),
      ADMIN,
    ) as unknown as {
      decrypt: (a: unknown, o?: string) => Promise<{ plaintext: number[] }>;
      verifyHmac: (a: unknown, o?: string) => Promise<{ valid: boolean }>;
    };
    return { wallet, sheets, keys };
  };
  const MAIL = [1, 'acme mail'];
  const secret = enc('meet at the station');
  const bob = PrivateKey.fromRandom().toPublicKey().toString();
  const carol = PrivateKey.fromRandom().toPublicKey().toString();

  test("one Allow for 'self' no longer opens Bob's and Carol's messages", async () => {
    const { wallet, sheets, keys } = setup();
    const own = await keys.encrypt({ protocolID: MAIL as never, keyID: '1', plaintext: secret });
    // 'self' (missing or named): the standing level-1 grant, one sheet then remembered.
    await wallet.decrypt({ protocolID: MAIL, keyID: '1', ciphertext: own.ciphertext }, SITE);
    await wallet.decrypt({ protocolID: MAIL, keyID: '1', counterparty: 'self', ciphertext: own.ciphertext }, SITE);
    expect(sheets.length).toBe(1);
    expect(isOneUseRequestID(sheets[0].requestID)).toBe(false);
    // Any other counterparty: a sheet of its own every time, naming the call, nothing stored.
    for (const counterparty of [bob, carol, bob]) {
      const { ciphertext } = await keys.encrypt({
        protocolID: MAIL as never,
        keyID: '1',
        counterparty,
        plaintext: secret,
      });
      const { plaintext } = await wallet.decrypt({ protocolID: MAIL, keyID: '1', counterparty, ciphertext }, SITE);
      expect(plaintext).toEqual(secret);
    }
    expect(sheets.length).toBe(4);
    for (const r of sheets.slice(1)) {
      expect(isOneUseRequestID(r.requestID)).toBe(true);
      expect(r.oneUseCall).toBe('decrypt');
    }
  });

  test('Not now refuses the decrypt and the code check', async () => {
    const { wallet, sheets, keys } = setup(() => false);
    const { ciphertext } = await keys.encrypt({
      protocolID: MAIL as never,
      keyID: '1',
      counterparty: bob,
      plaintext: secret,
    });
    await expect(
      wallet.decrypt({ protocolID: MAIL, keyID: '1', counterparty: bob, ciphertext }, SITE),
    ).rejects.toThrow();
    const { hmac } = await keys.createHmac({ protocolID: MAIL as never, keyID: '1', counterparty: bob, data: secret });
    await expect(
      wallet.verifyHmac({ protocolID: MAIL, keyID: '1', counterparty: bob, data: secret, hmac }, SITE),
    ).rejects.toThrow();
    expect(sheets.map((r) => r.oneUseCall)).toEqual(['decrypt', 'verifyHmac']);
  });

  test('which calls ask', () => {
    for (const m of ['decrypt', 'verifyHmac'] as const) {
      for (const counterparty of [bob, 'anyone', G, G.toUpperCase()])
        expect(isOneUseKeyUse(m, { protocolID: [1, 'acme mail'], keyID: 'k', counterparty })).toBe(true);
      for (const counterparty of [undefined, null, 'self'])
        expect(isOneUseKeyUse(m, { protocolID: [1, 'acme mail'], keyID: 'k', counterparty })).toBe(false);
      expect(isOneUseKeyUse(m, { protocolID: [0, 'acme mail'], keyID: 'k' })).toBe(true);
      expect(isOneUseKeyUse(m, { protocolID: [2, 'acme mail'], keyID: 'k', counterparty: bob })).toBe(false);
      expect(isOneUseKeyUse(m, { protocolID: [1, 'p 1sat'], keyID: 'k', counterparty: bob })).toBe(false);
    }
  });
});

describe('item 1b: stored shared-key grants are removed once on upgrade', () => {
  const grant = (key: Record<string, unknown>) => ({
    key: { type: 'protocol', originator: SITE, privileged: false, ...key },
  });
  const rows = [
    grant({ protocolLevel: 1, protocolName: 'bitcoin auth', counterparty: '' }), // removed
    grant({ protocolLevel: 1, protocolName: 'acme login', counterparty: '' }), // removed: a level-1 sign-in name
    grant({ protocolLevel: 2, protocolName: 'message signing', counterparty: 'anyone' }), // removed
    grant({ protocolLevel: 2, protocolName: 'acme feed', counterparty: G.toUpperCase() }), // removed: anyone key
    grant({ protocolLevel: 2, protocolName: 'bwallet sign in', counterparty: 'anyone' }), // kept: our sign-in
    grant({ protocolLevel: 2, protocolName: 'bads session', counterparty: 'anyone' }), // kept
    grant({ protocolLevel: 2, protocolName: 'acme docs', counterparty: 'self' }), // kept
    grant({ protocolLevel: 1, protocolName: 'action label shop', counterparty: '' }), // kept: not a key
    grant({ protocolLevel: 1, protocolName: 'identity key retrieval', counterparty: '' }), // kept
    grant({ protocolLevel: 1, protocolName: 'sigma', counterparty: '' }), // kept: first-post signature
    grant({ protocolLevel: 1, protocolName: 'bcal record', counterparty: '' }), // kept: known safe
    { key: { type: 'protocol', originator: ADMIN, protocolLevel: 1, protocolName: 'bitcoin auth', counterparty: '' } },
    grant({ protocolLevel: undefined, protocolName: undefined }), // removed: when unsure, revoke
    // Kept (consent polish): its signatures to anyone but 'self' ask one at a time whatever is stored.
    grant({ protocolLevel: 1, protocolName: 'acme feed', counterparty: '' }),
  ];
  const fakeStore = () => {
    const deleted: unknown[] = [];
    return {
      deleted,
      store: { listGrants: async () => rows, deleteGrant: async (k: never) => void deleted.push(k) },
    };
  };

  test('removes level-1 sign-in names, level-2 anyone (any spelling) and unreadable rows; keeps the rest', async () => {
    const { store, deleted } = fakeStore();
    expect(await revokeSharedKeyGrants(store as never, ADMIN)).toBe(5);
    expect(deleted).toEqual([rows[0].key, rows[1].key, rows[2].key, rows[3].key, rows[12].key]);
  });

  test('once per account: the flag is written after it worked, and an unreadable flag means run it', async () => {
    const { store, deleted } = fakeStore();
    const kv = new Map<string, unknown>();
    const store1 = {
      get: async (k: string) => ({ [k]: kv.get(k) }),
      set: async (items: Record<string, unknown>) => void Object.entries(items).forEach(([k, v]) => kv.set(k, v)),
    };
    expect(await revokeSharedKeyGrantsOnce(store as never, ADMIN, store1, 'acct')).toBe(5);
    expect(await revokeSharedKeyGrantsOnce(store as never, ADMIN, store1, 'acct')).toBe(0);
    expect(await revokeSharedKeyGrantsOnce(store as never, ADMIN, store1, 'other')).toBe(5);
    const broken = { get: async () => Promise.reject(new Error('no storage')), set: async () => undefined };
    expect(await revokeSharedKeyGrantsOnce(store as never, ADMIN, broken, 'acct')).toBe(5);
    expect(deleted.length).toBe(15);
  });

  test('a failed revocation leaves the flag unset, so it runs again next unlock', async () => {
    const kv = new Map<string, unknown>();
    const flagStore = {
      get: async (k: string) => ({ [k]: kv.get(k) }),
      set: async (items: Record<string, unknown>) => void Object.entries(items).forEach(([k, v]) => kv.set(k, v)),
    };
    const failing = { listGrants: async () => Promise.reject(new Error('idb')), deleteGrant: async () => undefined };
    await expect(revokeSharedKeyGrantsOnce(failing as never, ADMIN, flagStore, 'acct')).rejects.toThrow('idb');
    expect(kv.size).toBe(0);
  });

  test('a real store: the old bitcoin auth grant is gone, and the next token asks', async () => {
    const { wallet, sheets, store } = setup();
    await store.putGrant({ key: AUTH_KEY, expiry: 0, grantedAt: Date.now() } as never);
    expect(await revokeSharedKeyGrants(store as never, ADMIN)).toBe(1);
    expect(await store.findGrant(AUTH_KEY as never)).toBeFalsy();
    await wallet.createSignature(token(ts(0)), SITE);
    expect(sheets.length).toBe(1);
  });

  test('isSharedKeyGrant', () => {
    expect(isSharedKeyGrant({ protocolLevel: 1, protocolName: 'Bitcoin Auth ' })).toBe(true);
    expect(isSharedKeyGrant({ protocolLevel: 2, protocolName: 'acme', counterparty: '02'.padEnd(66, 'a') })).toBe(
      false,
    );
  });
});

describe('wiring', () => {
  const root = join(import.meta.dir, '..');
  const bg = readFileSync(join(root, 'background.ts'), 'utf8');
  const init = readFileSync(join(root, 'initWallet.ts'), 'utf8');
  test('item 5: the single-request answer honours "once:" too', () => {
    const fn = bg.slice(bg.indexOf('const processPermissionResponse'));
    const branch = fn.slice(
      fn.indexOf('if (response.granted) {'),
      fn.indexOf('} else {', fn.indexOf('if (response.granted) {')),
    );
    expect(branch).toContain('isOneUseRequestID(response.requestID)');
    expect(branch).toContain('oneUseGrant(response.requestID)');
  });
  test('initWallet runs the one-time shared-key grant cleanup on unlock', () => {
    expect(init).toContain('await revokeSharedKeyGrantsOnce(');
  });
});
