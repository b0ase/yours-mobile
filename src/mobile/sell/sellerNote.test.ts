import { describe, expect, test } from 'bun:test';
import { LockingScript, PrivateKey, ProtoWallet, Transaction, Utils } from '@bsv/sdk';
import { buildListingScript } from './sell';
import { parseVerifiedTx } from '../market/chainTx';
import { checkedContext } from '../p2p/checkedWallet';
import { verifyListingArgs } from '../p2p/verify';
import {
  SELLER_KEY_ID,
  SELLER_NOTE_BYTES,
  SELLER_PROTOCOL,
  decodeSellerNote,
  listingHash,
  listingSeller,
  sellerMessage,
  sellerNoteOutput,
  sellerNoteScript,
  verifiedSeller,
  withSellerNote,
} from './sellerNote';

const ID = 'd5ffbbfd8310dcb6763c7180b8dbc725b708d0ce990f93cd27d00ff24aa0de02_1';
const OTHER = `${'aa'.repeat(32)}_0`;
const addr = () => PrivateKey.fromRandom().toAddress();
const wallet = () => new ProtoWallet(PrivateKey.fromRandom());
const keyOf = async (w: ProtoWallet) => (await w.getPublicKey({ identityKey: true })).publicKey;

const listing = (id = ID, price = 5000) => buildListingScript(id, 100n, addr(), addr(), price);

/** A listing tx as the chain returns it (bytes round trip): the listing at vout 0, then `extra` outputs. */
const listingTx = (script: LockingScript, ...extra: { lockingScript: string; satoshis: number }[]) => {
  const tx = new Transaction();
  tx.addOutput({ lockingScript: script, satoshis: 1 });
  for (const o of extra) tx.addOutput({ lockingScript: LockingScript.fromHex(o.lockingScript), satoshis: o.satoshis });
  return parseVerifiedTx(tx.toBinary(), tx.id('hex'))!;
};

describe('seller note', () => {
  test('signed by the identity key; verifies for exactly its listing output', async () => {
    const w = wallet();
    const script = listing();
    const note = await sellerNoteOutput(w, ID, script.toHex());
    expect(note.satoshis).toBe(0);
    const tx = listingTx(script, note);
    expect(await verifiedSeller(tx, 0, ID)).toBe((await keyOf(w)).toLowerCase());
    // The listing script survives the bytes round trip, so the hash the buyer computes is the one signed.
    expect(listingHash(tx.outputs[0].lockingScript.toHex())).toBe(listingHash(script.toHex()));
    expect(decodeSellerNote(tx.outputs[1].lockingScript)?.listing).toBe(listingHash(script.toHex()));
    // The fee estimate's size is within a few bytes (DER signatures vary in length).
    expect(Math.abs(SELLER_NOTE_BYTES - (9 + tx.outputs[1].lockingScript.toBinary().length))).toBeLessThanOrEqual(8);
  });

  test('no note, or a note for another output / token, gives no seller', async () => {
    const w = wallet();
    const script = listing();
    expect(await verifiedSeller(listingTx(script), 0, ID)).toBeNull();
    const second = listing(ID, 9000);
    const tx = listingTx(
      script,
      { lockingScript: second.toHex(), satoshis: 1 },
      await sellerNoteOutput(w, ID, script.toHex()),
    );
    expect(await verifiedSeller(tx, 0, ID)).not.toBeNull();
    expect(await verifiedSeller(tx, 1, ID)).toBeNull(); // the note commits to vout 0's script only
    expect(await verifiedSeller(tx, 0, OTHER)).toBeNull();
    expect(await verifiedSeller(tx, 2, ID)).toBeNull(); // the note itself is not a listing
    expect(await verifiedSeller(tx, 9, ID)).toBeNull();
  });

  test('a copied note never verifies for a different listing script', async () => {
    const victim = await sellerNoteOutput(wallet(), ID, listing().toHex());
    const scam = listing();
    expect(await verifiedSeller(listingTx(scam, victim), 0, ID)).toBeNull();
  });

  test("a note naming someone else's key with my signature fails", async () => {
    const me = wallet();
    const them = await keyOf(wallet());
    const script = listing();
    const hash = listingHash(script.toHex());
    const { signature } = await me.createSignature({
      data: Utils.toArray(sellerMessage(ID, hash, them), 'utf8'),
      protocolID: SELLER_PROTOCOL,
      keyID: SELLER_KEY_ID,
      counterparty: 'anyone',
    });
    const forged = sellerNoteScript({
      tokenId: ID,
      listing: hash,
      identityKey: them,
      signature: Utils.toBase64(signature),
    });
    expect(await verifiedSeller(listingTx(script, { lockingScript: forged.toHex(), satoshis: 0 }), 0, ID)).toBeNull();
  });

  test('a note with sats on it is ignored', async () => {
    const script = listing();
    const note = await sellerNoteOutput(wallet(), ID, script.toHex());
    expect(await verifiedSeller(listingTx(script, { ...note, satoshis: 1 }), 0, ID)).toBeNull();
  });

  test('decodeSellerNote rejects malformed fields', () => {
    const ok = {
      tokenId: ID,
      listing: 'ab'.repeat(32),
      identityKey: `02${'11'.repeat(32)}`,
      signature: 'A'.repeat(96),
    };
    expect(decodeSellerNote(sellerNoteScript(ok))).toEqual(ok);
    expect(decodeSellerNote(sellerNoteScript({ ...ok, identityKey: 'nope' }))).toBeNull();
    expect(decodeSellerNote(sellerNoteScript({ ...ok, listing: 'xyz' }))).toBeNull();
    expect(decodeSellerNote(sellerNoteScript({ ...ok, tokenId: 'abc' }))).toBeNull();
    expect(decodeSellerNote(sellerNoteScript({ ...ok, signature: '!!' }))).toBeNull();
  });

  test('listingSeller reads the listing tx by outpoint (either separator); failures give null', async () => {
    const w = wallet();
    const script = listing();
    const tx = listingTx(script, await sellerNoteOutput(w, ID, script.toHex()));
    const txid = tx.id('hex');
    const key = (await keyOf(w)).toLowerCase();
    expect(await listingSeller(`${txid}.0`, ID, async () => tx)).toBe(key);
    expect(await listingSeller(`${txid}_0`, ID, async () => tx)).toBe(key);
    expect(await listingSeller('nope', ID, async () => tx)).toBeNull();
    const t2 = listingTx(listing());
    expect(await listingSeller(`${t2.id('hex')}_0`, ID, async () => 'error' as const)).toBeNull();
  });
});

describe('withSellerNote', () => {
  test('adds the note to each action that creates the listing, once, and to nothing else', async () => {
    const seen: { lockingScript: string }[][] = [];
    const inner = {
      createAction: async (args: { outputs?: { lockingScript: string }[] }) => {
        seen.push(args.outputs ?? []);
        return {};
      },
    };
    const note = { lockingScript: '006a01', satoshis: 0, outputDescription: 'n' };
    const w = withSellerNote(inner, 'aa', note);
    await w.createAction({ outputs: [{ lockingScript: 'aa' }] });
    await w.createAction({ outputs: [{ lockingScript: 'aa' }] }); // a retried attempt gets it too
    await w.createAction({ outputs: [{ lockingScript: 'aa' }, note] });
    await w.createAction({ outputs: [{ lockingScript: 'bb' }] });
    expect(seen.map((o) => o.map((x) => x.lockingScript))).toEqual([
      ['aa', '006a01'],
      ['aa', '006a01'],
      ['aa', '006a01'],
      ['bb'],
    ]);
  });
});

describe('createListing wiring: the note is added outside the trade check', () => {
  test('the check sees the note and allows only the one we signed', async () => {
    const script = listing().toHex();
    const note = await sellerNoteOutput(wallet(), ID, script);
    const signed: unknown[] = [];
    const ctx = { wallet: { createAction: async (a: unknown) => void signed.push(a) } };
    const expectFor = (sellerNote: string | null) => ({
      tokenId: ID,
      amount: 100n,
      listingScript: script,
      basket: 'bsv21',
      ownOutpoints: new Set([`${'ab'.repeat(32)}.0`]),
      feeAddress: null,
      maxOverlayFee: 0,
      sellerNote,
    });
    const args = { inputs: [{ outpoint: `${'ab'.repeat(32)}.0` }], outputs: [{ lockingScript: script, satoshis: 1 }] };
    const ok = checkedContext(
      ctx,
      (a) => verifyListingArgs(a, expectFor(note.lockingScript)),
      async () => undefined,
    );
    await withSellerNote(ok.wallet, script, note).createAction(args as never);
    expect(signed).toHaveLength(1);
    const refused = checkedContext(
      ctx,
      (a) => verifyListingArgs(a, expectFor(null)),
      async () => undefined,
    );
    await expect(withSellerNote(refused.wallet, script, note).createAction(args as never)).rejects.toThrow();
    expect(signed).toHaveLength(1);
  });
});
