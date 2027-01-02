/**
 * One sheet per action (docs/ONE-SHEET-PERMISSIONS.md §3a/§3b).
 *
 * The permissions manager raises one callback per permission (protocol, basket,
 * certificate, spending). Instead of one prompt each, the background feeds them
 * into this bundler: requests from the same site inside a short merge window
 * become one bundle, shown as one sheet. A request that arrives while that
 * sheet is open never joins it (it must not ride on the user's answer to
 * something else): it waits in a per-site queue and gets its own sheet, judged
 * on its own merits, once the open one is answered or closed. The user's answer is a yes/no per request; the background
 * still resolves each one through the manager's own grantPermission /
 * denyPermission, so what is stored and checked does not change.
 *
 * Pure (no chrome APIs, timers injected) so it can be unit tested.
 */

import { onceSiteKey } from './sessionDenials';
import { cutTo, plainName, plainText } from './plainText';
import { BLOCK_SITE_BASKET, basketDisplayName, isIdentityBasket, isReservedBasket } from './reservedBaskets';
import { isSealRequestId, type SealSheet } from './sealPass';
import {
  isAnyoneCounterparty,
  isOneTapSignIn,
  isOneUseRequestID,
  isSignInShapedName,
  SIGN_IN_NAME,
} from './sharedKeySigning';
import { isAlwaysAskSignIn } from './signInBinding';
import { APP_NAME } from '../mobile/storeBuild';
import { BALANCE_READ_DETAIL, BALANCE_READ_LINE } from './balanceSummary';
import { COLLECTIBLES_READ_DETAIL, COLLECTIBLES_READ_LINE } from './collectiblesRead';
import { COLLECTIBLE_PROOF_DETAIL, COLLECTIBLE_PROOF_LINE } from './collectibleProofAction';
import {
  CONTACTS_READ_DETAIL,
  CONTACTS_READ_LINE,
  isContactSaveRequestId,
  type ContactSaveSheet,
} from './contactsAction';
import { MAIL_READ_DETAIL, MAIL_READ_LINE } from './mailReadAction';
import { CALL_SESSION_DETAIL, CALL_SESSION_LINE, CALL_SESSION_NOTE } from './callSessionAction';
import { CONNECT_EXTRAS_TICKED } from './connectWithAction';
import { approvalKindForSheet } from './approvalKind';
import { isSendAll, recipientAmountText } from './spendRecipients';
import { keyLinkDetail, keyLinkInfoFromProtocol, keyLinkLineText, type KeyLinkInfo } from './keyLinkage';
import {
  certificateCallFromProtocol,
  certificateDetail,
  certificateLineText,
  type CertificateCallInfo,
} from './certificateCalls';
import { certFieldList, certTypeName, isKnownCertType, siteReason, CERTIFICATE_ALSO_SHARES } from './certificateWords';
import { isSiteKeyProtocol, newSiteIdentityLine, siteKeyLine } from './siteIdentity';

export { BLOCK_SITE_BASKET };

/** The fields of a toolbox PermissionRequest this module reads. */
export interface BundleRequest {
  requestID: string;
  type: 'protocol' | 'basket' | 'certificate' | 'spending';
  originator: string;
  displayOriginator?: string;
  privileged?: boolean;
  protocolID?: [number, string] | (string | number)[];
  counterparty?: string;
  /**
   * What the key use is for, as the toolbox names it ('signing', 'encrypting', 'hmac', 'publicKey', 'identityKey',
   * 'linkageRevelation', 'generic'). A grant does not depend on it: it covers every use of that protocol.
   */
  usageType?: string;
  /**
   * The wallet methods this site has running on this protocol when the request arrived (pinnedMint.ts ProtocolCalls),
   * e.g. ['decrypt']: they tell a decrypt from an encrypt, which share one usageType. Display only.
   */
  calls?: string[];
  /** Set by services/sharedKeySigning.ts on a one-signature request. Informational: its "once:" requestID decides. */
  oneUse?: boolean;
  /** The wallet call a one-use request is for ('createSignature', 'createHmac', 'decrypt', 'verifyHmac'). Display only. */
  oneUseCall?: string;
  /**
   * A key linkage reveal (services/keyLinkage.ts), read from the call itself by sharedKeySigning.ts: the scope (one key
   * or everything with a counterparty), who receives it and whose keys. Display only: its "once:" requestID decides.
   */
  linkage?: KeyLinkInfo;
  /**
   * A site adding or deleting a certificate (services/certificateCalls.ts), read from the call itself by
   * sharedKeySigning.ts: the type, the certifier and the serial number. Display only: its "once:" requestID decides.
   */
  certificateCall?: CertificateCallInfo;
  basket?: string;
  certificate?: { verifier: string; certType: string; fields: string[] };
  spending?: { satoshis: number; lineItems?: { type: string; description: string; satoshis: number }[] };
  /** New labels this payment's action applies, shown on its sheet instead of a sheet of their own (labelsOnSpend.ts). */
  labels?: string[];
  /** Where this payment's outputs go (services/spendRecipients.ts), shown on its sheet. */
  recipients?: { to: string; satoshis: number }[];
  /** sha256 of the scripts + amounts of the action those recipients were read from; Allow checks it (0xrard). */
  recipientsHash?: string;
  reason?: string;
  /**
   * Joined the sheet while it was on screen (live sheet). Shown as "New: …", never pre-ticked, and never covered
   * by a tap made before it appeared: the answer carries a hash of the lines on screen (sheetHash).
   */
  addedLive?: boolean;
  /** The wallet's own "Reconnect to <site>?" line after a disconnect (services/reconnectGate.ts). */
  reconnect?: boolean;
  /**
   * The wallet's own "See your balance (read-only)" line (services/balanceSummary.ts). Answered by the wallet, never
   * sent to the permissions manager; Allow stores that site's balance grant.
   */
  balanceRead?: boolean;
  /**
   * The wallet's own "See your collectibles (read-only)" line (services/collectiblesSummary.ts). Answered by the wallet,
   * never sent to the permissions manager; Allow stores that site's collectibles grant.
   */
  collectiblesRead?: boolean;
  /**
   * The wallet's own "Prove a collectible is yours" line (services/collectibleProof.ts). Answered by the wallet, never
   * sent to the permissions manager; Allow stores that site's proof grant.
   */
  collectibleProof?: boolean;
  /**
   * The wallet's own "Read your mail" line (services/mailRead.ts), for bMailX only. Answered by the wallet, never sent to
   * the permissions manager; Allow stores that site's mail grant.
   */
  mailRead?: boolean;
  /**
   * The wallet's own "Use your contacts" line (services/contactsRead.ts), for our own apps only. Answered by the wallet,
   * never sent to the permissions manager; Allow stores that site's contacts grant.
   */
  contactsRead?: boolean;
  /**
   * The wallet's own "Make and answer calls as you" line (services/callSession.ts), for bPhoneX only. Answered by the
   * wallet, never sent to the permissions manager; Allow stores that site's grant.
   */
  callSession?: boolean;
  /** One of the two lines above, asked for by connectWith() to stand on bPhoneX's connect card (connectWith.ts). */
  connectWith?: boolean;
  /**
   * One contact an app asks to save (services/contactsRead.ts): the words to show, every field that will be written. On a
   * sheet of its own; nothing about the site is stored when it is allowed.
   */
  contactSave?: ContactSaveSheet;
  /**
   * The wallet's own "use your wallet inside <top>?" line for a site framed by another (services/frameAccess.ts):
   * the top-level host. Never a grant, never "Don't ask again".
   */
  framePair?: string;
  /**
   * The wallet's own one Seal sheet for bit-sign's sign-and-seal (services/sealPass.ts): the words to show. A synthetic
   * line, never sent to the permissions manager; nothing is stored when it is allowed.
   */
  seal?: SealSheet;
  /**
   * The identity-key request of a third-party site that is new on this device (services/siteIdentity.ts): its line
   * says what sharing means in plain words, pre-ticked, on a line of its own. Unticked, the request is refused with the
   * normal denial; nothing else is ever returned in its place.
   */
  newSiteIdentity?: boolean;
  /**
   * A pairing that says it is one of our own apps and can't prove it, asking for that app's keys (pinnedProtocols.ts
   * claimedApp). Its line says so and is ticked by hand or not at all; the wallet refuses any other yes
   * (outsiderWarning.ts), so a request that lost this gets nothing.
   */
  claims?: { app: string; can: string; yours: string };
  /**
   * A sign-in to one service, known only by its key (services/servicePeers.ts): the other sites that already use it for
   * this person. With any, its line is red, names them and starts unticked.
   */
  service?: { usedBy: string[] };
  /** The person left this unticked before and has now done something that asks for it again (leftUnticked.ts). */
  leftBefore?: boolean;
}

/** Most lines that may join one open sheet. More queue for their own sheet. */
export const MAX_LIVE_CHANGES = 3;

/**
 * A short, stable fingerprint of exactly the requests a sheet shows (order-independent). The sheet sends the
 * hash of what was on screen when the user tapped; the background answers only if it still matches.
 */
export const sheetHash = (items: Pick<BundleRequest, 'requestID' | 'recipientsHash'>[]): string => {
  const text = items
    // A payment's line covers the recipient list it showed (services/spendRecipients.ts).
    .map((i) => (i.recipientsHash ? `${i.requestID}#${i.recipientsHash}` : i.requestID))
    .sort()
    .join('\n');
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${items.length}:${h.toString(16)}`;
};

/**
 * The sheet says which lines it showed (`seenIDs`, review of #558, L5): the tap is bound to exactly those when their hash
 * is the tap's, it answers only lines among them, and every line it did not show joined live after its view was built.
 * The lines it did not show are then left to their own sheet. Unlike tapPredatesLiveLines this holds when a live line
 * the sheet showed (New, unanswered) is followed by another mid-tap.
 */
export const tapSawExactly = (
  items: Pick<BundleRequest, 'requestID' | 'recipientsHash' | 'addedLive'>[],
  decisions: Record<string, boolean>,
  seenHash: string,
  seenIDs: readonly string[] | undefined,
): boolean => {
  if (!Array.isArray(seenIDs) || seenIDs.length === 0) return false;
  const ids = new Set(seenIDs);
  if (ids.size !== seenIDs.length) return false;
  const shown = items.filter((i) => ids.has(i.requestID));
  if (shown.length !== ids.size || sheetHash(shown) !== seenHash) return false;
  if (Object.keys(decisions).some((id) => !ids.has(id))) return false;
  return items.every((i) => ids.has(i.requestID) || i.addedLive);
};

/**
 * The tap's hash is exactly the sheet's lines before some live-joined lines arrived, and the tap answers none of
 * those late lines: the user's view simply predates them. Never true when an answered or original line changed (a
 * payment's recipients are in the hash), or when nothing joined live.
 */
export const tapPredatesLiveLines = (
  items: Pick<BundleRequest, 'requestID' | 'recipientsHash' | 'addedLive'>[],
  decisions: Record<string, boolean>,
  seenHash: string,
): boolean => {
  const late = items.filter((i) => i.addedLive && !(i.requestID in decisions));
  if (late.length === 0) return false;
  return sheetHash(items.filter((i) => !late.includes(i))) === seenHash;
};

/**
 * May this request join the site's sheet while it is on screen? Only when the card stays the same kind of card
 * (RB on scammerscartel.com, 23 Nov 2026; review of #558, M2). The payment joined a history read's sheet as an
 * unticked red "New: pay" line: the card turned CAREFUL ("Wants more than usual"), its big button became "Not now"
 * under the user's finger, and the payment came back cancelled. Likewise a plain line joining a SIGN ONCE card turned
 * it CAREFUL. Never a payment, and never onto the wallet's one Seal sheet (its face is for that seal alone). Anything
 * else waits and gets its own sheet once this one is answered.
 */
const joinsLive = (items: BundleRequest[], request: BundleRequest): boolean => {
  if (request.type === 'spending' || request.seal || items.some((i) => i.seal)) return false;
  if (request.contactSave || items.some((i) => i.contactSave)) return false;
  const kindOf = (list: BundleRequest[]) =>
    approvalKindForSheet(buildSheetModel({ originator: request.originator, items: list }));
  return kindOf([...items, { ...request, addedLive: true }]) === kindOf(items);
};

/** Most requests one site may have waiting behind its open sheet. More are refused, so nothing can starve. */
export const MAX_QUEUED_PER_SITE = 10;

/** Thrown by add() when a site already has MAX_QUEUED_PER_SITE requests waiting. */
export class PermissionQueueFullError extends Error {
  constructor(originator: string) {
    super(
      `Too many permission requests from ${originator} are waiting for an answer. Answer the open request in ${APP_NAME}, then try again.`,
    );
    this.name = 'PermissionQueueFullError';
  }
}

export type BundleState = 'collecting' | 'shown';

export interface PermissionBundle<R extends BundleRequest = BundleRequest> {
  id: string;
  originator: string;
  state: BundleState;
  items: R[];
  createdAt: number;
  /** The user touched the sheet: nothing more joins it (later requests queue). */
  frozen?: boolean;
  /** Lines that joined while it was on screen. */
  liveChanges?: number;
}

export interface BundlerOptions<R extends BundleRequest> {
  /** May this request join the card that is on screen, going by who asked? Undefined: yes. No: it waits for its own. */
  mayJoin?: (open: PermissionBundle<R>, request: R) => boolean;
  /** A request waits behind the site's open sheet (services/promptPlace.ts: it may come from another window). */
  onQueue?: (open: PermissionBundle<R>, request: R) => void;
  /** Merge window in ms, counted from the first request of a bundle. */
  windowMs?: number;
  /** The bundle is ready to show (merge window over, or flushed). */
  onReady: (bundle: PermissionBundle<R>) => void;
  /** Queued requests became the site's next bundle (its sheet shows after the merge window). */
  onPromote?: (bundle: PermissionBundle<R>) => void;
  /** A line joined a sheet that is on screen: the sheet reloads it. */
  onUpdate?: (bundle: PermissionBundle<R>) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
  newId?: () => string;
}

/**
 * 60 ms, was 400 (27 Oct 2026): the window sat in front of every Connect prompt, and a site's connect asks one thing,
 * so it was pure wait (measured: prompt 530 ms after the click warm, 165 ms with 60). Requests the manager raises for
 * one call arrive within a few ms of each other; a straggler after the window still joins the open sheet live
 * (addedLive), so nothing is split into a second sheet.
 */
export const DEFAULT_MERGE_WINDOW_MS = 60;

let idCounter = 0;
const defaultId = () => `bundle-${Date.now().toString(36)}-${(idCounter++).toString(36)}`;

export class PermissionBundler<R extends BundleRequest = BundleRequest> {
  private bundles = new Map<string, PermissionBundle<R>>();
  private timers = new Map<string, unknown>();
  /** Per site: requests that arrived while its sheet was open, in arrival order. */
  private queues = new Map<string, R[]>();
  private readonly windowMs: number;
  private readonly opts: BundlerOptions<R>;

  constructor(opts: BundlerOptions<R>) {
    this.opts = opts;
    this.windowMs = opts.windowMs ?? DEFAULT_MERGE_WINDOW_MS;
  }

  private setTimer(fn: () => void, ms: number) {
    return (this.opts.setTimer ?? ((f, m) => setTimeout(f, m)))(fn, ms);
  }

  private clearTimer(handle: unknown) {
    (this.opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(handle);
  }

  /** The open bundle for a site (collecting or shown), if any. */
  private openFor(originator: string): PermissionBundle<R> | undefined {
    for (const b of this.bundles.values()) if (b.originator === originator) return b;
    return undefined;
  }

  /**
   * Add a request. Returns the bundle it joined, or undefined when it was queued behind the site's open sheet.
   * An identical repeat (same requestID) joins whatever already holds it. Throws PermissionQueueFullError when the
   * site's queue is full.
   */
  add(request: R): PermissionBundle<R> | undefined {
    const existing = this.openFor(request.originator);
    if (existing?.items.some((i) => i.requestID === request.requestID)) return existing;
    if (existing && existing.state === 'collecting') {
      existing.items.push(request);
      return existing;
    }
    if (
      existing &&
      !existing.frozen &&
      joinsLive(existing.items, request) &&
      (this.opts.mayJoin?.(existing, request) ?? true) &&
      (existing.liveChanges ?? 0) < MAX_LIVE_CHANGES
    ) {
      existing.items.push({ ...request, addedLive: true });
      existing.liveChanges = (existing.liveChanges ?? 0) + 1;
      this.opts.onUpdate?.(existing);
      return existing;
    }
    if (existing) {
      const queue = this.queues.get(request.originator) ?? [];
      if (queue.some((i) => i.requestID === request.requestID)) return undefined;
      if (queue.length >= MAX_QUEUED_PER_SITE) throw new PermissionQueueFullError(request.originator);
      queue.push(request);
      this.queues.set(request.originator, queue);
      this.opts.onQueue?.(existing, request);
      return undefined;
    }
    return this.open(request.originator, [request]);
  }

  /** Start a new bundle (merge window running). */
  private open(originator: string, items: R[]): PermissionBundle<R> {
    const bundle: PermissionBundle<R> = {
      id: (this.opts.newId ?? defaultId)(),
      originator,
      state: 'collecting',
      items,
      createdAt: (this.opts.now ?? Date.now)(),
    };
    this.bundles.set(bundle.id, bundle);
    this.timers.set(
      bundle.id,
      this.setTimer(() => this.flush(bundle.id), this.windowMs),
    );
    return bundle;
  }

  /** The site's sheet is gone: its queued requests become its next bundle (shown after the merge window). */
  private promote(originator: string): PermissionBundle<R> | undefined {
    if (this.openFor(originator)) return undefined;
    const queue = this.queues.get(originator);
    this.queues.delete(originator);
    if (!queue || queue.length === 0) return undefined;
    const bundle = this.open(originator, queue);
    this.opts.onPromote?.(bundle);
    return bundle;
  }

  /** The user touched the sheet (pointerdown): from now on new requests queue for their own sheet. */
  freeze(id: string): void {
    const b = this.bundles.get(id);
    if (b) b.frozen = true;
  }

  /** Requests waiting behind a site's open sheet, in arrival order. */
  queued(originator: string): R[] {
    return [...(this.queues.get(originator) ?? [])];
  }

  /** End the merge window now and show the bundle. No-op if already shown or gone. */
  flush(id: string): PermissionBundle<R> | undefined {
    const bundle = this.bundles.get(id);
    if (!bundle) return undefined;
    const t = this.timers.get(id);
    if (t !== undefined) {
      this.clearTimer(t);
      this.timers.delete(id);
    }
    if (bundle.state === 'collecting') {
      bundle.state = 'shown';
      this.opts.onReady(bundle);
    }
    return bundle;
  }

  get(id: string): PermissionBundle<R> | undefined {
    return this.bundles.get(id);
  }

  /** The bundle holding a request, if any. */
  findByRequest(requestID: string): PermissionBundle<R> | undefined {
    for (const b of this.bundles.values()) if (b.items.some((i) => i.requestID === requestID)) return b;
    return undefined;
  }

  /** Bundles in arrival order. */
  list(): PermissionBundle<R>[] {
    return [...this.bundles.values()];
  }

  /**
   * Apply the user's answer. `decisions` maps requestID → granted. Requests the
   * sheet never showed (they joined after the user's view was built, so they are
   * missing from `decisions`) are not decided here: they move to a new bundle
   * that is shown at once, so nothing is approved unseen.
   */
  resolve(
    id: string,
    decisions: Record<string, boolean>,
    seenHash?: string,
    /** The requestIDs the sheet showed when the user tapped (tapSawExactly). */
    seenIDs?: readonly string[],
  ): { granted: R[]; denied: R[]; carried?: PermissionBundle<R>; stale?: boolean } | undefined {
    const bundle = this.bundles.get(id);
    if (!bundle) return undefined;
    // The tap was for a different set of lines than the sheet now holds: grant nothing. Except when the only
    // difference is lines that joined live after the tap's view was built and that it does not answer: the tap is
    // bound to exactly what was on screen, so it decides those lines, and the late ones get their own sheet (unseen,
    // below). A history read joining a payment's sheet mid-tap no longer cancels the payment (RB, 23 Nov 2026).
    if (
      seenHash !== undefined &&
      seenHash !== sheetHash(bundle.items) &&
      !tapSawExactly(bundle.items, decisions, seenHash, seenIDs) &&
      !tapPredatesLiveLines(bundle.items, decisions, seenHash)
    ) {
      this.forget(id);
      this.promote(bundle.originator);
      return { granted: [], denied: [...bundle.items], stale: true };
    }
    this.forget(id);
    const granted: R[] = [];
    const denied: R[] = [];
    const unseen: R[] = [];
    for (const item of bundle.items) {
      if (!(item.requestID in decisions)) unseen.push(item);
      else if (decisions[item.requestID] === true) granted.push(item);
      else denied.push(item);
    }
    let carried: PermissionBundle<R> | undefined;
    if (unseen.length > 0) {
      carried = {
        id: (this.opts.newId ?? defaultId)(),
        originator: bundle.originator,
        state: 'collecting',
        // On its own sheet a line that joined live is an ordinary line again (no "New:", judged on its own).
        items: unseen.map((i) => {
          if (!i.addedLive) return i;
          const rest = { ...i };
          delete rest.addedLive;
          return rest;
        }),
        createdAt: (this.opts.now ?? Date.now)(),
      };
      this.bundles.set(carried.id, carried);
      this.flush(carried.id);
    } else {
      this.promote(bundle.originator);
    }
    return { granted, denied, carried };
  }

  /** Remove one request (e.g. it was answered or failed elsewhere). Empty bundles go too. */
  removeRequest(requestID: string): void {
    for (const [site, queue] of this.queues) {
      const rest = queue.filter((i) => i.requestID !== requestID);
      if (rest.length === queue.length) continue;
      if (rest.length) this.queues.set(site, rest);
      else this.queues.delete(site);
      return;
    }
    const bundle = this.findByRequest(requestID);
    if (!bundle) return;
    bundle.items = bundle.items.filter((i) => i.requestID !== requestID);
    if (bundle.items.length === 0) this.drop(bundle.id);
  }

  /** Forget a bundle without deciding (the caller denies its requests). The site's queue, if any, comes next. */
  drop(id: string): void {
    const bundle = this.bundles.get(id);
    this.forget(id);
    if (bundle) this.promote(bundle.originator);
  }

  private forget(id: string): void {
    const t = this.timers.get(id);
    if (t !== undefined) this.clearTimer(t);
    this.timers.delete(id);
    this.bundles.delete(id);
  }

  /** Forget everything, queues included (the caller denies every pending request). */
  clear(): void {
    this.queues.clear();
    for (const id of [...this.bundles.keys()]) this.forget(id);
  }
}

// ─── The sheet model: plain words, ticks and risk ─────────────────────

/** Default allowance per app: $5 a month (owner, 9 Oct 2026). */
export const DEFAULT_ALLOWANCE_USD = 5;
/** Choices offered by [change] on the allowance line. 0 = none (every payment asks). */
export const ALLOWANCE_CHOICES_USD = [0, 1, 5, 20] as const;

const PRIVATE_CERT_FIELDS =
  /e-?mail|phone|mobile|kyc|passport|licen[cs]e|birth|dob|address|ssn|national|tax|id_?number/i;

export interface SheetLine {
  requestID: string;
  /** Plain-English line shown by default. */
  text: string;
  /** Protocol IDs, baskets, counterparties, raw sats: shown under Details. */
  detail: string;
  /** More plain sentences, always shown: what else the site gets, and the real name of a type we have no words for. */
  notes?: string[];
  /** What tells this line from another with the same words: a basket's name, the other party's key. Always shown. */
  tag?: string;
  /** The site's own reason, shown in plain view and quoted as its words. */
  siteReason?: string;
  /** `detail` is keys and internal names only: drawn under a closed "Details" row. */
  detailClosed?: boolean;
  /** Risky lines are never pre-ticked and are drawn in red. */
  risky: boolean;
  /** Initial tick. */
  checked: boolean;
  /** A real sign-in line (a signature anyone can check, the public identity key, or a sign-in protocol). */
  signIn?: boolean;
  /** Counts only when the person ticked it on this very card. */
  byHand?: true;
  /** What the button calls this line when it is left out ("your documents"). */
  yours?: string;
  /** Other requests this one line speaks for: the rest of the same app's keys (`claims`). They get its answer. */
  alsoFor?: string[];
  /** Joined while the sheet was open: shown as "New: …" with its own tick, never covered by Allow alone. */
  isNew?: boolean;
  /** The only line on its sheet and a one-signature request: the SIGN ONCE card, one tap (buildSheetModel). */
  once?: boolean;
  /** For a key used only for your own data (counterparty self): what it keeps private, e.g. "Ask b chats". */
  privateLabel?: string;
  /** Part of a first post (identity basket or post signature): what the POST card's face describes. */
  post?: boolean;
  /** On a first-post sheet: something posting does not need. Unticked, and the sheet's face says there is more. */
  extra?: boolean;
  /**
   * The sign-on hub's sign-in (services/signInBinding.ts): its text was already checked to be the hub's own
   * challenge, so the line (and a SIGN IN card's title) reads "Sign in to <host>".
   */
  boundSignIn?: boolean;
  /** An action label (actionLabelOf): the site sees or labels payments in your history; no key is used. */
  historyLabel?: string;
  /** "Share your identity with <site>…" for a site new on this device (BundleRequest.newSiteIdentity). */
  identityShare?: boolean;
}

export interface SheetPayment {
  requestID: string;
  satoshis: number;
  /** What the app says it is for (first line item or reason). */
  description?: string;
  detail: string;
  /** New labels the action applies; approving the payment applies them to this action only. */
  labels?: string[];
  /** Where the outputs go: an address, "data (OP_RETURN)" or "a custom script", with sats (N3-3). */
  recipients?: { to: string; satoshis: number }[];
  /** Its amount leaves out a send-all output (prefundsSendAll): the sheet says "up to your whole balance" instead. */
  everythingLeft?: boolean;
}

export interface SheetModel {
  originator: string;
  lines: SheetLine[];
  payment?: SheetPayment;
  /** Title verb for the header and the main button. */
  mode: 'connect' | 'pay' | 'connectAndPay';
  /** 'post': a site's first post (identity basket and/or post signature, maybe the post's cost) on one sheet. */
  purpose?: 'post';
}

const protoName = (r: BundleRequest) => String(r.protocolID?.[1] ?? 'unknown');
/** The protocol's name as a card says it, inside quotes. */
const saidName = (r: BundleRequest) => plainName(protoName(r)) || 'unknown';
/** The host an originator names ("https://id.bwalletx.com" or "id.bwalletx.com" → "id.bwalletx.com"). Display only. */
export const originHost = (originator: string): string =>
  originator.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').split(/[/?#]/)[0];
const protoLevel = (r: BundleRequest) => Number(r.protocolID?.[0] ?? 0);

/** True when a request should never be pre-ticked (plan §3c). */
export const isRiskyRequest = (r: BundleRequest): boolean => {
  if (r.privileged) return true;
  // NOT counterparty 'anyone' (owner, 11 Oct 2026): it is how a site gets a signature it can check
  // with only your public identity key, e.g. "Sign in with bWalletX" on bChatX. It proves you hold
  // your key and moves nothing; anything "encrypted for anyone" is readable from your public key
  // anyway. Flagging it red and unticked made sign-in fail with "permission denied".
  if (r.type === 'certificate' && (r.certificate?.fields ?? []).some((f) => PRIVATE_CERT_FIELDS.test(f))) return true;
  // A one-signature request sharing a sheet with other lines: never pre-ticked, on the careful card. Alone on its
  // sheet it gets the calm SIGN ONCE card instead (buildSheetModel).
  if (isOneUseRequest(r)) return true;
  // A key linkage reveal (keyLinkage.ts): what it shows can't be taken back, so it is never pre-ticked, even alone.
  if (isKeyLinkRequest(r)) return true;
  // A certificate added or deleted (certificateCalls.ts): never pre-ticked, even alone; a delete can't be undone.
  if (isCertificateCallRequest(r)) return true;
  // A service another site already signs in to for this person: this site would be able to act as them there.
  if (r.service?.usedBy.length) return true;
  return false;
};

/** A site asking to list the certificates this wallet holds (the toolbox's own name for it). */
const isCertificateList = (r: Pick<BundleRequest, 'type' | 'protocolID'>): boolean =>
  r.type === 'protocol' && r.protocolID?.[1] === 'certificate list';
export const CERTIFICATE_LIST_LINE = 'See which ID certificates you hold, now and later. Not what they say about you';

/** A site adding or deleting a certificate, from the guard (certificateCalls.ts) or the manager's own protocol name. */
export const isCertificateCallRequest = (r: Pick<BundleRequest, 'type' | 'certificateCall' | 'protocolID'>): boolean =>
  r.type === 'protocol' && (!!r.certificateCall || !!certificateCallFromProtocol(r.protocolID));

/** Whether the certificate request deletes one (its card says so). */
export const isCertificateDelete = (r: Pick<BundleRequest, 'type' | 'certificateCall' | 'protocolID'>): boolean =>
  r.type === 'protocol' && (r.certificateCall ?? certificateCallFromProtocol(r.protocolID))?.call === 'relinquish';

/** A request to reveal key linkage (BRC-69), from the guard (keyLinkage.ts) or the manager itself. */
export const isKeyLinkRequest = (r: Pick<BundleRequest, 'type' | 'usageType' | 'linkage'>): boolean =>
  r.type === 'protocol' && (!!r.linkage || r.usageType === 'linkageRevelation');

/** What a key linkage request reveals, from the guard's own reading or else the manager's protocol name. */
const keyLinkInfo = (r: BundleRequest): KeyLinkInfo | null =>
  r.linkage ?? keyLinkInfoFromProtocol(r.protocolID, r.counterparty);

/**
 * The wallet's request for the public identity key (BRC-100 getPublicKey with identityKey:true) arrives as the
 * level-1 protocol named "identity key retrieval" with counterparty "self". It reveals only the PUBLIC key, which is
 * what a site needs to recognise you, and gives no signing power. Not privileged (a privileged request is
 * never this).
 */
export const isIdentityKeyRequest = (r: BundleRequest): boolean =>
  r.type === 'protocol' &&
  !r.privileged &&
  r.protocolID?.[1] === 'identity key retrieval' &&
  (r.counterparty === undefined || r.counterparty === 'self');

/** A request for the site-only key (services/siteKeys.ts enforces its keyID): a sign-in to this site alone. */
const isSiteKeySignIn = (r: BundleRequest): boolean =>
  r.type === 'protocol' &&
  !r.privileged &&
  protoLevel(r) === 2 &&
  r.counterparty === 'self' &&
  isSiteKeyProtocol(r.protocolID);

/** Protocol names that are a sign-in (the site checks who you are), not general key use. */
const SIGN_IN_PROTOCOL = SIGN_IN_NAME;

/** What a protocol request asks the keys to do. 'other' when the request does not say (no usageType). */
export type KeyOperation =
  | 'sign'
  | 'verify'
  | 'encrypt'
  | 'decrypt'
  | 'encryptDecrypt'
  | 'hmac'
  | 'linkage'
  | 'publicKey'
  | 'generic'
  | 'other';

/**
 * The operation a protocol request is for, from the toolbox's usageType and, when the wallet saw it, the call that
 * raised it (encrypt and decrypt share 'encrypting'; createSignature and verifySignature share 'signing'). Unknown
 * calls count as the stronger operation (sign, or encrypt and decrypt).
 */
export const keyOperation = (r: Pick<BundleRequest, 'usageType' | 'calls'>): KeyOperation => {
  const calls = r.calls ?? [];
  const only = (...m: string[]) => calls.length > 0 && calls.every((c) => m.includes(c));
  switch (r.usageType) {
    case 'signing':
      return only('verifySignature') ? 'verify' : 'sign';
    case 'encrypting':
      return only('encrypt') ? 'encrypt' : only('decrypt') ? 'decrypt' : 'encryptDecrypt';
    case 'hmac':
      return 'hmac';
    case 'linkageRevelation':
      return 'linkage';
    case 'publicKey':
      return 'publicKey';
    case 'generic':
      return 'generic';
    default:
      return 'other';
  }
};

/**
 * What a STANDING grant from this line lets the site do (b-Aware 904). The store keeps no usageType: a grant answers
 * every use of its protocol. So a line raised by an encrypt also lets the site decrypt (the toolbox even merges a
 * waiting decrypt into the encrypt's sheet), and one raised by a verifySignature also lets it sign. Standing lines
 * say the whole of it; a one-use line answers its one call and keeps keyOperation's exact words.
 */
export const grantOperation = (r: Pick<BundleRequest, 'usageType' | 'calls'>): KeyOperation => {
  const op = keyOperation(r);
  return op === 'encrypt' || op === 'decrypt' ? 'encryptDecrypt' : op;
};

/** The request's counterparty is 'anyone', in any spelling (the word or the written-out 'anyone' key). */
const forAnyone = (r: BundleRequest) => isAnyoneCounterparty(r.counterparty);

/**
 * Keys every app shares (b-Aware, Limenelo, 13 Nov 2026): never pre-ticked. Signatures with them can be checked by
 * anybody with your public key, so other services may accept them as you (BitPlan: level-1 'bitcoin auth', keyID = a
 * timestamp, counterparty 'anyone'). A grant covers every use of its protocol (the store keeps no usageType), so the
 * request's own use doesn't matter:
 *  - level 2 with counterparty 'anyone', except our own one-tap sign-ins (sharedKeySigning.ts ONE_TAP_SIGN_INS);
 *  - every one-signature request (sharedKeySigning.ts).
 * Not level 1 (consent polish, 13 Nov 2026): a level-1 grant still covers every counterparty, but every level-1
 * signature not made as 'self' asks on its own at signing time (sharedKeySigning.ts), whatever is stored. So a
 * level-1 line is pre-ticked again like any other key use, and level-1 apps don't get "Permission denied".
 * Not: the public identity key, the first-post signature (its own POST card), 'generic' names (action labels,
 * certificate acquisition: no key is used). A level-0 signature reaches a sheet only as a one-signature request.
 */
export const isSharedKeyRequest = (r: BundleRequest): boolean => {
  if (r.type !== 'protocol') return false;
  if (isOneUseRequest(r)) return true;
  if (isIdentityKeyRequest(r) || isPostSignature(r) || r.usageType === 'generic' || r.usageType === 'identityKey')
    return false;
  // A level-1 sign-in-shaped name (review of fc614295): never pre-ticked, the same rule as the upgrade's revocation.
  if (protoLevel(r) === 1) return isSignInShapedName(protoName(r));
  return protoLevel(r) === 2 && forAnyone(r) && !isOneTapSignIn(r.protocolID);
};

/** A request that answers one signature only (its sheet's Allow never stores a working grant). */
/**
 * Does the answer to this line do something that lasts: pay, sign, seal, prove, save? The rest are plain permission
 * questions (connect, "see your balance"…), which can simply be asked again. Read by background.ts when a page goes.
 */
export const hasLastingAnswer = (r: BundleRequest): boolean =>
  r.type === 'spending' ||
  !!r.seal ||
  !!r.contactSave ||
  !!r.collectibleProof ||
  isOneUseRequest(r) ||
  isKeyLinkRequest(r) ||
  isCertificateCallRequest(r);

export const isOneUseRequest = (r: Pick<BundleRequest, 'requestID'>): boolean => isOneUseRequestID(r.requestID);

/** The request may sign (or does not say what it is for). */
const maySign = (r: BundleRequest) => {
  const op = keyOperation(r);
  return op === 'sign' || op === 'other';
};

/**
 * The sign-on hub's own sign-in signature (signInBinding.ts isAlwaysAskSignIn: the hub protocol, or the hub asking
 * under the shared one): it reads "Sign in to <host>". Only a signature: reading a key, encrypting or revealing linkage
 * keeps its own words, and so does every other site's [2, 'bwallet sign in'] line ("Prove it's you").
 */
const isHubSignInSignature = (r: BundleRequest) =>
  r.type === 'protocol' && isAlwaysAskSignIn(r.protocolID, r.originator) && forAnyone(r) && maySign(r);

/**
 * True for a line that really is a sign-in: nothing kept, nothing shared, only "this is you". A signature with
 * counterparty 'anyone' (Sign in with bWalletX), the public identity key, or a sign-in protocol's own signature. Not
 * an encrypt, decrypt, HMAC or key reveal with 'anyone' (Juann E-2, 13 Nov 2026), and never keys every app shares.
 */
export const isSignInRequest = (r: BundleRequest): boolean =>
  r.type === 'protocol' &&
  !r.privileged &&
  !isSharedKeyRequest(r) &&
  (isIdentityKeyRequest(r) ||
    // Never a level-1 key: its signatures are not a sign-in to this site (they ask on their own, sharedKeySigning.ts).
    (protoLevel(r) !== 1 &&
      maySign(r) &&
      (forAnyone(r) ||
        (SIGN_IN_PROTOCOL.test(protoName(r)) && (r.counterparty === undefined || r.counterparty === 'self')))));

/** Self-only keys we can name in plain words (protocol name → what the keys are used for). */
const PRIVATE_LABELS: [RegExp, string][] = [
  [/agent history/i, 'Ask b chats'],
  [/\b(chat|message)s?\b/i, 'chats'],
  [/\bnotes?\b/i, 'notes'],
  [/\b(history|private|backup|vault|encrypt)/i, 'data'],
];

/** How the permissions manager names an action label it asks about: protocol [1, 'action label <label>']. */
const ACTION_LABEL_PREFIX = 'action label ';

/**
 * The manager's request to list or apply an action label (toolbox ensureLabelAccess: protocol [1, 'action label
 * <label>'], counterparty 'self', usageType 'generic'): the label, else undefined. No key is used: it lets the site
 * read its payments with that label from the wallet's history and put the label on its own. A request under the same
 * name for any other use (signing, encrypting…) is a key operation and keeps the key wording (streamGrants.ts).
 */
export const actionLabelOf = (r: BundleRequest): string | undefined => {
  if (r.type !== 'protocol' || r.privileged || r.usageType !== 'generic' || protoLevel(r) !== 1) return undefined;
  if (r.counterparty !== undefined && r.counterparty !== 'self') return undefined;
  const name = protoName(r);
  if (!name.startsWith(ACTION_LABEL_PREFIX)) return undefined;
  return name.slice(ACTION_LABEL_PREFIX.length).trim() || undefined;
};

/**
 * A site-chosen label as the sheet shows it (review of #558, L6): no quotes or control characters (it sits inside
 * quotes in the headline), white space collapsed, at most LABEL_SHOWN_MAX characters.
 */
export const LABEL_SHOWN_MAX = 40;
export const shownLabel = (label: string): string => {
  return cutTo(plainName(label), LABEL_SHOWN_MAX);
};

/**
 * An action-label line in plain words, never "Sign and encrypt anything with your … keys" (RB, scammerscartel.com,
 * 23 Nov 2026). Worded by what the grant covers whatever the call was (review of #558, M1): one grant on
 * [1, 'action label <label>'] lets the site both list X and put X on payments, and labels are wallet-wide, so it also sees
 * payments other apps labelled X.
 */
const labelLineText = (label: string): string =>
  `See and add to payments labelled "${shownLabel(label)}" (from any app)`;

/** "Use your wallet keys for your …" label for a key used only on your own data, or undefined. */
export const privateLabelFor = (r: BundleRequest): string | undefined => {
  if (r.type !== 'protocol' || r.privileged || r.counterparty !== 'self' || isSignInRequest(r)) return undefined;
  // An action label is no key (actionLabelOf): "history" in a label never makes it "your private data".
  if (actionLabelOf(r)) return undefined;
  const name = protoName(r);
  return PRIVATE_LABELS.find(([re]) => re.test(name))?.[1];
};

/**
 * A site's first post asks for several things at once: its identity basket ("bap"), the post signature (protocol
 * "sigma") and the post's cost. These are the companions the wallet asks for together, so the user sees ONE sheet
 * ("Allow <site> to post for you") rather than three in a row.
 */
export const POST_BASKET = 'bap';
export const POST_PROTOCOL: [1, 'sigma'] = [1, 'sigma'];

const isPostSignature = (r: BundleRequest): boolean =>
  r.type === 'protocol' && !r.privileged && protoName(r).toLowerCase() === POST_PROTOCOL[1];
const isPostBasket = (r: BundleRequest): boolean => r.type === 'basket' && r.basket === POST_BASKET;

/** True when a request is one of the first-post set (so its companions are asked for on the same sheet). */
export const isPostPackRequest = (r: BundleRequest): boolean => isPostSignature(r) || isPostBasket(r);

/** The first-post companions still missing from a bundle, given one of its requests. */
export const postPackCompanions = (
  items: Pick<BundleRequest, 'type' | 'basket' | 'protocolID' | 'privileged'>[],
): ('basket' | 'protocol')[] => {
  const all = items as BundleRequest[];
  if (!all.some(isPostPackRequest)) return [];
  const missing: ('basket' | 'protocol')[] = [];
  if (!all.some(isPostBasket)) missing.push('basket');
  if (!all.some(isPostSignature)) missing.push('protocol');
  return missing;
};

/** "Decrypt with your "docs" keys": the operation in plain words, for lines that name it. */
const OPERATION_WORDS: Record<Exclude<KeyOperation, 'sign' | 'generic' | 'other'>, string> = {
  // Only standing lines use it, and their grant signs too (grantOperation, b-Aware 904).
  verify: 'Make and check signatures with',
  encrypt: 'Encrypt with',
  decrypt: 'Decrypt with',
  encryptDecrypt: 'Encrypt and decrypt with',
  hmac: 'Make and check HMAC codes with',
  linkage: 'Reveal how others can link',
  publicKey: 'See a public key from',
};

/** "<site>" as the line says it: the host the request came from. */
const hostOf = (r: BundleRequest) => r.originator;

/**
 * Keys every app shares (isSharedKeyRequest), in calm, plain words with the site named. A one-signature line says
 * the risk in words: other sites could accept it as you (b-Aware, Limenelo, 13 Nov 2026). A standing line doesn't
 * need to: its grant never covers a signature anyone can check under level 1 or a token-shaped one under level 2
 * (each of those asks on its own, sharedKeySigning.ts).
 */
const sharedLineText = (r: BundleRequest): string => {
  const name = saidName(r);
  const site = hostOf(r);
  if (isOneUseRequest(r)) {
    // A level-0 decrypt or code check (sharedKeySigning.ts isLevel0KeyUse, b-Aware 870): what it reveals, not a token.
    if (r.oneUseCall === 'decrypt')
      return `Decrypt once with your "${name}" keys for ${site}. It can read private data saved with these keys`;
    if (r.oneUseCall === 'verifyHmac') return `Check one code against your "${name}" keys for ${site}`;
    return keyOperation(r) === 'hmac'
      ? `Make one code as you for ${site} ("${name}"). The service it is for could accept it as you`
      : `Sign once as you for ${site} ("${name}"). Other sites could accept this too`;
  }
  const op = grantOperation(r);
  if (op === 'sign' || op === 'other')
    return forAnyone(r)
      ? `Sign as you for ${site} ("${name}"), a signature anyone can check`
      : `Sign with your "${name}" keys for ${site}`;
  const words = op === 'generic' ? 'Use' : OPERATION_WORDS[op];
  return `${words} your "${name}" keys for ${site}`;
};

const lineText = (r: BundleRequest): string => {
  switch (r.type) {
    case 'protocol': {
      if (r.claims) return r.claims.can.charAt(0).toUpperCase() + r.claims.can.slice(1);
      if (r.balanceRead) return BALANCE_READ_LINE;
      if (r.collectiblesRead) return COLLECTIBLES_READ_LINE;
      if (r.collectibleProof) return COLLECTIBLE_PROOF_LINE;
      if (r.mailRead) return MAIL_READ_LINE;
      if (r.contactsRead) return CONTACTS_READ_LINE;
      if (r.callSession) return CALL_SESSION_LINE;
      if (r.contactSave) return r.contactSave.text;
      // A key linkage reveal says its scope, who gets it and that it can't be taken back (keyLinkage.ts).
      if (isKeyLinkRequest(r)) {
        const info = keyLinkInfo(r);
        if (info) return keyLinkLineText(info, hostOf(r));
      }
      // A certificate added or deleted names it (certificateCalls.ts, b-Aware 908).
      {
        const cert = r.certificateCall ?? certificateCallFromProtocol(r.protocolID);
        if (cert) return certificateLineText(cert, hostOf(r));
      }
      if (isIdentityKeyRequest(r))
        return r.newSiteIdentity
          ? newSiteIdentityLine(originHost(r.originator))
          : 'See your public identity (the key that names you)';
      // A key for this site only (services/siteIdentity.ts SITE_KEY_PROTOCOL): it names the site it is for.
      if (isSiteKeyProtocol(r.protocolID) && !r.privileged && r.counterparty === 'self')
        return siteKeyLine(originHost(r.originator));
      const label = actionLabelOf(r);
      if (label) return labelLineText(label);
      if (isCertificateList(r)) return CERTIFICATE_LIST_LINE;
      if (r.service) return 'Sign in to a service as you, and act as you there';
      if (isSharedKeyRequest(r)) return sharedLineText(r);
      const op = grantOperation(r);
      const name = saidName(r);
      const named = op !== 'sign' && op !== 'generic' && op !== 'other' ? OPERATION_WORDS[op] : '';
      // A level-1 key (keys every app shares): plain words, the site named. Its signatures to anyone but 'self' ask
      // one at a time (sharedKeySigning.ts), so "sign with" here means as yourself.
      if (protoLevel(r) === 1 && !isPostSignature(r) && op !== 'generic')
        return named
          ? `${named} your "${name}" keys for ${hostOf(r)}`
          : `Sign with your "${name}" keys for ${hostOf(r)}`;
      if (forAnyone(r)) {
        // "Prove it's you" is only for a real signature (Juann E-2: a decrypt with 'anyone' said it too).
        if (op === 'sign' || op === 'other') return "Prove it's you (a signature anyone can check)";
        if (keyOperation(r) === 'encrypt') return `Encrypt and decrypt with your "${name}" keys, readable by anyone`;
        if (named) return `${named} your "${name}" keys`;
      }
      if (isPostSignature(r)) return 'Sign your posts and likes as you';
      const kept = privateLabelFor(r);
      if (kept) return `Use keys from your wallet for your ${kept}`;
      if (protoLevel(r) === 2 && r.counterparty && r.counterparty !== 'self' && !forAnyone(r))
        return named
          ? `${named} your "${name}" keys, shared with one named person or service`
          : `Sign and encrypt with your "${name}" keys, shared with one named person or service`;
      if (named) return `${named} your "${name}" keys`;
      // Not "sign in": this lets the app sign anything with keys derived from your wallet (audit C1).
      return `Sign and encrypt anything with your "${name}" keys`;
    }
    case 'basket':
      if (isPostBasket(r)) return 'Use your public profile (name and picture) on its posts';
      return 'Keep its tickets and tokens in your wallet';
    case 'certificate': {
      const fields = r.certificate?.fields ?? [];
      const type = r.certificate?.certType;
      if (!isKnownCertType(type))
        return fields.length
          ? `See your certificate details (${fields.map(plainName).join(', ')})`
          : 'See your certificates';
      const name = 'See your ID check (bChatX)';
      return fields.length ? `${name}: ${certFieldList(type, fields)}` : name;
    }
    default:
      return 'Spend from your wallet';
  }
};

/** Recipients largest first (stable), so the biggest payees always lead (0xrard #2). */
export const sortedRecipients = <T extends { satoshis: number }>(list: T[] | undefined): T[] =>
  (list ?? [])
    .map((x, i) => ({ x, i }))
    .sort((a, b) => b.x.satoshis - a.x.satoshis || a.i - b.i)
    .map(({ x }) => x);

/**
 * A BRC-177 prefunding (a spend with no line items) for an action with a send-all output. The toolbox leaves that
 * output out of its amount (index.client.mjs brc177PreflightSatoshis), so the number alone understates the spend. A
 * spend with line items is the toolbox's netSpent, which already includes it.
 */
export const prefundsSendAll = (r: Pick<BundleRequest, 'spending' | 'recipients'>): boolean =>
  !Array.isArray(r.spending?.lineItems) && (r.recipients ?? []).some((x) => isSendAll(x.satoshis));

/** The sheet's words for a send-all prefunding's amount. */
export const UP_TO_WHOLE_BALANCE = 'up to your whole balance';

const lineDetail = (r: BundleRequest): string => {
  const parts: string[] = [];
  switch (r.type) {
    case 'protocol':
      if (r.balanceRead) return BALANCE_READ_DETAIL;
      if (r.collectiblesRead) return COLLECTIBLES_READ_DETAIL;
      if (r.collectibleProof) return COLLECTIBLE_PROOF_DETAIL;
      if (r.mailRead) return MAIL_READ_DETAIL;
      if (r.contactsRead) return CONTACTS_READ_DETAIL;
      if (r.callSession) return CALL_SESSION_DETAIL;
      if (r.contactSave) return [r.contactSave.text, ...r.contactSave.notes].join(' · ');
      if (r.linkage) {
        parts.push(keyLinkDetail(r.linkage));
        break;
      }
      if (r.certificateCall) {
        parts.push(certificateDetail(r.certificateCall));
        break;
      }
      parts.push(`protocol "${protoName(r)}" level ${protoLevel(r)}`);
      if (r.counterparty) parts.push(`counterparty ${r.counterparty}`);
      break;
    case 'basket':
      parts.push(basketDisplayName(r.basket) === 'Unknown basket' ? 'Unknown basket' : `basket "${r.basket}"`);
      break;
    case 'certificate':
      parts.push(
        isKnownCertType(r.certificate?.certType)
          ? certTypeName(r.certificate?.certType)
          : `certificate ${r.certificate?.certType ?? ''}`,
        `verifier ${r.certificate?.verifier ?? ''}`,
      );
      break;
    case 'spending':
      parts.push(`${r.spending?.satoshis ?? 0} sats${prefundsSendAll(r) ? ' plus everything left' : ''}`);
      if (r.labels?.length) parts.push(`labels: ${r.labels.join(', ')}`);
      break;
  }
  if (r.privileged) parts.push('privileged');
  if (r.reason) parts.push(`reason: ${r.reason}`);
  return parts.join(' · ');
};

/**
 * A sheet may set a monthly allowance only when it is about money: it carries a payment, or it is a site's first
 * post (posts cost a little each, and that sheet says so). A plain sign-in or connect never stores one
 * (b-Aware report 24 Oct 2026: "Sign in" stored a hidden $5/month spending grant).
 */
export const offersAllowance = (model: Pick<SheetModel, 'payment' | 'purpose'>): boolean =>
  !!model.payment || model.purpose === 'post';

/**
 * Whether an answered bundle may store the allowance: the sheet offered one, and the user granted its payment
 * (or, for a first-post sheet without a payment, granted something on it).
 */
export const allowanceGranted = (
  bundle: Pick<PermissionBundle, 'originator' | 'items'>,
  granted: Pick<BundleRequest, 'requestID'>[],
): boolean => {
  const model = buildSheetModel(bundle);
  if (!offersAllowance(model) || granted.length === 0) return false;
  if (model.payment) return granted.some((r) => r.requestID === model.payment!.requestID);
  return true;
};

/** What a certificate line says beside its text: nothing a person should weigh is only under Details. */
const certificateLineExtras = (r: BundleRequest): Pick<SheetLine, 'notes' | 'siteReason' | 'detailClosed'> => {
  const type = r.certificate?.certType;
  const reason = siteReason(r.reason);
  return {
    notes: [
      ...(isKnownCertType(type) || !type ? [] : [`Certificate type: ${cutTo(plainText(type), 64)}`]),
      CERTIFICATE_ALSO_SHARES,
    ],
    ...(reason ? { siteReason: reason } : {}),
    detailClosed: true,
  };
};

/** A key short enough for a row: both ends, so a person can compare it. */
const shortKey = (key: string): string => (key.length > 14 ? `${key.slice(0, 8)}…${key.slice(-4)}` : key);
const NAME_ON_ROW = 40;
/** Longest reason on an ordinary row; a certificate's has room for more (certificateWords.ts). */
const REASON_ON_ROW = 80;
/** Reasons that are the name of a wallet call, or the wallet's own words for what it asks alongside a post. */
const CALL_NAME = /^[a-z]+(?:[A-Z][a-z]*)+$/;
export const POST_REASONS = { basket: 'Post as you', signature: 'Sign your posts' } as const;

/** What an ordinary row adds to its words, so two rows for different things never read the same. */
const rowExtras = (r: BundleRequest): Pick<SheetLine, 'tag' | 'siteReason'> => {
  // The wallet's own questions: their words are whole, and their reason is the wallet's.
  if (r.balanceRead || r.collectiblesRead || r.collectibleProof || r.mailRead || r.contactsRead || r.claims) return {};
  if (r.callSession || r.contactSave || r.reconnect || r.framePair || r.seal) return {};
  const tags: string[] = [];
  if (r.type === 'basket' && r.basket && !isPostBasket(r))
    tags.push(`Kept as "${cutTo(plainName(r.basket) || 'no name', NAME_ON_ROW)}"`);
  const other = r.counterparty;
  if (r.type === 'protocol' && other && other !== 'self' && !forAnyone(r) && !r.linkage)
    tags.push(`With ${shortKey(plainText(other))}`);
  if (r.privileged) tags.push('With full control of these keys');
  const said = plainText(r.reason ?? '');
  const own = CALL_NAME.test(said) || said === POST_REASONS.basket || said === POST_REASONS.signature;
  const reason = r.type === 'certificate' || own ? '' : cutTo(said, REASON_ON_ROW);
  return { ...(tags.length ? { tag: tags.join('. ') } : {}), ...(reason ? { siteReason: reason } : {}) };
};

const rowReads = (l: SheetLine): string =>
  [l.text.replace(/^New: /, ''), l.tag ?? '', l.siteReason ?? '', ...(l.notes ?? [])].join('\n');

/**
 * Rows that ask for different things never look the same: any that would get their whole technical detail, and a number
 * when even that reads alike (names that differ only in characters nobody can see).
 */
const tellApart = (lines: SheetLine[]): void => {
  const alike = () => {
    const by = new Map<string, SheetLine[]>();
    for (const l of lines) by.set(rowReads(l), [...(by.get(rowReads(l)) ?? []), l]);
    return [...by.values()].filter((g) => g.length > 1);
  };
  const add = (l: SheetLine, more: string) => (l.tag = l.tag ? `${l.tag}. ${more}` : more);
  for (const g of alike()) for (const l of g) add(l, plainText(l.detail));
  for (const g of alike()) g.forEach((l, i) => add(l, `Request ${i + 1} of ${g.length} that read the same`));
};

const HOST_ON_ROW = 32;
/**
 * A host short enough for a note, cut in the middle: its start, then always the whole of the domain somebody had to
 * register, which is the part that says whose site it is.
 */
export const shortHost = (host: string): string => {
  if (host.length <= HOST_ON_ROW) return host;
  const whose = onceSiteKey(host);
  const room = HOST_ON_ROW - whose.length - 2;
  return whose === host ? host : room > 3 ? `${host.slice(0, room)}….${whose}` : `….${whose}`;
};
/** The other sites by name while they are short, else one and how many: this note must fit beside its tick. */
const usedByNote = (sites: string[], asking: string) => {
  const names = sites.slice(0, 2).map(shortHost);
  const both = sites.length <= 2 && names.join('').length <= HOST_ON_ROW;
  const others = sites.length - 1;
  const where = both
    ? names.join(' and ')
    : `${names[0]}${others ? ` and ${others} other site${others === 1 ? '' : 's'}` : ''}`;
  // What was seen, and no more: another site using it too is often quite ordinary.
  return `Also used by ${where}. Allow only if you trust ${shortHost(asking)} with your account there`;
};
/** Beside the line, always: who is asking is only what it says. */
export const claimNote = (app: string) =>
  `This connection says it is ${app}. Only allow it if you started it from ${app} yourself.`;

/** The requests one line answers. */
const answeredBy = (l: Pick<SheetLine, 'requestID' | 'alsoFor'>): string[] => [l.requestID, ...(l.alsoFor ?? [])];
/** Requests on lines that need the person's own tick, and got it on this card. */
export const tickedByHand = (model: Pick<SheetModel, 'lines'>, ticks: Record<string, boolean>): string[] =>
  model.lines.filter((l) => l.byHand && ticks[l.requestID] === true).flatMap(answeredBy);

/** Build the one sheet for a bundle. Spending requests become the "Pay now" section. */
export const buildSheetModel = (bundle: Pick<PermissionBundle, 'originator' | 'items'>): SheetModel => {
  const lines: SheetLine[] = [];
  let payment: SheetPayment | undefined;
  // A first-post sheet's one button says "post": only what posting and signing in need rides on it. Anything else the
  // site asked for in the same breath is on the sheet unticked, and granted only when the person ticks it.
  const post = bundle.items.some(isPostPackRequest);
  const connecting = bundle.items.some((r) => isIdentityKeyRequest(r) && !r.addedLive);
  const partOfPosting = (r: BundleRequest) =>
    isPostPackRequest(r) ||
    (r.type === 'basket' && isIdentityBasket(r.basket)) ||
    isIdentityKeyRequest(r) ||
    isSignInRequest(r) ||
    isSiteKeySignIn(r);
  for (const r of bundle.items) {
    if (r.type === 'spending') {
      const sats = r.spending?.satoshis ?? 0;
      if (!payment && !r.addedLive) {
        payment = {
          requestID: r.requestID,
          satoshis: sats,
          description:
            cutTo(plainText(r.spending?.lineItems?.find((l) => l.description)?.description ?? r.reason ?? ''), 160) ||
            undefined,
          detail: lineDetail(r),
          ...(r.labels?.length ? { labels: r.labels.map(shownLabel) } : {}),
          // Bound (recipientsHash) even when empty: an action with no outputs pays only the network fee.
          ...(r.recipients?.length || r.recipientsHash !== undefined
            ? { recipients: (r.recipients ?? []).map((x) => ({ ...x })) }
            : {}),
          ...(prefundsSendAll(r) ? { everythingLeft: true } : {}),
        };
      } else {
        // A second (or live-added) spend: shown as its own line, never pre-ticked.
        lines.push({
          requestID: r.requestID,
          text: `${r.addedLive ? 'New: pay' : 'Also pay'} ${prefundsSendAll(r) ? UP_TO_WHOLE_BALANCE : `${sats.toLocaleString()} sats`}`,
          // Its payees too, every one, largest first (0xrard: never hide where money goes).
          detail: [
            lineDetail(r),
            ...sortedRecipients(r.recipients).map((x) => `to ${x.to}: ${recipientAmountText(x.satoshis, String)}`),
          ].join(' · '),
          risky: true,
          checked: false,
          ...(r.addedLive ? { isNew: true } : {}),
        });
      }
      continue;
    }
    // Every key of an app a pairing only says it is: one line, whichever of them it asked for.
    if (r.claims) {
      const line = lines.find((l) => l.byHand && l.notes?.includes(claimNote(r.claims!.app)));
      if (line) {
        line.alsoFor = [...(line.alsoFor ?? []), r.requestID];
        continue;
      }
    }
    // A one-signature request alone on its sheet: the SIGN ONCE card. Its main button ("Sign once") answers that one
    // signature and stores nothing, so it is the line's tick (one tap, owner rule; review of ae664e79). With other
    // lines it is risky: unticked, on the careful card.
    // Not a key linkage reveal: it gets the careful card, unticked (isRiskyRequest), never the one-tap card.
    // Nor a certificate added or deleted (certificateCalls.ts): the careful card names it.
    const once =
      isOneUseRequest(r) &&
      !isKeyLinkRequest(r) &&
      !isCertificateCallRequest(r) &&
      !r.addedLive &&
      bundle.items.length === 1;
    const risky = once ? false : isRiskyRequest(r);
    // Protocol (key use) lines are not pre-ticked: the user ticks them knowingly (audit C1). The one exception is
    // "Prove it's you" (counterparty 'anyone'), which Sign in with bWalletX needs; reserved wallet protocols never
    // reach a sheet at all (services/reservedProtocols.ts). Keys every app shares are never pre-ticked
    // (isSharedKeyRequest, b-Aware 13 Nov 2026).
    // The public identity key is the other exception: Sign in with bWalletX asks for it first, and an unticked line
    // made Allow answer "denied" for it ("Permission denied." on every site since 5.2.35, 20 Oct 2026).
    // Owner, 26 Oct 2026: every line is now drawn with its tick on every sheet (BundleSheet, no "Show details"), so a
    // protocol the request itself asks for is shown TICKED and granted by the main button unless the user unticks it
    // in plain view. bchatx.com's Connect left "bchat documents" unticked behind Hide details, so Connect granted
    // nothing it asked for and the site's encrypt failed "Permission denied". Risky and live-joined lines (and any
    // spend) stay unticked: payments still ask first.
    // The wallet's own one Seal sheet (services/sealPass.ts), alone on its sheet: its Allow IS the approval of that
    // seal, and the sheet draws no tick to untick (SealSheetBody). Its line has the shape of a key every app shares
    // ([2,'bitsign seal'], 'anyone'), so without this ae664e79 left it unticked and every Allow answered the seal
    // "denied" (RB's seals, 20 Nov 2026: ERR_PERMISSION_DENIED, "You cancelled in your wallet"). Only the wallet-made
    // seal- id counts; a site's request never carries one.
    const sealAlone = !!r.seal && isSealRequestId(r.requestID) && !r.addedLive && bundle.items.length === 1;
    // An action label is never pre-ticked (review of #558, M1): its grant reads every payment with that label, from
    // any app; the user ticks it knowingly. A payment beside it still pays (its own labels ride on the payment).
    // The balance line is never pre-ticked (privacy decision, 4 Dec 2026): how much someone holds is shared only
    // when they tick it. It is drawn only for a site that asked (getBalanceSummary makes the line, nothing else does).
    // The collectibles line likewise (getCollectiblesSummary makes it), the proof line (proveCollectible) and
    // the mail line (getMail) and the contacts line (getContacts): never pre-ticked. Nor
    // the calls line (getCallSession). On bPhoneX's connect card (connectWith) the last two start as one constant says.
    // A contact to save (saveContact) is the whole of its own sheet, whose button says Save; beside anything else it is
    // not ticked.
    // Which certificates someone holds: asked on its own, the button is the answer; in with other things, they tick it.
    const listBeside = isCertificateList(r) && bundle.items.length > 1;
    const saveAlone = isContactSaveRequestId(r.requestID) && !r.addedLive && bundle.items.length === 1;
    const checked =
      !r.claims &&
      !r.balanceRead &&
      !r.collectiblesRead &&
      !r.collectibleProof &&
      !r.mailRead &&
      !listBeside &&
      ((!r.contactsRead && !r.callSession) ||
        (CONNECT_EXTRAS_TICKED && connecting && !!r.connectWith && !r.addedLive)) &&
      (!r.contactSave || saveAlone) &&
      (!post || partOfPosting(r)) &&
      (once || sealAlone || (!risky && !r.addedLive && !isSharedKeyRequest(r) && !actionLabelOf(r)));
    // The hub's sign-in reads "Sign in to <host>" (signInBinding.ts).
    const boundSignIn = isHubSignInSignature(r);
    const text = boundSignIn ? `Sign in to ${originHost(bundle.originator)}` : plainText(lineText(r));
    lines.push({
      requestID: r.requestID,
      ...(once ? { once: true } : {}),
      text: r.addedLive ? `New: ${text}` : text,
      ...(boundSignIn ? { boundSignIn: true } : {}),
      ...(r.addedLive ? { isNew: true } : {}),
      detail: lineDetail(r),
      ...rowExtras(r),
      ...(r.claims ? { byHand: true as const, yours: r.claims.yours, notes: [claimNote(r.claims.app)] } : {}),
      ...(r.contactSave ? { notes: r.contactSave.notes } : r.callSession ? { notes: [CALL_SESSION_NOTE] } : {}),
      ...(r.service?.usedBy.length ? { notes: [usedByNote(r.service.usedBy, originHost(bundle.originator))] } : {}),
      ...(r.type === 'certificate' ? certificateLineExtras(r) : {}),
      risky,
      checked,
      // A site-only key is a sign-in to that site alone (its SIGN IN card).
      signIn: isSignInRequest(r) || isSiteKeySignIn(r),
      privateLabel: r.claims ? undefined : privateLabelFor(r),
      ...(r.newSiteIdentity && isIdentityKeyRequest(r) ? { identityShare: true } : {}),
      ...(isPostSignature(r) || isPostBasket(r) ? { post: true } : {}),
      ...(post && !partOfPosting(r) ? { extra: true } : {}),
      ...(actionLabelOf(r) ? { historyLabel: shownLabel(actionLabelOf(r)!) } : {}),
    });
  }
  tellApart(lines);
  const mode: SheetModel['mode'] = payment ? (lines.length ? 'connectAndPay' : 'pay') : 'connect';
  return { originator: bundle.originator, lines, payment, mode, ...(post ? { purpose: 'post' as const } : {}) };
};

/**
 * What each line of a sheet answers when the user taps Allow or Not now.
 *
 * The per-line ticks live behind "Details". A line the user never saw unticked cannot have been
 * unticked knowingly, so when Details was never opened, Allow covers every routine line the card
 * asked for. Before this, a sign-in card for one protocol line (Ask b history, a post signature)
 * answered "denied" to the very thing it showed: "Permission denied." and the same card again on
 * every call (chat.bwalletx.com, 23 Oct 2026). Risky lines are shown with their ticks on the
 * careful card, so they always keep their tick state. Details opened: the ticks decide.
 */
/**
 * What the face of a sheet shows (owner rule: never approve something the user can't read).
 * - faceTicks: lines drawn on the face with their own tick box. The box decides, as drawn.
 * - hidden: lines not on the face at all (only behind Details). Until Details is opened they are never granted:
 *   they are left out of the answer, so the background never grants them (#85 carries them to a sheet of their own;
 *   the live sheet's hash, built from the shown lines only, no longer matches, so nothing is granted).
 */
export interface SheetView {
  faceTicks?: ReadonlySet<string>;
  hidden?: ReadonlySet<string>;
  /**
   * Lines the face of this card describes in words without their own tick (the SIGN IN card's sign-in lines, the
   * PRIVATE card's named keys, the POST card's post lines, the CONNECT card's pre-ticked tiles). With Details never
   * opened, a line that is neither a face tick nor in here was never shown, so Allow denies it (b-Aware, 26 Oct 2026:
   * a single Allow granted every routine line, ticked or not, drawn or not). Missing: nothing undrawn is granted.
   */
  summarised?: ReadonlySet<string>;
}

/** Card kind, as approvalKindForSheet names it (kept as a string here to avoid an import cycle). */
type FaceKind = 'signin' | 'connect' | 'pay' | 'mint' | 'careful' | 'post' | 'private' | 'signonce';

/** The lines a card's face describes without drawing them (see SheetView.summarised). Fails closed. */
export const faceSummary = (model: Pick<SheetModel, 'lines'>, kind?: FaceKind): Set<string> => {
  const routine = model.lines.filter((l) => !l.risky && !l.isNew);
  const firstLabel = routine.find((l) => l.privateLabel)?.privateLabel;
  const described = (l: SheetLine): boolean => {
    switch (kind) {
      case 'signin':
        return l.signIn === true;
      case 'private':
        return (l.signIn === true && l.checked) || (!!firstLabel && l.privateLabel === firstLabel);
      case 'post':
        return l.post === true;
      // CONNECT tiles name the kinds of access, so only what the card pre-ticks; an unticked key line is
      // only ever granted by ticking it in Details (audit C1).
      case 'connect':
        return l.checked;
      // PAY (and a mint) show the amount: only the sign-in it implies ("Connect & pay") rides along.
      case 'pay':
      case 'mint':
        return l.signIn === true && l.checked;
      default:
        return false;
    }
  };
  return new Set(routine.filter(described).map((l) => l.requestID));
};

/**
 * The face of a sheet. The careful card draws every line with its tick: the risky ones large, the ordinary ones
 * compact below (a mixed batch once hid an ordinary line under Details and "I trust it, allow" granted it unseen).
 * Other cards summarise their routine lines on the face (tiles, chips), so nothing is hidden there either.
 */
export const sheetView = (
  model: Pick<SheetModel, 'lines'>,
  careful: boolean,
  /** Lines whose row has been fully on screen. Given, every other line counts as hidden until it scrolls in. */
  seen?: ReadonlySet<string>,
  kind?: FaceKind,
): Required<SheetView> => ({
  summarised: careful ? new Set<string>() : faceSummary(model, kind),
  // Lines that joined live are drawn up front with their own tick on every card ("New: …").
  // Owner, 19 Dec 2026: "A checkbox must never be hidden and unchecked." A line that starts unticked is drawn at the
  // top of the face with its own tick, never only further down the card (merchant.bvoucherx.com's "Sign as you" line
  // sat below the tiles, unticked, and "Connect" granted nothing the site needed).
  faceTicks: new Set(model.lines.filter((l) => careful || l.isNew || !l.checked).map((l) => l.requestID)),
  hidden: new Set(seen ? model.lines.filter((l) => !seen.has(l.requestID)).flatMap(answeredBy) : []),
});

/** The requests the user can read on the sheet: what the answer and its hash may cover. */
export const shownItems = <T extends Pick<BundleRequest, 'requestID'>>(items: T[], view?: SheetView): T[] =>
  view?.hidden?.size ? items.filter((i) => !view.hidden!.has(i.requestID)) : items;

export const sheetDecisions = (
  model: Pick<SheetModel, 'lines' | 'payment'>,
  approve: boolean,
  ticks: Record<string, boolean>,
  detailsSeen: boolean,
  view: SheetView = {},
): Record<string, boolean> => {
  const decisions: Record<string, boolean> = {};
  for (const l of model.lines) {
    // Never on screen: not answered, so never granted.
    if (!detailsSeen && view.hidden?.has(l.requestID)) continue;
    // A tick box on the face (or in opened Details) decides as drawn; a new line counts only when the user ticked it.
    const drawn = detailsSeen || !!view.faceTicks?.has(l.requestID);
    // A line that joined live and was left as it arrived (unticked) is not part of what Allow approves, but Allow
    // must never deny a line the user saw (paid playtest, 25 Oct 2026: "I trust it, allow" denied a joined line).
    // It is left out of the answer, so resolve() carries it to a sheet of its own. Not now still declines it.
    if (approve && l.isNew && ticks[l.requestID] === undefined) continue;
    // Not drawn and not described by the face: the user never saw it, so Allow denies it (fail closed).
    if (!drawn && !l.isNew && !view.summarised?.has(l.requestID)) {
      for (const id of answeredBy(l)) decisions[id] = false;
      continue;
    }
    const ticked = ticks[l.requestID] ?? (l.isNew || l.byHand ? false : l.checked || (!l.risky && !drawn));
    for (const id of answeredBy(l)) decisions[id] = approve && ticked;
  }
  if (model.payment) decisions[model.payment.requestID] = approve;
  return decisions;
};

/**
 * The three answers a sheet offers (owner, 24 Oct 2026). The careful card shows all three; the others show the
 * first two.
 * - allow: the ticked lines and the main payment (sheetDecisions).
 * - notNow: this sheet only is declined. Nothing is stored, nothing is blocked; the site stays connected and may
 *   ask again. The site gets the normal "user declined" error.
 * - block: everything on the sheet is declined AND the site is blocked: its grants are revoked and a block record
 *   is stored, so every later request is refused without a sheet until the user revokes all its access in Settings (which removes the record).
 */
export type SheetChoice = 'allow' | 'notNow' | 'block';

export interface SheetAnswer {
  decisions: Record<string, boolean>;
  /** Store the block record and revoke the site's grants. */
  block: boolean;
  /** Allowance and "don't ask again" may be stored only on allow. */
  mayStore: boolean;
}

export const sheetAnswer = (
  model: Pick<SheetModel, 'lines' | 'payment'>,
  choice: SheetChoice,
  ticks: Record<string, boolean>,
  detailsSeen: boolean,
  view: SheetView = {},
): SheetAnswer => ({
  decisions: sheetDecisions(model, choice === 'allow', ticks, detailsSeen, view),
  block: choice === 'block',
  mayStore: choice === 'allow',
});

/** Whether a stored block record still blocks (expiry 0 = until removed). */
export const blockActive = (grant: { expiry: number } | null | undefined, nowMs: number = Date.now()): boolean =>
  !!grant && (grant.expiry === 0 || grant.expiry * 1000 > nowMs);

export const BLOCKED_SITE_REFUSAL = `You blocked this site in ${APP_NAME}. To unblock it, open Permissions in ${APP_NAME} settings and choose Revoke all for this site.`;

/** Convert a dollar allowance to satoshis at a USD-per-BSV rate. 0 or no rate → 0. */
export const allowanceSats = (usd: number, usdPerBsv: number | undefined): number => {
  if (!usd || !usdPerBsv || usdPerBsv <= 0 || !Number.isFinite(usdPerBsv)) return 0;
  return Math.floor((usd / usdPerBsv) * 1e8);
};

// ─── "Don't ask again on this site" (owner, 10 Oct 2026: fewer popups, more "allow all") ───

/**
 * A site the user trusts for routine requests is recorded as a grant in the same permission store,
 * under this reserved basket name, so "Forget site" and per-grant revoke in Settings remove it too.
 * Nothing in the wallet uses a basket with this name.
 */
export const TRUST_SITE_BASKET = 'bwalletx.trust-site';

/**
 * Requests a trusted site may get without a sheet: signing and key use for this app only (protocol
 * level 0-1, or level 2 with itself), and its own baskets. Never: payments (they go through the
 * monthly allowance instead), certificates (personal details), privileged keys, signing for anyone,
 * or sharing keys with a named counterparty.
 */
export const isAutoGrantable = (r: BundleRequest): boolean => {
  if (isRiskyRequest(r)) return false;
  // Signatures anyone can check are pre-ticked but still always shown, even on a trusted site.
  if (r.type === 'protocol' && r.counterparty === 'anyone') return false;
  // The wallet's own baskets (coins, ordinals, tokens, locks, names) are never granted without a sheet, and
  // never to an outside site at all (services/reservedBaskets.ts).
  // The person's ID record, posts and signatures ('bap', 'bsocial', 'sigma') are shared by every site: each site asks
  // for them on its own sheet (reservedBaskets.ts isIdentityBasket, b-Aware 909).
  if (r.type === 'basket') return !!r.basket && !isReservedBasket(r.basket) && !isIdentityBasket(r.basket);
  // Protocol permissions are never auto-granted (audit C1): "Don't ask again" must not silently hand a site
  // signing keys, at any level. Key derivation ignores the app, so a new protocol may be one the wallet uses.
  return false;
};

/** The sheet offers "Don't ask again" when at least one ticked line is the routine kind. */
export const sheetCanTrust = (bundle: Pick<PermissionBundle, 'items'>): boolean =>
  !bundle.items.some((r) => r.framePair) && bundle.items.some((r) => isAutoGrantable(r));

/** The baskets a "Don't ask again" covers: only the routine ones that were on the sheet the user approved. */
export const trustedBasketsFrom = (granted: BundleRequest[]): string[] => [
  ...new Set(granted.filter((r) => r.type === 'basket' && isAutoGrantable(r)).map((r) => r.basket as string)),
];

/**
 * Whether a stored site-trust record covers a later request without a sheet. A basket request is covered only
 * when its basket was one of those shown on the approved sheet; a record without that list (written before
 * 23 Oct 2026) covers no basket. Nothing that isAutoGrantable refuses is ever covered.
 */
export const trustCovers = (
  grant: { expiry: number; baskets?: unknown } | null | undefined,
  r: BundleRequest,
  nowMs: number = Date.now(),
): boolean => {
  if (!grant || !isAutoGrantable(r)) return false;
  if (!(grant.expiry === 0 || grant.expiry * 1000 > nowMs)) return false;
  if (r.type === 'basket') return Array.isArray(grant.baskets) && grant.baskets.includes(r.basket);
  return true;
};

/** Test hook: the Details line for one request. */
export const lineDetailForTest = (r: BundleRequest) => lineDetail(r);
