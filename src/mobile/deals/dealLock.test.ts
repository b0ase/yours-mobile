import { describe, expect, test } from 'bun:test';
import { BSV21 } from '@1sat/templates';
import {
  BigNumber,
  ECDSA,
  LockingScript,
  P2PKH,
  PrivateKey,
  ProtoWallet,
  Script,
  Transaction,
  UnlockingScript,
  Utils,
} from '@bsv/sdk';
import {
  DEAL_BEACON_PROTOCOL,
  DEAL_PROTOCOL,
  addDealSignature,
  buildDealCoSpend,
  canonicalTerms,
  dealBeaconKeyArgs,
  dealBeaconPubKey,
  dealBeaconScript,
  dealCounterpartyOf,
  dealLockScript,
  dealPubKeys,
  dealLocksInTx,
  dealSighash,
  dealUnlockingScript,
  finalizeDealCoSpend,
  inputRuns,
  parseDealLock,
  templateHash,
  termsHash,
  toChecksig,
  walletDealKeys,
  type DealLock,
  type DealTerms,
} from './dealLock';
import { dealKeys } from '../../testing/childKeys';
import { escrowScript, parseEscrow } from '../locks/tokenEscrow';
import { decodeTokenLock } from '../locks/tokenLocks';
import { proposalTx } from '../placement/partnership/multisig';

const TOKEN = 'a'.repeat(64) + '_0';
const REF = 'deal-2026-12-04.0001';
const [issuerRoot, holderRoot, succ1, succ2, stranger, feeKey] = [0, 1, 2, 3, 4, 5].map(() => PrivateKey.fromRandom());
const pub = (k: PrivateKey) => k.toPublicKey().toString();

// Lock keys as both parties derive them (issuer ↔ holder are each other's counterparty).
const issuerSide = dealKeys(issuerRoot, REF, pub(holderRoot));
const holderSide = dealKeys(holderRoot, REF, pub(issuerRoot));
const holderKey = holderSide.own;
const issuerKey = issuerSide.own;

const LOCK: DealLock = {
  tokenId: TOKEN,
  amt: 100_000_000n,
  holderKey: holderSide.ownPub,
  issuerKey: issuerSide.ownPub,
  successorKeys: [pub(succ2), pub(succ1)],
  ref: REF,
  termsHash: 'cd'.repeat(32),
};

const signDigest = (k: PrivateKey, d: number[]) =>
  Utils.toHex(toChecksig(ECDSA.sign(new BigNumber(d), k, true).toDER() as number[]));

function fundingTx(lock: DealLock = LOCK): Transaction {
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: '00'.repeat(32),
    sourceOutputIndex: 0,
    unlockingScript: new UnlockingScript(),
    sequence: 0xffffffff,
  });
  tx.addOutput({ lockingScript: new P2PKH().lock(stranger.toAddress()), satoshis: 5000 });
  tx.addOutput({ lockingScript: dealLockScript(lock), satoshis: 1 });
  tx.addOutput({ lockingScript: new P2PKH().lock(feeKey.toAddress()), satoshis: 500 });
  return tx;
}

/** A spend of the deal lock (input 0) moving the tokens to a plain address, unsigned. */
function spendTx(): Transaction {
  const src = fundingTx();
  const tx = new Transaction();
  tx.addInput({ sourceTransaction: src, sourceOutputIndex: 1, sequence: 0xffffffff });
  tx.addOutput({
    lockingScript: BSV21.transfer(TOKEN, LOCK.amt).lock(new P2PKH().lock(succ1.toAddress())),
    satoshis: 1,
  });
  return tx;
}

/** Runs input 0 with the given pushes after OP_0 (null = no OP_0 dummy). */
function runs(tx: Transaction, pushes: number[][], dummy = true): boolean {
  const s = new Script();
  if (dummy) s.writeBin([]);
  for (const p of pushes) s.writeBin(p);
  tx.inputs[0].unlockingScript = new UnlockingScript(s.chunks);
  return inputRuns(tx, 0);
}

const sigBytes = (k: PrivateKey, tx: Transaction) => Utils.toArray(signDigest(k, dealSighash(tx, 0)), 'hex');

describe('deal lock script', () => {
  test('round-trips: build → parse gives the same fields (successors sorted)', () => {
    const p = parseDealLock(dealLockScript(LOCK))!;
    expect(p).not.toBeNull();
    expect(p.tokenId).toBe(TOKEN);
    expect(p.amt).toBe(100_000_000n);
    expect(p.holderKey).toBe(LOCK.holderKey);
    expect(p.issuerKey).toBe(LOCK.issuerKey);
    expect(p.successorKeys).toEqual([pub(succ1), pub(succ2)].sort());
    expect(p.ref).toBe(REF);
    expect(p.termsHash).toBe(LOCK.termsHash);
    expect(dealLockScript(p).toHex()).toBe(dealLockScript(LOCK).toHex());
    // Through hex and back too (what the chain gives us).
    expect(parseDealLock(LockingScript.fromHex(dealLockScript(LOCK).toHex()))).toEqual(p);
  });

  test('has the exact shape: envelope, holder CHECKSIGVERIFY, 1-of-n CHECKMULTISIG, OP_RETURN data', () => {
    const script = dealLockScript({ ...LOCK, successorKeys: [pub(succ1)] });
    const asm = script.toASM();
    expect(asm.startsWith('OP_0 OP_IF 6f7264 OP_1')).toBe(true);
    const tail = asm.slice(asm.indexOf('OP_ENDIF') + 'OP_ENDIF'.length).trim();
    expect(
      tail.startsWith(`${LOCK.holderKey} OP_CHECKSIGVERIFY OP_1 ${LOCK.issuerKey} ${pub(succ1)} OP_2 OP_CHECKMULTISIG`),
    ).toBe(true);
    // OP_RETURN, then the pushes "bwx-deal" <ref> <termsHash> as its trailing data.
    const last = script.chunks[script.chunks.length - 1];
    expect(last.op).toBe(0x6a);
    const data = Script.fromBinary(last.data!).chunks.map((c) => c.data!);
    expect(data.map((d) => Utils.toHex(d))).toEqual([
      Utils.toHex(Utils.toArray('bwx-deal', 'utf8')),
      Utils.toHex(Utils.toArray(REF, 'utf8')),
      LOCK.termsHash,
    ]);
  });

  test('the token overlay still sees a plain BSV-21 transfer of the amount', () => {
    const t = BSV21.decode(dealLockScript(LOCK))!;
    expect(t.getOperation()).toBe('transfer');
    expect(t.getTokenId()).toBe(TOKEN);
    expect(t.getAmount()).toBe(100_000_000n);
  });

  test('is not mistaken for an escrow or token time lock, and they are not deal locks', () => {
    expect(parseEscrow(dealLockScript(LOCK))).toBeNull();
    expect(decodeTokenLock(dealLockScript(LOCK))).toBeNull();
    const esc = escrowScript({
      escrowId: 'x',
      tokenId: TOKEN,
      amt: 1n,
      keys: [
        { role: 'poster', pubkey: pub(succ1) },
        { role: 'arbiter', pubkey: pub(succ2) },
      ],
    });
    expect(parseDealLock(esc)).toBeNull();
    expect(parseDealLock(new P2PKH().lock(succ1.toAddress()))).toBeNull();
    expect(parseDealLock(BSV21.transfer(TOKEN, 5n).lock(new P2PKH().lock(succ1.toAddress())))).toBeNull();
  });

  test('parse is strict: any extra byte, push or envelope field is refused', () => {
    const hex = dealLockScript(LOCK).toHex();
    expect(parseDealLock(LockingScript.fromHex(hex + '00'))).toBeNull();
    expect(parseDealLock(LockingScript.fromHex('51' + hex))).toBeNull();
    const extra = new Script([...dealLockScript(LOCK).chunks]);
    const ret = extra.chunks[extra.chunks.length - 1];
    extra.chunks[extra.chunks.length - 1] = { op: ret.op, data: [...ret.data!, 1, 7] };
    expect(parseDealLock(extra)).toBeNull();
    // No inscription → not a deal lock.
    const bare = dealLockScript(LOCK);
    const end = bare.chunks.findIndex((c) => c.op === 0x68); // OP_ENDIF
    expect(parseDealLock(new Script(bare.chunks.slice(end + 1)))).toBeNull();
  });

  test('refuses bad fields', () => {
    expect(() => dealLockScript({ ...LOCK, successorKeys: [] })).toThrow(/successor/);
    expect(() => dealLockScript({ ...LOCK, successorKeys: Array(16).fill(pub(succ1)) })).toThrow();
    expect(() => dealLockScript({ ...LOCK, successorKeys: [LOCK.issuerKey] })).toThrow(/differ/);
    expect(() => dealLockScript({ ...LOCK, holderKey: LOCK.issuerKey })).toThrow(/differ/);
    expect(() => dealLockScript({ ...LOCK, holderKey: '04' + 'ab'.repeat(64) })).toThrow();
    expect(() => dealLockScript({ ...LOCK, amt: 0n })).toThrow();
    expect(() => dealLockScript({ ...LOCK, ref: 'bad ref!' })).toThrow();
    expect(() => dealLockScript({ ...LOCK, termsHash: 'ab' })).toThrow();
    expect(() => dealLockScript({ ...LOCK, tokenId: 'nope' })).toThrow();
  });

  test('15 successors (OP_16) still round-trip', () => {
    const many = Array.from({ length: 15 }, () => pub(PrivateKey.fromRandom()));
    const p = parseDealLock(dealLockScript({ ...LOCK, successorKeys: many }))!;
    expect(p.successorKeys).toEqual([...many].sort());
  });

  test('dealLocksInTx finds out1', () => {
    expect(dealLocksInTx(fundingTx()).map((x) => x.vout)).toEqual([1]);
  });
});

describe('the interpreter: who can spend a deal lock', () => {
  test('holder + issuer spends', () => {
    const tx = spendTx();
    expect(runs(tx, [sigBytes(issuerKey, tx), sigBytes(holderKey, tx)])).toBe(true);
  });
  test('holder + either successor spends', () => {
    const tx = spendTx();
    expect(runs(tx, [sigBytes(succ1, tx), sigBytes(holderKey, tx)])).toBe(true);
    expect(runs(tx, [sigBytes(succ2, tx), sigBytes(holderKey, tx)])).toBe(true);
  });
  test('holder alone FAILS', () => {
    const tx = spendTx();
    const h = sigBytes(holderKey, tx);
    expect(runs(tx, [h])).toBe(false);
    expect(runs(tx, [[], h])).toBe(false);
    expect(runs(tx, [h, h])).toBe(false);
    expect(runs(tx, [h], false)).toBe(false);
  });
  test('issuer alone FAILS', () => {
    const tx = spendTx();
    const i = sigBytes(issuerKey, tx);
    expect(runs(tx, [i])).toBe(false);
    expect(runs(tx, [i, i])).toBe(false);
    expect(runs(tx, [[], i])).toBe(false);
  });
  test('issuer + successor without the holder FAILS', () => {
    const tx = spendTx();
    const i = sigBytes(issuerKey, tx);
    const s = sigBytes(succ1, tx);
    expect(runs(tx, [i, s])).toBe(false);
    expect(runs(tx, [s, i])).toBe(false);
  });
  test('a wrong key FAILS, as co-signer or as holder', () => {
    const tx = spendTx();
    expect(runs(tx, [sigBytes(stranger, tx), sigBytes(holderKey, tx)])).toBe(false);
    expect(runs(tx, [sigBytes(issuerKey, tx), sigBytes(stranger, tx)])).toBe(false);
    // The identity keys are not the lock keys.
    expect(runs(tx, [sigBytes(issuerRoot, tx), sigBytes(holderRoot, tx)])).toBe(false);
  });
  test('signatures over a different transaction FAIL', () => {
    const a = spendTx();
    const b = spendTx();
    b.outputs[0].lockingScript = BSV21.transfer(TOKEN, LOCK.amt).lock(new P2PKH().lock(stranger.toAddress()));
    expect(runs(b, [sigBytes(issuerKey, a), sigBytes(holderKey, a)])).toBe(false);
  });
});

describe('buildDealCoSpend', () => {
  const plan = () => {
    const src = fundingTx();
    return {
      sourceTx: src,
      vout: 1,
      outputs: [
        { lockingScript: BSV21.transfer(TOKEN, LOCK.amt).lock(new P2PKH().lock(succ1.toAddress())), satoshis: 1 },
        { lockingScript: new P2PKH().lock(feeKey.toAddress()), satoshis: 400 },
      ],
      fee: { sourceTx: src, vout: 2, pubKey: pub(feeKey) },
    };
  };
  const signFee = async (d: number[]) => toChecksig(ECDSA.sign(new BigNumber(d), feeKey, true).toDER() as number[]);
  const sign = (p: Awaited<ReturnType<typeof buildDealCoSpend>>, k: PrivateKey) =>
    addDealSignature(p, k.toPublicKey().toString(), signDigest(k, dealSighash(proposalTx(p), 0)));

  test('holder + issuer finalizes into a transaction that passes the interpreter', async () => {
    let p = await buildDealCoSpend(plan(), signFee);
    p = sign(sign(p, holderKey), issuerKey);
    const { rawTx, txid } = finalizeDealCoSpend(p);
    const tx = Transaction.fromHex(rawTx);
    expect(tx.id('hex')).toBe(txid);
    expect(tx.inputs[0].unlockingScript!.chunks.length).toBe(3);
    expect(tx.inputs[0].unlockingScript!.chunks[0].op).toBe(0);
  });

  test('holder + successor finalizes', async () => {
    let p = await buildDealCoSpend(plan(), signFee);
    p = sign(sign(p, succ2), holderKey);
    expect(() => finalizeDealCoSpend(p)).not.toThrow();
  });

  test('refuses without the holder, without a co-signer, a stranger, or a second co-signer', async () => {
    const p = await buildDealCoSpend(plan(), signFee);
    expect(() => finalizeDealCoSpend(sign(p, holderKey))).toThrow(/co-signer/);
    expect(() => finalizeDealCoSpend(sign(p, issuerKey))).toThrow(/holder/);
    expect(() => sign(p, stranger)).toThrow(/not on this deal lock/);
    expect(() => sign(sign(p, issuerKey), succ1)).toThrow(/already signed/);
    expect(() => addDealSignature(p, holderSide.ownPub, '30' + '00'.repeat(70) + '41')).toThrow();
  });

  test('refuses a source that is not a deal lock, and a fee input that is not the fee key', async () => {
    await expect(buildDealCoSpend({ ...plan(), vout: 0 }, signFee)).rejects.toThrow(/not a deal lock/);
    await expect(
      buildDealCoSpend({ ...plan(), fee: { ...plan().fee, pubKey: pub(stranger) } }, signFee),
    ).rejects.toThrow(/fee key/);
  });

  test('dealUnlockingScript is OP_0 <co> <holder>', () => {
    const u = dealUnlockingScript('aa', 'bb');
    expect(u.toASM()).toBe('OP_0 aa bb');
  });
});

describe('BRC-42 deal keys', () => {
  test('each party computes the other side’s public lock key, and it matches their own derivation', () => {
    expect(issuerSide.theirsPub).toBe(holderSide.ownPub);
    expect(holderSide.theirsPub).toBe(issuerSide.ownPub);
    expect(issuerSide.ownPub).not.toBe(pub(issuerRoot));
  });

  test('the wallet path (getPublicKey) gives the same keys', async () => {
    const w = await walletDealKeys(new ProtoWallet(holderRoot), REF, pub(issuerRoot));
    expect(w).toEqual({ ownPub: holderSide.ownPub, theirsPub: holderSide.theirsPub });
    const sig = await new ProtoWallet(holderRoot).createSignature({
      protocolID: DEAL_PROTOCOL,
      keyID: REF,
      counterparty: pub(issuerRoot),
      hashToDirectlySign: Array(32).fill(7),
    });
    expect(sig.signature.length).toBeGreaterThan(0);
  });

  test('a different deal reference gives different keys', () => {
    expect(dealPubKeys(holderRoot, 'other-ref', pub(issuerRoot)).ownPub).not.toBe(holderSide.ownPub);
  });

  test('dealPubKeys gives the same public keys and no private key', () => {
    const p = dealPubKeys(holderRoot, REF, pub(issuerRoot));
    expect(p).toEqual({ ownPub: holderSide.ownPub, theirsPub: holderSide.theirsPub });
    expect(Object.values(p).every((v) => typeof v === 'string')).toBe(true);
  });

  test('the counterparty can be found again from candidates (seed-only recovery)', () => {
    expect(dealCounterpartyOf(holderRoot, REF, holderSide.ownPub, [pub(stranger), pub(issuerRoot)])).toBe(
      pub(issuerRoot),
    );
    expect(dealCounterpartyOf(holderRoot, REF, holderSide.ownPub, [pub(stranger)])).toBeNull();
  });

  test('protocol names', () => {
    expect(DEAL_PROTOCOL).toEqual([2, 'bwx deal']);
    expect(DEAL_BEACON_PROTOCOL).toEqual([2, 'bwx deal beacon']);
  });
});

describe('beacon', () => {
  test('the seed alone re-derives it; the wallet agrees; slots differ', async () => {
    const b0 = dealBeaconPubKey(holderRoot, 0);
    expect((await new ProtoWallet(holderRoot).getPublicKey(dealBeaconKeyArgs(0))).publicKey).toBe(b0);
    expect(dealBeaconPubKey(holderRoot, 1)).not.toBe(b0);
    expect(dealBeaconScript(b0).toHex()).toMatch(/^76a914[0-9a-f]{40}88ac$/);
    expect(() => dealBeaconKeyArgs(-1)).toThrow();
  });
});

describe('templateHash and termsHash', () => {
  const out0 = { satoshis: 12_345, lockingScript: new P2PKH().lock(issuerRoot.toAddress()) };
  const out1 = { satoshis: 1, lockingScript: dealLockScript(LOCK) };
  const TH = templateHash(out0, out1);
  const TERMS: DealTerms = {
    amount: '100000000',
    sats: 12_345,
    rate: 52.31,
    source: 'whatsonchain',
    rateAt: 1_796_000_000_000,
    expiry: 1_796_003_600_000,
    holderKey: LOCK.holderKey,
    issuerKey: LOCK.issuerKey,
    successorKeys: [pub(succ1), pub(succ2)],
    tokenId: TOKEN,
    ref: REF,
    templateHash: TH,
  };

  test('templateHash ignores out1’s termsHash (no cycle) but covers everything else', () => {
    const other = { satoshis: 1, lockingScript: dealLockScript({ ...LOCK, termsHash: termsHash(TERMS) }) };
    expect(templateHash(out0, other)).toBe(TH);
    expect(templateHash({ ...out0, satoshis: 12_346 }, out1)).not.toBe(TH);
    expect(templateHash(out0, { ...out1, satoshis: 2 })).not.toBe(TH);
    expect(
      templateHash(out0, { satoshis: 1, lockingScript: dealLockScript({ ...LOCK, amt: LOCK.amt + 1n }) }),
    ).not.toBe(TH);
    expect(() => templateHash(out0, out0)).toThrow(/not a deal lock/);
    expect(TH).toMatch(/^[0-9a-f]{64}$/);
  });

  test('changing any field changes termsHash', () => {
    const base = termsHash(TERMS);
    const changes: Partial<DealTerms>[] = [
      { amount: '100000001' },
      { sats: 12_346 },
      { rate: 52.32 },
      { source: 'coingecko' },
      { rateAt: TERMS.rateAt + 1 },
      { expiry: TERMS.expiry + 1 },
      { holderKey: pub(stranger) },
      { issuerKey: pub(stranger) },
      { successorKeys: [pub(succ1)] },
      { tokenId: 'b'.repeat(64) + '_0' },
      { ref: REF + 'x' },
      { templateHash: 'ef'.repeat(32) },
    ];
    expect(changes.length).toBe(12);
    const seen = new Set([base]);
    for (const c of changes) {
      const h = termsHash({ ...TERMS, ...c });
      expect(seen.has(h)).toBe(false);
      seen.add(h);
    }
  });

  test('key order in the input object and successor order do not matter', () => {
    const reversed = Object.fromEntries(Object.entries(TERMS).reverse()) as DealTerms;
    expect(termsHash(reversed)).toBe(termsHash(TERMS));
    expect(termsHash({ ...TERMS, successorKeys: [pub(succ2), pub(succ1)] })).toBe(termsHash(TERMS));
    expect(termsHash({ ...TERMS, holderKey: TERMS.holderKey.toUpperCase() })).toBe(termsHash(TERMS));
  });

  test('canonical form: sorted keys, no whitespace, exactly the 12 fields', () => {
    const s = canonicalTerms(TERMS);
    expect(Object.keys(JSON.parse(s))).toEqual(Object.keys(TERMS).sort());
    expect(s).not.toMatch(/\s/);
    expect(() => canonicalTerms({ ...TERMS, extra: 1 } as DealTerms)).toThrow(/exactly/);
    const { rate: _r, ...missing } = TERMS;
    expect(() => canonicalTerms(missing as DealTerms)).toThrow(/exactly/);
    expect(() => canonicalTerms({ ...TERMS, sats: 1.5 })).toThrow();
    expect(() => canonicalTerms({ ...TERMS, amount: '01' })).toThrow();
    expect(() => canonicalTerms({ ...TERMS, rate: NaN })).toThrow();
  });
});
