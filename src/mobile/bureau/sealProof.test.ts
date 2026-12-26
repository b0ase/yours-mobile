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
  const enc = (t: string) => new TextEncoder().encode(t);
  const sha = (t: string | Uint8Array) => new Bun.CryptoHasher('sha256').update(t).digest('hex');
  const html = '<!doctype html><html><body><p>We agree.</p></body></html>';
  const hash = sha(html);
  /** bit-sign's seal output: OP_FALSE OP_RETURN and one push of JSON (its sealLockingScriptHex). */
  const seal = (o: object) =>
    new Script([])
      .writeOpCode(0)
      .writeOpCode(106)
      .writeBin([...enc(JSON.stringify({ protocol: 'b0ase-bitsign', version: '1.0', ...o }))])
      .toHex();
  const real = txWith(seal({ type: 'signature_registration', signatureHash: hash }));
  const id = real.id('hex');
  /** The stamp bit-sign adds after hashing (its injectSealStamp, byte for byte). */
  const stamped = (txid: string, extra = '') =>
    html.replace(
      '</body>',
      `<div id="nds-seals" style="margin-top:28px;padding-top:12px;border-top:2px solid #18181b"><div style="font:700 11px/1.4 -apple-system,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#71717a;margin-bottom:8px">On-chain seals</div><div class="nds-seal" data-seal-handle="ann" style="margin:6px 0;padding:10px 14px;border:1px solid #d4d4d8;border-radius:8px;font:12px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#3f3f46;background:#fafafa;overflow-wrap:anywhere"><span style="font-weight:700;color:#16a34a">⛓ Sealed on Bitcoin</span> &middot; <span style="font-weight:600">$ann</span>${extra} &middot; 2026-08-20 10:47:01 UTC &middot; tx <a href="https://whatsonchain.com/tx/${txid}" style="color:#2563eb;text-decoration:none;word-break:break-all">${txid}</a> &middot; sha-256 <code style="font-size:11px;word-break:break-all">${hash}</code></div><!--nds-seal-slot--></div></body>`,
    );
  const row = (o: object = {}) => ({
    id: 'r1',
    signature_type: 'SEALED_DOCUMENT',
    created_at: '2026-08-20',
    txid: id,
    payload_hash: hash,
    ...o,
  });

  test('sealed: the opened document is the one its record on chain names, stamped or not', async () => {
    expect(await checkVaultSeal(row(), chainOf(real), enc(html))).toBe('sealed');
    expect(await checkVaultSeal(row(), chainOf(real), enc(stamped(id)))).toBe('sealed');
    expect(vaultSealLine(row(), 'sealed')).toBe('Sealed on chain');
    // Stored and hashed as base64 text, and with no hash listed.
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2]);
    const b64 = txWith(seal({ signatureHash: sha(Buffer.from(pdf).toString('base64')) }));
    expect(await checkVaultSeal(row({ txid: b64.id('hex'), payload_hash: null }), chainOf(b64), pdf)).toBe('sealed');
    // An image: its finished form is named by the second record.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5]);
    const url = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
    const second = txWith(seal({ type: 'document_seal_confirmation', finalHash: sha(url), preInscriptionHash: hash }));
    const image = row({ payload_hash: sha(url), metadata: { confirmationTxid: second.id('hex') } });
    expect(await checkVaultSeal(image, chainOf(real, second), png)).toBe('sealed');
    expect(await checkVaultSeal(image, chainOf(real), png)).toBe('onChain');
  });

  test('the hash anywhere else in a transaction is not a seal', async () => {
    const inScript = [...Buffer.from(hash, 'hex')];
    const spend = txWith('51');
    spend.addInput({
      sourceTXID: 'ab'.repeat(32),
      sourceOutputIndex: 0,
      sequence: 0xffffffff,
      unlockingScript: new Script([]).writeBin(inScript) as never,
    });
    const paid = txWith(
      new Script([])
        .writeBin([...enc(JSON.stringify({ signatureHash: hash }))])
        .writeOpCode(117)
        .toHex(),
    );
    const other = txWith(
      new Script([])
        .writeOpCode(0)
        .writeOpCode(106)
        .writeBin([...enc(hash)])
        .toHex(),
    );
    const field = txWith(seal({ origHash: hash }));
    for (const tx of [spend, paid, other, field])
      expect(await checkVaultSeal(row({ txid: tx.id('hex') }), chainOf(tx), enc(html))).toBe('onChain');
  });

  test('a changed document is not sealed, whatever hashes come with it', async () => {
    const changed = enc(html.replace('We agree', 'We never agree'));
    expect(await checkVaultSeal(row(), chainOf(real), changed)).toBe('onChain');
    const listed = row({ payload_hash: sha(changed), metadata: { docHash: hash, preInscriptionHash: hash } });
    expect(await checkVaultSeal(listed, chainOf(real), changed)).toBe('onChain');
    // The right document under another listed hash: never a way round it.
    const odd = row({ payload_hash: 'ee'.repeat(32), metadata: { docHash: hash } });
    expect(await checkVaultSeal(odd, chainOf(real), enc(html))).toBe('onChain');
    // Words added inside the stamp are part of what is read, so they count.
    expect(await checkVaultSeal(row(), chainOf(real), enc(stamped(id, ' owes 5 BSV')))).toBe('onChain');
    expect(await checkVaultSeal(row(), chainOf(real), enc(stamped('cd'.repeat(32))))).toBe('onChain');
  });

  test('not opened, or no answer: said calmly, and never as sealed', async () => {
    expect(await checkVaultSeal(row(), chainOf(real))).toBe('onChain');
    expect(await checkVaultSeal(row(), chainOf(real), new Uint8Array())).toBe('onChain');
    expect(await checkVaultSeal(row(), chainOf(), enc(html))).toBe('unchecked');
    expect(await checkVaultSeal(row(), down, enc(html))).toBe('unchecked');
    expect(await checkVaultSeal(row({ txid: 'pending-abc' }), down)).toBeNull();
    expect(vaultSealLine(row(), 'onChain')).toBe('Recorded on chain');
    expect(vaultSealLine(row(), 'unchecked')).toBe('Has a seal, not checked yet');
    expect(vaultSealLine(row(), undefined)).toBe('Checking its seal…');
    expect(vaultSealLine(row({ txid: 'pending-abc' }), undefined)).toBe('Not sealed');
  });
});
