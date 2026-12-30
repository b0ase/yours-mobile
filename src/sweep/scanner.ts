/**
 * Legacy address scanner — adapted from 1sat-stack sweep UI scanner.
 * Two-phase approach: SSE sync first, then txo.search with events for proper categorization.
 */
import type { OneSatServices } from '@1sat/client';
import type { IndexedOutput } from '@1sat/types';
import { isRunJig, JIG_DUST, runOrUnknownTxids } from './runGuard';

export interface EnrichedOrdinal extends IndexedOutput {
  origin?: string;
  contentType?: string;
  name?: string;
}

export interface TokenBalance {
  tokenId: string;
  symbol?: string;
  decimals: number;
  /** Sum of `amounts`: what a sweep of `outputs` moves. */
  totalAmount: bigint;
  /** Outputs whose amount was read: the only ones a sweep spends. */
  outputs: IndexedOutput[];
  /** Each output's own amount, by outpoint as the indexer wrote it. A sweep passes these per input, never the total. */
  amounts: Map<string, bigint>;
  /** BSV-21 outputs whose amount could not be read. Shown as found, never swept (we never guess an amount). */
  unknown: IndexedOutput[];
  isActive: boolean;
}

export interface ScannedAssets {
  funding: IndexedOutput[];
  ordinals: EnrichedOrdinal[];
  opnsNames: EnrichedOrdinal[];
  bsv21Tokens: TokenBalance[];
  bsv20Tokens: IndexedOutput[];
  locked: IndexedOutput[];
  /** Run NFTs (jigs, e.g. a RelayX collection): never swept or spent as sats (runGuard.ts). */
  runJigs: IndexedOutput[];
  /** Coins above 1 sat with something inscribed on them: spending one as BSV loses it, so never swept. */
  inscribed: IndexedOutput[];
  totalBsv: number;
  /** The index stopped before it said it had finished with the address: this is what was found, maybe not all of it. */
  incomplete?: boolean;
}

export interface ScanProgress {
  phase: string;
  detail?: string;
}

function getEvent(events: string[], prefix: string): string | undefined {
  const e = events.find((ev) => ev.startsWith(prefix));
  return e ? e.slice(prefix.length) : undefined;
}

function getEvents(events: string[], prefix: string): string[] {
  return events.filter((e) => e.startsWith(prefix)).map((e) => e.slice(prefix.length));
}

/** The indexer says something is inscribed on this output (now or where it came from). Plain coins have none of these. */
export const hasInscription = (events: readonly string[]): boolean =>
  events.some((e) => e === 'insc' || e.startsWith('origin:') || /^type:[^/]+\/./.test(e));

function enrichOrdinal(out: IndexedOutput): EnrichedOrdinal {
  const events = out.events ?? [];
  const origin = getEvent(events, 'origin:');
  const types = getEvents(events, 'type:');
  const contentType = types.find((t) => t.includes('/')) ?? types[0];
  const name = getEvent(events, 'name:');
  return { ...out, origin, contentType, name };
}

/** A positive whole token amount, or undefined (missing, malformed, zero or negative). */
function parseAmount(v: unknown): bigint | undefined {
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'bigint') return undefined;
  try {
    const n = BigInt(v);
    return n > 0n ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An output's BSV-21 amount. api.1sat.app puts it in the bsv21 tag data (`data.bsv21.amt`, returned when the search
 * asks for `tags: ['bsv21']`); older responses carried an `amt:` event. Undefined when neither is readable.
 */
export function bsv21Amount(out: IndexedOutput): bigint | undefined {
  const bsv21 = out.data?.bsv21;
  const fromData = bsv21 && typeof bsv21 === 'object' ? parseAmount((bsv21 as { amt?: unknown }).amt) : undefined;
  return fromData ?? parseAmount(getEvent(out.events ?? [], 'amt:'));
}

const BATCH = 50;

export async function groupBsv21Tokens(outputs: IndexedOutput[], services: OneSatServices): Promise<TokenBalance[]> {
  const groups = new Map<string, IndexedOutput[]>();
  const amounts = new Map<string, bigint>();

  for (const out of outputs) {
    const tokenId = getEvent(out.events ?? [], 'bsv21:');
    if (!tokenId) continue;
    const group = groups.get(tokenId) ?? [];
    group.push(out);
    groups.set(tokenId, group);
    const amt = bsv21Amount(out);
    if (amt !== undefined) amounts.set(out.outpoint, amt);
  }

  if (groups.size === 0) return [];

  // Last resort for outputs the search returned without an amount: look each one up with its bsv21 data.
  const missing = [...groups.values()].flat().filter((o) => !amounts.has(o.outpoint));
  for (let i = 0; i < missing.length; i += BATCH) {
    const chunk = missing.slice(i, i + BATCH);
    const got = await services.txo
      .getBatch(
        chunk.map((o) => o.outpoint),
        { tags: ['bsv21'] },
      )
      .catch(() => null);
    chunk.forEach((o, k) => {
      const amt = got?.[k] ? bsv21Amount(got[k]) : undefined;
      if (amt !== undefined) amounts.set(o.outpoint, amt);
    });
  }

  const tokenIds = [...groups.keys()];
  let details: Array<{
    tokenId: string;
    token?: { sym?: string; dec?: string; icon?: string };
    status?: { is_active?: boolean };
  }> = [];
  try {
    details = await services.bsv21.lookupTokens(tokenIds);
  } catch {
    // BSV21 service may not be available
  }

  const detailMap = new Map(details.map((d) => [d.tokenId, d]));
  const balances: TokenBalance[] = [];

  for (const [tokenId, group] of groups) {
    const detail = detailMap.get(tokenId);
    const known = group.filter((o) => amounts.has(o.outpoint));
    const own = new Map(known.map((o) => [o.outpoint, amounts.get(o.outpoint)!]));
    balances.push({
      tokenId,
      symbol: detail?.token?.sym,
      decimals: Number(detail?.token?.dec ?? 0),
      totalAmount: [...own.values()].reduce((a, b) => a + b, 0n),
      outputs: known,
      amounts: own,
      unknown: group.filter((o) => !amounts.has(o.outpoint)),
      isActive: detail?.status?.is_active ?? false,
    });
  }
  return balances;
}

/** Join token balances (several addresses, or several scans) by token id. */
export function mergeTokenBalances(all: readonly TokenBalance[]): TokenBalance[] {
  const by = new Map<string, TokenBalance>();
  for (const t of all) {
    const prev = by.get(t.tokenId);
    by.set(
      t.tokenId,
      prev
        ? {
            ...prev,
            symbol: prev.symbol ?? t.symbol,
            isActive: prev.isActive || t.isActive,
            totalAmount: prev.totalAmount + t.totalAmount,
            outputs: [...prev.outputs, ...t.outputs],
            amounts: new Map([...prev.amounts, ...t.amounts]),
            unknown: [...prev.unknown, ...t.unknown],
          }
        : { ...t, outputs: [...t.outputs], amounts: new Map(t.amounts), unknown: [...t.unknown] },
    );
  }
  return [...by.values()];
}

/** Sweep inputs for one token: each input carries its own output's amount (sweepBsv21 sums them). */
export function bsv21SweepInputs<T extends { outpoint: string }>(
  token: Pick<TokenBalance, 'tokenId' | 'amounts'>,
  inputs: readonly T[],
): Array<T & { tokenId: string; amount: string }> {
  const key = (op: string) => op.replace('_', '.');
  const by = new Map([...token.amounts].map(([op, amt]) => [key(op), amt]));
  return inputs.flatMap((i) => {
    const amt = by.get(key(i.outpoint));
    return amt === undefined ? [] : [{ ...i, tokenId: token.tokenId, amount: amt.toString() }];
  });
}

function categorizeOutputs(
  outputs: IndexedOutput[],
  services: OneSatServices,
): Promise<ScannedAssets> & { sync: Promise<ScannedAssets> } {
  const funding: IndexedOutput[] = [];
  const rawOrdinals: IndexedOutput[] = [];
  const opnsRaw: IndexedOutput[] = [];
  const bsv21Raw: IndexedOutput[] = [];
  const bsv20Tokens: IndexedOutput[] = [];
  const locked: IndexedOutput[] = [];
  const runJigs: IndexedOutput[] = [];
  const inscribed: IndexedOutput[] = [];

  for (const out of outputs) {
    const events = out.events ?? [];
    const sats = out.satoshis ?? 0;

    if (events.some((e) => e.startsWith('bsv21:'))) {
      bsv21Raw.push(out);
      continue;
    }

    if (events.some((e) => e.startsWith('lock:'))) {
      locked.push(out);
      continue;
    }

    if (events.some((e) => e === 'type:application/bsv-20' || e === 'type:Token')) {
      bsv20Tokens.push(out);
      continue;
    }

    // Before any sats rule: a Run jig spent as BSV is destroyed.
    if (isRunJig(out)) {
      runJigs.push(out);
      continue;
    }

    if (sats === 1) {
      if (events.some((e) => e === 'type:application/op-ns')) {
        opnsRaw.push(out);
      } else {
        rawOrdinals.push(out);
      }
      continue;
    }

    if (sats > 1) (hasInscription(events) ? inscribed : funding).push(out);
  }

  // Run jigs of other sizes (1 or 546 sats): check each source tx for the Run marker; hold back unreadable ones.
  const txidOf = (o: IndexedOutput) => o.outpoint.split(/[._]/)[0];
  const dust = [...funding, ...rawOrdinals].filter((o) => JIG_DUST.has(o.satoshis ?? 0));
  const checked = runOrUnknownTxids(dust.map(txidOf), (t) => services.beef.getRawTx(t)).then((bad) => {
    const keep = (list: IndexedOutput[]) => {
      const kept = list.filter((o) => !(JIG_DUST.has(o.satoshis ?? 0) && bad.has(txidOf(o))));
      runJigs.push(...list.filter((o) => !kept.includes(o)));
      return kept;
    };
    funding.splice(0, funding.length, ...keep(funding));
    rawOrdinals.splice(0, rawOrdinals.length, ...keep(rawOrdinals));
  });

  const result = Promise.all([groupBsv21Tokens(bsv21Raw, services), checked]).then(([bsv21Tokens]) => ({
    funding,
    ordinals: rawOrdinals.map(enrichOrdinal),
    opnsNames: opnsRaw.map(enrichOrdinal),
    bsv21Tokens,
    bsv20Tokens,
    locked,
    runJigs,
    inscribed,
    totalBsv: funding.reduce((sum, o) => sum + (o.satoshis ?? 0), 0),
  }));

  return Object.assign(result, { sync: result });
}

export async function scanAddress(
  services: OneSatServices,
  address: string,
  onProgress?: (p: ScanProgress) => void,
): Promise<ScannedAssets> {
  // Phase 1: Trigger owner sync via SSE stream
  onProgress?.({ phase: 'sync', detail: 'Syncing address...' });
  // Only a stream that says it is done has read the address: one that errors, or just ends (a dropped connection), hasn't.
  let read = false;
  for await (const event of services.owner.getTxos(address, { refresh: true, limit: 1 })) {
    if (event.type === 'sync') {
      const p = event.data as { phase?: string; processed?: number; total?: number };
      onProgress?.({
        phase: 'sync',
        detail: `${p.phase ?? 'syncing'}: ${p.processed ?? 0}/${p.total ?? '?'}`,
      });
    } else if (event.type === 'done' || event.type === 'error') {
      read = event.type === 'done';
      break;
    }
  }

  // Phase 2: Search for all unspent outputs with events
  onProgress?.({ phase: 'search', detail: 'Searching for assets...' });
  // `tags: ['bsv21']` returns each token output's amount in data.bsv21.amt; the indexer no longer emits an amt: event.
  const found = (await services.txo.search(`own:${address}`, {
    unspent: true,
    events: true,
    sats: true,
    limit: 0,
    tags: ['bsv21'],
  })) as IndexedOutput[] | null;
  // The indexer answers null, not [], for an address it has nothing for (every new wallet's). That is "empty" only when it
  // has just read the address: one it couldn't read is an error, never a clean "nothing here".
  if (!found?.length && !read) throw new Error('An address couldn’t be read right now. Try again in a moment.');
  const allOutputs = found ?? [];

  // Phase 3: Categorize
  onProgress?.({ phase: 'categorize', detail: 'Categorizing assets...' });
  const assets = await categorizeOutputs(allOutputs, services);
  return read ? assets : { ...assets, incomplete: true };
}

const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** What a screen says of addresses that were not read, or only in part. */
export const unreadLine = (unread: readonly { label?: string; address: string }[]): string =>
  `Couldn’t fully read: ${unread
    .map((u) => (u.label ? `${u.label} (${shortAddress(u.address)})` : shortAddress(u.address)))
    .join(', ')}. There may be more there.`;

export async function scanAddresses(
  services: OneSatServices,
  addresses: string[],
  onProgress?: (p: ScanProgress) => void,
): Promise<ScannedAssets> {
  const unique = [...new Set(addresses)];
  const allResults: ScannedAssets[] = [];

  for (const addr of unique) {
    onProgress?.({ phase: 'sync', detail: `Scanning ${addr.slice(0, 8)}...` });
    allResults.push(await scanAddress(services, addr, onProgress));
  }

  return {
    funding: allResults.flatMap((r) => r.funding),
    ordinals: allResults.flatMap((r) => r.ordinals),
    opnsNames: allResults.flatMap((r) => r.opnsNames),
    bsv21Tokens: mergeTokenBalances(allResults.flatMap((r) => r.bsv21Tokens)),
    bsv20Tokens: allResults.flatMap((r) => r.bsv20Tokens),
    locked: allResults.flatMap((r) => r.locked),
    runJigs: allResults.flatMap((r) => r.runJigs),
    inscribed: allResults.flatMap((r) => r.inscribed),
    totalBsv: allResults.reduce((sum, r) => sum + r.totalBsv, 0),
    ...(allResults.some((r) => r.incomplete) ? { incomplete: true } : {}),
  };
}
