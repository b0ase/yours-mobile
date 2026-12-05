import { describe, expect, test } from 'bun:test';
import { BSV21 } from '@1sat/templates';
import { BigNumber, ECDSA, P2PKH, PrivateKey, ProtoWallet, Transaction, UnlockingScript, Utils } from '@bsv/sdk';
import {
  DEAL_PROTOCOL,
  addDealSignature,
  buildDealCoSpend,
  dealBeaconScript,
  dealLockScript,
  dealLockSuffix,
  dealSighash,
  dealSignArgs,
  finalizeDealCoSpend,
  parseDealLock,
  toChecksig,
} from './dealLock';
import { dealKeys } from '../../testing/childKeys';
import {
  BCORP_IDENTITY_KEY,
  BOASE_IDENTITY_KEY,
  GRANT_KEYS,
  ROYALTY_CAP,
  SCAMMERS_IDENTITY_KEY,
  SCAMMERS_TOKEN_ID,
  capProblem,
  companyGrantKeys,
  grantLock,
  grantOutputProblem,
  grantRef,
  grantSendParts,
  grantSignerCounterparty,
  groupTotalFor,
  normaliseRequest,
  parseGrantCard,
  registerEntry,
  returnProblem,
  royaltyReturnPlan,
  verifyGrantCard,
  type GrantCard,
  type GrantKeys,
  type GrantRequest,
} from './royaltyGrant';
import { grantDeskRole, sendRoyaltyGrant, signGrantCard, withGrantOutputGuard } from './royaltyGrantApi';
import { isReservedProtocol } from '../../services/reservedProtocols';
import { proposalTx } from '../placement/partnership/multisig';

// Throwaway roots standing in for bcorp@, $boase, scammers@ and a member. The real identities are only checked for shape.
const [bcorpRoot, boaseRoot, scammersRoot, memberRoot, stranger, feeKey] = [0, 1, 2, 3, 4, 5].map(() =>
  PrivateKey.fromRandom(),
);
const pub = (k: PrivateKey) => k.toPublicKey().toString();
const KEYS: GrantKeys = { company: pub(bcorpRoot), successor: pub(boaseRoot), sender: pub(scammersRoot) };
const DOC = '7f1c2a90-4b1e-4c55-9e0a-1d2c3b4a5e6f';

const REQ: GrantRequest = {
  docId: DOC,
  licenceHash: 'ab'.repeat(32),
  memberHandle: '$FThooligan',
  memberKey: pub(memberRoot),
  tokens: '42000000',
  seq: 1,
  groupTotal: '0',
  test: false,
  beaconKey: null,
};

const card = (over: Partial<GrantRequest> = {}, now = 1_796_400_000_000) =>
  signGrantCard(new ProtoWallet(bcorpRoot), { ...REQ, ...over }, now, KEYS);

const signDigest = (k: PrivateKey, d: number[]) =>
  Utils.toHex(toChecksig(ECDSA.sign(new BigNumber(d), k, true).toDER() as number[]));

describe('constants', () => {
  test('the real identities are compressed keys and all differ', () => {
    const ks = [BCORP_IDENTITY_KEY, BOASE_IDENTITY_KEY, SCAMMERS_IDENTITY_KEY];
    for (const k of ks) expect(k).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(new Set(ks).size).toBe(3);
    expect(GRANT_KEYS).toEqual({
      company: BCORP_IDENTITY_KEY,
      successor: BOASE_IDENTITY_KEY,
      sender: SCAMMERS_IDENTITY_KEY,
    });
    expect(SCAMMERS_TOKEN_ID).toBe('1d468d38277e6a7a80cccdd8719b230b61a1370d3b61c2b2497fa06a7af7c479_0');
  });

  test('the grant card protocol is wallet-only', () => {
    expect(isReservedProtocol([2, 'bwx grant card'])).toBe(true);
  });
});

describe('grantRef', () => {
  test('stable, opaque, fresh per seq, a valid deal ref', () => {
    const a = grantRef(DOC, 1);
    expect(a).toMatch(/^scr\.[0-9a-f]{16}\.1$/);
    expect(grantRef(DOC, 1)).toBe(a);
    expect(grantRef(DOC, 2)).not.toBe(a);
    expect(a).not.toContain(DOC.slice(0, 8));
    expect(() => grantRef('bad id!', 1)).toThrow();
    expect(() => grantRef(DOC, 0)).toThrow();
  });
});

describe('cap (Licence 2.2)', () => {
  test('refuses above 50,000,000 with connected persons, allows exactly 50,000,000', () => {
    expect(capProblem({ tokens: '50000000', groupTotal: '0', test: false })).toBeNull();
    expect(capProblem({ tokens: '42000000', groupTotal: '8000000', test: false })).toBeNull();
    expect(capProblem({ tokens: '42000000', groupTotal: '8000001', test: false })).toMatch(/50,000,000/);
    expect(() => normaliseRequest({ ...REQ, groupTotal: '8000001' }, KEYS)).toThrow(/50,000,000/);
    expect(ROYALTY_CAP).toBe(50_000_000n);
  });

  test('test cards grant at most 10 tokens', () => {
    expect(capProblem({ tokens: '1', groupTotal: '0', test: true })).toBeNull();
    expect(capProblem({ tokens: '11', groupTotal: '0', test: true })).toMatch(/test grant/);
  });

  test('group totals add royalty and qualifying rows of connected persons, skipping void outpoints', () => {
    const a = pub(memberRoot);
    const b = pub(stranger);
    const rows = [
      { identityKey: a, tokens: '10', void: false },
      { identityKey: b, tokens: 5n, void: false },
      { identityKey: a, tokens: '100', void: true },
      { identityKey: pub(feeKey), tokens: '7', void: false },
    ];
    expect(groupTotalFor(a, rows)).toBe(10n);
    expect(groupTotalFor(a, rows, { [a]: 'g1', [b]: 'g1' })).toBe(15n);
  });

  test('the member can never be bcorp@, $boase or scammers@', () => {
    for (const k of Object.values(KEYS)) expect(() => normaliseRequest({ ...REQ, memberKey: k }, KEYS)).toThrow();
  });
});

describe('grant card', () => {
  test('bcorp@ signs it; scammers@ verifies it; every party can derive its own key', async () => {
    const c = await card();
    const v = await verifyGrantCard(c, KEYS);
    expect(v.card.memberHandle).toBe('fthooligan');
    expect(v.groupAfter).toBe(42_000_000n);
    // bcorp@'s pure twin gives the same keys.
    expect(companyGrantKeys(bcorpRoot, c.ref, c.memberKey, KEYS.successor)).toEqual({
      companyLockKey: c.companyLockKey,
      holderKey: c.holderKey,
      successorKey: c.successorKey,
    });
    // The member checks from their own seed: their key, and bCorp's.
    const m = dealKeys(memberRoot, c.ref, KEYS.company);
    expect(m.ownPub).toBe(c.holderKey);
    expect(m.theirsPub).toBe(c.companyLockKey);
    // $boase derives its key with bcorp@ as counterparty (no bcorp@ needed).
    expect(dealKeys(boaseRoot, c.ref, KEYS.company).ownPub).toBe(c.successorKey);
    // The lock: member + (bcorp@ or $boase), termsHash = Licence hash.
    const lock = parseDealLock(v.lockScript)!;
    expect(lock.holderKey).toBe(c.holderKey);
    expect(lock.issuerKey).toBe(c.companyLockKey);
    expect(lock.successorKeys).toEqual([c.successorKey]);
    expect(lock.termsHash).toBe(REQ.licenceHash);
    expect(lock.tokenId).toBe(SCAMMERS_TOKEN_ID);
    expect(lock.amt).toBe(42_000_000n);
  });

  test('round-trips as pasted text', async () => {
    const c = await card();
    const back = parseGrantCard(JSON.stringify(c, null, 2));
    expect((await verifyGrantCard(back, KEYS)).card.ref).toBe(c.ref);
    expect(() => parseGrantCard('hello')).toThrow(/not a grant card/);
    expect(() => parseGrantCard(JSON.stringify({ ...c, extra: 1 }))).toThrow(/unexpected field/);
  });

  test('any change to a signed field breaks it', async () => {
    const c = await card();
    const tweak = async (o: Partial<GrantCard>) => verifyGrantCard({ ...c, ...o } as GrantCard, KEYS);
    await expect(tweak({ tokens: '42000001' })).rejects.toThrow(/signature/);
    await expect(tweak({ holderKey: pub(stranger) })).rejects.toThrow(/signature/);
    await expect(tweak({ companyLockKey: pub(stranger) })).rejects.toThrow(/signature/);
    await expect(tweak({ licenceHash: 'cd'.repeat(32) })).rejects.toThrow(/signature/);
    await expect(tweak({ groupTotal: '1' })).rejects.toThrow(/signature/);
    await expect(tweak({ test: true, tokens: '1' })).rejects.toThrow(/signature/);
    await expect(tweak({ ref: grantRef(DOC, 2) })).rejects.toThrow(/ref/);
    await expect(tweak({ successorIdentityKey: pub(stranger) })).rejects.toThrow(/successor/);
  });

  test('a card signed by anyone but bcorp@ is refused', async () => {
    const forged = await signGrantCard(new ProtoWallet(stranger), REQ, 1, { ...KEYS, company: pub(stranger) });
    await expect(verifyGrantCard(forged, KEYS)).rejects.toThrow(/signature/);
    // And against the real identities (the app's default), a throwaway bcorp@ is refused too.
    await expect(verifyGrantCard(await card(), { ...GRANT_KEYS })).rejects.toThrow();
  });

  test('only bcorp@ can sign a card', async () => {
    await expect(signGrantCard(new ProtoWallet(scammersRoot), REQ, 1, KEYS)).rejects.toThrow(/bcorp@ only/);
  });

  test('the beacon key is optional and signed', async () => {
    const beacon = pub(PrivateKey.fromRandom());
    const c = await card({ beaconKey: beacon });
    const v = await verifyGrantCard(c, KEYS);
    expect(grantSendParts(v).beaconHex).toBe(dealBeaconScript(beacon).toHex());
    expect(grantSendParts(await verifyGrantCard(await card(), KEYS)).beaconHex).toBeNull();
    await expect(verifyGrantCard({ ...c, beaconKey: null }, KEYS)).rejects.toThrow(/signature/);
  });
});

describe('grant transaction', () => {
  test('sendBsv21 wraps the bare lock into exactly the reviewed script', async () => {
    const v = await verifyGrantCard(await card(), KEYS);
    const p = grantSendParts(v);
    const wrapped = BSV21.transfer(p.tokenId, p.amount).lock(dealLockSuffix(v.lock)).toHex();
    expect(wrapped).toBe(p.expectedLockHex);
    expect(wrapped).toBe(dealLockScript(grantLock(v.card)).toHex());
    // Passing the full script instead would inscribe twice and stop parsing.
    const twice = BSV21.transfer(p.tokenId, p.amount).lock(v.lockScript);
    expect(parseDealLock(twice)).toBeNull();
  });

  test('the output guard accepts the reviewed grant and nothing else', async () => {
    const v = await verifyGrantCard(await card({ beaconKey: pub(stranger) }), KEYS);
    const { expectedLockHex: L, beaconHex: B } = grantSendParts(v);
    const change = { lockingScript: new P2PKH().lock(feeKey.toAddress()).toHex(), satoshis: 900 };
    const ok = [{ lockingScript: L, satoshis: 1 }, { lockingScript: B!, satoshis: 1 }, change];
    expect(grantOutputProblem(ok, L, B)).toBeNull();
    expect(grantOutputProblem([ok[1], change], L, B)).toMatch(/not exactly/);
    expect(grantOutputProblem([{ lockingScript: L, satoshis: 2 }, ok[1]], L, B)).toMatch(/not exactly/);
    expect(grantOutputProblem([...ok, ok[0]], L, B)).toMatch(/not exactly/);
    expect(grantOutputProblem([ok[0], change], L, B)).toMatch(/beacon/);
    const other = await verifyGrantCard(await card({ seq: 2 }), KEYS);
    expect(grantOutputProblem([...ok, { lockingScript: other.lockScript.toHex(), satoshis: 1 }], L, B)).toMatch(
      /another deal lock/,
    );
  });

  test('withGrantOutputGuard refuses before the wallet signs', async () => {
    const v = await verifyGrantCard(await card(), KEYS);
    const { expectedLockHex: L } = grantSendParts(v);
    let called = 0;
    const w = withGrantOutputGuard({ createAction: async () => (called++, { txid: 'x' }) }, L, null);
    await expect(w.createAction({ outputs: [{ lockingScript: L, satoshis: 1 }] })).resolves.toEqual({ txid: 'x' });
    expect(() => w.createAction({ outputs: [] })).toThrow(/Nothing was sent/);
    expect(called).toBe(1);
  });

  test('sendRoyaltyGrant refuses on any account but scammers@, before anything else', async () => {
    const v = await verifyGrantCard(await card(), KEYS);
    const ctx = { wallet: new ProtoWallet(bcorpRoot) } as unknown as Parameters<typeof sendRoyaltyGrant>[0];
    await expect(sendRoyaltyGrant(ctx, 'acct', v, null, KEYS)).rejects.toThrow(/scammers@ only/);
  });

  test('grantDeskRole', () => {
    expect(grantDeskRole(KEYS.company, KEYS)).toBe('bcorp');
    expect(grantDeskRole(KEYS.sender, KEYS)).toBe('scammers');
    expect(grantDeskRole(pub(memberRoot), KEYS)).toBeNull();
    expect(grantDeskRole(BCORP_IDENTITY_KEY)).toBe('bcorp');
    expect(grantDeskRole(SCAMMERS_IDENTITY_KEY.toUpperCase())).toBe('scammers');
  });

  test('register entry', async () => {
    const v = await verifyGrantCard(await card({ test: true, tokens: '1' }), KEYS);
    const e = registerEntry(v, 'ef'.repeat(32), 0);
    expect(e).toMatchObject({
      kind: 'royalty',
      outpoint: `${'ef'.repeat(32)}.0`,
      tokens: '1',
      licence_hash: REQ.licenceHash,
      member_identity_key: REQ.memberKey,
      successor_identity_keys: [KEYS.successor],
      test: true,
    });
    expect(() => registerEntry(v, 'nope', 0)).toThrow();
  });
});

describe('withdrawal return (Licence 4.2)', () => {
  const scammersAddr = scammersRoot.toAddress();
  const setup = async () => {
    const v = await verifyGrantCard(await card(), KEYS);
    // A stand-in for the grant transaction: the lock at vout 1, a fee coin for bcorp@ at vout 2.
    const src = new Transaction();
    src.addInput({
      sourceTXID: '00'.repeat(32),
      sourceOutputIndex: 0,
      unlockingScript: new UnlockingScript(),
      sequence: 0xffffffff,
    });
    src.addOutput({ lockingScript: new P2PKH().lock(stranger.toAddress()), satoshis: 5000 });
    src.addOutput({ lockingScript: v.lockScript, satoshis: 1 });
    src.addOutput({ lockingScript: new P2PKH().lock(feeKey.toAddress()), satoshis: 600 });
    const plan = royaltyReturnPlan({
      sourceTx: src,
      vout: 1,
      scammersTokenAddress: scammersAddr,
      fee: { sourceTx: src, vout: 2, pubKey: pub(feeKey) },
      change: { address: feeKey.toAddress(), sats: 500 },
    });
    const p = await buildDealCoSpend(plan, async (d) =>
      toChecksig(ECDSA.sign(new BigNumber(d), feeKey, true).toDER() as number[]),
    );
    return { v, src, p };
  };
  const member = (ref: string) => dealKeys(memberRoot, ref, grantSignerCounterparty('member', '', KEYS)).own;
  const bcorp = (ref: string, m: string) => dealKeys(bcorpRoot, ref, grantSignerCounterparty('bcorp', m, KEYS)).own;
  const boase = (ref: string) => dealKeys(boaseRoot, ref, grantSignerCounterparty('successor', '', KEYS)).own;
  const sign = (p: Awaited<ReturnType<typeof buildDealCoSpend>>, k: PrivateKey) =>
    addDealSignature(p, pub(k), signDigest(k, dealSighash(proposalTx(p), 0)));

  test('member + bcorp@ return every token to scammers@, through the interpreter', async () => {
    const { v, p } = await setup();
    expect(returnProblem(p, scammersAddr)).toBeNull();
    const done = finalizeDealCoSpend(sign(sign(p, member(v.card.ref)), bcorp(v.card.ref, v.card.memberKey)));
    const tx = Transaction.fromHex(done.rawTx);
    const t = BSV21.decode(tx.outputs[0].lockingScript)!;
    expect(t.getTokenId()).toBe(SCAMMERS_TOKEN_ID);
    expect(t.getAmount()).toBe(42_000_000n);
  });

  test('member + $boase also works (bcorp@ lost); member alone or bcorp@ alone does not', async () => {
    const { v, p } = await setup();
    expect(() => finalizeDealCoSpend(sign(sign(p, boase(v.card.ref)), member(v.card.ref)))).not.toThrow();
    expect(() => finalizeDealCoSpend(sign(p, member(v.card.ref)))).toThrow(/co-signer/);
    expect(() => finalizeDealCoSpend(sign(p, bcorp(v.card.ref, v.card.memberKey)))).toThrow(/holder/);
    // scammers@ is never a signer.
    expect(() => sign(p, scammersRoot)).toThrow(/not on this deal lock/);
  });

  test('the wallet signs grant locks through dealSignArgs with the right counterparty', async () => {
    const { v, p } = await setup();
    const digest = dealSighash(proposalTx(p), 0);
    const mw = new ProtoWallet(memberRoot);
    const bw = new ProtoWallet(bcorpRoot);
    const ms = await mw.createSignature(
      dealSignArgs(v.card.ref, grantSignerCounterparty('member', v.card.memberKey, KEYS), digest),
    );
    const bs = await bw.createSignature(
      dealSignArgs(v.card.ref, grantSignerCounterparty('bcorp', v.card.memberKey, KEYS), digest),
    );
    let q = addDealSignature(p, v.card.holderKey, Utils.toHex(toChecksig(ms.signature)));
    q = addDealSignature(q, v.card.companyLockKey, Utils.toHex(toChecksig(bs.signature)));
    expect(() => finalizeDealCoSpend(q)).not.toThrow();
    // Same protocol the lock keys use.
    expect(dealSignArgs(v.card.ref, KEYS.company, digest).protocolID).toEqual(DEAL_PROTOCOL);
  });

  test('bcorp@ refuses a return elsewhere, a split, or a void outpoint', async () => {
    const { src, p } = await setup();
    expect(returnProblem(p, stranger.toAddress())).toMatch(/every token to scammers@/);
    expect(returnProblem(p, scammersAddr, new Set([`${src.id('hex')}.1`]))).toMatch(/void/);
    const split = await buildDealCoSpend(
      {
        sourceTx: src,
        vout: 1,
        outputs: [
          { lockingScript: BSV21.transfer(SCAMMERS_TOKEN_ID, 1n).lock(new P2PKH().lock(scammersAddr)), satoshis: 1 },
          {
            lockingScript: BSV21.transfer(SCAMMERS_TOKEN_ID, 41_999_999n).lock(new P2PKH().lock(stranger.toAddress())),
            satoshis: 1,
          },
        ],
      },
      undefined,
    );
    expect(returnProblem(split, scammersAddr)).toMatch(/every token|carries tokens/);
  });

  test('refuses to plan a return of anything but a $SCAMMERS grant lock', () => {
    const other = dealLockScript({
      ...grantLock({
        tokens: '5',
        holderKey: pub(memberRoot),
        companyLockKey: pub(bcorpRoot),
        successorKey: pub(boaseRoot),
        ref: 'x',
        licenceHash: 'ab'.repeat(32),
      }),
      tokenId: 'b'.repeat(64) + '_0',
    });
    const src = new Transaction();
    src.addInput({
      sourceTXID: '00'.repeat(32),
      sourceOutputIndex: 0,
      unlockingScript: new UnlockingScript(),
      sequence: 0xffffffff,
    });
    src.addOutput({ lockingScript: other, satoshis: 1 });
    expect(() =>
      royaltyReturnPlan({
        sourceTx: src,
        vout: 0,
        scammersTokenAddress: scammersAddr,
        fee: { sourceTx: src, vout: 0, pubKey: pub(feeKey) },
      }),
    ).toThrow(/not a \$SCAMMERS grant lock/);
  });
});
