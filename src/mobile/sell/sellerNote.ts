/**
 * "Let buyers message me" (owner, 1 Dec 2026: buyers should be able to chat with sellers).
 *
 * An OrdLock listing names a payout address, not a person. When the seller opts in, the listing transaction also
 * carries one 0-sat data output, the seller note, that names the seller's identity key and is signed by it:
 *
 *   OP_FALSE OP_RETURN 1PuQa7K62MiKCtssSLKy1kh56WWU7MtUR5 SET
 *     app bWallet  type listing_seller  v 1  bsv21 <tokenId>  listing <sha256 of the listing script, hex>
 *     key <identity key>  sig <base64 DER>
 *
 *   sig = createSignature(protocol [2,'bwallet listing seller'], keyID '1', counterparty 'anyone') over the UTF-8 of
 *         sellerMessage(tokenId, listingHash, identityKey)
 *
 * A buyer trusts it only after checking, for the listing output it is looking at: the transaction's bytes hash to the
 * listing's txid, the note is in that same transaction (only the seller could put it there), it names this token and
 * the SHA-256 of exactly this output's script (price, amount, payout, cancel key), and the signature verifies against
 * the key it names. The outpoint itself can't be signed (a transaction can't name its own txid); being in the listing's
 * own transaction and committing to its exact script binds it as tightly. A copied note only ever verifies for an
 * output with the original script, which pays the original seller.
 *
 * The note is public and permanent, so it is opt-in on the Sell sheet; listings without one show no Message button.
 */
import { Hash, LockingScript, OP, ProtoWallet, Transaction, Utils, type WalletInterface } from '@bsv/sdk';
import { MAP_PREFIX } from '../names/personalToken';
import { fetchVerifiedTx, mapFields } from '../market/chainTx';
import { decodeListing } from './sell';

export const SELLER_PROTOCOL: [2, string] = [2, 'bwallet listing seller'];
export const SELLER_KEY_ID = '1';
export const SELLER_NOTE_APP = 'bWallet';
export const SELLER_NOTE_TYPE = 'listing_seller';
export const SELLER_NOTE_DESCRIPTION = 'Listing seller note';

const KEY = /^0[23][0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const TOKEN_ID = /^[0-9a-f]{64}_\d{1,6}$/;
const norm = (id: string) => id.trim().toLowerCase().replace('.', '_');

/** SHA-256 of a locking script's bytes, hex. */
export const listingHash = (scriptHex: string): string =>
  Utils.toHex(Hash.sha256(Utils.toArray(scriptHex.toLowerCase(), 'hex')));

/** Exactly the bytes the seller signs. */
export const sellerMessage = (tokenId: string, hash: string, identityKey: string) =>
  `bwallet-listing-seller|v1|token=${norm(tokenId)}|listing=${hash}|identityKey=${identityKey}`;

export type SellerNote = { tokenId: string; listing: string; identityKey: string; signature: string };

export const sellerNoteScript = (n: SellerNote): LockingScript => {
  const s = new LockingScript();
  s.writeOpCode(OP.OP_FALSE).writeOpCode(OP.OP_RETURN);
  const kv = [
    ['app', SELLER_NOTE_APP],
    ['type', SELLER_NOTE_TYPE],
    ['v', '1'],
    ['bsv21', norm(n.tokenId)],
    ['listing', n.listing],
    ['key', n.identityKey],
    ['sig', n.signature],
  ];
  for (const part of [MAP_PREFIX, 'SET', ...kv.flat()]) s.writeBin(Utils.toArray(part, 'utf8'));
  return s;
};

/** A seller note's fields, or null when `script` is not one (shape only; verifySellerNote checks the rest). */
export const decodeSellerNote = (script: LockingScript): SellerNote | null => {
  const m = mapFields(script);
  if (!m || m.app !== SELLER_NOTE_APP || m.type !== SELLER_NOTE_TYPE || m.v !== '1') return null;
  const tokenId = norm(m.bsv21 ?? '');
  const listing = (m.listing ?? '').toLowerCase();
  const identityKey = (m.key ?? '').toLowerCase();
  const signature = m.sig ?? '';
  if (!TOKEN_ID.test(tokenId) || !HEX64.test(listing) || !KEY.test(identityKey)) return null;
  if (!/^[A-Za-z0-9+/]{8,200}={0,2}$/.test(signature)) return null;
  return { tokenId, listing, identityKey, signature };
};

/** Signs the note for a listing script with this wallet's identity key: the extra createAction output. */
export async function sellerNoteOutput(
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
  tokenId: string,
  listingScriptHex: string,
): Promise<{ lockingScript: string; satoshis: 0; outputDescription: string }> {
  const identityKey = (await wallet.getPublicKey({ identityKey: true })).publicKey.toLowerCase();
  const hash = listingHash(listingScriptHex);
  const { signature } = await wallet.createSignature({
    data: Utils.toArray(sellerMessage(tokenId, hash, identityKey), 'utf8'),
    protocolID: SELLER_PROTOCOL,
    keyID: SELLER_KEY_ID,
    counterparty: 'anyone',
  });
  const script = sellerNoteScript({ tokenId, listing: hash, identityKey, signature: Utils.toBase64(signature) });
  return { lockingScript: script.toHex(), satoshis: 0, outputDescription: SELLER_NOTE_DESCRIPTION };
}

/**
 * A wallet whose createAction adds `note` to every action that creates the listing (`listingScriptHex`), once. Every
 * attempt gets it (sendBsv21 may be retried by the token spend guard), and nothing else does.
 */
export const withSellerNote = <W extends object>(
  wallet: W,
  listingScriptHex: string,
  note: { lockingScript: string; satoshis: number; outputDescription: string },
): W =>
  new Proxy(wallet, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function') return v;
      if (prop !== 'createAction') return (v as (...a: unknown[]) => unknown).bind(target);
      return (args: { outputs?: { lockingScript: string }[] }, ...rest: unknown[]) => {
        const outs = args.outputs ?? [];
        const add =
          outs.some((o) => o.lockingScript === listingScriptHex) &&
          !outs.some((o) => o.lockingScript === note.lockingScript);
        return (v as (...a: unknown[]) => unknown).call(
          target,
          add ? { ...args, outputs: [...outs, note] } : args,
          ...rest,
        );
      };
    },
  });

const verifier = new ProtoWallet('anyone');

/**
 * The identity key that signed the seller note for output `vout` of the listing transaction `tx`, or null. Checks:
 * `vout` is a listing of `tokenId`; a note in the same tx names that token and that output's exact script hash; the
 * signature verifies. Never throws.
 */
export async function verifiedSeller(tx: Transaction, vout: number, tokenId: string): Promise<string | null> {
  try {
    const out = tx.outputs[vout];
    if (!out) return null;
    const listing = decodeListing(out.lockingScript);
    const id = norm(tokenId);
    if (!listing || norm(listing.tokenId) !== id) return null;
    const hash = listingHash(out.lockingScript.toHex());
    for (const o of tx.outputs) {
      if ((o.satoshis ?? 0) !== 0) continue;
      const n = decodeSellerNote(o.lockingScript);
      if (!n || n.tokenId !== id || n.listing !== hash) continue;
      const { valid } = await verifier
        .verifySignature({
          data: Utils.toArray(sellerMessage(id, hash, n.identityKey), 'utf8'),
          signature: Utils.toArray(n.signature, 'base64'),
          protocolID: SELLER_PROTOCOL,
          keyID: SELLER_KEY_ID,
          counterparty: n.identityKey,
        })
        .catch(() => ({ valid: false }));
      if (valid) return n.identityKey;
    }
    return null;
  } catch {
    return null;
  }
}

const txs = new Map<string, Promise<Transaction | 'error'>>();

/** The seller's identity key for a listing outpoint ("txid_vout" / "txid.vout"), when its note verifies; else null. */
export async function listingSeller(
  outpoint: string,
  tokenId: string,
  fetchTx: (txid: string) => Promise<Transaction | 'error'> = fetchVerifiedTx,
): Promise<string | null> {
  const [txid, v] = norm(outpoint).split('_');
  if (!HEX64.test(txid ?? '') || !/^\d{1,6}$/.test(v ?? '')) return null;
  // A listing tx never changes: read it once per session (a failed read is tried again next time).
  let p = txs.get(txid);
  if (!p) {
    p = fetchTx(txid);
    txs.set(txid, p);
    void p.then((r) => r === 'error' && txs.delete(txid));
  }
  const tx = await p;
  return tx === 'error' ? null : verifiedSeller(tx, Number(v), tokenId);
}

/** Bytes the note adds to a listing tx (output value + length + script), for the fee estimate. */
export const SELLER_NOTE_BYTES =
  9 +
  sellerNoteScript({
    tokenId: `${'0'.repeat(64)}_0`,
    listing: '0'.repeat(64),
    identityKey: `02${'0'.repeat(64)}`,
    signature: 'A'.repeat(96),
  }).toBinary().length;

// ── the seller's choice, remembered on this device (default on) ──

const PREF_KEY = 'bwallet.sell.messageMe';

export const loadMessageMe = (): boolean => {
  try {
    return globalThis.localStorage?.getItem(PREF_KEY) !== 'off';
  } catch {
    return true;
  }
};

export const saveMessageMe = (on: boolean) => {
  try {
    globalThis.localStorage?.setItem(PREF_KEY, on ? 'on' : 'off');
  } catch {
    /* private mode: the choice lasts for this sheet only */
  }
};
