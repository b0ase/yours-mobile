import { executeTrackedAction, inscribe, type OneSatContext } from '@1sat/actions';
import {
  Hash,
  PublicKey,
  Script,
  Transaction,
  Utils,
  type CreateActionArgs,
  type SignActionArgs,
  type WalletInterface,
} from '@bsv/sdk';
import { sdk as toolboxSdk } from '@bsv/wallet-toolbox-client';
import { assertNameToPost, NameNeededError } from '../feed/authorBinding';
import { publish } from '../feed/feedApi';
import { fileToBase64, withFeeOutput } from '../mint/mint';
import { LocationBlockedError, locationVerdict, type LocationVerdict } from './location';
import {
  ARCHIVE_PROTOCOL,
  assembleMedia,
  chunkCount,
  chunkKeyID,
  chunkPlaintext,
  lockKeyID,
  mediaChunkScript,
  mediaHeader,
  mediaHeadPlaintext,
  mediaHeadScript,
  mediaRevealInlineScript,
  mediaRevealInscriptionMap,
  mediaRevealOf,
  mediaRevealRefScript,
  parseMediaHead,
  parseMediaScript,
  planXBatches,
  randomKid,
  revealsInline,
  sealData,
  sealKeyID,
  sealScript,
  validXRecord,
  xPlaintext,
  xRecordBytes,
  xRecordScript,
  type Encrypt,
  type MediaHeader,
  type MediaKind,
  type XRecord,
} from './records';

/**
 * Private mints (owner, 25 Oct 2026: every in-wallet mint of user content is encrypted by default). The wallet
 * encrypts with its own keys as admin (no originator), so services/pinnedProtocols.ts is never involved and no outside
 * site ever holds [2,'bmintx archive']. Plaintext never leaves this device: only ciphertext goes into the outputs.
 */

/** Wallet basket for the 1-sat private media outputs (kept apart from the public ordinals basket). */
export const PRIVATE_BASKET = 'bmintx private';
/** Label on every private media mint; the vault finds them with listActions. */
export const MEDIA_LABEL = 'bmintx media';
export const ARCHIVE_LABEL = 'bmintx archive';
export const batchLabel = (kid: string) => `bmintx batch ${kid}`;
/** The UI keeps a private mint inside one transaction (spec: 10 MB of outputs per tx). 18 chunks ≈ 9.5 MB. */
export const MAX_PRIVATE_BYTES = 9 * 1024 * 1024;

const self = { protocolID: ARCHIVE_PROTOCOL, counterparty: 'self' as const };

export const walletEncrypt =
  (wallet: WalletInterface): Encrypt =>
  async (plaintext, keyID) =>
    (await wallet.encrypt({ ...self, plaintext, keyID })).ciphertext;

const lockHash = async (wallet: WalletInterface, kid: string) => {
  const { publicKey } = await wallet.getPublicKey({ ...self, keyID: lockKeyID(kid) });
  return PublicKey.fromString(publicKey).toHash() as number[];
};

/** §4 seal, or null when the wallet can't sign (readers must not require it). */
async function seal(wallet: WalletInterface, kid: string, cts: number[][]) {
  try {
    const keyID = sealKeyID(kid);
    const { publicKey } = await wallet.getPublicKey({ ...self, keyID });
    const { signature } = await wallet.createSignature({ ...self, keyID, data: sealData(cts) });
    return sealScript(cts.length, kid, publicKey, Utils.toHex(signature));
  } catch {
    return null;
  }
}

export type PrivateMediaPlan = {
  kid: string;
  header: MediaHeader;
  outputs: CreateActionArgs['outputs'] & object;
};

/**
 * Builds the outputs of one private media mint (§9): head, chunks 1…n-1 (all 1 sat, same per-record lock), then the
 * seal when n > 1. Pure apart from the wallet's encrypt / getPublicKey / createSignature.
 */
export async function planPrivateMedia(
  wallet: WalletInterface,
  m: { file: number[]; mime: string; name: string; kind: MediaKind },
  opts: { encrypt?: Encrypt; kid?: string } = {},
): Promise<PrivateMediaPlan> {
  const kid = opts.kid ?? randomKid();
  const encrypt = opts.encrypt ?? walletEncrypt(wallet);
  const header = mediaHeader(m.kind, m.mime, m.name, m.file);
  const lock = await lockHash(wallet, kid);
  const n = header.chunks;
  const custom = (i: number) =>
    JSON.stringify({ protocolID: ARCHIVE_PROTOCOL, keyID: lockKeyID(kid), counterparty: 'self', kid, i });
  const cts: number[][] = [await encrypt(mediaHeadPlaintext(header, m.file), kid)];
  const outputs: PrivateMediaPlan['outputs'] = [
    {
      lockingScript: mediaHeadScript(cts[0], lock, kid, n).toHex(),
      satoshis: 1,
      outputDescription: 'Private item (locked to you)',
      basket: PRIVATE_BASKET,
      tags: [`kid:${kid}`, 'part:head', `kind:${m.kind}`],
      customInstructions: custom(0),
    },
  ];
  for (let i = 1; i < n; i++) {
    const ct = await encrypt(chunkPlaintext(m.file, i), chunkKeyID(kid, i));
    cts.push(ct);
    outputs.push({
      lockingScript: mediaChunkScript(ct, lock, kid, i).toHex(),
      satoshis: 1,
      outputDescription: `Private item, part ${i + 1} of ${n}`,
      basket: PRIVATE_BASKET,
      tags: [`kid:${kid}`, `part:${i}`],
      customInstructions: custom(i),
    });
  }
  if (n > 1) {
    const s = await seal(wallet, kid, cts);
    if (s) outputs.push({ lockingScript: s.toHex(), satoshis: 0, outputDescription: 'Private item seal' });
  }
  return { kid, header, outputs };
}

/** Ciphertext bytes the outputs of a private mint carry, for the fee estimate (no encryption needed). */
export function privateMediaBytes(fileBytes: number): number {
  const n = chunkCount(fileBytes);
  // head: 4 + ~260 header + first chunk, zero-padded to 1024 (strictly above), + 48; chunks the same without header.
  const pad = (len: number) => Math.ceil((len + 1) / 1024) * 1024 + 48;
  const first = Math.min(fileBytes, 524288);
  let total = pad(4 + 300 + first) + 140; // + envelope, lock, MAP
  for (let i = 1; i < n; i++) total += pad(Math.min(524288, fileBytes - i * 524288)) + 140;
  if (n > 1) total += 260; // seal
  return total;
}

export type PrivateMintResult = { txid: string; kid: string; outpoint: string; networkSats: number | null };

/**
 * One private media mint, one transaction. Same fee rules as the public mint: the 1% bWallet mint fee output
 * (withFeeOutput) when one is built in. No issuer signature and no bit-sign registration: both would publicly tie the
 * private record to the account.
 */
export async function mintPrivateMedia(
  ctx: OneSatContext,
  m: { file: number[]; mime: string; name: string; kind: MediaKind; feeSats: number },
): Promise<PrivateMintResult> {
  const plan = await planPrivateMedia(ctx.wallet as WalletInterface, m);
  const wallet = withFeeOutput(ctx, m.feeSats).wallet as WalletInterface;
  const res = await executeTrackedAction(wallet, {
    description: `Mint privately (${m.kind})`,
    outputs: plan.outputs,
    labels: [MEDIA_LABEL],
    options: { randomizeOutputs: false },
  });
  if (!res.txid) throw new Error('The wallet did not return a transaction id.');
  let networkSats: number | null = null;
  try {
    if (res.tx) networkSats = Transaction.fromAtomicBEEF(res.tx).getFee();
  } catch {
    networkSats = null;
  }
  return { txid: res.txid, kid: plan.kid, outpoint: `${res.txid}:0`, networkSats };
}

// ── reading your own private media ───────────────────────────────────────────

export type PrivateItem = {
  /** Head record id, `<txid>:<vout>`. */
  outpoint: string;
  kid: string;
  header: MediaHeader;
  /** The clear file, in memory only. */
  file: Uint8Array<ArrayBuffer>;
};

/**
 * Your newest private media, newest first: listActions by label, then decrypt each head and its chunks (§9.5). Records
 * that fail to decrypt or fail the sha256 are skipped. Nothing decrypted is stored. The wallet lists the oldest first,
 * so the count is asked for before the last `limit` are read; `more` = there are older ones.
 */
export async function listPrivateMedia(
  wallet: WalletInterface,
  limit = 50,
): Promise<{ items: PrivateItem[]; more: boolean }> {
  const { totalActions } = await wallet.listActions({ labels: [MEDIA_LABEL], limit: 1 });
  const offset = Math.max(0, totalActions - limit);
  const { actions } = await wallet.listActions({
    labels: [MEDIA_LABEL],
    includeOutputs: true,
    includeOutputLockingScripts: true,
    limit,
    offset,
  });
  const out: PrivateItem[] = [];
  for (const a of [...actions].reverse()) out.push(...(await readMediaAction(wallet, a)));
  return { items: out, more: offset > 0 };
}

type MediaAction = Awaited<ReturnType<WalletInterface['listActions']>>['actions'][number];

/** The private media of one mint (an action listed with its locking scripts), opened and checked, in memory only. */
export async function readMediaAction(
  wallet: WalletInterface,
  a: Pick<MediaAction, 'txid'> & {
    outputs?: Pick<NonNullable<MediaAction['outputs']>[number], 'outputIndex' | 'lockingScript'>[];
  },
): Promise<PrivateItem[]> {
  const out: PrivateItem[] = [];
  const parsed = (a.outputs ?? [])
    .map((o) => ({
      vout: o.outputIndex,
      rec: o.lockingScript ? parseMediaScript(Script.fromHex(o.lockingScript)) : null,
    }))
    .filter((p) => p.rec);
  for (const head of parsed.filter((p) => p.rec!.map.type === 'media')) {
    const kid = head.rec!.map.kid;
    try {
      const pt = (await wallet.decrypt({ ...self, keyID: kid, ciphertext: head.rec!.ciphertext })).plaintext;
      const h = parseMediaHead(pt);
      if (!h) continue;
      const chunks: number[][] = [];
      for (let i = 1; i < h.header.chunks; i++) {
        const c = parsed.find(
          (p) => p.rec!.map.type === 'media-chunk' && p.rec!.map.kid === kid && p.rec!.map.i === String(i),
        );
        if (!c) throw new Error('missing chunk');
        chunks.push(
          (await wallet.decrypt({ ...self, keyID: chunkKeyID(kid, i), ciphertext: c.rec!.ciphertext })).plaintext,
        );
      }
      const file = assembleMedia(h.header, h.body, chunks);
      if (file) out.push({ outpoint: `${a.txid}:${head.vout}`, kid, header: h.header, file: new Uint8Array(file) });
    } catch {
      // not ours, or incomplete: skip
    }
  }
  return out;
}

/** One private item's first record: its name, type and size, and the start of the file. Null when it isn't ours. */
export async function readMediaHead(
  wallet: WalletInterface,
  head: Script,
): Promise<{ header: MediaHeader; body: number[] } | null> {
  const rec = parseMediaScript(head);
  if (rec?.map.type !== 'media') return null;
  try {
    const { plaintext } = await wallet.decrypt({ ...self, keyID: rec.map.kid, ciphertext: rec.ciphertext });
    return parseMediaHead(plaintext);
  } catch {
    return null;
  }
}

// ── reveal (one-way) ─────────────────────────────────────────────────────────

/** Labels a reveal post so the vault can mark the item Public. */
export const REVEAL_LABEL = 'bchat reveal';
export const revealTag = (outpoint: string) => `reveal:${outpoint}`;

/** Whether a private item has a public copy. Null = that couldn't be found out, so nothing may be claimed. */
export type Revealed = boolean | null;

/** What the 1Sat inscription writes as its action's description. */
const INSCRIBED = 'Create inscription';
/** Transactions already looked into, and what each reveals. A transaction never changes. */
const looked = new Map<string, string | null>();
/** Reveals of this run whose mark can't be vouched for (revealInscription). */
const unvouched = new Set<string>();

/**
 * Which private items have been made public, by the wallet's own records, every page of them:
 *  - what is marked as a reveal (its label and tag);
 *  - what this wallet inscribed in public: a copy made before the mark was part of the write names the item it reveals
 *    in its own data, whether or not its post went out and whether or not the copy is still held.
 * Still going out counts as public. Null for an item whose reveal is marked failed (it may still have got out), and
 * for every item not found when the records couldn't all be read. Each is searched twice, as
 * nativeSeal.findSealAction does: the ordinary list leaves out what is marked failed, so those are asked for by their
 * own label (read only: never 'unfail', which rewrites their status).
 */
export async function readReveals(
  wallet: Pick<WalletInterface, 'listActions'>,
): Promise<(outpoint: string) => Revealed> {
  const PAGE = 500;
  const open = new Set<string>();
  const unsure = new Set<string>();
  const pages = async (labels: string[], includeOutputs: boolean, each: (a: MediaAction, index: number) => void) => {
    for (let offset = 0; ; ) {
      const r = await wallet.listActions({ labels, includeOutputs, limit: PAGE, offset });
      // Never handed to the network: left out.
      r.actions.forEach((a, i) => {
        if (!['nosend', 'unsigned', 'nonfinal'].includes(String(a.status))) each(a, offset + i);
      });
      offset += r.actions.length;
      if (offset >= r.totalActions) return;
      if (!r.actions.length) throw new Error('the list stopped short');
    }
  };
  /** The item one of this wallet's public inscriptions reveals. One at a time: each brings its whole file. */
  const revealedBy = async (labels: string[], index: number, txid: string) => {
    const had = looked.get(txid);
    if (had !== undefined) return had;
    const { actions } = await wallet.listActions({
      labels,
      includeOutputs: true,
      includeOutputLockingScripts: true,
      limit: 1,
      offset: index,
    });
    if (actions[0]?.txid !== txid) throw new Error('the list moved on');
    const hex = actions[0].outputs?.find((o) => o.outputIndex === 0)?.lockingScript;
    if (!hex) throw new Error('an inscription could not be read');
    const of = mediaRevealOf(Script.fromHex(hex));
    looked.set(txid, of);
    return of;
  };
  let all = false;
  try {
    for (const [failed, to] of [
      [[], open],
      [[toolboxSdk.specOpFailedActions], unsure],
    ] as [string[], Set<string>][]) {
      const marked = new Set<string>();
      await pages([REVEAL_LABEL, ...failed], true, (a) => {
        marked.add(a.txid);
        for (const o of a.outputs ?? [])
          for (const t of o.tags ?? []) if (t.startsWith('reveal:')) to.add(t.slice('reveal:'.length));
      });
      const inscribed: { txid: string; index: number }[] = [];
      await pages(failed, false, (a, index) => {
        if (a.isOutgoing && a.txid && a.description === INSCRIBED && !marked.has(a.txid))
          inscribed.push({ txid: a.txid, index });
      });
      for (const i of inscribed) {
        const of = await revealedBy(failed, i.index, i.txid);
        if (of) to.add(of);
      }
    }
    all = true;
  } catch (e) {
    console.warn('[private] reveal records could not be read:', e);
  }
  return (outpoint) =>
    open.has(outpoint) ? true : !all || unsure.has(outpoint) || unvouched.has(outpoint) ? null : false;
}

/** The items known, right now, not to have been made public, and how many couldn't be checked. */
export async function stillPrivate<T extends PrivateItem>(
  wallet: Pick<WalletInterface, 'listActions'>,
  items: T[],
): Promise<{ items: T[]; unchecked: number }> {
  const revealed = await readReveals(wallet);
  return {
    items: items.filter((i) => revealed(i.outpoint) === false),
    unchecked: items.filter((i) => revealed(i.outpoint) === null).length,
  };
}

/** The public copy is on chain, but the bChat post about it didn't go out. */
export class PostAfterRevealError extends Error {
  constructor(cause: unknown) {
    super(
      `the public copy went out, but the bChat post about it didn't (${cause instanceof Error ? cause.message : 'unknown error'})`,
    );
    this.name = 'PostAfterRevealError';
  }
}

/** An inscription's envelope: OP_FALSE OP_IF "ord". */
const ORD = '0063036f7264';

/**
 * Inscribes the public copy of a private item. The transaction that carries it is marked as the reveal (label and tag)
 * in the write itself, so no later step can lose it. Anything else the inscription asked the wallet for would leave
 * the copy unmarked, so it is refused before it is sent. If the marked transaction can't be shown to be the one that
 * went out, the item counts as not known.
 */
export async function revealInscription(ctx: OneSatContext, item: PrivateItem): Promise<string> {
  const { outpoint } = item;
  let marked: { reference?: string; txid?: string } | null = null;
  const wallet = new Proxy(ctx.wallet as WalletInterface, {
    get(target, prop, receiver) {
      if (prop === 'createAction')
        return async (args: CreateActionArgs, originator?: string) => {
          const [first, ...rest] = args.outputs ?? [];
          if (marked || !first?.lockingScript.startsWith(ORD))
            throw new Error('This could not be marked as a reveal, so it was not sent.');
          marked = {};
          const r = await target.createAction(
            {
              ...args,
              outputs: [{ ...first, tags: [...(first.tags ?? []), revealTag(outpoint)] }, ...rest],
              labels: [...(args.labels ?? []), REVEAL_LABEL],
            },
            originator,
          );
          marked = { reference: r.signableTransaction?.reference, txid: r.txid };
          return r;
        };
      if (prop === 'signAction')
        return async (args: SignActionArgs, originator?: string) => {
          const r = await target.signAction(args, originator);
          if (marked && args.reference === marked.reference) marked.txid = r.txid;
          return r;
        };
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const ins = await inscribe.execute({ ...ctx, wallet } as OneSatContext, {
    base64Content: fileToBase64(item.file.buffer as ArrayBuffer),
    contentType: item.header.mime,
    map: mediaRevealInscriptionMap(outpoint),
  });
  if (ins.txid && (marked as { txid?: string } | null)?.txid !== ins.txid) unvouched.add(outpoint);
  if (!ins.txid || ins.error) throw new Error(ins.error || 'Reveal failed');
  return ins.txid;
}

/**
 * §9.6: makes one private item public for good. Small images / videos go inline in one bChat post; anything else is
 * inscribed in clear as a normal 1-sat ordinal (MAP type media-reveal) and a post references it. Both posts are
 * AIP-signed with the account's BAP posting identity (feedApi publish, the same path bChatX posts use).
 * The private record stays encrypted and unspent.
 */
export async function revealMedia(
  ctx: OneSatContext,
  item: PrivateItem,
): Promise<{ postTxid: string; inscription?: string }> {
  const { mime, name, bytes } = item.header;
  // P0 (CEO ruling 5 Nov 2026): nothing with (possible) location metadata is published until stripping ships.
  // Checked here, before anything is built or sent, so no caller can get round it.
  const verdict = locationVerdict(item.file, mime);
  if (verdict !== 'none') throw new LocationBlockedError(verdict, mime);
  // A reveal is a public post: it needs a $name like any other (feed/authorBinding.ts). Checked here, before the
  // inscription below is paid for; never after.
  await assertNameToPost(ctx);
  const file = Array.from(item.file);
  if (revealsInline(mime, bytes)) {
    const postTxid = await publish(
      ctx,
      mediaRevealInlineScript(file, mime, name, item.outpoint),
      'Reveal (public post)',
      [revealTag(item.outpoint)],
      undefined,
      [REVEAL_LABEL],
    );
    return { postTxid };
  }
  const inscription = `${await revealInscription(ctx, item)}_0`;
  const postTxid = await publish(
    ctx,
    mediaRevealRefScript(inscription, mime, item.outpoint),
    'Reveal (public post)',
    [revealTag(item.outpoint)],
    undefined,
    [REVEAL_LABEL],
  ).catch((e) => {
    throw new PostAfterRevealError(e);
  });
  return { postTxid, inscription };
}

/** Splits a reveal into the items that may go out and the ones blocked for location metadata. */
export function planReveal<T extends PrivateItem>(
  items: T[],
): { ok: T[]; blocked: { item: T; verdict: LocationVerdict }[] } {
  const ok: T[] = [];
  const blocked: { item: T; verdict: LocationVerdict }[] = [];
  for (const item of items) {
    const verdict = locationVerdict(item.file, item.header.mime);
    if (verdict === 'none') ok.push(item);
    else blocked.push({ item, verdict });
  }
  return { ok, blocked };
}

/** A multi-item reveal stopped part way: `done` of `total` went out, the rest stay private. */
export class RevealStoppedError extends Error {
  constructor(
    public done: number,
    public total: number,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : 'reveal failed');
    this.name = 'RevealStoppedError';
    this.needsName = cause instanceof NameNeededError;
  }
  /** It stopped on the name rule (feed/authorBinding.ts), not on a failure. */
  needsName: boolean;
}

/**
 * What the reveal sheet says when a batch stops. The name rule's own words end "Nothing was posted or paid", which is
 * false once earlier items went out, so that case says how many were revealed and what the rest need.
 */
export const revealStoppedMessage = (e: unknown, total: number): string => {
  const n = e instanceof RevealStoppedError ? e.done : 0;
  if (e instanceof RevealStoppedError && e.needsName)
    return `${n} of ${total} revealed. The rest need a $name before they can be made public, and stay private.`;
  return `${n} of ${total} revealed. Stopped: ${e instanceof Error ? e.message : 'reveal failed'}. The rest stay private.`;
};

/**
 * "Reveal all": skips every item blocked for location metadata (nothing is sent for them) and reveals the rest one
 * after another. Run only after the deliberate press on the sheet.
 */
export async function revealMany<T extends PrivateItem>(
  ctx: OneSatContext,
  items: T[],
  opts: { reveal?: typeof revealMedia; onEach?: (done: number, total: number) => void } = {},
): Promise<{ revealed: T[]; blocked: { item: T; verdict: LocationVerdict }[] }> {
  const { ok, blocked } = planReveal(items);
  const reveal = opts.reveal ?? revealMedia;
  let n = 0;
  for (const item of ok) {
    try {
      await reveal(ctx, item);
    } catch (e) {
      // Its public copy is out: it is not one of those that stayed private.
      throw new RevealStoppedError(e instanceof PostAfterRevealError ? n + 1 : n, ok.length, e);
    }
    n++;
    opts.onEach?.(n, ok.length);
  }
  return { revealed: ok, blocked };
}

// ── mintPrivate({ source: 'x', items }) ──────────────────────────────────────

export type XBatchPlan = {
  batchKid: string;
  records: { kid: string; plaintext: number[]; x_id: string; index: number }[];
};

/** Validates and packs X records (§5: 250 per tx, 180,000 bytes of record outputs). Throws on a bad item. */
export function planXMint(items: unknown[]): XBatchPlan[] {
  if (!Array.isArray(items) || !items.length) throw new Error('Nothing to lock.');
  const recs = items.map((r, i) => {
    if (!validXRecord(r)) throw new Error(`Item ${i + 1} is not a valid post.`);
    return { kid: randomKid(), plaintext: xPlaintext(r as XRecord), x_id: (r as XRecord).x_id, index: i };
  });
  return planXBatches(recs, (r) => xRecordBytes(r.plaintext.length)).map((records) => ({
    batchKid: randomKid(),
    records,
  }));
}

/** Rough cost for the one sheet: record bytes + per-tx overhead at the fee rate. */
export function estimateXMint(plans: XBatchPlan[], satsPerKb: number): { sats: number; txs: number; posts: number } {
  const bytes = plans.reduce(
    (s, p) => s + p.records.reduce((t, r) => t + xRecordBytes(r.plaintext.length), 0) + 600,
    0,
  );
  return {
    sats: Math.ceil((bytes * satsPerKb) / 1000),
    txs: plans.length,
    posts: plans.reduce((s, p) => s + p.records.length, 0),
  };
}

/**
 * Locks X posts to the user: each batch is one transaction (records at vouts 0…n-1, then the seal, then change),
 * labelled per §5 so a resumed import can check what was made. Returns the txids in order. Run only after the
 * user approved the one sheet.
 */
export async function mintPrivateX(
  ctx: OneSatContext,
  plans: XBatchPlan[],
  opts: {
    encrypt?: Encrypt;
    onProgress?: (done: number, total: number) => void;
    /** Called after each landed batch (so a resumed request never mints it twice). */
    onBatch?: (txid: string, records: MintedRecord[]) => void;
  } = {},
): Promise<string[]> {
  const wallet = ctx.wallet as WalletInterface;
  const encrypt = opts.encrypt ?? walletEncrypt(wallet);
  const txids: string[] = [];
  for (const p of plans) {
    const cts: number[][] = [];
    const outputs: CreateActionArgs['outputs'] & object = [];
    for (const r of p.records) {
      const ct = await encrypt(r.plaintext, r.kid);
      cts.push(ct);
      outputs.push({ lockingScript: xRecordScript(ct, r.kid).toHex(), satoshis: 0, outputDescription: 'Private post' });
    }
    const s = await seal(wallet, p.batchKid, cts);
    if (s) outputs.push({ lockingScript: s.toHex(), satoshis: 0, outputDescription: 'Private posts seal' });
    const res = await executeTrackedAction(wallet, {
      description: `Lock ${p.records.length} posts to you`,
      outputs,
      labels: [ARCHIVE_LABEL, batchLabel(p.batchKid)],
      options: { randomizeOutputs: false, acceptDelayedBroadcast: true },
    });
    if (!res.txid) throw new Error('The wallet did not return a transaction id.');
    txids.push(res.txid);
    opts.onBatch?.(
      res.txid,
      p.records.map((r, vout) => ({ x_id: r.x_id, index: r.index, outpoint: `${res.txid}:${vout}` })),
    );
    opts.onProgress?.(txids.length, plans.length);
  }
  return txids;
}

// ── the wallet request (spec §10) ────────────────────────────────────────────

export type MintedRecord = { x_id: string; index: number; outpoint: string };
export type MintPrivateResult = {
  records: { x_id: string; outpoint: string }[];
  txids: string[];
  complete: boolean;
  /** Index of the first item not minted when complete is false. */
  stoppedAt?: number;
};
export const MAX_REQUEST_ITEMS = 25_000;

export class MintPrivateError extends Error {
  constructor(
    public code: 'USER_REFUSED' | 'REQUEST_ID_REUSED' | 'BAD_REQUEST' | 'TOO_MANY_ITEMS',
    message: string,
  ) {
    super(message);
    this.name = 'MintPrivateError';
  }
}

/** Stored per request: the items' hash and every record minted so far. Ids and outpoints only, never text. */
type Stored = { hash: string; total: number; minted: MintedRecord[]; txids: string[] };
export type RequestStore = { get: (key: string) => Stored | null; set: (key: string, v: Stored) => void };

export const localRequestStore = (prefix = 'bw.mintPrivate.'): RequestStore => ({
  get: (k) => {
    try {
      const v = localStorage.getItem(prefix + k);
      return v ? (JSON.parse(v) as Stored) : null;
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(prefix + k, JSON.stringify(v));
    } catch {
      // storage full / blocked: idempotency then holds for this session only
    }
  },
});

/** sha256 over the canonical items (each re-serialised in §2 field order). */
export const itemsHash = (items: XRecord[]): string =>
  Utils.toHex(
    Hash.sha256(Utils.toArray(JSON.stringify(items.map((r) => Utils.toUTF8(xPlaintext(r)).trimEnd())), 'utf8')),
  );

const resultOf = (s: Stored): MintPrivateResult => {
  const records = [...s.minted].sort((a, b) => a.index - b.index);
  const done = new Set(records.map((r) => r.index));
  let first = 0;
  while (done.has(first)) first++;
  const complete = first >= s.total;
  return {
    records: records.map(({ x_id, outpoint }) => ({ x_id, outpoint })),
    txids: s.txids,
    complete,
    ...(!complete && { stoppedAt: first }),
  };
};

/**
 * `wallet.mintPrivate({ source:'x', requestId, items })` (spec §10, amended 26 Oct 2026 with bChatX).
 * requestId is scoped to originator + identity key. Same id + same items → the stored result, plus any items not yet
 * minted, minted now (never twice). Same id + different items → REQUEST_ID_REUSED, nothing minted. One sheet
 * (`confirm`) for the whole request; a decline → USER_REFUSED, nothing minted. A failure part way returns
 * complete:false with stoppedAt.
 */
export async function handleMintPrivate(
  ctx: OneSatContext,
  req: { source?: unknown; requestId?: unknown; items?: unknown },
  env: {
    originator: string;
    identityKey: string;
    satsPerKb: number;
    confirm: (sheet: { posts: number; sats: number; txs: number; originator: string }) => Promise<boolean>;
    store?: RequestStore;
    encrypt?: Encrypt;
  },
): Promise<MintPrivateResult> {
  if (req.source !== 'x') throw new MintPrivateError('BAD_REQUEST', "Only source 'x' is supported.");
  if (typeof req.requestId !== 'string' || !/^[\w-]{8,100}$/.test(req.requestId))
    throw new MintPrivateError('BAD_REQUEST', 'A requestId is required.');
  if (!Array.isArray(req.items) || !req.items.length) throw new MintPrivateError('BAD_REQUEST', 'Nothing to lock.');
  if (req.items.length > MAX_REQUEST_ITEMS)
    throw new MintPrivateError('TOO_MANY_ITEMS', `Up to ${MAX_REQUEST_ITEMS} items per request.`);
  req.items.forEach((r, i) => {
    if (!validXRecord(r)) throw new MintPrivateError('BAD_REQUEST', `Item ${i + 1} is not a valid post.`);
  });
  const items = req.items as XRecord[];
  const store = env.store ?? localRequestStore();
  const key = `${env.originator}|${env.identityKey}|${req.requestId}`;
  const hash = itemsHash(items);
  const prior = store.get(key);
  if (prior && prior.hash !== hash)
    throw new MintPrivateError('REQUEST_ID_REUSED', 'This requestId was used with different items.');
  const state: Stored = prior ?? { hash, total: items.length, minted: [], txids: [] };
  const done = new Set(state.minted.map((m) => m.index));
  const todo = items.map((r, index) => ({ r, index })).filter((x) => !done.has(x.index));
  if (!todo.length) return resultOf(state);
  const plans = planXMint(todo.map((x) => x.r)).map((p) => ({
    ...p,
    records: p.records.map((rec) => ({ ...rec, index: todo[rec.index].index })),
  }));
  const est = estimateXMint(plans, env.satsPerKb);
  if (!(await env.confirm({ posts: est.posts, sats: est.sats, txs: est.txs, originator: env.originator })))
    throw new MintPrivateError('USER_REFUSED', 'The user declined.');
  try {
    await mintPrivateX(ctx, plans, {
      encrypt: env.encrypt,
      onBatch: (txid, records) => {
        state.txids.push(txid);
        state.minted.push(...records);
        store.set(key, state);
      },
    });
  } catch {
    // Stop here: what landed is stored and returned; the rest can be resumed with the same requestId.
  }
  store.set(key, state);
  return resultOf(state);
}
