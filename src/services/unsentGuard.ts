/**
 * Never drop a payment the network may have (P0, 25 Oct 2026).
 *
 * tx 877d2505… (block 972621): a Store theme purchase was signed with noSend and its rawtx posted to our server
 * ('buy-claim'). The server broadcast it and then answered with an error, so the client called abortAction. The
 * toolbox's own chain check ran seconds after the broadcast, found nothing yet, and marked the action 'failed'
 * (its ProvenTxReq 'invalid'). The change output, 28.66670816 BSV, is unspent on chain, but the wallet lost it.
 *
 * Rule for every flow that hands an unsent (noSend) transaction to a server or third party:
 *  - once the rawtx has left the device, abort ONLY when the server gave an explicit "not broadcast" answer (a
 *    refusal it makes before broadcasting: HTTP 4xx) AND the chain still says unknown after ~30 s of retries
 *    (WhatsOnChain + 1Sat, every answer a clean 404);
 *  - otherwise keep the action as it is (nosend: its change is NOT spendable meanwhile; the funder skips nosend
 *    actions although the balance counts them) and watch for it on chain; when the network has it, hand it to the
 *    wallet's normal sending path (createAction sendWith) so storage marks it sent and the monitor completes it.
 * Every decision is logged as a [bwx-unsent] line.
 *
 * "Seen" (P0, 3 Nov 2026) means the network has it: WhatsOnChain 200, or ARC SEEN_ON_NETWORK / ACCEPTED / MINED.
 * 1Sat's BEEF store holds every transaction uploaded to it, ones the network refused included, so a copy there is
 * never "seen" (it only stops an abort). ARC holding it without the network (QUEUED, ANNOUNCED…) is unclear: it may
 * still land. "Not found" everywhere is "not known".
 */

import { deadline } from '../utils/abortTimeout';

export type Sighting = 'seen' | 'missing' | 'unclear';
export type ChainLookup = (txid: string) => Promise<Sighting>;

const TXID = /^[0-9a-f]{64}$/i;

/** ~30 s in total: the network can take seconds to show a transaction someone else just broadcast. */
export const RELEASE_CHECK_DELAYS_MS = [0, 3_000, 5_000, 7_000, 7_000, 8_000];
/** After keeping an action: look for it on chain for ~20 minutes, then leave it to the wallet's own review. */
export const SETTLE_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 240_000, 480_000, 480_000];

type F = (url: string, init?: RequestInit) => Promise<Response>;
const defaultFetch: F = (u, i) => fetch(u, i);
/**
 * Every chain lookup has a deadline (06c L6): refusal checks run inside the broadcaster call, under the wallet's
 * storage writer lock, so a hung WhatsOnChain or ARC must not hold storage. A timeout is an 'unclear' answer.
 */
export const LOOKUP_TIMEOUT_MS = 8_000;
/**
 * One lookup with a deadline that also works on iOS 15 (no AbortSignal.timeout there: utils/abortTimeout.ts). The
 * timer is cleared once the answer is in.
 */
const timedGet = async (f: F, url: string): Promise<Response> => {
  const d = deadline(LOOKUP_TIMEOUT_MS);
  try {
    return await f(url, { signal: d.signal });
  } finally {
    d.clear();
  }
};

/** WhatsOnChain: 200 seen (mempool or mined), 404 missing, anything else unclear. */
export const wocLookup =
  (f: F = defaultFetch): ChainLookup =>
  async (txid) => {
    try {
      const r = await timedGet(f, `https://api.whatsonchain.com/v1/bsv/main/tx/hash/${txid}`);
      if (r.status === 404) return 'missing';
      return r.ok ? 'seen' : 'unclear';
    } catch {
      return 'unclear';
    }
  };

/** ARC statuses that mean the network itself has the transaction (QUEUED, STORED, ANNOUNCED… only say ARC has it). */
export const ARC_ACCEPTED = new Set([
  'SEEN_ON_NETWORK',
  'SEEN_MULTIPLE_NODES',
  'ACCEPTED_BY_NETWORK',
  'MINED',
  'IMMUTABLE',
  'CONFIRMED',
]);
export const ARC_URL = 'https://arc.gorillapool.io';

/**
 * ARC's record (GorillaPool, the broadcaster our servers use): an accepted status is seen; 404 is missing; any other
 * status (ARC holds it, the network may not) or error is unclear. REJECTED / DOUBLE_SPEND is unclear too unless
 * `rejectedIsMissing` (review 4 Nov 2026, F1/F5): a GorillaPool refusal says nothing about the wallet's own broadcaster,
 * so it may count as "missing" only inside a retried check (chainSaysUnknown, chainVerdict), never on one snapshot.
 */
export const arcLookup =
  (f: F = defaultFetch, o: { rejectedIsMissing?: boolean } = {}): ChainLookup =>
  async (txid) => {
    try {
      const r = await timedGet(f, `${ARC_URL}/v1/tx/${txid}`);
      if (r.status === 404) return 'missing';
      if (!r.ok) return 'unclear';
      const s = String(((await r.json().catch(() => ({}))) as { txStatus?: unknown }).txStatus ?? '');
      if (ARC_ACCEPTED.has(s)) return 'seen';
      return o.rejectedIsMissing && /REJECTED|DOUBLE_SPEND/i.test(s) ? 'missing' : 'unclear';
    } catch {
      return 'unclear';
    }
  };

/**
 * 1Sat's BEEF store: 404 missing; a copy there is only "uploaded" (it holds refused transactions too), so it is
 * unclear, never seen (P0, 3 Nov 2026).
 */
export const oneSatLookup =
  (f: F = defaultFetch): ChainLookup =>
  async (txid) => {
    try {
      const r = await timedGet(f, `https://api.1sat.app/1sat/beef/${txid}`);
      return r.status === 404 ? 'missing' : 'unclear';
    } catch {
      return 'unclear';
    }
  };

/**
 * For unsentExpiry only: a copy in 1Sat's BEEF store counts as "seen", because what it triggers there is the wallet's
 * own send of that exact transaction (sendWith), whose verdict is chain-checked (services/refusalRecheck.ts).
 */
export const oneSatPresenceLookup =
  (f: F = defaultFetch): ChainLookup =>
  async (txid) => {
    try {
      const r = await timedGet(f, `https://api.1sat.app/1sat/beef/${txid}`);
      if (r.status === 404) return 'missing';
      return r.ok ? 'seen' : 'unclear';
    } catch {
      return 'unclear';
    }
  };

/** Is it on the network, one snapshot: WhatsOnChain and ARC (an ARC refusal is unclear here). */
export const chainLookups = (f?: F): ChainLookup[] => [wocLookup(f), arcLookup(f)];
/** For retried checks only (chainVerdict, chainSaysUnknown): an ARC refusal counts as missing there. */
export const releaseLookups = (f?: F): ChainLookup[] => [wocLookup(f), arcLookup(f, { rejectedIsMissing: true })];
/**
 * Abort checks (every one must say missing on every retry: chainSaysUnknown) and settle checks (any may say seen):
 * chain plus 1Sat's store.
 */
export const defaultLookups = (f?: F): ChainLookup[] => [...releaseLookups(f), oneSatLookup(f)];
/** unsentExpiry's lookups (see oneSatPresenceLookup); its releases go through chainSaysUnknown's retries. */
export const expiryLookups = (f?: F): ChainLookup[] => [...releaseLookups(f), oneSatPresenceLookup(f)];

/**
 * The chain's verdict over ~30 s of retries (review 4 Nov 2026, F1): 'seen' as soon as any lookup sees it; 'missing'
 * only when every lookup says missing on every retry; otherwise 'unclear'. A refusal is believed only on 'missing'.
 */
export async function chainVerdict(
  txid: string,
  lookups: ChainLookup[] = releaseLookups(),
  o: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Sighting> {
  if (!TXID.test(txid) || !lookups.length) return 'unclear';
  const sleep = o.sleep ?? sleepMs;
  let allMissing = true;
  for (const d of o.delaysMs ?? RELEASE_CHECK_DELAYS_MS) {
    if (d > 0) await sleep(d);
    for (const look of lookups) {
      const r = await look(txid).catch((): Sighting => 'unclear');
      if (r === 'seen') return 'seen';
      if (r !== 'missing') allMissing = false;
    }
  }
  return allMissing ? 'missing' : 'unclear';
}

/**
 * Might the network have this txid? (P0, 3 Nov 2026.) False only when every lookup cleanly says "not found"; a sighting
 * or any unclear answer is true (fail closed: never abort what may be out). The wallet's own stored copy and 1Sat's
 * BEEF store are not asked: neither says anything about the network.
 */
export async function chainMayHave(txid: string, lookups: ChainLookup[] = chainLookups()): Promise<boolean> {
  if (!TXID.test(txid)) return false;
  if (!lookups.length) return true;
  for (const look of lookups) if ((await look(txid).catch((): Sighting => 'unclear')) !== 'missing') return true;
  return false;
}

/** 'known' when any lookup has seen it, 'unknown' only when every one cleanly says "not found"; else 'unclear'. */
export async function knownToAny(
  txid: string,
  lookups: ChainLookup[] = chainLookups(),
): Promise<'known' | 'unknown' | 'unclear'> {
  if (!TXID.test(txid) || !lookups.length) return 'unclear';
  const said = await Promise.all(lookups.map((look) => look(txid).catch((): Sighting => 'unclear')));
  if (said.includes('seen')) return 'known';
  return said.every((x) => x === 'missing') ? 'unknown' : 'unclear';
}

/** Any lookup has seen it (the network has it). */
export async function chainHasSeen(txid: string, lookups: ChainLookup[] = chainLookups()): Promise<boolean> {
  if (!TXID.test(txid)) return false;
  for (const look of lookups) if ((await look(txid).catch((): Sighting => 'unclear')) === 'seen') return true;
  return false;
}

const sleepMs = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

/**
 * True only when every lookup, on every retry, gave a clean "missing". Any sighting, error or unclear answer is
 * false (do not abort). Fails closed.
 */
export async function chainSaysUnknown(
  txid: string,
  o: { lookups?: ChainLookup[]; delaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  if (!TXID.test(txid)) return false;
  const lookups = o.lookups ?? defaultLookups();
  if (!lookups.length) return false;
  const sleep = o.sleep ?? sleepMs;
  for (const d of o.delaysMs ?? RELEASE_CHECK_DELAYS_MS) {
    if (d > 0) await sleep(d);
    for (const look of lookups) {
      const r = await look(txid).catch((): Sighting => 'unclear');
      if (r !== 'missing') return false;
    }
  }
  return true;
}

/**
 * Did the server say, explicitly, that it did not broadcast? Our servers (theme orders, bit-sign, NPG melt, the
 * bMail relay) only refuse with a 4xx BEFORE broadcasting; a broadcast failure is a 502 ('broadcast_failed'), and
 * a 502 can come back after the network already took it (the 16:17 case). So: a 4xx is "not broadcast"; anything
 * else (5xx, network error, timeout, a thrown non-HTTP error) is not.
 */
export function refusedBeforeBroadcast(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

export type UnsentWallet = {
  abortAction: (args: { reference: string }) => Promise<unknown>;
  createAction?: (args: {
    description: string;
    options: { sendWith: string[]; acceptDelayedBroadcast?: boolean };
  }) => Promise<{ sendWithResults?: { txid: string; status: string }[] } | unknown>;
};

export type ReleaseOpts = {
  /** The server's explicit answer: true only for a refusal made before broadcast (refusedBeforeBroadcast). */
  notBroadcast: boolean;
  lookups?: ChainLookup[];
  delaysMs?: number[];
  settleDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  log?: (m: string) => void;
  /** Settle in the background (default). Tests await it instead. */
  background?: boolean;
};

export type ReleaseOutcome =
  /** `aborted`: the wallet's own answer. Only an exact true counts: it can also resolve and say it did not. */
  { kind: 'aborted'; aborted: true } | { kind: 'kept'; reason: KeptReason | 'not-a-txid' };
type KeptReason = 'server-may-have-broadcast' | 'chain-has-it-or-unclear' | 'wallet-did-not-drop-it';

/**
 * The one way to release an unsent transaction after its rawtx left the device. Returns what it did; never
 * throws. A kept action is watched and, once the chain has it, sent through the wallet's normal path.
 */
export async function releaseAfterHandoff(
  wallet: UnsentWallet,
  txid: string,
  o: ReleaseOpts,
): Promise<ReleaseOutcome & { settled?: Promise<SettleResult> }> {
  const log = o.log ?? ((m: string) => console.warn(m));
  if (!TXID.test(txid)) {
    log(`[bwx-unsent] ${txid}: not a txid; kept (no abort)`);
    return { kind: 'kept', reason: 'not-a-txid' };
  }
  const keep = (reason: KeptReason) => {
    log(`[bwx-unsent] ${txid}: kept, not aborted (${reason}); watching the chain`);
    const settled = settleWhenSeen(wallet, txid, o);
    if (o.background !== false) void settled;
    return { kind: 'kept' as const, reason, settled };
  };
  if (!o.notBroadcast) return keep('server-may-have-broadcast');
  if (!(await chainSaysUnknown(txid, o))) return keep('chain-has-it-or-unclear');
  try {
    const r = (await wallet.abortAction({ reference: txid })) as { aborted?: unknown } | null | undefined;
    if (r?.aborted !== true) return keep('wallet-did-not-drop-it');
    log(`[bwx-unsent] ${txid}: server refused before broadcast and the chain has no copy after retries; aborted`);
  } catch (e) {
    log(`[bwx-unsent] ${txid}: abort refused by the wallet (${e instanceof Error ? e.message : String(e)})`);
    return keep('wallet-did-not-drop-it');
  }
  return { kind: 'aborted', aborted: true };
}

export type SettleResult = 'sent' | 'not-seen' | 'send-failed' | 'no-wallet-send';

/**
 * Watch a kept action; when the chain has it, ask the wallet to send it (createAction sendWith). The network
 * already holds it, so this only moves storage from 'nosend' to sent: the monitor then fetches the proof and the
 * change counts as settled. If it is never seen the action stays nosend for the wallet's background review and
 * Settings › Find missing coins. NB: the funder never spends a nosend action's change (wallet-toolbox funds only from
 * completed / unproven / sending), although the balance counts it.
 */
export async function settleWhenSeen(
  wallet: UnsentWallet,
  txid: string,
  o: Pick<ReleaseOpts, 'lookups' | 'settleDelaysMs' | 'sleep' | 'log'> = {},
): Promise<SettleResult> {
  const log = o.log ?? ((m: string) => console.warn(m));
  const lookups = o.lookups ?? defaultLookups();
  const sleep = o.sleep ?? sleepMs;
  if (!wallet.createAction) return 'no-wallet-send';
  for (const d of o.settleDelaysMs ?? SETTLE_DELAYS_MS) {
    await sleep(d);
    let seen = false;
    for (const look of lookups) if (!seen) seen = (await look(txid).catch((): Sighting => 'unclear')) === 'seen';
    if (!seen) continue;
    try {
      const r = (await wallet.createAction({
        description: 'Payment the network has',
        options: { sendWith: [txid], acceptDelayedBroadcast: false },
      })) as { sendWithResults?: { txid: string; status: string }[] } | undefined;
      const mine = r?.sendWithResults?.find((x) => x.txid === txid);
      log(`[bwx-unsent] ${txid}: on chain; handed to the wallet's send path (${mine?.status ?? 'no result'})`);
      return mine && mine.status === 'failed' ? 'send-failed' : 'sent';
    } catch (e) {
      log(
        `[bwx-unsent] ${txid}: on chain but the wallet's send failed (${e instanceof Error ? e.message : String(e)})`,
      );
      return 'send-failed';
    }
  }
  log(`[bwx-unsent] ${txid}: not seen on chain yet; left pending for the wallet's review`);
  return 'not-seen';
}

export type HandOffResult = 'sent' | 'pending' | 'refused' | 'unknown';

type SendResults = {
  sendWithResults?: { txid: string; status: string }[];
  /** The broadcaster's per-txid answers: `notDelayedResults` on a result, `reviewActionResults` on WERR_REVIEW_ACTIONS. */
  notDelayedResults?: { txid: string; status: string }[];
  reviewActionResults?: { txid: string; status: string }[];
};

/**
 * Broadcast a stored, unsent payment through the wallet's own send path, now (P0, 3 Nov 2026). Store payments use it
 * (mobile/themeOrder/storePay.ts) once their rows are backed up.
 *
 * createAction({ sendWith: [txid] }) builds, signs and spends nothing new: storage sends that exact transaction as
 * AtomicBEEF with every unmined ancestor through the wallet's broadcaster, and from then on treats it like any send:
 * retried while the service is unreachable ('sending', the Monitor's SendWaiting), its proof fetched, and failed with
 * its inputs released only on a network refusal (which services/refusalRecheck.ts checks against the chain first).
 * Never aborts, never throws.
 *  - 'sent': the broadcaster accepted it ('unproven'; NB 1Sat counts QUEUED / ANNOUNCED as accepted, so this is not
 *    proof the network has it: the Store's server decides "paid");
 *  - 'pending': no verdict yet ('sending'): the wallet keeps retrying it;
 *  - 'refused': the network refused it (a broadcast verdict, after the chain re-check): the toolbox failed it and gave
 *    its inputs back;
 *  - 'unknown': nothing was posted, or the wallet couldn't say (e.g. no stored row for that txid: never "refused").
 */
export async function sendThroughWallet(
  wallet: UnsentWallet,
  txid: string,
  o: { log?: (m: string) => void } = {},
): Promise<HandOffResult> {
  const log = o.log ?? ((m: string) => console.warn(m));
  if (!TXID.test(txid) || !wallet.createAction) return 'unknown';
  const verdict = (r: SendResults | undefined, how: string): HandOffResult | null => {
    const mine = r?.sendWithResults?.find((x) => x.txid === txid);
    if (!mine) return null;
    const posted = (r?.notDelayedResults ?? r?.reviewActionResults)?.find((x) => x.txid === txid);
    log(`[bwx-unsent] ${txid}: wallet send ${mine.status}${posted ? ` (${posted.status})` : ' (not posted)'}${how}`);
    if (mine.status === 'unproven') return 'sent';
    if (mine.status === 'sending') return 'pending';
    // 'failed' counts as a refusal only when the broadcaster actually answered for it; without a post (no stored row,
    // a request that wasn't ready) nothing went out and nothing was refused.
    if (mine.status === 'failed') return posted ? 'refused' : 'unknown';
    return 'unknown';
  };
  try {
    const r = (await wallet.createAction({
      description: 'Send a Store payment',
      options: { sendWith: [txid], acceptDelayedBroadcast: false },
    })) as SendResults | undefined;
    return verdict(r, '') ?? 'unknown';
  } catch (e) {
    // With acceptDelayedBroadcast:false any result but 'unproven' comes back as WERR_REVIEW_ACTIONS carrying the
    // sendWithResults and the broadcaster's answers as reviewActionResults (wallet-toolbox
    // throwIfAnyUnsuccessfulCreateActions).
    const v = verdict(e as SendResults, ', reported as an error');
    if (v) return v;
    log(`[bwx-unsent] ${txid}: the wallet's send failed (${e instanceof Error ? e.message : String(e)})`);
    return 'unknown';
  }
}
