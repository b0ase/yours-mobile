import { FETCH_NOTHING } from '../chat/docFrame';
import { describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet, Script, Transaction } from '@bsv/sdk';
import { signatureSha256 } from '../signature/signature';
import { makeDoc, mergeParts, sealOnChain, sealScriptHex, signAgreement, type AgreementPart } from './agreement';
import { checkVaultSeal, vaultSealLine, vaultSealNote } from './legacy';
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

  const state = async (...a: Parameters<typeof checkVaultSeal>) => (await checkVaultSeal(...a))?.seal ?? null;

  test('exact: the opened document is the one its record names, and what is shown is what was hashed', async () => {
    const bare = await checkVaultSeal(row(), chainOf(real), enc(html));
    expect(bare?.seal).toBe('exact');
    // Stamped after hashing: the match is with the document without its stamp, so that is what is handed back to show.
    const r = await checkVaultSeal(row(), chainOf(real), enc(stamped(id)));
    expect(r?.seal).toBe('exact');
    expect(sha(r!.shown!)).toBe(hash);
    expect(new TextDecoder().decode(r!.shown)).toBe(html);
    // Stored and hashed as base64 text, and with no hash listed.
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2]);
    const b64 = txWith(
      seal({ type: 'signature_registration', signatureHash: sha(Buffer.from(pdf).toString('base64')) }),
    );
    const p = await checkVaultSeal(row({ txid: b64.id('hex'), payload_hash: null }), chainOf(b64), pdf);
    expect(p?.shown).toEqual(pdf);
  });

  test('a stamp in any but bit-sign’s own words and looks stays in what is hashed, so nothing matches', async () => {
    const mark = stamped(id);
    const altered = [
      mark.replace('margin:6px 0;', 'margin:6px 0;position:fixed;inset:0;'),
      mark.replace('color:#16a34a', 'color:#fff'),
      mark.replace('font-size:11px;word-break', 'font-size:99px;word-break'),
      mark.replace('data-seal-handle="ann"', 'data-seal-handle="bob"'),
      mark.replace('Sealed on Bitcoin', 'Paid in full'),
      stamped(id, ' owes 5 BSV'),
      stamped('cd'.repeat(32)),
    ];
    for (const a of altered) expect(await state(row(), chainOf(real), enc(a))).toBe('onChain');
    // The block around the stamps, restyled: the stamp comes out, the block stays in, and it doesn't match.
    expect(await state(row(), chainOf(real), enc(mark.replace('margin-top:28px', 'margin-top:-999px')))).toBe(
      'onChain',
    );
  });

  test('an image’s second record counts only as what it is, about what the first one sealed', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5]);
    const url = (b: Uint8Array) => `data:image/png;base64,${Buffer.from(b).toString('base64')}`;
    const ask = (o: object, bytes = png) => {
      const second = txWith(seal(o));
      const r = row({ payload_hash: null, metadata: { confirmationTxid: second.id('hex') } });
      return state(r, chainOf(real, second), bytes);
    };
    const good = { type: 'document_seal_confirmation', finalHash: sha(url(png)), preInscriptionHash: hash };
    expect(await ask(good)).toBe('exact');
    expect(await ask({ ...good, type: 'document_seal' })).toBe('onChain');
    expect(await ask({ ...good, preInscriptionHash: 'ee'.repeat(32) })).toBe('onChain');
    expect(await ask({ ...good, preInscriptionHash: undefined })).toBe('onChain');
    expect(await ask({ ...good, finalHash: 'ee'.repeat(32), signatureHash: sha(url(png)) })).toBe('onChain');
    expect(await ask({ ...good, finalHash: sha(enc('words')) }, enc('words'))).toBe('onChain'); // not an image
    const image = row({ payload_hash: sha(url(png)), metadata: { confirmationTxid: 'ab'.repeat(32) } });
    expect(await state(image, chainOf(real), png)).toBe('onChain');
  });

  test('the hash anywhere else in a transaction is not a record of it', async () => {
    const spend = txWith('51');
    spend.addInput({
      sourceTXID: 'ab'.repeat(32),
      sourceOutputIndex: 0,
      sequence: 0xffffffff,
      unlockingScript: new Script([]).writeBin([...Buffer.from(hash, 'hex')]) as never,
    });
    const json = [...enc(JSON.stringify({ protocol: 'b0ase-bitsign', type: 'document_seal', documentHash: hash }))];
    const paid = txWith(new Script([]).writeBin(json).writeOpCode(117).toHex());
    const other = txWith(
      new Script([])
        .writeOpCode(0)
        .writeOpCode(106)
        .writeBin([...enc(hash)])
        .toHex(),
    );
    const field = txWith(seal({ type: 'nds_field_seal', origHash: hash }));
    const kind = txWith(seal({ type: 'identity_root', signatureHash: hash }));
    for (const tx of [spend, paid, other, field, kind])
      expect(await state(row({ txid: tx.id('hex') }), chainOf(tx), enc(html))).toBe('onChain');
  });

  test('a changed document matches nothing, whatever hashes come with it', async () => {
    const changed = enc(html.replace('We agree', 'We never agree'));
    expect(await state(row(), chainOf(real), changed)).toBe('onChain');
    const listed = row({ payload_hash: sha(changed), metadata: { docHash: hash, preInscriptionHash: hash } });
    expect(await state(listed, chainOf(real), changed)).toBe('onChain');
    const odd = row({ payload_hash: 'ee'.repeat(32), metadata: { docHash: hash } });
    expect(await state(odd, chainOf(real), enc(html))).toBe('onChain');
  });

  test('not opened, or no answer: said calmly', async () => {
    expect(await state(row(), chainOf(real))).toBe('onChain');
    expect(await state(row(), chainOf(real), new Uint8Array())).toBe('onChain');
    expect(await state(row(), chainOf(), enc(html))).toBe('unchecked');
    expect(await state(row(), down, enc(html))).toBe('unchecked');
    expect(await state(row({ txid: 'pending-abc' }), down)).toBeNull();
  });

  test('anyone can write a record, so no words claim a seal, a signer or a real signature', async () => {
    const r = await checkVaultSeal(row(), chainOf(real), enc(html));
    const said = [undefined, 'exact', 'onChain', 'unchecked'].map((s) => vaultSealLine(row(), s as never));
    expect(said.join(' ')).not.toMatch(/seal|sign/i);
    expect(said[1]).toBe('This exact document is recorded on chain');
    expect(vaultSealNote(r)).toContain('doesn’t prove who recorded it or that the signatures are genuine');
    const named = txWith(
      seal({ type: 'document_seal', documentHash: hash, signerHandle: 'ann<b>\u202e', timestamp: '2026-08-20' }),
    );
    const n = await checkVaultSeal(row({ txid: named.id('hex') }), chainOf(named), enc(html));
    expect(vaultSealNote(n)).toStartWith('The record says: annb, 2026-08-20.');
  });

  test('wiring: the preview is of the bytes that were hashed, on a screen that says nothing of the record', async () => {
    const read = (f: string) => Bun.file(new URL(f, import.meta.url)).text();
    const page = await read('./BitSignImportPage.tsx');
    expect(page).toContain("check?.shown ? classifyBytes(check.shown, got.mime ?? '') : got.content");
    const at = page.indexOf('if (preview && doc)');
    const screen = page.slice(at, page.indexOf('  return (\n    <div className={`ag ag-two', at));
    expect(screen).toContain('Document preview</h1>');
    expect(screen).toContain('<DocView content={doc.content} title="Document preview" />');
    expect(screen).not.toMatch(/vaultSeal|vaultItemName|check|found|record|seal/i);
    // On the details screen only a line with nothing to read is drawn, never the document.
    expect(page.slice(at + screen.length).match(/<DocView/g)).toHaveLength(1);
    expect(page).toContain('!READABLE.has(doc.content.kind) && <DocView');
  });

  test('wiring: the frame runs and fetches nothing, its policy comes first, and a second load closes it', async () => {
    const view = await Bun.file(new URL('./DocView.tsx', import.meta.url)).text();
    expect(view).toContain('sandbox=""');
    expect(view).toContain('srcDoc={FETCH_NOTHING + html}');
    expect(FETCH_NOTHING).toMatch(
      /<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; [^\n]*form-action 'none'/,
    );
    expect(view).toContain('if (loads.current > 1) setLeft(true);');
    expect(view.match(/<iframe/g)).toHaveLength(1);
  });
});
