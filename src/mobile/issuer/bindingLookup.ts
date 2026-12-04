import { Transaction, type Script } from '@bsv/sdk';
import { BCHAT_PRIMARY_ORIGIN } from '../../services/bchatOrigin';
import type { Fetch } from '../names/names';
import { normTokenId } from './issuer';

/**
 * Finding the token-id binding (tokenBinding.ts) for a token someone else may have minted. bit-sign's issuer
 * registry only POINTS at the binding transaction: it is fetched from a public source, must hash to the txid asked
 * for, and its statements are then checked by verifyBoundIssue. Nothing the registry says makes a token verified.
 */
export const WOC_TX_HEX = (txid: string) => `https://api.whatsonchain.com/v1/bsv/main/tx/${txid}/hex`;
export const REGISTRY = `${BCHAT_PRIMARY_ORIGIN}/api/bitsign/issuers`;
/** How many binding pointers from one registry row are fetched. */
const MAX_POINTERS = 3;

export type RegistryRow = {
  handle?: string | null;
  kyc_verified?: boolean;
  identity_key?: string;
  verified?: boolean;
  binding?: unknown;
  binding_txid?: unknown;
};

export interface Bindings {
  row: RegistryRow | null;
  /** Statements from the binding transactions, unchecked. */
  scripts: Script[];
  /** False: a lookup failed, so "no binding" cannot be concluded. */
  complete: boolean;
}

/** The binding txids a registry row points at: `binding_txid`, or `binding` as a txid / outpoint / `{ txid }`. */
export function bindingTxids(row: RegistryRow | null): string[] {
  if (!row) return [];
  const b = row.binding as Record<string, unknown> | string | null | undefined;
  const from =
    b && typeof b === 'object' ? [b.txid, b.tx_id, b.binding_txid, b.bindingTxid, b.outpoint] : ([b] as unknown[]);
  const ids = [row.binding_txid, ...from].flatMap((v) => {
    const m = typeof v === 'string' ? /^([0-9a-f]{64})(?:[_.]\d{1,6})?$/i.exec(v) : null;
    return m ? [m[1].toLowerCase()] : [];
  });
  return [...new Set(ids)].slice(0, MAX_POINTERS);
}

async function registryRow(f: Fetch, tokenId: string): Promise<{ row: RegistryRow | null; reached: boolean }> {
  try {
    const r = await f(`${REGISTRY}/${tokenId}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return { row: null, reached: r.status === 404 };
    const j = (await r.json()) as { issuer?: RegistryRow };
    return { row: j?.issuer ?? null, reached: true };
  } catch {
    return { row: null, reached: false };
  }
}

type Run = <T>(fn: () => Promise<T>) => Promise<T>;

export async function findBindings(f: Fetch, tokenId: string, run: Run = (fn) => fn()): Promise<Bindings> {
  const { row, reached } = await registryRow(f, normTokenId(tokenId));
  const scripts: Script[] = [];
  let complete = reached;
  for (const txid of bindingTxids(row)) {
    try {
      const hex = await run(async () => {
        const r = await f(WOC_TX_HEX(txid), { signal: AbortSignal.timeout(12_000) });
        if (!r.ok) throw new Error(`tx ${r.status}`);
        return (await r.text()).trim();
      });
      const tx = Transaction.fromHex(hex);
      if (tx.id('hex') !== txid) throw new Error('wrong transaction');
      scripts.push(...tx.outputs.map((o) => o.lockingScript));
    } catch {
      complete = false;
    }
  }
  return { row, scripts, complete };
}
