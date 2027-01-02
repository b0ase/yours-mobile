/**
 * bWallet side of phone pairing (tokenblaster.lol docs/wallet-connect.md §4).
 *
 * A desktop site shows a QR; bWallet scans it, joins the relay channel, checks the relay's
 * verifiedOrigin against the QR, shows the origin and a 4-digit code, and on Connect relays the
 * site's BRC-100 calls into the same approval path the in-app browser uses (handleSiteCall), with
 * originator fixed to the verified origin for the life of the session.
 */
import { PrivateKey } from '@bsv/sdk';
import {
  Sealer,
  WRONG_NUMBER,
  derivePairNumber,
  deriveSession,
  isSealed,
  parsePairUrl,
  relaySocketUrl,
  newClaim,
  walletClaimFor,
  sessionWalletClaim,
  claimDigestSync,
  isAllowedRelay,
  type HelloFrame,
  type PairLink,
  type PairMessage,
  type RelayFrame,
} from '../../pair/protocol';
import { inOrder } from '../../pair/in-order';
import {
  claimRid,
  planReturn,
  returnIsFoldable,
  type ReturnExtra,
  type ReturnPlan,
  type ReturnPlatform,
} from '../../pair/returnTo';
import { returnPlatform } from './openReturn';
import { NUMBER_SITES, mustPairAgain, needsNumber } from './numberSites';
import { pairFrom, plainName, type PairFrom, type PairSource } from './pairWords';
import { closeSiteSheets, handleSiteCall } from '../dappBrowser';
import {
  ANOTHER_WALLET_CODE,
  accountAskRefusal,
  anotherWallet,
  plainActionOf,
  type AccountAsk,
} from '../../services/forAccount';
import { legacyPairedOrigin, pairedOrigin } from '../../services/originKey';
import { setProvenPairingCheck } from '../../services/crossSiteSignGuard';
import { APP_NAME } from '../storeBuild';
import type { OneSatContext } from '@1sat/actions';
import { fetchExchangeRate } from '../../utils/wallet';
import { AgentCallError, CLI_ORIGIN, handleAgentCall, type AgentGrant } from './agentPairing';
import { ReplyBook } from './replies';
import { handleBitsignCall, isBitsignAction } from './bitsign';
import { dropTwetchAsks, handleTwetchCall, isTwetchAction, type TwetchWallet } from '../twetch/twetchCalls';
import type { TwetchStore } from '../twetch/twetchLink';
import { USER_DENIED_CODE, deniedMessage, isUserDenied } from '../../services/userDenied';
import { DENIED, failureFieldsOf } from '../../services/failureClass';
import { siteFailure, withFailureFields } from '../../services/siteError';
import { PAIR_MIRROR_KEY, toPairMirror } from '../../services/pairedPromptGuard';
import {
  closeConnectCardsFor,
  foldedLoginRequest,
  dropLogins,
  forgetLogin,
  handlePairLoginCall,
  signFoldedLogin,
  watchConnectCard,
} from './pairLogin';
import { accountNamesFor } from '../names/accountNames';
import { PAIR_REVOKE_QUEUE_KEY, PAIR_SESSIONS_KEY } from './storage';
import { dropProposalFromSession } from '../agents/strategyProposal';

/**
 * The pairing itself has ended (24 h idle, agent grant expired, disconnected, or bound to another account), so the
 * site must show its QR again. Distinct from ERR_PERMISSION_DENIED, which only ever means the user said no.
 * Sent as a call's error `{ code: 'REPAIR_NEEDED', message }` and as the reason of the phone's close frame.
 */
export const CLI_ONLY_FROM_SETTINGS = `To pair the ${APP_NAME} CLI, open Agents › Pair the CLI (or Settings › Paired websites) and scan from there. Only do this if you just ran \`bwalletx login\` on your own computer.`;
export const REPAIR_NEEDED_CODE = 'REPAIR_NEEDED';
export const REPAIR_NEEDED_MESSAGE = 'This pairing has ended. Scan the QR code on the site again to reconnect.';
/** The relay refused the join: someone else already joined with this QR, or it expired. */
export const PAIR_CODE_USED_MESSAGE = 'This code has expired or was already used.';
export const PAIR_CODE_EXPIRED_MESSAGE = 'This code has expired. Ask the site for a new one.';
export const PAIR_ACCOUNT_CHANGED_MESSAGE =
  'You switched accounts, so nothing was connected. Open the link on the site again to connect this account.';
/** A listed site (numberSites.ts) always asks for its number, so a code that doesn't isn't its own. */
export const NOT_THE_REAL_SITE_MESSAGE = "This code didn't come from the real site. Nothing was signed in.";
/** No page asks for both: a number is for another screen, a return for this one. */
export const MIXED_CODE_MESSAGE = "This code isn't one a real site makes. Nothing was signed in.";
export const WRONG_NUMBER_MESSAGE =
  "That wasn't the number, so nothing was signed in and this code is finished. If a computer in front of you is showing one, get a new code there and try again.";
export const NO_NUMBER_MESSAGE =
  'Nothing was signed in. If someone sent you that code or asked you to scan it, do not scan another one from them.';
export const PAIR_UNREACHABLE_MESSAGE = 'Could not reach the pairing service. Check your connection and try again.';
/** The site sent a sealed close before Connect: on the site, the user said the codes didn't match. */
export const SITE_SAID_NO_MESSAGE =
  "The website said the codes didn't match, so nothing was connected. Ask the site for a new QR code.";
export const SITE_CLOSED_MESSAGE = 'The website ended the pairing, so nothing was connected.';

/**
 * A page sees a refused join and an unreachable relay the same way (error, then close 1006), so ask the relay whether
 * it is up. No-cors: an opaque answer is enough to know it was reached. Never throws.
 */
async function relayReachable(relay: string): Promise<boolean> {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(relay);
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 4000) : null;
  try {
    await fetch(`${local ? 'http' : 'https'}://${relay}/health`, {
      mode: 'no-cors',
      cache: 'no-store',
      credentials: 'omit',
      ...(ctl ? { signal: ctl.signal } : {}),
    });
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** What paired-CLI calls need from the app; TopNav keeps it current (wallet context + open account). */
let agentDeps: {
  ctx: OneSatContext | undefined;
  currentId: string | undefined;
  feeRate?: () => number;
  /** How many accounts the wallet holds; decides whether pre-binding sessions are adopted (see bindToAccount). */
  accountCount?: number;
  /** Identity addresses of every account in the wallet: another account's pairings are parked, not dropped (isDormant). */
  accountIds?: string[];
  /** The open account's Twetch signing key store (twetch/twetchLink.ts), for twetch.* calls. */
  twetch?: TwetchStore;
} = {
  ctx: undefined,
  currentId: undefined,
};
export const setAgentPairDeps = (d: typeof agentDeps) => {
  const changed = d.currentId !== agentDeps.currentId;
  // Locked, or another account opened: a sheet still up names the account that was open, so it goes.
  if ((agentDeps.ctx && !d.ctx) || (changed && agentDeps.currentId)) {
    dropLogins();
    dropTwetchAsks();
  }
  agentDeps = d;
  if (d.currentId === switchingTo) switchingTo = undefined;
  // Sessions are revived only for the account that made them, so the reconnect waits for the open account.
  if (changed && started && d.currentId) reconnectAll();
};
/** The account a switch has just chosen, until the page knows it (settleAccountAsks). */
let switchingTo: string | undefined;
/** Per channel: the calls running now that named an account (services/forAccount.ts), each settled once answered. */
const accountAsks = new Map<string, Set<Promise<void>>>();
const askRefusal = (m: { forAccount?: unknown; until?: unknown }) =>
  // Not known yet (the wallet is still starting): background.ts checks again once it is open, before any sheet.
  accountAskRefusal(m, { address: switchingTo ?? agentDeps.currentId }, { unknownIsFine: true });

/**
 * The person has switched account and the app is about to reload into it. Payments that named the account they are for
 * are closed first, so their sites hear ANOTHER_WALLET instead of nothing. Waits `capMs` at most; one that was already
 * approved may be on its way and keeps its real answer.
 */
export async function settleAccountAsks(to: string, capMs = 3000): Promise<void> {
  if (!accountAsks.size) return;
  switchingTo = to;
  const running = [...accountAsks.values()].flatMap((s) => [...s]);
  const all = loadAll().filter((s) => accountAsks.has(s.c));
  await Promise.race([
    Promise.all([...all.map((s) => closeSheets(keyOf(s))), ...running]),
    new Promise<void>((r) => setTimeout(r, capMs)),
  ]);
}
let closeSheets: (originator: string) => Promise<void> = closeSiteSheets;
/** Tests: what closes a site's open sheets. */
export const setSheetCloser = (fn: typeof closeSheets) => {
  closeSheets = fn;
};

let rateCache = { at: 0, rate: 0 };
const bsvUsd = async () => {
  if (Date.now() - rateCache.at > 60_000 || !rateCache.rate)
    rateCache = { at: Date.now(), rate: await fetchExchangeRate('main').catch(() => rateCache.rate) };
  return rateCache.rate;
};

const KEY = PAIR_SESSIONS_KEY;
const REVOKE_QUEUE = PAIR_REVOKE_QUEUE_KEY;
const SWEEP_FLAG = 'bwallet.pair.sweptBareHostGrants.v1';
const SWEEP_HOST_KEY_FLAG = 'bwallet.pair.sweptHostPairedKeys.v1';
/** A session's permission key: its host plus its own channel (originKey.ts pairedOrigin). */
const keyOf = (s: { origin: string; c: string }) => pairedOrigin(s.origin, s.c);

/**
 * Disconnect must withdraw what the pairing was given (b-Aware report, 23 Oct 2026): the paired key
 * "<host>.paired.invalid" depends on the host alone, so grants and the monthly allowance left under it were
 * inherited by the next pairing that reported the same host. Revocation goes through the same background action
 * as History › Connections › Revoke all (revokeAllForOriginator: every grant type, spending included, and the
 * permission cache). Originators that could not be revoked yet are queued and retried, never dropped.
 */
type Revoke = (originator: string) => Promise<boolean>;
const defaultRevoke: Revoke = async (originator) => {
  const c = (globalThis as { chrome?: { runtime?: { sendMessage?: (m: unknown) => Promise<unknown> } } }).chrome;
  if (!c?.runtime?.sendMessage) return false;
  const r = (await c.runtime
    .sendMessage({ action: 'PERMISSIONS_REVOKE_ALL', originator, allAccounts: true })
    .catch(() => null)) as {
    success?: boolean;
  } | null;
  return !!r?.success;
};
let revoke: Revoke = defaultRevoke;
/** Tests only. */
/** The shell the return opens in (openReturn.ts), overridable for tests. */
let platformOverride: ReturnPlatform | null = null;
const returnPlatformNow = (): ReturnPlatform => platformOverride ?? returnPlatform();
/** Tests: pretend to be the iOS or Android app (null: the real shell). */
export const setReturnPlatform = (p: ReturnPlatform | null) => {
  platformOverride = p;
};
export const setPairRevoker = (fn: Revoke) => {
  revoke = fn;
};
// The call into the approval path. Tests swap it per sessions copy; null puts the real handleSiteCall back.
let numberSites: readonly string[] = NUMBER_SITES;
/** Tests: which sites always need the number (null: the real list). */
export const setNumberSites = (sites: readonly string[] | null) => {
  numberSites = sites ?? NUMBER_SITES;
};
let siteCallOverride: typeof handleSiteCall | null = null;
export const setSiteCaller = (fn: typeof handleSiteCall | null) => {
  siteCallOverride = fn;
};
const readQueue = (): string[] => {
  try {
    const q = JSON.parse(localStorage.getItem(REVOKE_QUEUE) || '[]');
    return Array.isArray(q) ? q.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};
const writeQueue = (q: string[]) => {
  try {
    if (q.length) localStorage.setItem(REVOKE_QUEUE, JSON.stringify([...new Set(q)]));
    else localStorage.removeItem(REVOKE_QUEUE);
  } catch {
    /* storage unavailable */
  }
};
/** How long a new pairing waits for the leftover-grant revoke before showing the approval (it keeps running). */
const JOIN_REVOKE_WAIT_MS = 3000;
/** Revoke every queued originator plus `more`; keep whatever failed for the next try. */
export async function flushRevocations(more: string[] = []): Promise<void> {
  const pending = [...new Set([...readQueue(), ...more])];
  if (!pending.length) return;
  writeQueue(pending);
  const left: string[] = [];
  for (const o of pending) if (!(await revoke(o).catch(() => false))) left.push(o);
  writeQueue(left);
}
const hostOf = (origin: string): string | null => {
  try {
    return new URL(origin).host || null;
  } catch {
    return null;
  }
};
/**
 * Before 5.2.38 (commit 9f57eb29) a paired session's grants were written under the site's bare host. Sweep those
 * once for every stored session, so the paired session and the in-app browser stop sharing a key.
 */
const sweepBareHostGrants = () => {
  try {
    if (localStorage.getItem(SWEEP_FLAG)) return;
    const hosts = load()
      .map((s) => hostOf(s.origin))
      .filter((h): h is string => !!h);
    localStorage.setItem(SWEEP_FLAG, '1');
    if (hosts.length) void flushRevocations(hosts);
  } catch {
    /* storage unavailable: try again next start */
  }
};
/**
 * Before 24 Oct 2026 the paired key was "<host>.paired.invalid", shared by every pairing claiming that host. Revoke
 * those once; current sessions keep working under their per-channel key and ask again.
 */
const sweepHostPairedKeys = () => {
  try {
    if (localStorage.getItem(SWEEP_HOST_KEY_FLAG)) return;
    const keys = load().flatMap((s) => {
      try {
        return [legacyPairedOrigin(s.origin)];
      } catch {
        return [];
      }
    });
    localStorage.setItem(SWEEP_HOST_KEY_FLAG, '1');
    if (keys.length) void flushRevocations(keys);
  } catch {
    /* storage unavailable: try again next start */
  }
};
const IDLE_MS = 24 * 60 * 60 * 1000;
/** However busy it is, a pairing ends after this and the site shows a new code. */
const MAX_AGE_MS = 30 * IDLE_MS;

export type StoredSession = {
  c: string;
  r: string;
  origin: string;
  sitePub: string;
  phoneKey: string; // pairing key only (hex); not a wallet key
  sent: number;
  lastSeen: number;
  createdAt: number;
  lastUsed: number;
  /** Set for a bWalletX CLI / MCP pairing (origin CLI_ORIGIN): the agent account, scopes and expiry. */
  agent?: AgentGrant;
  /** Identity address of the account that paired. Missing on sessions stored before 23 Oct 2026. */
  account?: string;
  /** Relay role claim (protocol.ts newClaim): only this wallet can rejoin the channel. Missing on older sessions. */
  claim?: string;
  /**
   * 2: `claim` is the session claim (protocol.ts sessionWalletClaim) and the relay bound it, so rejoins send its digest
   * as `nc`. Unset: `claim` is the QR claim or a random one (relays or sessions from before 12 Nov 2026).
   */
  wcv?: 2;
  /** The site proved its origin (protocol.ts verifyPairProof). Unset: the host is only claimed. */
  proven?: boolean;
  /** The page's number was typed for this pairing. Said in every `ready`: the site's first one may be a repeat. */
  nm?: 1;
  /** Where its code came from, for the words on its sign-in sheet. Missing on sessions stored before 31 Dec 2026. */
  from?: PairFrom;
};

/** What the UI shows while a scan is being confirmed. A CLI pairing passes its grant to confirm. */
export type PendingPair = {
  origin: string;
  code: string;
  cli: boolean;
  /** Where the code came from (pairWords.ts). The card's words follow it. */
  from: PairFrom;
  /** The page shows two digits, and they must be typed (enterNumber) before confirm does anything. */
  number: boolean;
  /**
   * Checks them, once. Right: true, and confirm works. Wrong: false; the pairing has ended on both sides, nothing is
   * stored and this code can't be used again.
   */
  enterNumber: (typed: string) => boolean;
  /** The site proved its origin with its well-known pairing key; else the UI says "claims to be". */
  proven: boolean;
  /**
   * Where to send the user after Connect (v2 link, proof checked, `ret` on the proven origin), or null. Not yet
   * claimed: takeReturn() spends the one-time `rid` and returns null if it was already used.
   */
  returnPlan: ReturnPlan;
  takeReturn: () => ReturnPlan;
  /**
   * The link carries the site's sign-in challenge (@bwalletx/connect 0.9.0) and it can be signed: Connect signs in too
   * (the card says so). P0 22 Nov 2026: on one phone a separate sign-in request would arrive while bWallet is in the
   * background, after the user has gone back to the browser, so the sign-in never happened.
   */
  signIn: boolean;
  /** The account that signs in on this card ("b0asex"), or '' when it has no name. Shown on the card (review 22 Nov). */
  signInAs: string;
  /**
   * Resolves, once `ready` is sealed, with what a same-phone return carries (the wallet's pairing key and that sealed
   * ready), or null (a gone card, a CLI pairing).
   */
  confirm: (agent?: AgentGrant) => Promise<ReturnExtra | null>;
  cancel: () => void;
  /**
   * Called once if the card is no longer wanted before Connect or Cancel: the site closed its QR (its socket left the
   * channel), or it signed in through another pairing meanwhile (pairLogin.ts closeConnectCardsFor). With a message
   * when the user should see why: the site ended the pairing itself (its user said the codes didn't match).
   */
  onGone: (f: (message?: string) => void) => void;
  /** Why the card ended without connecting (expired, account changed), or undefined. */
  goneReason: () => string | undefined;
};

/**
 * The sign guard names a paired session's site only when that pairing proved its origin (b-Aware 25 Oct 2026). Review 3
 * (22 Nov 2026): origin proofs are no longer trusted (a site's proof route signs for any caller that sets an Origin
 * header, which a script can), so no pairing counts as proven, including ones stored with `proven` before.
 */
setProvenPairingCheck(() => false);

type Listener = () => void;
const listeners = new Set<Listener>();
const emit = () => listeners.forEach((l) => l());
export const subscribePairs = (l: Listener) => (listeners.add(l), () => void listeners.delete(l));

// Loopback relay: dev builds and bun tests only (Vite never defines NODE_ENV on import.meta.env in a build).
const ALLOW_LOCAL_RELAY =
  import.meta.env.DEV === true || (import.meta.env as Record<string, unknown>).NODE_ENV === 'test';

/**
 * Pairings stored before the relay was pinned (audit H1) may point at any relay. Drop them for good; the user pairs
 * again through relay.bwallet.space.
 */
export const dropUntrustedRelays = (all: StoredSession[], allowLocal = ALLOW_LOCAL_RELAY) =>
  all.filter((s) => isAllowedRelay(s.r, allowLocal));

const isCurrent = (s: StoredSession, now = Date.now()) =>
  s.agent
    ? now < s.agent.expiresAt
    : now - s.lastUsed < IDLE_MS && now - s.createdAt < MAX_AGE_MS && !mustPairAgain(s, numberSites);

/**
 * Bumped for a channel whenever its pairing ends here (forget, lapse, closeAllPairings). A paired-computer spend can wait
 * in the spend queue behind a slow mint; it checks the generation it started with before it signs (b-Aware report,
 * 13 Nov 2026), so an unpair always wins, even when storage is blocked and the stored session can't be removed.
 */
const revokedGen = new Map<string, number>();
const revokeChannel = (c: string) => revokedGen.set(c, (revokedGen.get(c) ?? 0) + 1);

/** A pairing that ended takes its waiting strategy proposal with it (b-Aware 315 review): nothing outlives the pairing. */
const dropProposalsOf = (s: StoredSession | undefined) => {
  if (s?.agent) dropProposalFromSession(s.agent.agentId, s.c);
};

/**
 * A session that lapses (24 h idle, agent grant expired, unpinned relay) is dropped like a Disconnect: its socket
 * closes and the paired key's grants are queued for revocation (b-Aware report, 23 Oct 2026), unless another
 * current session still uses the same paired key. The queue is written before anything else so a revoke is
 * never lost.
 */
const dropLapsed = (dropped: StoredSession[], kept: StoredSession[]) => {
  const inUse = new Set(kept.map(keyOf));
  const origins = [...new Set(dropped.map(keyOf))].filter((o) => !inUse.has(o));
  if (origins.length) writeQueue([...readQueue(), ...origins]);
  for (const s of dropped) {
    revokeChannel(s.c);
    dropProposalsOf(s);
    replies.forget(s.c);
    const l = live.get(s.c);
    if (!l) continue;
    if (l.retry) clearTimeout(l.retry);
    live.delete(s.c);
    // Tell the site the pairing ended (it shows its QR again) rather than going silent.
    void send(s.c, { t: 'close', reason: REPAIR_NEEDED_CODE }, l).finally(() => l.ws.close());
  }
  if (origins.length) void flushRevocations();
};

/**
 * A pairing belongs to the account that made it (b-Aware report, 23 Oct 2026): a different wallet restored on the
 * same device must not inherit live site channels. Once the open account is known, sessions of any other account are
 * dropped like a lapse. Sessions stored before the binding have no account: they are adopted only when the wallet
 * holds exactly one account (it must be the one that paired them); otherwise dropped, and the user pairs again.
 */
export const bindToAccount = (
  all: StoredSession[],
  current: string | undefined,
  accountCount: number | undefined,
): StoredSession[] => {
  if (!current) return all;
  return all.flatMap((s) => {
    if (s.account === current) return [s];
    if (!s.account && accountCount === 1) return [{ ...s, account: current }];
    return [];
  });
};

/**
 * Mirror the guard's fields into chrome.storage.local for the background worker (services/pairedPromptGuard.ts).
 * lastUsed is rounded down to the minute so a busy channel doesn't write on every frame.
 */
let lastMirror = '';
const mirrorSessions = (all: StoredSession[]) => {
  const c = (globalThis as { chrome?: { storage?: { local?: { set?: (v: unknown) => Promise<unknown> } } } }).chrome;
  if (!c?.storage?.local?.set) return;
  const value = toPairMirror(all.map((s) => ({ ...s, lastUsed: s.lastUsed - (s.lastUsed % 60_000) })));
  const json = JSON.stringify(value);
  if (json === lastMirror) return;
  lastMirror = json;
  void c.storage.local.set({ [PAIR_MIRROR_KEY]: value })?.catch?.(() => {
    lastMirror = '';
  });
};

/** The stored session for a channel, read without dropping anything (load() has side effects). */
const peek = (c: string): StoredSession | undefined => {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '[]') as StoredSession[];
    return Array.isArray(raw) ? raw.find((s) => s.c === c) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * A pairing made by another account that is still in this wallet (owner, 13 Nov 2026: switching to the main account and
 * back wiped the agent account's CLI pairing, and the CLI got no answer). It is parked: kept in storage, but no socket,
 * no calls, not listed and not mirrored to the background, because calls run on the open account. Switching back to
 * its account revives it. Only a pairing whose account is gone from the wallet is dropped (bindToAccount).
 */
const isDormant = (s: StoredSession) =>
  !!agentDeps.currentId &&
  !!s.account &&
  s.account !== agentDeps.currentId &&
  !!agentDeps.accountIds?.includes(s.account);

/** Close a parked pairing's socket without telling the site anything: it is still paired, just not answering here. */
const park = (c: string) => {
  const l = live.get(c);
  if (!l) return;
  if (accountAsks.has(c)) return; // it still owes the site an answer: parked right after (onSiteRequest)
  if (l.retry) clearTimeout(l.retry);
  live.delete(c);
  l.ws.onclose = null;
  l.ws.onmessage = null;
  try {
    l.ws.close();
  } catch {
    /* already gone */
  }
};

/** The open account's sessions (`kept`) and other accounts' parked ones (`dormant`); drops the rest. */
const loadSplit = (): { kept: StoredSession[]; dormant: StoredSession[] } => {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '[]') as StoredSession[];
    if (!Array.isArray(raw)) return { kept: [], dormant: [] };
    const now = Date.now();
    const trusted = new Set(dropUntrustedRelays(raw));
    const current = raw.filter((s) => trusted.has(s) && isCurrent(s, now));
    const kept = bindToAccount(current, agentDeps.currentId, agentDeps.accountCount);
    const dormant = current.filter(isDormant);
    const persisted = [...kept, ...dormant];
    const adopted = kept.some((s) => !current.includes(s));
    if (persisted.length !== raw.length || adopted) {
      localStorage.setItem(KEY, JSON.stringify(persisted));
      const keptChannels = new Set(persisted.map((s) => s.c));
      dropLapsed(
        raw.filter((s) => !keptChannels.has(s.c)),
        persisted,
      );
    }
    // Before the open account is known `kept` is every session; mirror only once it is.
    if (agentDeps.currentId) mirrorSessions(kept);
    for (const s of dormant) park(s.c);
    return { kept, dormant };
  } catch {
    return { kept: [], dormant: [] };
  }
};
const load = (): StoredSession[] => loadSplit().kept;
/** Every stored session, parked ones included: what save() must write back so a change never drops them. */
const loadAll = (): StoredSession[] => {
  const { kept, dormant } = loadSplit();
  return [...kept, ...dormant];
};
/** False when the list couldn't be saved. */
const save = (all: StoredSession[]): boolean => {
  const text = JSON.stringify(all);
  let saved = false;
  try {
    localStorage.setItem(KEY, text);
    saved = localStorage.getItem(KEY) === text;
  } catch {
    /* storage blocked: sessions last until the app closes */
  }
  mirrorSessions(all.filter((s) => !isDormant(s)));
  emit();
  return saved;
};
export const pairedSites = () => load();

type Live = {
  ws: WebSocket;
  sealer: Sealer;
  stored: StoredSession;
  retry?: ReturnType<typeof setTimeout>;
  /** Reopened for a stored session (connect), not a fresh pairing. */
  resumed?: boolean;
  /** This pairing's session claim (protocol.ts sessionWalletClaim); its digest goes to the site in every `ready`. */
  session?: string;
  /** A v1 session's connect: the relay may answer that it now holds the session claim (see connect). */
  upgrade?: boolean;
  /** The relay admitted this socket (its verifiedOrigin frame arrived). */
  relayed?: boolean;
};
const live = new Map<string, Live>();
/** Per channel: which of its candidate claims the next connect brings (connect explains why). Memory only. */
const claimTry = new Map<string, number>();

/**
 * `ready` with `wcv: 2` and the session claim's digest: the site (if it is new enough) stores that the pairing is v2
 * and re-binds the wallet role to that digest on its next connect, with the site claim it opened the channel with.
 * That is how a v1 session upgrades (review 13 Nov 2026): the relay never lets a v1 claim bind on its own, because
 * whoever saw the QR holds the same claim. Older sites ignore both fields.
 * `forAccount: 1`: this wallet knows the payment calls for one named account (services/forAccount.ts).
 */
const readyFor = (l: Live): Extract<PairMessage, { t: 'ready' }> => ({
  t: 'ready',
  ...(l.session && { wcv: 2 as const, nc: claimDigestSync(l.session) }),
  forAccount: 1,
  ...(l.stored.nm && { nm: 1 as const }),
});

/**
 * Our hello again (plaintext, as at pairing). P0 22 Nov 2026: a site tab that slept through the pairing (iOS freezes
 * it while the user is in bWallet) may have lost the first hello with its frozen socket, or come back in a new tab, so
 * it can't open `ready` without our pairing key. Sites that already have it ignore a second hello.
 */
const helloFor = (stored: StoredSession): string =>
  JSON.stringify({
    t: 'hello',
    k: PrivateKey.fromHex(stored.phoneKey).toPublicKey().toString(),
    info: { name: APP_NAME, rdns: 'space.bwallet.mobile' },
  } satisfies HelloFrame);

const update = (c: string, patch: Partial<StoredSession>) =>
  save(loadAll().map((s) => (s.c === c ? { ...s, ...patch } : s)));

/** Answered / in-flight / unsent replies per channel (memory only). See replies.ts. */
let replies = new ReplyBook(); // let: __resetPairingForTests swaps in an empty book
/** Per-channel send chain: frames are sealed and sent one at a time so counters reach the site in order. */
const sendChains = new Map<string, Promise<void>>();

/** Seal and send on the channel's current socket; a reply that can't go now waits for reconnect. */
function send(c: string, msg: PairMessage, via?: Live): Promise<void> {
  const next = (sendChains.get(c) ?? Promise.resolve()).then(async () => {
    const l = live.get(c) ?? via; // via: a socket being closed (forget) still says goodbye
    if (!l || l.ws.readyState !== WebSocket.OPEN) {
      if (msg.t === 'res' && load().some((s) => s.c === c)) replies.hold(c, msg);
      return;
    }
    const frame = await l.sealer.seal(msg);
    if (l.ws.readyState !== WebSocket.OPEN) {
      if (msg.t === 'res') replies.hold(c, msg); // resealed with a fresh counter when it goes
      return;
    }
    l.ws.send(JSON.stringify(frame));
    update(c, { ...l.sealer.counters });
  });
  const tail = next.catch(() => {});
  sendChains.set(c, tail);
  return tail;
}

async function reply(l: Live, msg: PairMessage) {
  // Record a call's answer before sending it, so a repeat of the request is answered, never re-run.
  if (msg.t === 'res') {
    replies.finish(l.stored.c, msg.id, msg);
    if (!msg.error) update(l.stored.c, { lastUsed: Date.now() });
  }
  await send(l.stored.c, msg, l);
}

/** Send what was held while the socket was closed. */
function flush(c: string) {
  for (const msg of replies.drain(c)) void send(c, msg);
}

/**
 * isLive for a paired-computer call: the channel wasn't revoked since the request came in, its stored session still
 * holds the same agent grant (not lapsed, parked or on an unpinned relay), and the same account and wallet are open.
 * A socket reconnect (wake, network) replaces only the socket, so queued work carries on.
 */
export const pairingLiveCheck = (c: string, grant: AgentGrant, ctx: OneSatContext) => {
  const gen = revokedGen.get(c) ?? 0;
  return () => {
    if ((revokedGen.get(c) ?? 0) !== gen) return false;
    if (agentDeps.ctx !== ctx || agentDeps.currentId !== grant.agentId) return false;
    // Read only (peek), never load(): this runs inside createAction, and load() rewrites storage (and on a write error
    // would answer "no sessions"). The same filters load() keeps a session by, applied to this one session.
    const s = peek(c);
    if (!s?.agent || s.agent.agentId !== grant.agentId || s.agent.expiresAt !== grant.expiresAt) return false;
    if (!isCurrent(s) || isDormant(s) || !dropUntrustedRelays([s]).length) return false;
    return bindToAccount([s], agentDeps.currentId, agentDeps.accountCount).length === 1;
  };
};

/**
 * Is `c` still the pairing that sent a strategy proposal for agent account `agentId`? For Approve: the stored session
 * exists, holds the same agent grant (that account, the same expiry, so a re-pair on the channel doesn't count) with the
 * `strategy` scope, and has not lapsed or moved to an unpinned relay. Read only (peek).
 */
export const isAgentSessionLive = (c: string, agentId: string, expiresAt: number, now = Date.now()) => {
  const s = peek(c);
  if (!s?.agent || s.agent.agentId !== agentId || s.agent.expiresAt !== expiresAt) return false;
  if (!s.agent.scopes.includes('strategy') || !isCurrent(s, now)) return false;
  return dropUntrustedRelays([s]).length === 1;
};

async function onAgentRequest(l: Live, grant: AgentGrant, id: string, action: string, params: unknown) {
  try {
    if (!agentDeps.ctx) throw new AgentCallError('LOCKED', `${APP_NAME} is locked. Unlock it on your phone.`);
    const result = await handleAgentCall(grant, action, params, {
      ctx: agentDeps.ctx,
      currentId: agentDeps.currentId,
      isLive: pairingLiveCheck(l.stored.c, grant, agentDeps.ctx),
      session: { id: l.stored.c },
      bsvUsd,
      feeRate: agentDeps.feeRate,
      saveGrant: (g) => {
        l.stored = { ...l.stored, agent: g };
        return update(l.stored.c, { agent: g });
      },
    });
    await reply(l, { t: 'res', id, result });
  } catch (e) {
    const code = e instanceof AgentCallError ? e.code : 'ERROR';
    await reply(l, { t: 'res', id, error: { code, message: e instanceof Error ? e.message : String(e) } });
  }
}

/** One request. A payment for one named account is noted while it runs, so a switch still gets it answered. */
async function onSiteRequest(l: Live, m: Extract<PairMessage, { t: 'req' }>) {
  const c = l.stored.c;
  if (!plainActionOf(m.action)) return onRequest(l, m.id, m.action, m.params);
  const run = onRequest(l, m.id, m.action, m.params, { forAccount: m.forAccount, until: m.until });
  const settled = run.catch(() => undefined);
  const asks = accountAsks.get(c) ?? new Set<Promise<void>>();
  accountAsks.set(c, asks.add(settled));
  await settled;
  asks.delete(settled);
  if (!asks.size) accountAsks.delete(c);
  const own = peek(c);
  if (own && isDormant(own)) park(c); // the account changed meanwhile, and the answer has gone
  return run;
}

async function onRequest(
  l: Live,
  id: string,
  asked: string,
  params: unknown,
  ask?: { forAccount?: unknown; until?: unknown },
) {
  const seen = replies.begin(l.stored.c, id);
  if (seen === 'busy') return; // still running: the first run replies
  if (seen !== 'run') return send(l.stored.c, seen.replay); // answered before: re-send, never re-run
  if (l.stored.agent) return onAgentRequest(l, l.stored.agent, id, asked, params);
  // A payment for one named account is a plain createAction / signAction from here on, for everything below.
  const action = plainActionOf(asked) ?? asked;
  const refuse = (r: ReturnType<typeof anotherWallet>) =>
    reply(l, { t: 'res', id, error: { code: r.code, message: r.error, ...failureFieldsOf(r) } });
  const no = ask && askRefusal(ask);
  if (no) return refuse(no);
  // bit-sign phone signing (bitsign.ts): returns a drawing only, never keys or money. Checked against this session's
  // origin; ReplyBook above already makes a re-sent id show one pad and get one answer.
  if (isBitsignAction(action))
    return reply(l, { t: 'res', id, ...(await handleBitsignCall(action, params, l.stored.origin)) });
  // Post to Twetch (twetch/twetchCalls.ts): signs only with the linked Twetch key, only Twetch's login challenge or
  // a post the user approved on the sheet; the txHex goes back unsent and the site submits it.
  if (isTwetchAction(action))
    return reply(l, {
      t: 'res',
      id,
      ...(await handleTwetchCall(action, params, l.stored.origin, {
        mayRead: async () => (agentDeps.ctx ? 'yes' : 'locked'), // a pairing the user accepted
        store: agentDeps.twetch,
        wallet: agentDeps.ctx?.wallet as unknown as TwetchWallet | undefined,
        bsvUsd,
        proven: false, // review 3 (22 Nov 2026): origin proofs are not trusted
        grantKey: keyOf(l.stored), // this pairing's own, as for every other call below
      })),
    });
  try {
    // Sign-in (pairLogin.ts): one "Sign in to <host> as <name>?" sheet for the login signature, every time; the
    // identity key and the matching chat-key proof go with it. Every other call goes on below, unchanged.
    const login = await handlePairLoginCall(l.stored.c, l.stored.origin, action, params, {
      wallet: agentDeps.ctx?.wallet as never,
      handle: () => accountNamesFor(agentDeps.currentId).payable,
      proven: false, // review 3 (22 Nov 2026): origin proofs are not trusted
      onSignedIn: closeConnectCardsFor,
      from: l.stored.from,
      number: !!l.stored.nm,
    });
    if (login) {
      await reply(l, { t: 'res', id, ...login });
      // "Stop" on the sign-in sheet ends the pairing too: the site hears both, and has to show a new code. (Sessions
      // stored before `from` was kept had "Cancel" there, which only said No.)
      const stopped = 'error' in login && login.error.code === USER_DENIED_CODE;
      if (stopped && l.stored.from) forget(l.stored.c);
      return;
    }
    // The relay's origin is a claim, not proof (audit H1): run under the paired key, never the site's own grants.
    const as = keyOf(l.stored); // this pairing's own key: never shared with another channel claiming the host
    const callSite: typeof handleSiteCall = (...a) =>
      siteCallOverride ? siteCallOverride(...a) : handleSiteCall(...a);
    const r = (await (!ask
      ? callSite(as, as + '/', action, params, true)
      : callSite(as, as + '/', action, params, true, undefined, ask as AccountAsk))) as {
      success?: boolean;
      data?: unknown;
      error?: string;
      code?: string;
    };
    if (r?.success) await reply(l, { t: 'res', id, result: r.data });
    // The account changed while it was open and nothing went out: say that, not that a sheet was closed.
    else if (
      ask &&
      askRefusal(ask)?.code === ANOTHER_WALLET_CODE &&
      failureFieldsOf(withFailureFields(action, { success: false, error: '', ...r })).class !== 'uncertain-delivery'
    )
      await refuse(anotherWallet());
    // Refused because the pairing ended meanwhile (the background grants nothing to a pairing without a current
    // session): REPAIR_NEEDED, so the site re-pairs instead of reading it as the user's No.
    else if (!load().some((s) => s.c === l.stored.c))
      await reply(l, { t: 'res', id, error: { code: REPAIR_NEEDED_CODE, message: REPAIR_NEEDED_MESSAGE } });
    // The user declined on the phone: the standard code (services/userDenied.ts), not the generic REJECTED.
    else if (r?.code === USER_DENIED_CODE || isUserDenied(r?.error))
      await reply(l, { t: 'res', id, error: { code: USER_DENIED_CODE, message: deniedMessage(r?.error), ...DENIED } });
    // Every other failure keeps the wallet's own code and its class (docs/BRC-100.md). It was the generic REJECTED
    // unless the code was a refusal's; that is now only what a reply with no code and no class gets.
    else {
      const f = withFailureFields(action, { success: false, error: 'Request refused', ...r });
      const error = { code: f.code || 'REJECTED', message: f.error || 'Request refused', ...failureFieldsOf(f) };
      await reply(l, { t: 'res', id, error });
    }
  } catch (e) {
    const f = siteFailure(action, e);
    await reply(l, { t: 'res', id, error: { code: f.code || 'ERROR', message: f.error, ...failureFieldsOf(f) } });
  }
}

/** Wire a confirmed session's socket: requests in, replies out, reconnect when it drops. */
function attach(l: Live) {
  const { ws, sealer, stored } = l;
  live.set(stored.c, l);
  // In order: two sealed frames back to back must not race through sealer.open.
  ws.onmessage = inOrder(async (ev: MessageEvent) => {
    const f = JSON.parse(String(ev.data)) as RelayFrame | unknown;
    if ((f as RelayFrame).t === 'relay') {
      const rf = f as RelayFrame;
      const v = rf.verifiedOrigin;
      if (v && v !== stored.origin) return forget(stored.c, false); // the channel changed hands: refuse
      if (v && !l.relayed) {
        l.relayed = true;
        claimTry.delete(stored.c);
        if (l.upgrade && l.session) onUpgradeAnswer(l, l.session, rf.wcv === 2);
      }
      // The site's tab came back (iOS kills its socket while the user is in bWallet, e.g. after a return-to-site):
      // say hello and `ready` again so it resumes and resends, without relying on the relay's 60 s queue.
      if (rf.peer === 'joined' && rf.role === 'site') {
        if (ws.readyState === WebSocket.OPEN) ws.send(helloFor(stored));
        void reply(l, readyFor(l));
      }
      return;
    }
    if (!isSealed(f)) return;
    const msg = await sealer.open(f);
    if (!msg) return;
    // The pairing lapsed while its socket stayed open: answer the call with REPAIR_NEEDED (never run it), then let
    // load() drop the session, which revokes its grants and sends the close frame.
    const own = peek(stored.c);
    // Another account is open now: this pairing is parked (isDormant), so nothing runs on the wrong account.
    if (own && isDormant(own)) {
      // …but a payment that names an account is told so before the socket closes.
      if (msg.t === 'req' && plainActionOf(msg.action) && askRefusal(msg)) return onSiteRequest(l, msg);
      return park(stored.c);
    }
    if (!own || !isCurrent(own)) {
      if (msg.t === 'req')
        await send(
          stored.c,
          { t: 'res', id: msg.id, error: { code: REPAIR_NEEDED_CODE, message: REPAIR_NEEDED_MESSAGE } },
          l,
        );
      load();
      return;
    }
    // Being in touch isn't being used: only a call that was answered with a result keeps it alive (reply).
    update(stored.c, { ...sealer.counters });
    if (msg.t === 'req') void onSiteRequest(l, msg);
    else if (msg.t === 'ping') void reply(l, { t: 'ping' });
    else if (msg.t === 'close') forget(stored.c, false);
  });
  ws.onerror = null;
  // A rejoin (not the first attach, which sends its own ready) says `ready` again, so the site resends anything that
  // got no answer while the phone was away.
  const opened = () => {
    flush(stored.c);
    if (l.resumed) void reply(l, readyFor(l));
  };
  if (ws.readyState === WebSocket.OPEN) opened();
  else ws.onopen = opened;
  ws.onclose = () => {
    if (live.get(stored.c) !== l) return;
    const at = epoch;
    live.delete(stored.c);
    // Refused before the relay said anything: the relay may hold another of our claims now, so the next try brings
    // the next one (connect).
    if (!l.relayed) claimTry.set(stored.c, (claimTry.get(stored.c) ?? 0) + 1);
    // Still paired: try again (the relay holds frames for 60 s while we're away).
    if (load().some((s) => s.c === stored.c) && document.visibilityState === 'visible')
      l.retry = setTimeout(() => at === epoch && connect(stored.c), 3000);
  };
}

/**
 * The relay admitted a v1 session's connect. `bound` (wcv 2): the role is bound to our session claim (the site
 * re-bound it, or the channel was re-created unbound), so from now on only that claim admits this phone: keep it.
 * Otherwise keep whichever claim the relay just admitted.
 */
function onUpgradeAnswer(l: Live, session: string, bound: boolean) {
  const c = l.stored.c;
  l.upgrade = false;
  if (bound) {
    l.stored = { ...l.stored, claim: session, wcv: 2 };
    update(c, { claim: session, wcv: 2 });
  } else if (l.stored.claim) update(c, { claim: l.stored.claim });
}

/**
 * Bumped only by __resetPairingForTests. A reconnect timer or key derivation started before the bump does nothing:
 * `bun test` runs every file in one process, and a retry left by one file's copy of this module fired during the next
 * file and acted on that file's localStorage and WebSocket stubs. Never changes in the app.
 */
let epoch = 0;

/** Channels whose key is being derived for a reconnect (the socket isn't in `live` until that finishes). */
const connecting = new Set<string>();

/** Reopen the relay socket for a stored session. */
function connect(c: string) {
  const old = live.get(c);
  if (old && old.ws.readyState <= WebSocket.OPEN) return;
  // initPairing and the foreground listener (or two quick visibility changes) can both ask while the key is still
  // being derived; without this each opened its own socket and the later one silently replaced the earlier in `live`.
  if (connecting.has(c)) return;
  const stored = load().find((s) => s.c === c);
  if (!stored) return;
  connecting.add(c);
  const at = epoch;
  void (async () => {
    try {
      const { key } = await deriveSession(PrivateKey.fromHex(stored.phoneKey), stored.sitePub, stored.c);
      if (at !== epoch) return; // reset meanwhile (tests only, __resetPairingForTests)
      if (!load().some((s) => s.c === c)) return; // forgotten meanwhile
      const sealer = new Sealer(key, 'wallet');
      sealer.restore({ sent: stored.sent, lastSeen: stored.lastSeen });
      if (!isAllowedRelay(stored.r, ALLOW_LOCAL_RELAY)) return; // never reconnect to an unpinned relay (audit H1)
      // Sessions stored before claims existed get one now; the relay binds it on this connect.
      const held = stored.claim ?? newClaim();
      if (!stored.claim) update(c, { claim: held });
      // v2: also send the session claim's digest, so a channel the relay re-created stays bound to this phone.
      // v1 (review 13 Nov 2026): send it too (the relay binds it on a channel re-created with the QR binding while that
      // QR is live, or one nobody bound). The site re-binds the role to it after our `ready` (readyFor).
      // The relay may hold a different claim of ours than the stored one: the session claim once the site re-bound it,
      // or the QR claim on a channel a site re-created from a v1 pairing. After a refusal the next connect brings the
      // next candidate; for a v1 session the relay's wcv 2 then makes the session claim the stored one.
      const session =
        stored.wcv === 2 ? held : sessionWalletClaim(PrivateKey.fromHex(stored.phoneKey), stored.sitePub, c);
      const candidates = [...new Set([held, session, walletClaimFor(c, stored.sitePub)])];
      const claim = candidates[(claimTry.get(c) ?? 0) % candidates.length];
      attach({
        ws: new WebSocket(relaySocketUrl(stored.r, stored.c, 'wallet', undefined, claim, claimDigestSync(session))),
        sealer,
        stored: stored.wcv === 2 ? stored : { ...stored, claim },
        resumed: true,
        session,
        upgrade: stored.wcv !== 2,
      });
    } finally {
      connecting.delete(c);
    }
  })();
}

/** Disconnect a site: tell it, forget the key, and withdraw every grant and allowance the pairing was given. */
export function forget(c: string, notify = true) {
  revokeChannel(c); // first: a spend queued for this channel must not sign from here on
  dropProposalsOf(peek(c)); // peek, not load(): a parked pairing's proposal goes too
  forgetLogin(c);
  const stored = load().find((s) => s.c === c);
  const l = live.get(c);
  if (l) {
    if (l.retry) clearTimeout(l.retry);
    live.delete(c);
    const done = () => l.ws.close();
    if (notify) void reply(l, { t: 'close', reason: 'user unpaired' }).finally(done);
    else done();
  }
  replies.forget(c);
  claimTry.delete(c);
  save(loadAll().filter((s) => s.c !== c));
  if (!stored) return;
  dropTwetchAsks(keyOf(stored));
  void flushRevocations([keyOf(stored)]);
}

/**
 * Start pairing from a scanned QR. Resolves with what the confirm screen needs; the session is
 * stored only when the user taps Connect.
 */
export function beginPairing(
  scanned: string,
  /** `source`: how the code got here. A caller that doesn't say gets the words for a link, the most careful ones. */
  opts: { allowCli?: boolean; source?: PairSource } = {},
): Promise<PendingPair> {
  let link: PairLink;
  try {
    link = parsePairUrl(scanned, undefined, { allowLocalRelay: ALLOW_LOCAL_RELAY });
  } catch (e) {
    return Promise.reject(e);
  }
  // b-Aware 25 Oct 2026: the CLI origin is only a claim (any program can send that Origin header to the relay), so
  // a link that says "CLI" proves nothing. A CLI pairing is accepted only from the screens where the owner chose to
  // pair the CLI themselves (Agents, Settings), never from the general scanner or a link that opened the app.
  if (link.o === CLI_ORIGIN && !opts.allowCli) return Promise.reject(new Error(CLI_ONLY_FROM_SETTINGS));
  if (link.nm && (link.ret || link.rid)) return Promise.reject(new Error(MIXED_CODE_MESSAGE));
  if (burned.has(link.c)) return Promise.reject(new Error(PAIR_CODE_USED_MESSAGE));
  const P = PrivateKey.fromRandom();
  // Bound to the QR (N3-2): a site that registered this claim's digest lets only us take the wallet role. Anyone who
  // sees the QR can compute that claim too, so it is good for this first join only: we also send the digest of our
  // session claim (wallet claim v2), which only we and the site can compute, and the relay binds the role to it.
  return connectPairing(link, P, walletClaimFor(link.c, link.k), sessionWalletClaim(P, link.k, link.c), opts);
}

/** Channels a wrong number was typed for. The relay refuses them as well: their wallet role is taken. */
const burned = new Set<string>();

function connectPairing(
  link: PairLink,
  P: PrivateKey,
  claim: string,
  sessionClaim: string,
  opts: { allowCli?: boolean; source?: PairSource },
): Promise<PendingPair> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(relaySocketUrl(link.r, link.c, 'wallet', undefined, claim, claimDigestSync(sessionClaim)));
    let settled = false;
    const fail = (m: string) => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(new Error(m));
    };
    const timer = setTimeout(() => fail('The site did not answer. Make sure its QR code is still showing.'), 15_000);
    // An error before the relay's first frame is usually a refused join (review 13 Nov 2026: the user saw "could not
    // reach" when someone else had used the QR); say "unreachable" only when the relay really is.
    let probing = false;
    ws.onerror = () => {
      if (settled || probing) return;
      probing = true;
      void relayReachable(link.r).then((up) => fail(up ? PAIR_CODE_USED_MESSAGE : PAIR_UNREACHABLE_MESSAGE));
    };
    ws.onclose = (ev) => !settled && !probing && fail(ev.code === 1006 ? PAIR_CODE_USED_MESSAGE : 'Pairing closed.');
    const source = opts.source ?? 'link';
    const samePhone = source === 'link' && !!(link.ret && link.rid);
    let helloSent = '';
    // After the card is up (settled) and until Connect or Cancel: the site leaving, or the channel closing, ends it.
    let open = false;
    let goneFns: ((message?: string) => void)[] = [];
    let gone = false;
    let goneMessage: string | undefined;
    let unwatch = () => {};
    // Made with the key once the hello is out; Connect hands it to the live session so the counters carry on.
    let sealer: Sealer | null = null;
    let expireTimer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      open = false;
      clearTimeout(expireTimer);
      unwatch();
    };
    /** Ends the card from this side and tells the site, or its pairing would wait on the code until it expires. */
    const leave = (reason: string) => {
      end();
      ws.onclose = null;
      const bye = sealer ? sealer.seal({ t: 'close', reason }) : null;
      void Promise.resolve(bye)
        .then((fr) => {
          if (fr && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(fr));
        })
        .catch(() => undefined)
        .finally(() => ws.close());
    };
    const supersede = (message?: string) => {
      if (!open || gone) return;
      gone = true;
      goneMessage = message;
      end();
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      goneFns.forEach((g) => g(message));
      goneFns = [];
    };
    ws.onmessage = inOrder(async (ev: MessageEvent) => {
      const f = JSON.parse(String(ev.data)) as RelayFrame;
      if (settled) {
        // Same phone (the link has a return): the site's tab is ASLEEP, not gone. iOS freezes it and kills its socket
        // as soon as the user opens bWallet, so a 'left' says nothing about the QR; the card stays (P0 22 Nov 2026).
        if (f.t === 'relay' && f.peer === 'left' && f.role === 'site') {
          if (!samePhone) supersede();
        }
        // The tab woke and rejoined before Connect: it may have lost our hello with its frozen socket.
        else if (f.t === 'relay' && f.peer === 'joined' && f.role === 'site' && open && helloSent) ws.send(helloSent);
        // The site ended it before Connect (its user said the codes didn't match): end the card and say so.
        else if (open && sealer && isSealed(f)) {
          const msg = await sealer.open(f);
          if (msg?.t === 'close')
            supersede(msg.reason === 'codes did not match' ? SITE_SAID_NO_MESSAGE : SITE_CLOSED_MESSAGE);
        }
        return;
      }
      if (f.t !== 'relay' || !f.verifiedOrigin) return;
      clearTimeout(timer);
      // §4.4: the relay's view of the origin must match the QR. This only catches honest mistakes: a non-browser
      // client can set any Origin header, so the session never gets the site's saved grants (see onRequest).
      if (f.verifiedOrigin !== link.o)
        return fail(`This code was shown by ${f.verifiedOrigin}, not the site it names. Don't connect.`);
      // The wallet's own list decides, whatever the code left out or added (numberSites.ts).
      if (!link.nm && needsNumber(f.verifiedOrigin, numberSites)) return fail(NOT_THE_REAL_SITE_MESSAGE);
      // The CLI's terminal has no number to show, so nothing on its card asks for one.
      const asksNumber = !!link.nm && f.verifiedOrigin !== CLI_ORIGIN;
      // The relay says it bound the wallet role to our session claim: tell the site, which re-binds it on reconnects.
      const v2 = f.wcv === 2;
      const hello: HelloFrame = {
        t: 'hello',
        k: P.toPublicKey().toString(),
        info: { name: APP_NAME, rdns: 'space.bwallet.mobile' },
        ...(link.cd === 8 && { cd: 8 as const }),
        ...(v2 && { wcv: 2 as const }),
        ...(asksNumber && { nm: 1 as const }),
      };
      helloSent = JSON.stringify(hello);
      ws.send(helloSent);
      const { key, code } = await deriveSession(P, link.k, link.c, link.cd ?? 4);
      sealer = new Sealer(key, 'wallet');
      const number = asksNumber ? await derivePairNumber(P, link.k, link.c) : null;
      let numberTyped = false;
      // The relay's origin is only a header, and origin proofs (s, s2) are ignored (review 3, 22 Nov 2026: a site's proof
      // route can't tell a browser from a script). The host is always shown as "a site that claims to be", and the
      // return always goes to the ROOT of the relay-seen origin.
      const proven = false;
      // Only a page that opened the wallet by link is returned to: a scanned or pasted code belongs to another screen.
      const asked = f.verifiedOrigin === CLI_ORIGIN ? null : planReturn(link, f.verifiedOrigin);
      const from = pairFrom(source, link, asked);
      const returnPlan = from === 'returnLink' ? asked : null;
      let returnTaken = false;
      // The site's sign-in, folded into Connect, only when the wallet can return: the signature travels ONLY in the
      // return (the fragment the wallet opens in this phone's browser at the exact relay-seen origin), never over the
      // relay (CTO 22 Nov 2026), so whoever holds the site end of the channel never sees it. No return (a desktop QR,
      // no ret): no fold; the site asks over the relay and gets the separate sheet. Never for the CLI.
      // Review 4 (L3, CTO 22 Nov 2026): and only when that return reaches nothing but the site: plain https, or an
      // Android explicit-package intent to a browser in our own table. Never an iOS custom scheme.
      const loginReq =
        f.verifiedOrigin === CLI_ORIGIN || !returnPlan || !returnIsFoldable(returnPlan, returnPlatformNow())
          ? null
          : foldedLoginRequest(link.ln, link.lx, f.verifiedOrigin);
      // The account this card opened under: Connect signs with it, or not at all (review 2, 22 Nov 2026).
      const cardAccount = agentDeps.currentId;
      // A new pairing starts with nothing. Its key names its own channel, so it never shares another pairing's grants
      // (b-Aware 24 Oct 2026); still withdraw anything left under that key unless this channel is being resumed.
      // Bounded: right after launch the wallet may still be loading, and the revoke waited for it, so the sheet sat on
      // "Checking the website" (owner, 27 Oct 2026). The queue is written before the first revoke and retried, never dropped.
      if (!load().some((s) => s.c === link.c))
        await Promise.race([
          flushRevocations([pairedOrigin(f.verifiedOrigin, link.c)]),
          new Promise<void>((r) => setTimeout(r, JOIN_REVOKE_WAIT_MS)),
        ]);
      if (settled) return;
      settled = true;
      open = true;
      ws.onclose = () => supersede();
      ws.onerror = null;
      unwatch = watchConnectCard(f.verifiedOrigin, supersede);
      // Review 22 Nov 2026: a card can stay up (the same-phone tab's 'left' no longer closes it), so it closes when the
      // code expires, and Connect re-checks.
      expireTimer = setTimeout(() => supersede(PAIR_CODE_EXPIRED_MESSAGE), Math.max(0, link.e * 1000 - Date.now()));
      (expireTimer as { unref?: () => void } | undefined)?.unref?.(); // tests: never keeps the process up
      resolve({
        origin: f.verifiedOrigin,
        code,
        cli: f.verifiedOrigin === CLI_ORIGIN && !!opts.allowCli,
        from,
        number: asksNumber,
        enterNumber: (typed) => {
          if (gone || !open || number === null) return false;
          if (typed === number) return (numberTyped = true);
          burned.add(link.c);
          gone = true;
          goneMessage = WRONG_NUMBER_MESSAGE;
          leave(WRONG_NUMBER);
          return false;
        },
        proven,
        returnPlan,
        signIn: !!loginReq,
        signInAs: plainName(accountNamesFor(agentDeps.currentId).payable ?? ''),
        takeReturn: () => {
          if (!returnPlan || returnTaken) return null;
          returnTaken = true;
          return claimRid(returnPlan.rid) ? returnPlan : null;
        },
        onGone: (g) => {
          if (gone) g(goneMessage);
          else goneFns.push(g);
        },
        goneReason: () => (gone ? goneMessage : undefined),
        confirm: async (agent?: AgentGrant): Promise<ReturnExtra | null> => {
          if (gone || (asksNumber && !numberTyped)) return null;
          if (Date.now() > link.e * 1000) {
            supersede(PAIR_CODE_EXPIRED_MESSAGE);
            return null;
          }
          if (agentDeps.currentId !== cardAccount) {
            supersede(PAIR_ACCOUNT_CHANGED_MESSAGE);
            return null;
          }
          end();
          ws.onclose = null;
          // A CLI must be bound to an agent account; only a CLI pairing carries an agent grant.
          if (
            (f.verifiedOrigin === CLI_ORIGIN && (!agent || !opts.allowCli)) ||
            (agent && f.verifiedOrigin !== CLI_ORIGIN)
          ) {
            ws.close();
            return null;
          }
          // Connect and sign in (the card said so). A failure here is a plain Connect: the site then asks as usual.
          // Checked again now: the challenge may have expired while the card was up.
          const freshReq = loginReq && !agent ? foldedLoginRequest(link.ln, link.lx, f.verifiedOrigin!) : null;
          // Review 4 (L6): the wallet that signs must be the card's account (its identity key's address), not just the
          // open account id: refuse with a plain line otherwise.
          const signed = freshReq
            ? await signFoldedLogin(link.c, freshReq, agentDeps.ctx?.wallet as never, Date.now(), cardAccount).catch(
                () => null,
              )
            : null;
          if (signed === 'wrong-account') {
            // The card is already closed for Connect (end()), so say why directly rather than through supersede.
            gone = true;
            goneMessage = PAIR_ACCOUNT_CHANGED_MESSAGE;
            ws.onclose = null;
            ws.close();
            goneFns.forEach((g) => g(goneMessage));
            goneFns = [];
            return null;
          }
          const login = signed;
          if (login) closeConnectCardsFor(f.verifiedOrigin!);
          const stored: StoredSession = {
            c: link.c,
            r: link.r,
            origin: f.verifiedOrigin!,
            sitePub: link.k,
            phoneKey: P.toHex(),
            sent: 0,
            lastSeen: 0,
            createdAt: Date.now(),
            lastUsed: Date.now(),
            from,
            ...(asksNumber && { nm: 1 as const }),
            ...(agent && { agent }),
            ...(agentDeps.currentId && { account: agentDeps.currentId }),
            // v2: the QR claim is spent at the relay; rejoin with the session claim. An older relay kept the QR claim.
            ...(v2 ? { claim: sessionClaim, wcv: 2 as const } : { claim }),
          };
          // A re-pair on a channel the CLI chose again starts clean: the old pairing's strategy proposal goes with it.
          dropProposalsOf(peek(link.c));
          if (agent) dropProposalFromSession(agent.agentId, link.c);
          save([...loadAll().filter((s) => s.c !== link.c), stored]);
          const l: Live = {
            ws,
            sealer: sealer!,
            stored,
            relayed: true,
            session: sessionClaim,
          };
          attach(l);
          // Over the relay: "paired" and, when Connect signed in, only `ls: 1` ("signed in, see the return"). The
          // signature goes ONLY in the return's frame (CTO 22 Nov 2026): whoever holds the site end of this channel
          // (a script can, with a link it got signed) never sees it. That frame is sealed AFTER the relay's, so it has
          // the higher counter and opens after the relay ready on the same tab.
          const relayFrame = await sealer!.seal(login ? { ...readyFor(l), ls: 1 } : readyFor(l));
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(relayFrame));
            update(link.c, { ...sealer!.counters });
          }
          const frame = login ? await sealer!.seal({ ...readyFor(l), login }) : relayFrame;
          return { wk: P.toPublicKey().toString(), frame };
        },
        cancel: () => {
          if (!gone) leave('declined');
          gone = true;
        },
      });
    });
  });
}

let started = false;
/** Only the open account's sessions; nothing until the open account is known. */
const reconnectAll = () => {
  if (!agentDeps.currentId) return;
  for (const s of load()) connect(s.c);
};

/**
 * After the phone sleeps, iOS can hand back a socket that still says OPEN but is dead, so connect() kept it and the
 * site's calls went nowhere (owner, 25 Oct 2026). Back from more than WAKE_MS in the background: replace every live
 * socket with a fresh one. Same session, same key and counters, same grants; nothing is re-approved.
 */
export const WAKE_MS = 5_000;
let hiddenAt: number | undefined;
const replaceAfterWake = () => {
  for (const [c, l] of [...live]) {
    if (l.retry) clearTimeout(l.retry);
    live.delete(c);
    l.ws.onclose = null;
    l.ws.onmessage = null;
    try {
      l.ws.close();
    } catch {
      /* already gone */
    }
  }
  reconnectAll();
};
/** The foreground/background handler initPairing installs (exported for tests). */
export const onPairVisibility = () => {
  if (document.visibilityState !== 'visible') {
    hiddenAt = Date.now();
    return;
  }
  const away = hiddenAt === undefined ? 0 : Date.now() - hiddenAt;
  hiddenAt = undefined;
  if (away > WAKE_MS) replaceAfterWake();
  else reconnectAll();
};
/** Reconnect every paired site; again whenever the app comes back to the foreground. */
export function initPairing() {
  if (started) return;
  started = true;
  sweepBareHostGrants();
  sweepHostPairedKeys();
  void flushRevocations();
  reconnectAll();
  mirrorSessions(load()); // pairings saved before the mirror existed reach the background too
  document.addEventListener('visibilitychange', onPairVisibility);
}

/**
 * Removing the wallet from the device: close every live pairing socket and forget all sessions, so nothing
 * reconnects on the next launch (the caller then clears localStorage).
 */
export function closeAllPairings() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '[]') as StoredSession[];
    if (Array.isArray(raw))
      for (const s of raw) {
        revokeChannel(s.c);
        dropProposalsOf(s);
      }
  } catch {
    /* storage unavailable: the live channels below are still revoked */
  }
  for (const [c, l] of live) {
    revokeChannel(c);
    if (l.retry) clearTimeout(l.retry);
    live.delete(c);
    replies.forget(c);
    l.ws.close();
  }
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable */
  }
  mirrorSessions([]);
  emit();
}

/**
 * Tests only: put this module copy back to its freshly loaded state and make it inert. Live sockets are detached and
 * closed without a retry, pending reconnect timers and key derivations started earlier do nothing (epoch), and the
 * open account, revoker and started flag are forgotten, so nothing left behind can read or write the globals the next
 * test file installs. Stored sessions are left alone (they live in the caller's localStorage stub).
 */
export function __resetPairingForTests() {
  epoch++;
  for (const l of live.values()) {
    if (l.retry) clearTimeout(l.retry);
    l.ws.onclose = null;
    l.ws.onmessage = null;
    try {
      l.ws.close();
    } catch {
      /* already gone */
    }
  }
  live.clear();
  replies = new ReplyBook();
  claimTry.clear();
  burned.clear();
  numberSites = NUMBER_SITES;
  connecting.clear();
  sendChains.clear();
  accountAsks.clear();
  switchingTo = undefined;
  closeSheets = closeSiteSheets;
  listeners.clear();
  agentDeps = { ctx: undefined, currentId: undefined };
  revoke = defaultRevoke;
  rateCache = { at: 0, rate: 0 };
  lastMirror = '';
  hiddenAt = undefined;
  started = false;
}
