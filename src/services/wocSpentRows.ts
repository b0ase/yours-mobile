/**
 * WhatsOnChain's answer about many coins at once (POST /utxos/spent). Each row names its coin: with a spender, spent;
 * with none, unspent; and one whose transaction or output it has never seen comes back "spent" by its own txid with the
 * status "Unknown UTXO" (checked against it, 30 Dec 2026). One with an error, no row, or two different rows is left out.
 */
import type { SpendState } from './unsentExpiry';

export type ManyAnswer = SpendState | { state: 'spent'; by: string; confirmed: boolean } | { state: 'unknown' };
type Row = {
  utxo?: { txid?: unknown; vout?: unknown };
  spentIn?: { txid?: unknown; status?: unknown } | null;
  error?: unknown;
};
const TXID = /^[0-9a-f]{64}$/;

/** `ask`: the coins asked about ("txid.vout"); rows for any other are ignored. */
export function readSpentRows(rows: unknown, ask: readonly string[]): Map<string, ManyAnswer> {
  const out = new Map<string, ManyAnswer>();
  const twice = new Set<string>();
  const say = (op: string, s: ManyAnswer) => {
    const had = out.get(op);
    if (had && JSON.stringify(had) !== JSON.stringify(s)) twice.add(op);
    out.set(op, s);
  };
  for (const row of Array.isArray(rows) ? (rows as Row[]) : []) {
    const op = `${String(row?.utxo?.txid).toLowerCase()}.${String(row?.utxo?.vout)}`;
    if (!ask.includes(op) || row.error) continue;
    if (row.spentIn == null) {
      say(op, { state: 'unspent' });
      continue;
    }
    const by = String(row.spentIn.txid ?? '').toLowerCase();
    if (/unknown/i.test(String(row.spentIn.status ?? '')) || by === op.slice(0, 64)) say(op, { state: 'unknown' });
    else if (TXID.test(by)) say(op, { state: 'spent', by, confirmed: row.spentIn.status === 'confirmed' });
  }
  for (const op of twice) out.delete(op); // two answers for one coin are none
  return out;
}
