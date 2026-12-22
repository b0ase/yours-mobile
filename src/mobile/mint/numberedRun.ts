/**
 * Numbered copies (RB, 22 Dec 2026: "yes" to true numbered copies above 25, e.g. "7 of 1,000").
 *
 * A run of N numbered copies is a 1Sat collection:
 *   master   ONE inscription of the full file, MAP subType "collection" (quantity N), edition "master", editions N,
 *            plus the kind's fields (artist, album…) and the optional cover inscription in the same tx.
 *   copies   N small inscriptions, MAP subType "collectionItem" (collectionId = master, mintNumber k), name
 *            "<title> #k of N", edition "k/N". Their content is a small cover picture (never the full file, which
 *            would multiply the fee by N); players load the master for the full file (master field = its outpoint).
 * Copies go out NUMBERED_BATCH to a transaction. A run that stops part-way (network, funds) carries on from the next
 * number: `mintNumberedRun` takes `from` and the master's id.
 *
 * Small runs (up to EDITION_INLINE_MAX copies of a small file) still mint N identical full copies in one tx
 * (mintKinds.planEditions, mode 'inline').
 */
import { inscribe, type OneSatContext } from '@1sat/actions';
import { Hash, Utils, type CreateActionArgs, type WalletInterface } from '@bsv/sdk';
import { buildInscriptionScript } from '@1sat/templates';
import { withIssuerSignature } from '../issuer/issuerSign';
import { registerIssuer } from '../issuer/issuerVerify';
import { mintFeeFor, txFeeSats, withFeeOutput } from './mint';
import { lockOfInscription, meterFees, restampIds, withExtraOutputs } from './mintMedia';

/** Copies per transaction: keeps each tx small enough to build and broadcast quickly (100 × ~40 KB ≈ 4 MB). */
export const NUMBERED_BATCH = 100;
/** MAP, script and output bytes each copy adds on top of its picture. */
export const COPY_OVERHEAD_BYTES = 300;

const TITLE_MAX = 100;

/** "Night Drive #7 of 1,000", the title shortened so the whole name stays within 100 characters. */
export function copyName(title: string, k: number, n: number): string {
  const tail = ` #${k.toLocaleString('en-GB')} of ${n.toLocaleString('en-GB')}`;
  const t = title.trim();
  const room = TITLE_MAX - tail.length;
  return (t.length > room ? `${t.slice(0, Math.max(0, room - 1)).trimEnd()}…` : t) + tail;
}

/** MAP of the master: the mint's own MAP (buildMap + kindMap) made a 1Sat collection of N. */
export function masterMap(base: Record<string, string>, n: number, description: string): Record<string, string> {
  return {
    ...base,
    subType: 'collection',
    subTypeData: JSON.stringify({ description: description.trim(), quantity: n, rarityLabels: [], traits: {} }),
    edition: 'master',
    editions: String(n),
  };
}

/** MAP of copy k of n. */
export function copyMap(
  app: string,
  title: string,
  masterId: string,
  k: number,
  n: number,
  kind?: string,
): Record<string, string> {
  return {
    app,
    type: 'ord',
    name: copyName(title, k, n),
    subType: 'collectionItem',
    subTypeData: JSON.stringify({ collectionId: masterId, mintNumber: k }),
    ...(kind && { kind }),
    edition: `${k}/${n}`,
    editions: String(n),
    master: masterId,
  };
}

/** The batches still to mint from copy `from` (1-based): [[first, last], …]. */
export function batchesFrom(n: number, from = 1, size = NUMBERED_BATCH): [number, number][] {
  const out: [number, number][] = [];
  for (let k = Math.max(1, Math.floor(from)); k <= n; k += size) out.push([k, Math.min(n, k + size - 1)]);
  return out;
}

export type NumberedCost = { networkSats: number; feeSats: number; totalSats: number; txCount: number; bytes: number };

/**
 * Network fee for the master tx (file + cover; none when resuming) plus each copy batch still to mint, plus the 1 sat
 * each copy holds; the 1% bWallet fee on that (on the master tx only, so none when resuming). `feeAddress` as in mint.mintFeeFor (tests pass one).
 */
export function numberedCost(o: {
  fileBytes: number;
  coverBytes: number;
  copyBytes: number;
  editions: number;
  satsPerKb: number;
  /** Resuming: the first copy number still to mint; the master already exists. */
  from?: number;
  feeAddress?: string;
}): NumberedCost {
  const per = o.copyBytes + COPY_OVERHEAD_BYTES;
  const batches = batchesFrom(o.editions, o.from ?? 1);
  const master = o.from === undefined;
  const masterBytes = master ? o.fileBytes + o.coverBytes : 0;
  let networkSats = master ? txFeeSats(masterBytes, o.satsPerKb) : 0;
  let copies = 0;
  for (const [a, b] of batches) {
    networkSats += txFeeSats(per * (b - a + 1), o.satsPerKb) + (b - a);
    copies += b - a + 1;
  }
  // The 1% fee for the whole run was paid on the master tx: a resumed run adds none.
  const fee = (sats: number) => (o.feeAddress === undefined ? mintFeeFor(sats) : mintFeeFor(sats, o.feeAddress));
  const feeSats = master ? fee(networkSats) : 0;
  return {
    networkSats,
    feeSats,
    totalSats: networkSats + feeSats,
    txCount: (master ? 1 : 0) + batches.length,
    bytes: masterBytes + per * copies,
  };
}

/** The output's wallet instructions (JSON from inscribe) with this copy's own display name; unchanged if not JSON. */
export function renamed(ci: string | undefined, name: string): string | undefined {
  if (!ci) return ci;
  try {
    const o = JSON.parse(ci) as Record<string, unknown>;
    if (!o || typeof o !== 'object' || !('name' in o)) return ci;
    return JSON.stringify({ ...o, name });
  } catch {
    return ci;
  }
}

/**
 * A context whose wallet, on the NEXT createAction, keeps output 0 (copy `first`, built by inscribe) and puts copies
 * first+1 … last right after it: the same owner lock and cover picture, each with its own MAP.
 */
export function withNumberedCopies(
  ctx: OneSatContext,
  cover: { base64Content: string; contentType: string },
  maps: Record<string, string>[],
): OneSatContext {
  if (maps.length === 0) return ctx;
  let done = false;
  const body = new Uint8Array(Utils.toArray(cover.base64Content, 'base64'));
  const sha = Utils.toHex(Hash.sha256(Array.from(body)));
  const wallet = new Proxy(ctx.wallet as WalletInterface, {
    get(target, prop, receiver) {
      if (prop === 'createAction' && !done) {
        return (args: CreateActionArgs, originator?: string) => {
          done = true;
          const outs = args.outputs ?? [];
          const first = outs[0];
          if (!first) return target.createAction(args, originator);
          const lock = lockOfInscription(first.lockingScript);
          if (!lock) throw new Error('Could not build the numbered copies');
          const tags = (first.tags ?? []).filter((t) => !t.startsWith('type:') && !t.startsWith('sha256:'));
          const added = maps.map((map) => ({
            ...first,
            lockingScript: buildInscriptionScript(lock, body, cover.contentType, map).toHex(),
            outputDescription: `Inscription (${map.name})`.slice(0, 120),
            tags: [`type:${cover.contentType}`, ...tags, `sha256:${sha}`],
            customInstructions: renamed(first.customInstructions, map.name),
          }));
          return target.createAction({ ...args, outputs: restampIds([first, ...added, ...outs.slice(1)]) }, originator);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { ...ctx, wallet } as OneSatContext;
}

export type NumberedRunInput = {
  /** The full file: inscribed once, as the master. */
  base64Content: string;
  contentType: string;
  title: string;
  description: string;
  /** The mint's MAP for the master (buildMap + kindMap); made a collection by masterMap. */
  map: Record<string, string>;
  /** The small picture every copy carries. */
  copyCover: { base64Content: string; contentType: string };
  /** Optional cover inscription beside the master (vout 1), as a one-off mint has. */
  poster?: { base64Content: string; contentType: string; map: Record<string, string> };
  editions: number;
  /** The 1% mint fee in sats (numberedCost().feeSats), paid once, on the master tx. */
  feeSats: number;
  /** Carry on an earlier run: its master and the first copy number still to mint. */
  resume?: { masterId: string; from: number };
  onProgress?: (p: NumberedProgress) => void;
};
export type NumberedProgress = { masterId: string; minted: number; total: number; txids: string[] };

/** Thrown part-way through a run: what was minted, and where to carry on. */
export class NumberedRunStopped extends Error {
  constructor(
    message: string,
    readonly masterId: string,
    readonly next: number,
    readonly txids: string[],
  ) {
    super(message);
  }
}

/** What a run calls on chain; tests pass fakes. `sign` adds the issuer signature to the master tx. */
export type NumberedDeps = {
  inscribe: Pick<typeof inscribe, 'execute'>;
  sign: (ctx: OneSatContext, onSigned: (index: number) => void) => OneSatContext;
};
const realDeps: NumberedDeps = {
  inscribe,
  sign: (ctx, onSigned) => withIssuerSignature(ctx, 'ordinal', (s) => onSigned(s.index)),
};

export async function mintNumberedRun(
  apiContext: OneSatContext,
  r: NumberedRunInput,
  deps: NumberedDeps = realDeps,
): Promise<{ masterId: string; txids: string[]; networkSats: number | null }> {
  const n = Math.floor(r.editions);
  if (!Number.isInteger(n) || n < 2) throw new Error('A numbered run needs at least 2 copies.');
  const meter = meterFees(apiContext);
  const base = meter.ctx;
  const txids: string[] = [];
  let masterId = r.resume?.masterId ?? '';
  if (!masterId) {
    let signedAt: number | null = null;
    const signed = deps.sign(withFeeOutput(withExtraOutputs(base, { copies: 1, poster: r.poster }), r.feeSats), (i) => {
      signedAt = i;
    });
    const m = await deps.inscribe.execute(signed, {
      base64Content: r.base64Content,
      contentType: r.contentType,
      map: masterMap(r.map, n, r.description),
    });
    if (!m.txid || m.error) throw new Error(m.error || 'Mint failed');
    if (signedAt !== null) void registerIssuer(`${m.txid}_${signedAt}`);
    masterId = `${m.txid}_0`;
    txids.push(m.txid);
  }
  const app = r.map.app ?? 'bWallet';
  const kind = r.map.kind;
  let minted = (r.resume?.from ?? 1) - 1;
  r.onProgress?.({ masterId, minted, total: n, txids: [...txids] });
  for (const [a, b] of batchesFrom(n, r.resume?.from ?? 1)) {
    const maps = [];
    for (let k = a + 1; k <= b; k++) maps.push(copyMap(app, r.title, masterId, k, n, kind));
    let res: { txid?: string; error?: string };
    try {
      res = await deps.inscribe.execute(withNumberedCopies(base, r.copyCover, maps), {
        base64Content: r.copyCover.base64Content,
        contentType: r.copyCover.contentType,
        map: copyMap(app, r.title, masterId, a, n, kind),
      });
    } catch (e) {
      res = { error: e instanceof Error ? e.message : String(e) };
    }
    if (!res.txid || res.error) {
      throw new NumberedRunStopped(
        `Minted ${minted.toLocaleString('en-GB')} of ${n.toLocaleString('en-GB')} copies, then stopped: ${res.error || 'mint failed'}`,
        masterId,
        a,
        txids,
      );
    }
    txids.push(res.txid);
    minted = b;
    r.onProgress?.({ masterId, minted, total: n, txids: [...txids] });
  }
  return { masterId, txids, networkSats: meter.total() };
}
