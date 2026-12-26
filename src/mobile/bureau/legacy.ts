import { Hash, OP, Script, Transaction, Utils } from '@bsv/sdk';
import type { VaultItem } from './api';
import type { SealLookup } from './sealProof';

/** bit-sign's placeholder txid (`pending-…`) is not a transaction: only a real one can be a seal (not checked here). */
export const onChainTxid = (row: Pick<VaultItem, 'txid' | 'seal_txid'>): string | null => {
  for (const t of [row.seal_txid, row.txid]) if (typeof t === 'string' && /^[0-9a-f]{64}$/i.test(t)) return t;
  return null;
};

export const vaultItemName = (v: VaultItem): string => {
  const m = (v.metadata ?? {}) as Record<string, unknown>;
  const raw = [m.originalFileName, m.fileName, m.documentTitle, m.title].find((x) => typeof x === 'string' && x.trim());
  return typeof raw === 'string'
    ? raw.trim()
    : `${v.signature_type.replace(/_/g, ' ').toLowerCase()} · ${v.id.slice(0, 8)}`;
};

/**
 * A bit-sign seal, looked up.
 *
 *   sealed    the document as it was opened here is the one its transaction seals
 *   onChain   the transaction is on chain; the document itself was not compared (not opened, encrypted, or it differs)
 *   unchecked no such transaction was found, or the chain could not be asked
 */
export type VaultSeal = 'sealed' | 'onChain' | 'unchecked';

const TXID = /^[0-9a-f]{64}$/i;
const sha256 = (data: Uint8Array | string) =>
  Utils.toHex(Hash.sha256(typeof data === 'string' ? Utils.toArray(data, 'utf8') : Array.from(data)));

/** The data pushes of a transaction's OP_RETURN outputs. Nothing else in a transaction is a seal. */
const dataPushes = (rawTx: number[]): number[][] =>
  Transaction.fromBinary(rawTx).outputs.flatMap((o) => {
    const script = o.lockingScript.toBinary();
    const at = script[0] === OP.OP_FALSE ? 1 : 0;
    if (script[at] !== OP.OP_RETURN) return [];
    try {
      return Script.fromBinary(script.slice(at + 1)).chunks.flatMap((c) => (c.data?.length ? [c.data] : []));
    } catch {
      return [];
    }
  });

/** The document hashes a transaction seals: named as such in a bit-sign record (lib/seal-ceremony, nds-seal-record). */
const sealedHashes = (rawTx: number[]): string[] =>
  dataPushes(rawTx).flatMap((data) => {
    try {
      const j = JSON.parse(Utils.toUTF8(data)) as Record<string, unknown>;
      if (j?.protocol !== 'b0ase-bitsign') return [];
      return [j.signatureHash, j.docHash, j.documentHash, j.finalHash].flatMap((h) =>
        typeof h === 'string' && TXID.test(h) ? [h.toLowerCase()] : [],
      );
    } catch {
      return [];
    }
  });

/** The stamp bit-sign adds to a document AFTER hashing it (nds-seal-stamp.ts), in exactly its own form and no other. */
const stampOf = (txid: string) =>
  new RegExp(
    '<div class="nds-seal" data-seal-handle="[\\w.-]+" style="[^"<>]*"><span style="[^"<>]*">⛓ Sealed on Bitcoin</span> &middot; ' +
      '<span style="font-weight:600">\\$[\\w.-]+</span> &middot; \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d UTC &middot; tx ' +
      `<a href="https://whatsonchain\\.com/tx/${txid}" style="[^"<>]*">${txid}</a> &middot; ` +
      'sha-256 <code style="[^"<>]*">[0-9a-f]{64}</code></div>(?=<!--nds-seal-slot-->)',
  );
const EMPTY_STAMPS =
  /<div id="nds-seals" style="[^"<>]*"><div style="[^"<>]*">On-chain seals<\/div><!--nds-seal-slot--><\/div>/;

/** Every hash bit-sign can have sealed these bytes under: as they are, as it stores them (base64), as an image's URL. */
const digestsOf = (bytes: Uint8Array, txid: string): Set<string> => {
  const forms = [bytes];
  const text = new TextDecoder().decode(bytes);
  const before = text.replace(stampOf(txid), '');
  // A seal by the signer's own wallet also adds its signature to the mark, unseen, after hashing (nds-compose.ts).
  const unsigned = (html: string) => html.replace(/ data-sig-attestation="[0-9a-f]*"/g, '');
  if (before !== text)
    for (const html of [before, before.replace(EMPTY_STAMPS, '')])
      forms.push(new TextEncoder().encode(html), new TextEncoder().encode(unsigned(html)));
  return new Set(
    forms.flatMap((f) => {
      const b64 = Utils.toBase64(Array.from(f));
      return [sha256(f), sha256(b64), sha256(`data:image/png;base64,${b64}`)];
    }),
  );
};

/**
 * `bytes`: the document as fetched, once it is open. Sealed only when the hash of those bytes is the one a bit-sign
 * record on chain names. The hash bit-sign lists for the document can only take that away (when it is another), and
 * nothing in its metadata is ever used as a hash.
 */
export const checkVaultSeal = async (
  row: VaultItem,
  lookup: SealLookup,
  bytes?: Uint8Array,
): Promise<VaultSeal | null> => {
  const txid = onChainTxid(row)?.toLowerCase();
  if (!txid) return null;
  const read = (id: string) => lookup(id).catch(() => ({ state: 'unclear' as const }));
  const a = await read(txid);
  if (a.state !== 'found') return 'unchecked';
  if (!bytes?.length) return 'onChain';
  const listed = typeof row.payload_hash === 'string' && row.payload_hash ? row.payload_hash.toLowerCase() : null;
  const mine = [...digestsOf(bytes, txid)].filter((h) => listed === null || h === listed);
  if (!mine.length) return 'onChain';
  if (sealedHashes(a.rawTx).some((h) => mine.includes(h))) return 'sealed';
  // An image has its transaction's id drawn on it after it is sealed: a second record names the finished image's hash.
  const second = (row.metadata as { confirmationTxid?: unknown } | null | undefined)?.confirmationTxid;
  if (typeof second !== 'string' || !TXID.test(second)) return 'onChain';
  const b = await read(second.toLowerCase());
  return b.state === 'found' && sealedHashes(b.rawTx).some((h) => mine.includes(h)) ? 'sealed' : 'onChain';
};

/** The words for a row's seal. `seal` is undefined while it is being looked up. */
export const vaultSealLine = (row: VaultItem, seal: VaultSeal | undefined): string => {
  if (!onChainTxid(row)) return 'Not sealed';
  if (seal === 'sealed') return 'Sealed on chain';
  if (seal === 'onChain') return 'Recorded on chain';
  return seal === 'unchecked' ? 'Has a seal, not checked yet' : 'Checking its seal…';
};
