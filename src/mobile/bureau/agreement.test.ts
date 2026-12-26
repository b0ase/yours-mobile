import { describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet, Script, Utils } from '@bsv/sdk';
import {
  AGREEMENT_PROTOCOL,
  makeDoc,
  mergeParts,
  parsePart,
  sealOnChain,
  sealScriptHex,
  signAgreement,
  settleSigs,
  signRecordOld,
  verifySig,
  CONTENT_MAX,
} from './agreement';
import { signatureSha256 } from '../signature/signature';
import { bytesToSealed, sealedToBytes } from '../bmail/envelope';

const alice = new ProtoWallet(PrivateKey.fromRandom());
const bob = new ProtoWallet(PrivateKey.fromRandom());
const keyOf = async (w: ProtoWallet) => (await w.getPublicKey({ identityKey: true })).publicKey;
const SVG = 'M0 0L10 10Z';
const SVG_SHA = signatureSha256(SVG);

const doc = async () =>
  makeDoc({
    id: '0123456789abcdef',
    title: ' NDA ',
    mime: 'text/plain',
    content: 'Keep it secret.',
    author: await keyOf(alice),
    parties: [await keyOf(bob)],
    createdAt: 1,
  });

describe('agreements', () => {
  test('makeDoc hashes the bytes, trims the title and includes the author', async () => {
    const d = await doc();
    expect(d.title).toBe('NDA');
    expect(d.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.parties).toEqual([await keyOf(alice), await keyOf(bob)]);
    expect(() => makeDoc({ ...d, content: 'x'.repeat(CONTENT_MAX + 1) })).toThrow();
  });

  test('a signature verifies for its signer and fails for anyone else', async () => {
    const d = await doc();
    const s = await signAgreement(bob, await keyOf(bob), d, SVG, SVG_SHA, 5);
    expect(await verifySig(d, s)).toBe('terms');
    expect(await verifySig(d, { ...s, key: await keyOf(alice) })).toBeNull();
    expect(await verifySig({ ...d, sha256: 'b'.repeat(64) }, s)).toBeNull();
  });

  test('a new signature covers the title, file type, author, parties and drawing', async () => {
    const d = await doc();
    const s = await signAgreement(bob, await keyOf(bob), d, SVG, SVG_SHA, 5);
    const carol = PrivateKey.fromRandom().toPublicKey().toString();
    expect(await verifySig({ ...d, title: 'Loan' }, s)).toBeNull();
    expect(await verifySig({ ...d, mime: 'text/html' }, s)).toBeNull();
    expect(await verifySig({ ...d, author: carol }, s)).toBeNull();
    expect(await verifySig({ ...d, parties: [...d.parties, carol] }, s)).toBeNull();
    expect(await verifySig({ ...d, createdAt: 2 }, s)).toBeNull();
    expect(await verifySig(d, { ...s, svgPath: 'M1 1L9 9Z' })).toBeNull();
    // The order the parties are listed in says nothing.
    expect(await verifySig({ ...d, parties: [...d.parties].reverse() }, s)).toBe('terms');
  });

  const older = async (d: Awaited<ReturnType<typeof doc>>, at = 5) => {
    const { signature } = await bob.createSignature({
      data: Utils.toArray(signRecordOld(d, SVG_SHA, at), 'utf8'),
      protocolID: AGREEMENT_PROTOCOL,
      keyID: d.id,
      counterparty: 'anyone',
    });
    return { key: await keyOf(bob), svgSha256: SVG_SHA, svgPath: SVG, at, sig: Utils.toHex(signature) };
  };

  test('a signature made before that still verifies, for the document only', async () => {
    const d = await doc();
    const old = await older(d);
    expect(parsePart({ doc: d, sigs: [old] })!.sigs).toEqual([old]);
    expect(await verifySig(d, old)).toBe('document');
    expect(await verifySig({ ...d, title: 'Loan' }, old)).toBe('document'); // so it never counts for the title
    expect(await verifySig(d, { ...old, svgPath: 'M1 1L9 9Z' })).toBeNull();
    expect(await settleSigs({ doc: d, sigs: [old] })).toMatchObject({ signed: [], older: [old.key] });
  });

  test('a new signature can not be turned into an older one, whatever is taken out of the copy', async () => {
    const d = await doc();
    const s = await signAgreement(bob, await keyOf(bob), d, SVG, SVG_SHA, 5);
    // Everything a copy carries is needed; there is no field that says which kind it is.
    expect(Object.keys(s).sort()).toEqual(['at', 'key', 'sig', 'svgPath', 'svgSha256']);
    expect(await verifySig({ ...d, title: 'Loan' }, s)).toBeNull();
    expect((await settleSigs({ doc: { ...d, title: 'Loan' }, sigs: [s] })).older).toEqual([]);
  });

  test('junk never displaces a good signature, whatever order the copies arrive in', async () => {
    const d = await doc();
    const good = await signAgreement(bob, await keyOf(bob), d, SVG, SVG_SHA, 5);
    const old = await older(d, 1);
    const junk = [{ ...good, sig: '00' }, { ...good, at: 0 }, { ...good, svgPath: 'M1 1L9 9Z' }, old].map((s) => ({
      doc: d,
      sigs: [s],
    }));
    const fine = { doc: d, sigs: [good] };
    for (const order of [
      [fine, ...junk],
      [...junk, fine],
      [junk[0], fine, ...junk.slice(1)],
    ]) {
      const [m, ...rest] = mergeParts(order);
      expect(rest).toEqual([]);
      const r = await settleSigs(m);
      expect(r.part.sigs).toEqual([good]);
      expect(r).toMatchObject({ signed: [good.key], older: [] });
    }
  });

  test('a copy with other terms is its own entry: it neither hides the real one nor gets its signatures', async () => {
    const d = await doc();
    const s = await signAgreement(bob, await keyOf(bob), d, SVG, SVG_SHA, 5);
    const real = { doc: d, sigs: [s] };
    const other = { doc: { ...d, title: 'Loan' }, sigs: [] };
    for (const order of [
      [real, other],
      [other, real],
    ]) {
      const list = await Promise.all(mergeParts(order).map(settleSigs));
      expect(list).toHaveLength(2);
      expect(list.find((x) => x.part.doc.title === 'NDA')!.signed).toEqual([s.key]);
      expect(list.find((x) => x.part.doc.title === 'Loan')!.signed).toEqual([]);
    }
  });

  test('a non-party cannot sign', async () => {
    const d = await doc();
    const carol = new ProtoWallet(PrivateKey.fromRandom());
    await expect(signAgreement(carol, await keyOf(carol), d, SVG, SVG_SHA)).rejects.toThrow();
  });

  test('parsePart rejects a tampered document and survives the bMail envelope', async () => {
    const d = await doc();
    const part = { doc: d, sigs: [await signAgreement(alice, d.author, d, SVG, SVG_SHA, 2)] };
    const back = bytesToSealed(sealedToBytes({ subject: 's', body: 'b', agreement: part }));
    expect(parsePart(back.agreement)).toEqual(part);
    expect(parsePart({ ...part, doc: { ...d, content: 'Tell everyone.' } })).toBeNull();
    expect(parsePart(null)).toBeNull();
  });

  test('mergeParts unions signatures and keeps every seal as a claim; a different document is its own entry', async () => {
    const d = await doc();
    const a = await signAgreement(alice, d.author, d, SVG, SVG_SHA, 2);
    const b = await signAgreement(bob, await keyOf(bob), d, SVG, SVG_SHA, 3);
    const seal1 = { txid: 'c'.repeat(64), at: 10, by: d.author };
    const seal2 = { txid: 'd'.repeat(64), at: 5, by: d.author };
    const other = makeDoc({ ...d, content: 'different' });
    const [m] = mergeParts([
      { doc: d, sigs: [a], seal: seal1 },
      { doc: d, sigs: [b, a], seal: seal2 },
      { doc: other, sigs: [] },
    ]);
    expect(m.sigs.map((s) => s.key)).toEqual([a.key, b.key]);
    expect(m.seal).toBeUndefined();
    expect(m.claims).toEqual([
      { seal: seal1, sigs: [a] },
      { seal: seal2, sigs: [b, a] },
    ]);
  });

  test('the seal is one 0-sat OP_RETURN with hashes only', async () => {
    const d = await doc();
    const part = { doc: d, sigs: [] };
    const hex = sealScriptHex(part);
    const chunks = Script.fromHex(hex).chunks;
    expect(chunks[0].op).toBe(0);
    expect(chunks[1].op).toBe(0x6a);
    expect(hex).not.toContain(Buffer.from('Keep it secret.').toString('hex'));
    let args: unknown = null;
    const seal = await sealOnChain(
      { createAction: async (a) => ((args = a), { txid: 'E'.repeat(64) }) },
      d.author,
      part,
      7,
    );
    expect(seal).toEqual({ txid: 'e'.repeat(64), at: 7, by: d.author });
    expect((args as { outputs: { satoshis: number; lockingScript: string }[] }).outputs).toEqual([
      { satoshis: 0, lockingScript: hex, outputDescription: 'Agreement seal' },
    ]);
  });
});
