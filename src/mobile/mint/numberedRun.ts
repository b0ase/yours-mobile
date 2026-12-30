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
 * Proof that a copy is real (security review, 22 Dec 2026): anyone can inscribe a MAP that names a master. So the
 * master records `signer`, the address of the minter's issuer key ([2,'bwallet issuer'], key 1, counterparty anyone,
 * as issuer.ts), and every copy's MAP carries `seal` (sha256 of its script before the MAP: picture + owner lock) and is AIP-signed by that key. The copy
 * screen (media/masterCopy.ts) shows "Copy k of N" only when the signature checks out against the master's signer.
 *
 * Small runs (up to EDITION_INLINE_MAX copies of a small file) still mint N identical full copies in one tx
 * (mintKinds.planEditions, mode 'inline').
 */
import { applyAip, inscribe, type OneSatContext } from '@1sat/actions';
import { Hash, Script, Utils, type CreateActionArgs, type WalletInterface } from '@bsv/sdk';
import { ISSUER_KEY_ID, ISSUER_PROTOCOL, issuerSigningKey } from '../issuer/issuer';
import { sealOf } from '../media/masterCopy';
import { forOneAccount } from '../account/oneAccount';
import { MAY_BE_OUT, NO_ROOM, sendPart } from '../account/payOnce';
import { isAccountChanged } from '../../services/pageAccount';
export { COPY_KEYS } from '../media/masterCopy';
import { buildInscriptionScript } from '@1sat/templates';
import { withIssuerSignature } from '../issuer/issuerSign';
import { registerIssuer } from '../issuer/issuerVerify';
import { mintFeeFor, txFeeSats, withFeeOutput } from './mint';
import { lockOfInscription, meterFees, restampIds, withExtraOutputs } from './mintMedia';

/** Copies per transaction: keeps each tx small enough to build and broadcast quickly (100 × ~40 KB ≈ 4 MB). */
export const NUMBERED_BATCH = 100;
/** MAP, AIP signature, script and output bytes each copy adds on top of its picture. */
export const COPY_OVERHEAD_BYTES = 500;

const TITLE_MAX = 100;

/** "Night Drive #7 of 1,000", the title shortened so the whole name stays within 100 characters. */
export function copyName(title: string, k: number, n: number): string {
  const tail = ` #${k.toLocaleString('en-GB')} of ${n.toLocaleString('en-GB')}`;
  const t = title.trim();
  const room = TITLE_MAX - tail.length;
  return (t.length > room ? `${t.slice(0, Math.max(0, room - 1)).trimEnd()}…` : t) + tail;
}

/**
 * MAP of the master: the mint's own MAP (buildMap + kindMap) made a 1Sat collection of N; `signer` = the address
 * every copy is signed with.
 */
export function masterMap(
  base: Record<string, string>,
  n: number,
  description: string,
  signer: string,
): Record<string, string> {
  return {
    ...base,
    subType: 'collection',
    subTypeData: JSON.stringify({ description: description.trim(), quantity: n, rarityLabels: [], traits: {} }),
    edition: 'master',
    editions: String(n),
    signer,
  };
}

/** MAP of copy k of n (unsealed: withNumberedCopies adds `seal` when it knows the owner lock). */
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

/** Appends the AIP signature of the minter's issuer key to a script's MAP. */
export type AipSign = (ctx: OneSatContext, script: Script) => Promise<Script>;
const walletAip: AipSign = (ctx, script) => applyAip(ctx, script, ISSUER_PROTOCOL, ISSUER_KEY_ID, 'anyone');

/** The address a run's copies are signed with: the minter's issuer key (issuer.ts issuerSigningKey). */
export async function runSigner(ctx: OneSatContext): Promise<string> {
  const { publicKey } = await ctx.wallet.getPublicKey({ identityKey: true });
  return issuerSigningKey(publicKey).toAddress();
}

/**
 * A context whose wallet, on the NEXT createAction, replaces output 0 (built by inscribe for copy maps[0]) with copies
 * maps[0] … maps[last]: the same owner lock and picture, each with its own MAP sealed to that picture and lock
 * (masterCopy.ts sealOf) and AIP-signed by `sign`.
 */
export function withNumberedCopies(
  ctx: OneSatContext,
  cover: { base64Content: string; contentType: string },
  maps: Record<string, string>[],
  sign: AipSign = walletAip,
): OneSatContext {
  let done = false;
  const body = new Uint8Array(Utils.toArray(cover.base64Content, 'base64'));
  const sha = Utils.toHex(Hash.sha256(Array.from(body)));
  const wallet = new Proxy(ctx.wallet as WalletInterface, {
    get(target, prop, receiver) {
      if (prop === 'createAction' && !done) {
        return async (args: CreateActionArgs, originator?: string) => {
          done = true;
          const outs = args.outputs ?? [];
          const first = outs[0];
          if (!first || maps.length === 0) return target.createAction(args, originator);
          const lock = lockOfInscription(first.lockingScript);
          if (!lock) throw new Error('Could not build the numbered copies');
          const signCtx = { ...ctx, wallet: target } as OneSatContext;
          const tags = (first.tags ?? []).filter((t) => !t.startsWith('type:') && !t.startsWith('sha256:'));
          const prefix = buildInscriptionScript(lock, body, cover.contentType).toHex();
          const seal = sealOf(prefix);
          const copies = [];
          for (const map of maps) {
            const unsigned = buildInscriptionScript(lock, body, cover.contentType, { ...map, seal });
            if (!unsigned.toHex().startsWith(prefix)) throw new Error('Could not build the numbered copies');
            copies.push({
              ...first,
              lockingScript: (await sign(signCtx, unsigned)).toHex(),
              outputDescription: `Inscription (${map.name})`.slice(0, 120),
              tags: [`type:${cover.contentType}`, ...tags, `sha256:${sha}`],
              customInstructions: renamed(first.customInstructions, map.name),
            });
          }
          return target.createAction({ ...args, outputs: restampIds([...copies, ...outs.slice(1)]) }, originator);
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
  /** Where the run is, told before each part is sent (`sending`) and after its answer. False: it couldn't be kept, so
   * nothing is sent (unfinishedRun.ts saveRun). */
  save?: (place: RunPlace) => boolean;
};
export type RunPlace = { masterId: string; from: number; sending?: 'master' | [number, number] };
export type NumberedProgress = { masterId: string; minted: number; total: number; txids: string[] };

/** Thrown part-way through a run: what was minted, and where to carry on. */
export class NumberedRunStopped extends Error {
  constructor(
    message: string,
    readonly masterId: string,
    readonly next: number,
    readonly txids: string[],
    /** The part that may have gone out: not to be sent again until the person has looked in History. */
    readonly unsure?: 'master' | [number, number],
  ) {
    super(message);
  }
}

/** What a run calls on chain; tests pass fakes. `sign` adds the issuer signature to the master tx. */
export type NumberedDeps = {
  inscribe: Pick<typeof inscribe, 'execute'>;
  sign: (ctx: OneSatContext, onSigned: (index: number) => void) => OneSatContext;
  /** Signs each copy's MAP; `signer` is the address it signs with. */
  aip: AipSign;
  signer: (ctx: OneSatContext) => Promise<string>;
};
const realDeps: NumberedDeps = {
  inscribe,
  sign: (ctx, onSigned) => withIssuerSignature(ctx, 'ordinal', (s) => onSigned(s.index)),
  aip: walletAip,
  signer: runSigner,
};

const words = (e: unknown) => (e instanceof Error ? e.message : typeof e === 'string' && e ? e : 'mint failed');

export async function mintNumberedRun(
  apiContext: OneSatContext,
  r: NumberedRunInput,
  deps: NumberedDeps = realDeps,
): Promise<{ masterId: string; txids: string[]; networkSats: number | null }> {
  const n = Math.floor(r.editions);
  if (!Number.isInteger(n) || n < 2) throw new Error('A numbered run needs at least 2 copies.');
  // Every part from the account the run began with (account/oneAccount.ts).
  const meter = meterFees(forOneAccount(apiContext));
  const base = meter.ctx;
  const txids: string[] = [];
  let masterId = r.resume?.masterId ?? '';
  const num = (v: number) => v.toLocaleString('en-GB');
  if (!masterId) {
    let signedAt: number | null = null;
    const signer = await deps.signer(apiContext);
    if (r.save && !r.save({ masterId: '', from: 1, sending: 'master' })) throw new Error(NO_ROOM);
    const m = await sendPart(
      base,
      (ctx) =>
        deps.inscribe.execute(
          deps.sign(withFeeOutput(withExtraOutputs(ctx, { copies: 1, poster: r.poster }), r.feeSats), (i) => {
            signedAt = i;
          }),
          {
            base64Content: r.base64Content,
            contentType: r.contentType,
            map: masterMap(r.map, n, r.description, signer),
          },
        ),
      { signsText: true },
    );
    if (m.out === 'maybe')
      throw new NumberedRunStopped(`The master may have gone out. ${MAY_BE_OUT}`, '', 1, [], 'master');
    if (m.out === 'no') {
      r.save?.({ masterId: '', from: 1 }); // nothing began: nothing to carry on
      throw new Error(words(m.why));
    }
    if (signedAt !== null) void registerIssuer(`${m.value.txid}_${signedAt}`);
    masterId = `${m.value.txid}_0`;
    txids.push(m.value.txid);
    r.save?.({ masterId, from: 1 });
  }
  const app = r.map.app ?? 'bWallet';
  const kind = r.map.kind;
  let minted = (r.resume?.from ?? 1) - 1;
  r.onProgress?.({ masterId, minted, total: n, txids: [...txids] });
  for (const [a, b] of batchesFrom(n, r.resume?.from ?? 1)) {
    const maps: Record<string, string>[] = [];
    for (let k = a + 1; k <= b; k++) maps.push(copyMap(app, r.title, masterId, k, n, kind));
    if (r.save && !r.save({ masterId, from: a, sending: [a, b] }))
      throw new NumberedRunStopped(
        `Minted ${num(minted)} of ${num(n)} copies, then stopped: this device’s storage is full or blocked, so the next ones can’t be written down. Free some space, then carry on.`,
        masterId,
        a,
        txids,
      );
    const res = await sendPart(
      base,
      (ctx) =>
        deps.inscribe.execute(
          withNumberedCopies(ctx, r.copyCover, [copyMap(app, r.title, masterId, a, n, kind), ...maps], deps.aip),
          {
            base64Content: r.copyCover.base64Content,
            contentType: r.copyCover.contentType,
            map: copyMap(app, r.title, masterId, a, n, kind),
          },
        ),
      { signsText: true },
    );
    if (res.out === 'maybe')
      throw new NumberedRunStopped(
        `Copies ${num(a)} to ${num(b)} may have gone out. ${MAY_BE_OUT}`,
        masterId,
        a,
        txids,
        [a, b],
      );
    if (res.out === 'no') {
      r.save?.({ masterId, from: a });
      throw new NumberedRunStopped(
        isAccountChanged(res.why)
          ? `The account was switched, so this stopped. ${minted ? `Copies 1 to ${num(minted)} are minted` : 'The master is minted'}; ${num(a)} to ${num(n)} are not. Switch back to that account and open Mint to finish`
          : `Minted ${num(minted)} of ${num(n)} copies, then stopped: ${words(res.why)}`,
        masterId,
        a,
        txids,
      );
    }
    txids.push(res.value.txid);
    minted = b;
    r.save?.({ masterId, from: b + 1 });
    r.onProgress?.({ masterId, minted, total: n, txids: [...txids] });
  }
  return { masterId, txids, networkSats: meter.total() };
}
