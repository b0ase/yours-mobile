import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Hash, P2PKH, PrivateKey, ProtoWallet, PublicKey, Signature, Utils, type WalletProtocol } from '@bsv/sdk';
import { ORDLOCK_V2_TAG } from '@1sat/types';
import {
  COLLECTIBLE_PROOF_BASKET,
  COLLECTIBLE_PROOF_DETAIL,
  COLLECTIBLE_PROOF_LABEL,
  COLLECTIBLE_PROOF_LINE,
  COLLECTIBLE_PROOF_PREFIX,
  CollectibleProofMemory,
  PROVE_COLLECTIBLE_ACTION,
  collectibleProofText,
  isCollectibleProofRequestId,
  isProveCollectibleAction,
  p2pkhHashes,
  readProofRequest,
  recordedKey,
  runCollectibleProof,
  signCollectibleProof,
  type CollectibleProofDeps,
  type CollectibleProofSources,
  type ProofRow,
} from './collectibleProof';
import { approvalKindForSheet } from './approvalKind';
import { buildSheetModel, sheetAnswer, sheetView, type BundleRequest } from './permissionBundle';
import { isReservedBasket } from './reservedBaskets';
import { LEGACY_ORD_PROTOCOL } from './legacyOrd';
import { COLLECTIBLE_PROOF_GRANT_KEY, mergeConnections } from '../mobile/wallet/connectionLog';
import type { NftHold } from './collectiblesSummary';
import type { SiteReadAnswer } from './siteRead';

const SITE = 'www.shop.example';
const CHALLENGE = 'c'.repeat(32);
const ONESAT: WalletProtocol = [0, 'onesat'];
const tx = (n: number) => n.toString(16).padStart(2, '0').repeat(32);

const ownerKey = PrivateKey.fromRandom();
const owner = new ProtoWallet(ownerKey);
const hash = (publicKey: string) => Utils.toHex(Hash.hash160(publicKey, 'hex'));
const push = (b: number[]) => {
  const n = b.length;
  if (n <= 75) return [n, ...b];
  return [0x4c, n, ...b];
};
/** An inscription to a key hash, as minted: envelope first, then P2PKH. */
const inscribed = (pkh: string, body = [1, 2, 3], type = 'audio/mpeg') =>
  Utils.toHex([
    0x00,
    0x63,
    ...push(Utils.toArray('ord', 'utf8')),
    0x51,
    ...push(Utils.toArray(type, 'utf8')),
    0x00,
    ...push(body),
    0x68,
  ]) + p2pkh(pkh);
const p2pkh = (pkh: string) => new P2PKH().lock(Utils.toArray(pkh, 'hex')).toHex();

const lockFor = async (protocolID: WalletProtocol, keyID: string, counterparty = 'self') =>
  hash((await owner.getPublicKey({ protocolID, keyID, counterparty, forSelf: true })).publicKey);

type Coin = ProofRow & { lockingScript: string };
const coinWith = async (n: number, over: Partial<Coin> = {}, record?: Record<string, unknown>): Promise<Coin> => {
  const rec = record ?? { protocolID: ONESAT, keyID: `ordinal-${n}`, counterparty: 'self' };
  return {
    outpoint: `${tx(n)}.0`,
    tags: ['type:audio/mpeg', `origin:${tx(n)}_0`],
    customInstructions: JSON.stringify(rec),
    lockingScript: inscribed(
      await lockFor(rec.protocolID as WalletProtocol, String(rec.keyID), (rec.counterparty as string) ?? 'self'),
    ),
    ...over,
  };
};
const emptyHold = (): NftHold => ({ quarantined: new Set(), legacy: new Set(), keptOrigins: new Set(), kept: [] });

const sourcesOf = (coins: Coin[], over: Partial<CollectibleProofSources> = {}) => {
  const signed: { keyID: string; protocolID: unknown; counterparty: string; data: number[] }[] = [];
  const src: CollectibleProofSources = {
    hold: async () => emptyHold(),
    txStates: async () => ({ offChain: new Set(), pending: new Set() }),
    rows: async () => coins.map(({ outpoint, tags, customInstructions }) => ({ outpoint, tags, customInstructions })),
    coinAt: async (i) => coins[i],
    meta: async () => undefined,
    getPublicKey: (k) => owner.getPublicKey(k as Parameters<typeof owner.getPublicKey>[0]),
    createSignature: async (k) => {
      signed.push(k);
      return owner.createSignature(k as Parameters<typeof owner.createSignature>[0]);
    },
    ...over,
  };
  return { src, signed };
};
const req = (n: number) => ({ outpoint: `${tx(n)}_0`, challenge: CHALLENGE });

/** What docs/COLLECTIBLE-PROOF.md tells a server to do. */
const serverAccepts = (
  expected: { site: string; outpoint: string; challenge: string },
  answer: { publicKey: string; signature: string },
  lockingScript: string,
) => {
  const text = `bwalletx collectible proof v1|${expected.site}|${expected.outpoint}|${expected.challenge}`;
  const good = PublicKey.fromString(answer.publicKey).verify(
    Utils.toArray(text, 'utf8'),
    Signature.fromDER(answer.signature, 'hex'),
  );
  return good && p2pkhHashes(lockingScript)[0] === hash(answer.publicKey);
};

describe('proveCollectible: the arguments and the text', () => {
  test('only a real outpoint and a plain challenge are read', () => {
    expect(readProofRequest({ outpoint: `${tx(1).toUpperCase()}.0`, challenge: CHALLENGE })).toEqual(req(1));
    for (const bad of [
      null,
      'x',
      {},
      { outpoint: `${tx(1)}_0` },
      { outpoint: `${tx(1)}_0`, challenge: 'short' },
      { outpoint: `${tx(1)}_0`, challenge: 'c'.repeat(201) },
      { outpoint: `${tx(1)}_0`, challenge: `${'c'.repeat(20)}|other.site` },
      { outpoint: `${tx(1)}_0`, challenge: `${'c'.repeat(20)}\n` },
      { outpoint: `${tx(1)}_0`, challenge: 1234567890123456 },
      { outpoint: `${tx(1)}_01`, challenge: CHALLENGE },
      { outpoint: `${tx(1)}_4294967296`, challenge: CHALLENGE },
      { outpoint: tx(1), challenge: CHALLENGE },
      { outpoint: [`${tx(1)}_0`], challenge: CHALLENGE },
    ])
      expect(readProofRequest(bad)).toBeNull();
  });
  test('the text is fixed, longer than a hash, and no part can add a "|"', () => {
    const text = collectibleProofText(SITE, req(1))!;
    expect(text).toBe(`bwalletx collectible proof v1|${SITE}|${tx(1)}_0|${CHALLENGE}`);
    expect(COLLECTIBLE_PROOF_PREFIX).toBe('bwalletx collectible proof v1');
    // A transaction signature signs sha256 of a 32-byte hash; this can never be 32 bytes long.
    expect(Utils.toArray(text, 'utf8').length).toBeGreaterThan(32 + 64);
    for (const site of ['', 'a|b', 'a b', 'a\nb', 'https://a.com/x'])
      expect(collectibleProofText(site, req(1))).toBeNull();
    expect(collectibleProofText('localhost:3000', req(1))).toContain('|localhost:3000|');
    expect(collectibleProofText(SITE, { ...req(1), challenge: 'x|y' })).toBeNull();
  });
});

describe('proveCollectible: signs with the key that holds the coin', () => {
  test('a copy the wallet holds: the server can check it, and only for this site, coin and challenge', async () => {
    const coin = await coinWith(1);
    const { src, signed } = sourcesOf([await coinWith(2), coin]);
    const r = await signCollectibleProof(SITE, req(1), src);
    if (!('proof' in r)) throw new Error('no proof');
    expect(Object.keys(r.proof).sort()).toEqual(['outpoint', 'publicKey', 'signature', 'site']);
    const want = { site: SITE, ...req(1) };
    expect(serverAccepts(want, r.proof, coin.lockingScript)).toBe(true);
    // ATTACK: replayed at another site, for another copy, with another challenge.
    expect(serverAccepts({ ...want, site: 'evil.example' }, r.proof, coin.lockingScript)).toBe(false);
    expect(serverAccepts({ ...want, outpoint: `${tx(2)}_0` }, r.proof, coin.lockingScript)).toBe(false);
    expect(serverAccepts({ ...want, challenge: 'd'.repeat(32) }, r.proof, coin.lockingScript)).toBe(false);
    expect(signed.length).toBe(1);
    expect('hashToDirectlySign' in signed[0]).toBe(false);
  });
  test('a copy sent to the wallet by someone else (their key is the counterparty) proves too', async () => {
    const sender = PrivateKey.fromRandom();
    const from = sender.toPublicKey().toString();
    const keyID = 'sent-1';
    // Locked by the SENDER to the owner's public key, as a send to a wallet does.
    const { publicKey } = await new ProtoWallet(sender).getPublicKey({
      protocolID: ONESAT,
      keyID,
      counterparty: ownerKey.toPublicKey().toString(),
    });
    const coin: Coin = {
      outpoint: `${tx(3)}_0`,
      tags: [`origin:${tx(9)}_0`],
      customInstructions: JSON.stringify({ protocolID: ONESAT, keyID, counterparty: from }),
      lockingScript: p2pkh(hash(publicKey)),
    };
    const r = await signCollectibleProof(SITE, req(3), sourcesOf([coin]).src);
    if (!('proof' in r)) throw new Error('no proof');
    expect(r.proof.publicKey).toBe(publicKey);
    expect(serverAccepts({ site: SITE, ...req(3) }, r.proof, coin.lockingScript)).toBe(true);
  });
  test('no record: the 1Sat default (keyID = the outpoint); an old ord address key works too', async () => {
    const plain = await coinWith(4, {
      customInstructions: undefined,
      lockingScript: p2pkh(await lockFor(ONESAT, `${tx(4)}.0`)),
    });
    expect('proof' in (await signCollectibleProof(SITE, req(4), sourcesOf([plain]).src))).toBe(true);
    const legacy = await coinWith(5, {}, { protocolID: LEGACY_ORD_PROTOCOL, keyID: '1', counterparty: 'self' });
    expect('proof' in (await signCollectibleProof(SITE, req(5), sourcesOf([legacy]).src))).toBe(true);
  });
  test('ATTACK: a record pointing at a key that does not lock the coin, or at another kind of key, signs nothing', async () => {
    const good = await coinWith(6);
    for (const rec of [
      { protocolID: ONESAT, keyID: 'other', counterparty: 'self' },
      { protocolID: [2, '3241645161d8'], keyID: 'ordinal-6', counterparty: 'self' },
      { protocolID: [1, 'onesat'], keyID: 'ordinal-6', counterparty: 'self' },
      { protocolID: 'onesat', keyID: 'ordinal-6' },
      { keyID: 'ordinal-6' },
      { protocolID: ONESAT, keyID: 6 },
    ]) {
      const { src, signed } = sourcesOf([{ ...good, customInstructions: JSON.stringify(rec) }]);
      expect(await signCollectibleProof(SITE, req(6), src)).toEqual({ refused: 'UNSUPPORTED' });
      expect(signed).toEqual([]);
    }
  });
  test('ATTACK: a P2PKH hidden in an inscription or after OP_RETURN is not a lock; two locks are refused', async () => {
    const mine = await lockFor(ONESAT, 'ordinal-7');
    const other = 'ab'.repeat(20);
    const inEnvelope = `0063${p2pkh(mine)}68${p2pkh(other)}`;
    expect(p2pkhHashes(inEnvelope)).toEqual([other]);
    expect(p2pkhHashes(`${p2pkh(other)}6a${p2pkh(mine)}`)).toEqual([other]);
    for (const lockingScript of [inEnvelope, `${p2pkh(other)}6a${p2pkh(mine)}`, p2pkh(mine) + p2pkh(other), '51']) {
      const { src, signed } = sourcesOf([await coinWith(7, { lockingScript })]);
      expect(await signCollectibleProof(SITE, req(7), src)).toEqual({ refused: 'UNSUPPORTED' });
      expect(signed).toEqual([]);
    }
  });
  test('recordedKey keeps the recorded counterparty', () => {
    const outpoint = `${tx(1)}_2`;
    expect(recordedKey({ outpoint })).toEqual({ protocolID: [0, 'onesat'], keyID: `${tx(1)}.2`, counterparty: 'self' });
    expect(
      recordedKey({ outpoint, customInstructions: '{"protocolID":[0,"onesat"],"keyID":"k","counterparty":"02ab"}' }),
    ).toEqual({ protocolID: [0, 'onesat'], keyID: 'k', counterparty: '02ab' });
  });
});

describe('proveCollectible: what is refused', () => {
  test('not in the wallet, in Quarantine (by coin or origin), or still in the old-address hold: the same answer', async () => {
    const coin = await coinWith(1);
    const held = (h: Partial<NftHold>) => ({ hold: async () => ({ ...emptyHold(), ...h }) });
    const cases: [Coin[], Partial<CollectibleProofSources>][] = [
      [[], {}],
      [[coin], held({ quarantined: new Set([`${tx(1)}_0`]) })],
      [[{ ...coin, tags: [`origin:${tx(8)}_0`] }], held({ quarantined: new Set([`${tx(8)}_0`]) })],
      // No origin tag: the indexer's origin counts.
      [
        [{ ...coin, tags: [] }],
        { ...held({ quarantined: new Set([`${tx(8)}_0`]) }), meta: async () => ({ origin: `${tx(8)}_0` }) },
      ],
      [[coin], held({ legacy: new Set([`${tx(1)}_0`]) })],
    ];
    for (const [coins, over] of cases) {
      const { src, signed } = sourcesOf(coins, over);
      expect(await signCollectibleProof(SITE, req(1), src)).toEqual({ refused: 'NOT_HELD' });
      expect(signed).toEqual([]);
    }
  });
  test('Quarantine unknown: refused, never signed blind', async () => {
    const { src, signed } = sourcesOf([await coinWith(1)], { hold: async () => null });
    expect(await signCollectibleProof(SITE, req(1), src)).toEqual({ refused: 'NOT_READY' });
    expect(signed).toEqual([]);
  });
  test('listed for sale, or not on chain yet', async () => {
    const coin = await coinWith(1);
    for (const tag of ['ordlock', 'ordlock:123', ORDLOCK_V2_TAG]) {
      const { src } = sourcesOf([{ ...coin, tags: [tag] }]);
      expect(await signCollectibleProof(SITE, req(1), src)).toEqual({ refused: 'LISTED' });
    }
    for (const k of ['offChain', 'pending'] as const) {
      const states = { offChain: new Set<string>(), pending: new Set<string>() };
      states[k].add(tx(1));
      const { src } = sourcesOf([coin], { txStates: async () => states });
      expect(await signCollectibleProof(SITE, req(1), src)).toEqual({ refused: 'NOT_ON_CHAIN' });
    }
  });
  test('the basket moved between the two reads: never signs for the coin that took the place', async () => {
    const coin = await coinWith(1);
    const other = await coinWith(2);
    const { src, signed } = sourcesOf([coin], { coinAt: async () => other });
    await expect(signCollectibleProof(SITE, req(1), src)).rejects.toThrow('changed just now');
    expect(signed).toEqual([]);
  });
});

describe('proveCollectible: the grant', () => {
  const depsOf = (coins: Coin[], over: Partial<CollectibleProofDeps> = {}) => {
    const log = { asks: 0, grants: [] as string[], reads: 0, denied: new Set<string>() };
    const granted = new Set<string>();
    const deps: CollectibleProofDeps = {
      locked: async () => false,
      account: () => 'A',
      blocked: async () => false,
      granted: async (o) => granted.has(o),
      grant: async (o) => {
        granted.add(o);
        log.grants.push(o);
      },
      denied: async (o) => log.denied.has(o),
      noteDenied: async (o) => void log.denied.add(o),
      ask: async (): Promise<SiteReadAnswer> => (log.asks++, {}),
      sources: async () => (log.reads++, sourcesOf(coins).src),
      ...over,
    };
    return { deps, log };
  };
  const run = (deps: CollectibleProofDeps, params: unknown = req(1), origin: string | undefined = SITE) =>
    runCollectibleProof(origin, params, deps, 'bWalletX', new CollectibleProofMemory());

  test('asks once, then every call signs its own challenge (nothing is reused)', async () => {
    const { deps, log } = depsOf([await coinWith(1)]);
    const memory = new CollectibleProofMemory();
    const one = await runCollectibleProof(SITE, req(1), deps, 'bWalletX', memory);
    const two = await runCollectibleProof(SITE, { ...req(1), challenge: 'e'.repeat(20) }, deps, 'bWalletX', memory);
    if (!one.success || !two.success) throw new Error('refused');
    expect(one.data.signature).not.toBe(two.data.signature);
    expect(log).toMatchObject({ asks: 1, grants: [SITE], reads: 2 });
  });
  test('a bad call never opens a sheet; Not now, blocked and locked say nothing about the coin', async () => {
    const { deps, log } = depsOf([]);
    expect(await run(deps, { outpoint: 'x' })).toMatchObject({ success: false, code: 'INVALID_REQUEST' });
    expect(await run(deps, req(1), '')).toMatchObject({ success: false, code: 'ORIGIN' });
    expect(log.asks).toBe(0);
    const no = depsOf([], { ask: async () => false });
    expect(await run(no.deps)).toMatchObject({ success: false, code: 'ERR_PERMISSION_DENIED' });
    expect(no.log.reads).toBe(0);
    expect(await run(depsOf([], { blocked: async () => true }).deps)).toMatchObject({ code: 'ERR_PERMISSION_DENIED' });
    expect(await run(depsOf([], { locked: async () => true }).deps)).toMatchObject({ code: 'LOCKED' });
  });
  test('allowed but not held: a plain refusal with its code', async () => {
    expect(await run(depsOf([]).deps)).toEqual({
      success: false,
      error: 'This collectible is not in the wallet',
      code: 'NOT_HELD',
    });
  });
  test('ATTACK: the account is switched while signing: the proof is dropped', async () => {
    let account = 'A';
    const { deps } = depsOf([], { account: () => account });
    const coin = await coinWith(1);
    deps.granted = async () => true;
    deps.sources = async () => ((account = 'B'), sourcesOf([coin]).src);
    expect(await run(deps)).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
  });
});

describe('proveCollectible: the sheet and the records', () => {
  test('the action and the words', () => {
    expect(PROVE_COLLECTIBLE_ACTION).toBe('bwxProveCollectible');
    expect(isProveCollectibleAction(PROVE_COLLECTIBLE_ACTION)).toBe(true);
    expect(isProveCollectibleAction('bwxCollectiblesSummary')).toBe(false);
    expect(isCollectibleProofRequestId('reconnect-collectible-proof-1')).toBe(true);
    expect(isCollectibleProofRequestId('reconnect-collectibles-1')).toBe(false);
    expect(COLLECTIBLE_PROOF_LINE).toBe('Prove a collectible is yours');
    expect(COLLECTIBLE_PROOF_DETAIL).toContain("can't move it");
    expect(COLLECTIBLE_PROOF_LABEL).toBe('collectible proofs');
  });
  const line = (): BundleRequest => ({
    requestID: 'reconnect-collectible-proof-1',
    type: 'protocol',
    originator: 'shop.example',
    protocolID: [1, 'collectible proof'],
    counterparty: 'self',
    collectibleProof: true,
  });
  test('its line is shown in those words, unticked, and Allow without the tick grants nothing', () => {
    const model = buildSheetModel({ originator: 'shop.example', items: [line()] });
    const l = model.lines.find((x) => x.requestID === 'reconnect-collectible-proof-1')!;
    expect([l.text, l.detail, l.checked, l.risky]).toEqual([
      COLLECTIBLE_PROOF_LINE,
      COLLECTIBLE_PROOF_DETAIL,
      false,
      false,
    ]);
    const view = sheetView(model, false, undefined, approvalKindForSheet(model));
    expect(sheetAnswer(model, 'allow', {}, true, view).decisions['reconnect-collectible-proof-1']).toBe(false);
  });
  test('a site naming the protocol itself gets an ordinary key line', () => {
    const model = buildSheetModel({ originator: 'shop.example', items: [{ ...line(), collectibleProof: undefined }] });
    expect(model.lines.map((l) => l.text)).not.toContain(COLLECTIBLE_PROOF_LINE);
  });
  test('the grant is a reserved record, and Connections names it', () => {
    expect(COLLECTIBLE_PROOF_BASKET).toBe('bwalletx.collectible-proof');
    expect(isReservedBasket(COLLECTIBLE_PROOF_BASKET)).toBe(true);
    const rows = mergeConnections(
      {},
      [{ originator: 'shop.example', permissions: [{ type: 'basket', basketName: COLLECTIBLE_PROOF_BASKET }] }],
      [],
    );
    expect(rows[0].grants[COLLECTIBLE_PROOF_GRANT_KEY]).toBe(1);
    expect(rows[0].grants.basket).toBeUndefined();
  });
  test('the background: a site-only path, its own grant, removed by Disconnect', () => {
    const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
    expect(bg).toContain('if (!isFromExtension && message?.action === PROVE_COLLECTIBLE_ACTION) {');
    expect(bg).toContain('siteReadGrantDeps(COLLECTIBLE_PROOF_BASKET, COLLECTIBLE_PROOF_REASON');
    expect(bg).toContain(
      'for (const basket of [BALANCE_READ_BASKET, COLLECTIBLES_READ_BASKET, COLLECTIBLE_PROOF_BASKET, MAIL_READ_BASKET, CONTACTS_READ_BASKET, CALL_SESSION_BASKET])',
    );
    const start = bg.indexOf('const processCWIProveCollectible');
    const fn = bg.slice(start, bg.indexOf('\n  };\n', start));
    expect(fn).toContain('message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined');
  });
});
