/**
 * Full on-chain history for an account from WhatsOnChain: every page of confirmed history plus the mempool,
 * for each of the account's addresses, then tx details 20 at a time. Paced under the free API's ~3 requests
 * a second, with backoff on 429. Labels from the wallet's own action log (listActions, all pages).
 */
import type { LocalInfo, RawTx } from './txHistory';
import { trailingP2pkh } from './historyEvents';
import { pubkeyFromScriptSig } from '../airdrops/sender';
import { actionNetSats, isSelfPay, SELF_PAY_QUERY, type ActionLike } from '../../utils/actionNet';

const WOC = 'https://api.whatsonchain.com/v1/bsv/main';
const PACE_MS = 350;

/** Tests only: scales every pause below (0 = no wait). The pauses themselves never change. */
let paceScale = 1;
export const __setWocPaceForTests = (scale = 1) => {
  paceScale = scale;
};
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms * paceScale));

export type Progress = { phase: string; done: number; total: number };

/** fetch with 429 / 5xx backoff (1 s, 2 s, 4 s, 8 s, 16 s). 404 → null. */
export const wocFetch = async (url: string, init?: RequestInit, apiKey?: string): Promise<unknown> => {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  if (apiKey) headers['woc-api-key'] = apiKey;
  let offline = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    let r: Response;
    try {
      r = await fetch(url, { ...init, headers });
      offline = false;
    } catch {
      // A network error, or WhatsOnChain's rate-limit page (sent without CORS headers, so the browser hides it).
      offline = true;
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (r.status === 429 || r.status >= 500) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    await sleep(apiKey ? 120 : PACE_MS);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`WhatsOnChain ${r.status}`);
    return r.json();
  }
  throw new Error(
    offline
      ? "Couldn't reach WhatsOnChain (network error or rate limit). Check your connection and try again."
      : 'WhatsOnChain is busy. Try again in a minute.',
  );
};

type HistPage = { result?: { tx_hash: string; height?: number }[]; nextPageToken?: string };

/** Every txid that touched this address (all pages + unconfirmed). */
export const addressTxids = async (address: string, apiKey?: string, onPage?: (n: number) => void) => {
  const out = new Set<string>();
  let token = '';
  for (let page = 0; page < 500; page++) {
    const url = `${WOC}/address/${address}/confirmed/history?limit=1000${token ? `&token=${encodeURIComponent(token)}` : ''}`;
    const p = (await wocFetch(url, undefined, apiKey)) as HistPage | null;
    for (const r of p?.result ?? []) out.add(r.tx_hash);
    onPage?.(out.size);
    if (!p?.nextPageToken) break;
    token = p.nextPageToken;
  }
  const u = (await wocFetch(`${WOC}/address/${address}/unconfirmed/history`, undefined, apiKey)) as HistPage | null;
  for (const r of u?.result ?? []) out.add(r.tx_hash);
  return out;
};

export type WocTx = {
  txid: string;
  time?: number;
  blocktime?: number;
  blockheight?: number;
  confirmations?: number;
  vin: { txid?: string; vout?: number; coinbase?: string; scriptSig?: { hex?: string } }[];
  vout: { n: number; value: number; scriptPubKey?: { hex?: string; addresses?: string[] } }[];
};

export const toRawTx = (t: WocTx): RawTx => ({
  txid: t.txid,
  time: t.blocktime || t.time || undefined,
  blockHeight: t.blockheight || undefined,
  confirmations: t.confirmations ?? 0,
  vin: t.vin.map((i) => {
    if (i.coinbase) return { coinbase: i.coinbase };
    const pubkey = pubkeyFromScriptSig(i.scriptSig?.hex);
    return pubkey ? { txid: i.txid, vout: i.vout, pubkey } : { txid: i.txid, vout: i.vout };
  }),
  vout: t.vout.map((o) => {
    const hex = o.scriptPubKey?.hex ?? '';
    const listed = o.scriptPubKey?.addresses ?? [];
    // WhatsOnChain leaves `addresses` empty for an inscription wrapped round a P2PKH (1Sat ordinals and tokens).
    const inner = listed.length ? null : trailingP2pkh(hex);
    return {
      n: o.n,
      sats: Math.round(o.value * 100_000_000),
      addresses: inner ? [inner] : listed,
      // Enough for a BSV-20/21 inscription's JSON and the OrdLock prefix (historyEvents.ts). OP_RETURN data
      // (an airdrop note, airdrops/note.ts: up to 280 characters) is kept whole, up to 4,000 hex chars.
      script: /^(006a|6a)/i.test(hex) ? hex.slice(0, 4000) : hex.slice(0, 1200),
    };
  }),
});

/** Tx details, 20 per request (the WhatsOnChain bulk limit). */
export const fetchTxs = async (txids: string[], apiKey?: string, onProgress?: (done: number) => void) => {
  const out: RawTx[] = [];
  for (let i = 0; i < txids.length; i += 20) {
    const chunk = txids.slice(i, i + 20);
    const list = (await wocFetch(
      `${WOC}/txs`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txids: chunk }) },
      apiKey,
    )) as (WocTx & { error?: string })[] | null;
    for (const t of list ?? []) if (t && t.txid && Array.isArray(t.vout)) out.push(toRawTx(t));
    onProgress?.(Math.min(txids.length, i + 20));
  }
  return out;
};

/** Daily BSV/USD from WhatsOnChain; empty on failure (the caller falls back to today's rate). */
export const fetchDailyRates = async (fromSec: number, toSec: number, apiKey?: string) => {
  const out: { time: number; rate: number }[] = [];
  // Ask in yearly windows so a long history is not one huge request.
  for (let f = fromSec; f < toSec; f += 365 * 86400) {
    try {
      const list = (await wocFetch(
        `${WOC}/exchangerate/historical?from=${f}&to=${Math.min(toSec, f + 365 * 86400)}`,
        undefined,
        apiKey,
      )) as { time: number; rate: number }[] | null;
      if (Array.isArray(list)) out.push(...list);
    } catch {
      /* price is a nice-to-have */
    }
  }
  return out;
};

type ListActions = (args: {
  labels: string[];
  includeLabels?: boolean;
  includeInputs?: boolean;
  includeOutputs?: boolean;
  limit?: number;
  offset?: number;
}) => Promise<{
  totalActions: number;
  actions: ({ txid: string; description?: string; labels?: string[]; status?: string } & ActionLike)[];
}>;

const PAGE = 1000;

/** Every action the wallet logged (description + labels), by txid. Never throws. */
export const fetchLocalInfo = async (listActions: ListActions | undefined) => {
  const m = new Map<string, LocalInfo>();
  if (!listActions) return m;
  try {
    for (let offset = 0; offset < 100_000; offset += PAGE) {
      const r = await listActions({ labels: [], includeLabels: true, limit: PAGE, offset });
      for (const a of r.actions)
        m.set(a.txid, {
          description: a.description,
          labels: a.labels,
          ...(typeof a.satoshis === 'number' ? { satoshis: a.satoshis } : {}),
          ...(a.status ? { status: a.status } : {}),
        });
      if (r.actions.length < PAGE || offset + PAGE >= r.totalActions) break;
    }
  } catch {
    /* labels are a nice-to-have */
  }
  // Payments to self (utils/actionNet.ts; P0, 11 Nov 2026): only the 'paymail'-labelled actions, with their inputs and
  // outputs, in a second query of their own. The full list above stays without outputs.
  try {
    for (let offset = 0; offset < 100_000; offset += PAGE) {
      const r = await listActions({ ...SELF_PAY_QUERY, limit: PAGE, offset });
      for (const a of r.actions) {
        const had = m.get(a.txid);
        const satoshis = actionNetSats(a);
        if (had && isSelfPay(a) && typeof satoshis === 'number') m.set(a.txid, { ...had, satoshis });
      }
      if (r.actions.length < PAGE || offset + PAGE >= r.totalActions) break;
    }
  } catch {
    /* the reported figures stand */
  }
  return m;
};

/**
 * BSV-21 symbols for token ids, from the GorillaPool 1Sat indexer (best effort; ids left out on failure).
 * BSV-20 ticks are their own name.
 */
export const fetchTokenSymbols = async (ids: string[]) => {
  const m = new Map<string, { sym?: string; dec?: number }>();
  for (const id of ids.filter((x) => /^[0-9a-f]{64}_\d+$/.test(x)).slice(0, 60)) {
    try {
      const r = await fetch(`https://ordinals.gorillapool.io/api/bsv20/id/${id}`);
      if (!r.ok) continue;
      const j = (await r.json()) as { sym?: string; dec?: number };
      m.set(id, { sym: j.sym, dec: typeof j.dec === 'number' ? j.dec : undefined });
    } catch {
      /* names are a nice-to-have */
    }
  }
  return m;
};

/**
 * The whole history: txids for each address, then the txs. `extraTxids` (the wallet's own action log) adds txs
 * the address index can miss, e.g. an inscription output it does not file under the address.
 */
export const fetchAccountTxs = async (
  addresses: string[],
  apiKey: string | undefined,
  onProgress: (p: Progress) => void,
  extraTxids: Iterable<string> = [],
) => {
  const all = new Set<string>(extraTxids);
  for (let i = 0; i < addresses.length; i++) {
    onProgress({
      phase: `Finding transactions (address ${i + 1} of ${addresses.length})`,
      done: i,
      total: addresses.length,
    });
    const ids = await addressTxids(addresses[i], apiKey, (n) =>
      onProgress({
        phase: `Finding transactions (address ${i + 1} of ${addresses.length}: ${n})`,
        done: i,
        total: addresses.length,
      }),
    );
    ids.forEach((t) => all.add(t));
  }
  const ids = [...all];
  onProgress({ phase: 'Loading transactions', done: 0, total: ids.length });
  return fetchTxs(ids, apiKey, (done) => onProgress({ phase: 'Loading transactions', done, total: ids.length }));
};
