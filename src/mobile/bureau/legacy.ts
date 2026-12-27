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
 * What a bit-sign document's record on chain shows. The record is a line of JSON anyone can write: it carries no
 * signature, so there is no issuer to check. A matching hash proves one thing, that this exact document was recorded.
 * It never says who recorded it or that the signatures drawn on it are real, and no words here may claim so.
 *
 *   exact     the document as shown here is, byte for byte, one its record names
 *   onChain   the transaction is on chain; the document itself doesn't match it, or wasn't compared
 *   unchecked no such transaction was found, or the chain could not be asked
 */
export type VaultSeal = 'exact' | 'onChain' | 'unchecked';
export type VaultCheck = {
  seal: VaultSeal;
  /** 'exact' only: the bytes whose hash matched. Show these and no others: a stamp added after hashing isn't in them. */
  shown?: Uint8Array;
  /** 'exact' only: the record, in its writer's own words (not checked). */
  record?: { txid: string; name: string; at: string };
};

const HEX64 = /^[0-9a-f]{64}$/i;
const sha256 = (data: Uint8Array | string) =>
  Utils.toHex(Hash.sha256(typeof data === 'string' ? Utils.toArray(data, 'utf8') : Array.from(data)));

/** The data pushes of a transaction's OP_RETURN outputs. Nothing else in a transaction is a record. */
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

type BitSignRecord = Record<string, unknown> & { type: string };
const recordsIn = (rawTx: number[]): BitSignRecord[] =>
  dataPushes(rawTx).flatMap((data) => {
    try {
      const j = JSON.parse(Utils.toUTF8(data)) as BitSignRecord | null;
      return j?.protocol === 'b0ase-bitsign' && typeof j.type === 'string' ? [j] : [];
    } catch {
      return [];
    }
  });

/** Where each kind of record that seals a document puts the document's hash. No other kind seals one. */
const HASH_FIELD: Record<string, string> = {
  signature_registration: 'signatureHash',
  nds_field_seal: 'docHash',
  document_seal: 'documentHash',
  document_signature: 'documentHash',
  envelope_signing: 'documentHash',
};
const hashIn = (r: BitSignRecord, field: string | undefined): string | null => {
  const h = field ? r[field] : undefined;
  return typeof h === 'string' && HEX64.test(h) ? h.toLowerCase() : null;
};

/** A short line from a record, for showing: plain characters only. */
const plain = (v: unknown) => (typeof v === 'string' ? v.replace(/[^\w.:@$ +-]/g, '').slice(0, 40) : '');
const shownRecord = (txid: string, r: BitSignRecord) => ({
  txid,
  name: plain(r.ownerName ?? r.signerHandle ?? r.signerName),
  at: plain(r.createdAt ?? r.confirmedAt ?? r.signedAt ?? r.timestamp ?? r.ts),
});

/**
 * The stamp bit-sign adds to an HTML document AFTER hashing it (injectSealStamp in its nds-seal-stamp.ts), literally:
 * only who, when and the document hash vary. It is taken out before hashing and is then not shown either.
 */
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stampOf = (txid: string) =>
  new RegExp(
    literal('<div class="nds-seal" data-seal-handle="') +
      '([\\w.-]{1,64})' +
      literal(
        '" style="margin:6px 0;padding:10px 14px;border:1px solid #d4d4d8;border-radius:8px;font:12px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#3f3f46;background:#fafafa;overflow-wrap:anywhere"><span style="font-weight:700;color:#16a34a">⛓ Sealed on Bitcoin</span> &middot; <span style="font-weight:600">$',
      ) +
      '\\1' +
      literal('</span> &middot; ') +
      '\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d' +
      literal(
        ` UTC &middot; tx <a href="https://whatsonchain.com/tx/${txid}" style="color:#2563eb;text-decoration:none;word-break:break-all">${txid}</a> &middot; sha-256 <code style="font-size:11px;word-break:break-all">`,
      ) +
      '[0-9a-f]{64}' +
      literal('</code></div>') +
      '(?=<!--nds-seal-slot-->)',
  );
const EMPTY_STAMPS =
  '<div id="nds-seals" style="margin-top:28px;padding-top:12px;border-top:2px solid #18181b"><div style="font:700 11px/1.4 -apple-system,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#71717a;margin-bottom:8px">On-chain seals</div><!--nds-seal-slot--></div>';

const PNG = [0x89, 0x50, 0x4e, 0x47];
const isPng = (b: Uint8Array) => PNG.every((v, i) => b[i] === v);

/**
 * Every hash bit-sign can have recorded this document under, each with the bytes it is the hash of: as they are, as it
 * stores them (base64 text) and, an image, as its data URL. A stamped document also without its stamp.
 */
const formsOf = (bytes: Uint8Array, txid: string): Map<string, Uint8Array> => {
  const forms = [bytes];
  const text = new TextDecoder().decode(bytes);
  const before = text.replace(stampOf(txid), '');
  // A seal by the signer's own wallet also adds its signature to the mark, unseen, after hashing (nds-compose.ts).
  const unsigned = (html: string) => html.replace(/ data-sig-attestation="[0-9a-f]*"/g, '');
  if (before !== text)
    for (const html of [before, before.replace(EMPTY_STAMPS, '')])
      forms.push(new TextEncoder().encode(html), new TextEncoder().encode(unsigned(html)));
  const out = new Map<string, Uint8Array>();
  for (const f of forms) {
    const b64 = Utils.toBase64(Array.from(f));
    for (const h of [sha256(f), sha256(b64), ...(isPng(f) ? [sha256(`data:image/png;base64,${b64}`)] : [])])
      if (!out.has(h)) out.set(h, f);
  }
  return out;
};

/**
 * `bytes`: the document as fetched, once it is open. The hash bit-sign lists for it can only take a match away (when it
 * is another), and nothing in its metadata is ever used as a hash.
 */
export const checkVaultSeal = async (
  row: VaultItem,
  lookup: SealLookup,
  bytes?: Uint8Array,
): Promise<VaultCheck | null> => {
  const txid = onChainTxid(row)?.toLowerCase();
  if (!txid) return null;
  const read = (id: string) => lookup(id).catch(() => ({ state: 'unclear' as const }));
  const a = await read(txid);
  if (a.state !== 'found') return { seal: 'unchecked' };
  if (!bytes?.length) return { seal: 'onChain' };
  const listed = typeof row.payload_hash === 'string' && row.payload_hash ? row.payload_hash.toLowerCase() : null;
  const forms = formsOf(bytes, txid);
  /** The bytes a record's hash is of. */
  const named = (h: string | null) => (h && (listed === null || h === listed) ? forms.get(h) : undefined);
  const first = recordsIn(a.rawTx);
  for (const r of first) {
    const shown = named(hashIn(r, HASH_FIELD[r.type]));
    if (shown) return { seal: 'exact', shown, record: shownRecord(txid, r) };
  }
  // An image has its transaction's id drawn on it after it is sealed. A second record, naming what the first one sealed,
  // gives the finished image's hash.
  const second = (row.metadata as { confirmationTxid?: unknown } | null | undefined)?.confirmationTxid;
  if (!isPng(bytes) || typeof second !== 'string' || !HEX64.test(second)) return { seal: 'onChain' };
  const sealed = new Set(first.map((r) => hashIn(r, HASH_FIELD[r.type])).filter((h) => h !== null));
  const b = await read(second.toLowerCase());
  if (b.state === 'found')
    for (const r of recordsIn(b.rawTx)) {
      const was = hashIn(r, 'preInscriptionHash');
      if (r.type !== 'document_seal_confirmation' || !was || !sealed.has(was)) continue;
      const shown = named(hashIn(r, 'finalHash'));
      if (shown) return { seal: 'exact', shown, record: shownRecord(second.toLowerCase(), r) };
    }
  return { seal: 'onChain' };
};

/** The words for a row's record. `seal` is undefined while it is being looked up. */
export const vaultSealLine = (row: VaultItem, seal: VaultSeal | undefined): string => {
  if (!onChainTxid(row)) return 'Not on chain';
  if (seal === 'exact') return 'This exact document is recorded on chain';
  if (seal === 'onChain') return 'Has a record on chain';
  return seal === 'unchecked' ? 'Has a record, not checked yet' : 'Checking its record on chain…';
};

/** The line under an opened document. */
export const vaultSealNote = (check: VaultCheck | null): string => {
  if (!check || check.seal === 'unchecked') return '';
  if (check.seal === 'onChain')
    return 'We couldn’t match this document to it, so any seal shown in the document is the document’s own word.';
  const { name = '', at = '' } = check.record ?? {};
  const says = [name, at].filter(Boolean).join(', ');
  return `${says ? `The record says: ${says}. ` : ''}It doesn’t prove who recorded it or that the signatures are genuine.`;
};
