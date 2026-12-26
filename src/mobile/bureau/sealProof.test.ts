import { describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet, Script, Transaction } from '@bsv/sdk';
import { signatureSha256 } from '../signature/signature';
import { makeDoc, mergeParts, sealOnChain, sealScriptHex, signAgreement, type AgreementPart } from './agreement';
import { checkVaultSeal, vaultSealLine } from './legacy';
import { sealLookup, settleAgreement, type SealLookup } from './sealProof';

const SVG = 'M0 0L10 10';
const SHA = signatureSha256(SVG);
const alice = new ProtoWallet(new PrivateKey(11));
const bob = new ProtoWallet(new PrivateKey(12));
const ALICE = new PrivateKey(11).toPublicKey().toString();
const BOB = new PrivateKey(12).toPublicKey().toString();
const doc = makeDoc({
  id: 'ab'.repeat(16),
  title: 'NDA',
  mime: 'text/plain',
  content: 'Keep it secret.',
  author: ALICE,
  parties: [ALICE, BOB],
  createdAt: 1,
});
const a = await signAgreement(alice, ALICE, doc, SVG, SHA, 2);
const b = await signAgreement(bob, BOB, doc, SVG, SHA, 3);
const whole: AgreementPart = { doc, sigs: [a, b] };

/** A transaction carrying this script, after a coin of its own (as a wallet would send it). */
const txWith = (hex: string) => {
  const tx = new Transaction();
  tx.addOutput({ satoshis: 5, lockingScript: Script.fromHex('51') as never });
  tx.addOutput({ satoshis: 0, lockingScript: Script.fromHex(hex) as never });
  return tx;
};
const chainOf =
  (...txs: Transaction[]): SealLookup =>
  async (txid) => {
    const tx = txs.find((t) => t.id('hex') === txid);
    return tx ? { state: 'found', rawTx: tx.toBinary() } : { state: 'unknown' };
  };
const down: SealLookup = async () => ({ state: 'unclear' });
const claim = (p: AgreementPart, txid: string, at = 9): AgreementPart => ({ ...p, seal: { txid, at, by: ALICE } });
const settle = (parts: AgreementPart[], look: SealLookup) => settleAgreement(mergeParts(parts)[0], look);

const real = txWith(sealScriptHex(whole));
const REAL = real.id('hex');

describe('a seal is checked on chain', () => {
  test('sealed only when the transaction is there and seals this document and these signatures', async () => {
    const r = await settle([claim(whole, REAL)], chainOf(real));
    expect(r.sealState).toBe('sealed');
    expect(r.part.seal!.txid).toBe(REAL);
    expect(r.signed.sort()).toEqual([ALICE, BOB].sort());
  });

  test('a made-up transaction, or a real one about something else, is not a seal', async () => {
    const other = txWith(sealScriptHex({ doc: makeDoc({ ...doc, content: 'Other' }), sigs: [a, b] }));
    for (const txid of ['c'.repeat(64), other.id('hex')]) {
      const r = await settle([claim(whole, txid)], chainOf(real, other));
      expect(r.sealState).toBe('notFound');
      expect(r.part.seal).toBeUndefined();
      expect(r.signed).toHaveLength(2);
    }
  });

  test('no answer from the chain: not checked yet, never sealed', async () => {
    for (const look of [down, async () => Promise.reject(new Error('offline'))] as SealLookup[]) {
      const r = await settle([claim(whole, REAL)], look);
      expect(r.sealState).toBe('unchecked');
      expect(r.part.seal).toBeUndefined();
    }
  });

  test('a made-up seal with an earlier date never hides the real one', async () => {
    const r = await settle([claim(whole, 'c'.repeat(64), 1), claim(whole, REAL, 9)], chainOf(real));
    expect(r.sealState).toBe('sealed');
    expect(r.part.seal!.txid).toBe(REAL);
  });

  test('a real transaction sealing fewer signatures, or one that does not check out, is not a seal', async () => {
    const bad = { ...b, sig: a.sig };
    for (const sigs of [[a], [a, bad], []]) {
      const tx = txWith(sealScriptHex({ doc, sigs }));
      const r = await settle([{ doc, sigs: [b] }, claim({ doc, sigs }, tx.id('hex'))], chainOf(tx));
      expect(r.sealState).toBe('notFound');
    }
  });

  test('the signatures shown are the ones the seal covers', async () => {
    const earlier = await signAgreement(bob, BOB, doc, SVG, SHA, 1);
    const r = await settle([{ doc, sigs: [earlier] }, claim(whole, REAL)], chainOf(real));
    expect(r.part.sigs.find((s) => s.key === BOB)!.at).toBe(3);
  });

  test('no copy says it is sealed: nothing is looked up', async () => {
    const r = await settle([whole], () => {
      throw new Error('asked');
    });
    expect(r.sealState).toBe('none');
  });
});

describe('seal lookup', () => {
  test('a found seal is asked about once; no answer and not there are asked again later', async () => {
    let t = 0;
    let n = 0;
    let look: SealLookup = down;
    const s = sealLookup(
      (x) => (n++, look(x)),
      100,
      () => t,
    );
    expect((await s.lookup(REAL)).state).toBe('unclear');
    await s.lookup(REAL);
    expect(n).toBe(1);
    t = 200;
    look = chainOf(real);
    expect((await s.lookup(REAL.toUpperCase())).state).toBe('found');
    t = 900;
    await s.lookup(REAL);
    expect(n).toBe(2);
  });

  test('a seal this wallet just sent counts at once, from the transaction it sent', async () => {
    const s = sealLookup(async () => ({ state: 'unknown' }));
    const beef = (() => {
      const src = new Transaction();
      src.addOutput({ satoshis: 9, lockingScript: Script.fromHex('51') as never });
      const tx = txWith(sealScriptHex(whole));
      tx.addInput({ sourceTransaction: src, sourceOutputIndex: 0, unlockingScript: Script.fromHex('') as never });
      return { txid: tx.id('hex'), tx: tx.toAtomicBEEF(true) };
    })();
    const seal = await sealOnChain({ createAction: async () => beef }, ALICE, whole, 7, s.made);
    expect((await settle([{ ...whole, seal }], s.lookup)).sealState).toBe('sealed');
  });
});

describe('a bit-sign document’s seal', () => {
  const hash = 'd1'.repeat(32);
  const json = JSON.stringify({ protocol: 'b0ase-bitsign', signatureHash: hash });
  const asText = txWith(
    new Script([])
      .writeOpCode(0)
      .writeOpCode(106)
      .writeBin([...Buffer.from(json)])
      .toHex(),
  );
  const row = (o: object = {}) => ({
    id: 'r1',
    signature_type: 'SEALED_DOCUMENT',
    created_at: '2026-08-20',
    txid: asText.id('hex'),
    payload_hash: hash,
    ...o,
  });

  test('sealed when its transaction carries its hash, whichever of its hashes was sealed', async () => {
    expect(await checkVaultSeal(row(), chainOf(asText))).toBe('sealed');
    const later = row({ payload_hash: 'ee'.repeat(32), metadata: { preInscriptionHash: hash } });
    expect(await checkVaultSeal(later, chainOf(asText))).toBe('sealed');
    expect(vaultSealLine(row(), 'sealed')).toBe('Sealed on chain');
  });

  test('anything less is said as it is, and never as a fault while it is only unanswered', async () => {
    expect(await checkVaultSeal(row({ payload_hash: 'ee'.repeat(32) }), chainOf(asText))).toBe('onChain');
    expect(await checkVaultSeal(row(), chainOf())).toBe('notFound');
    expect(await checkVaultSeal(row(), down)).toBe('noAnswer');
    expect(await checkVaultSeal(row({ txid: 'pending-abc' }), down)).toBeNull();
    expect(vaultSealLine(row(), undefined)).toBe('Checking its seal…');
    expect(vaultSealLine(row({ txid: 'pending-abc' }), undefined)).toBe('Not sealed');
  });
});
