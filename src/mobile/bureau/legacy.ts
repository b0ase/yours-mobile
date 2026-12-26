import { Utils } from '@bsv/sdk';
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
 * A bit-sign seal, looked up. bit-sign writes the document's SHA-256 into its seal transaction (its txCarriesDocumentHash),
 * and lists the same hash with the document.
 *
 *   sealed    the transaction is on chain and carries this document's hash, as bit-sign lists it
 *   onChain   the transaction is on chain, without a hash the list gave us to compare
 *   notFound  no such transaction
 *   noAnswer  the chain could not be asked
 */
export type VaultSeal = 'sealed' | 'onChain' | 'notFound' | 'noAnswer';

/** Where bit-sign keeps a document's hash: the row's own, or the one sealed before the seal was drawn on the document. */
const hashesOf = (row: VaultItem): string[] => {
  const m = (row.metadata ?? {}) as Record<string, unknown>;
  return [row.payload_hash, m.preInscriptionHash, m.docHash, m.documentHash]
    .filter((h): h is string => typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h))
    .map((h) => h.toLowerCase());
};

export const checkVaultSeal = async (row: VaultItem, lookup: SealLookup): Promise<VaultSeal | null> => {
  const txid = onChainTxid(row);
  if (!txid) return null;
  const a = await lookup(txid).catch(() => ({ state: 'unclear' as const }));
  if (a.state !== 'found') return a.state === 'unknown' ? 'notFound' : 'noAnswer';
  const hex = Utils.toHex(a.rawTx);
  // As bytes, or as text inside the seal's JSON.
  return hashesOf(row).some((h) => hex.includes(h) || hex.includes(Utils.toHex(Utils.toArray(h, 'utf8'))))
    ? 'sealed'
    : 'onChain';
};

/** The words for a row's seal. `seal` is undefined while it is being looked up. */
export const vaultSealLine = (row: VaultItem, seal: VaultSeal | undefined): string => {
  if (!onChainTxid(row)) return 'Not sealed';
  if (seal === 'sealed') return 'Sealed on chain';
  if (seal === 'onChain') return 'Recorded on chain';
  if (seal === 'notFound') return 'Seal not found on chain';
  return seal === 'noAnswer' ? 'Has a seal. Couldn’t reach the chain to check it' : 'Checking its seal…';
};
