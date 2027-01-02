/**
 * One tap to sign in through a paired phone (owner, 27 Oct 2026). A paired site's "Sign in with bWalletX" sends, in
 * order: isAuthenticated, waitForAuthentication, getPublicKey({ identityKey: true }), createSignature over its login
 * challenge, and (first sign-in in that browser only) a BSM proof of the chat key over the same text. Before this,
 * each went through the permission manager on its own: up to 4–5 sheets on a first sign-in, and none at all once the
 * login protocol had been granted (a silent sign-in). Now:
 *
 * - The login signature ALWAYS shows one sheet, "Sign in to <host> as <name>?", and is never remembered. It is
 *   recognised by its content, not by a label the site chose: protocol [2, 'bwallet sign in'], counterparty 'anyone',
 *   and data that is exactly bit-sign's challenge text (bit-sign src/lib/bwallet-login.ts bwalletLoginMessage) for
 *   THIS pairing's origin, with keyID = its nonce and an expiry in the next few minutes. The SSO hub's
 *   [2, 'bwalletx id sign in'] is taken only from a pairing whose origin is the hub AND proven; the origin of every
 *   pairing today is only claimed (proven: false), so the hub cannot be signed in to over the relay. The check is the one every
 *   transport shares (services/signInBinding.ts).
 * - getPublicKey({ identityKey: true }) is answered for a pairing the user already Connected, with no sheet: Connect is
 *   the consent to share who you are with that site.
 * - The BSM chat-key proof is answered with no sheet only when its hash is the BSM hash of the very text the user
 *   just approved on the sign-in sheet, once, within a short window; its getPublicKey(forSelf) likewise.
 *
 * Everything else (spends, other signatures, other protocols) still goes through the normal approval path untouched.
 * Signing here uses the wallet's own context: BRC-42 keys depend on protocol, keyID and counterparty, never on the
 * originator, so the signature is the same one the site would have got through the permission manager, and no grant
 * is written that could make the next sign-in silent.
 */
import { BSM, PublicKey, Utils } from '@bsv/sdk';
import { MESSAGE_SIGNING_PROTOCOL } from '@1sat/types';
import { USER_DENIED_CODE, USER_DENIED_MESSAGE } from '../../services/userDenied';
import { APP_NAME } from '../storeBuild';
import { plainName, type PairFrom } from './pairWords';
import {
  hubOrigins,
  isBoundSignCall,
  isSignInCall,
  LOGIN_PROTOCOL_NAME,
  loginMessage,
  parseLoginRequest,
  parseSignInRequest,
  signInBindingRefusal,
  type LoginRequest,
} from '../../services/signInBinding';
import { signInRefused, tellSignInRefused } from '../../services/signInRefused';
import { toast } from '../toast';

// The validator is shared by every transport (services/signInBinding.ts); re-exported for existing callers.
export {
  LOGIN_MAX_AHEAD_MS,
  LOGIN_PROTOCOL_NAME,
  loginMessage,
  parseLoginRequest,
  type LoginRequest,
} from '../../services/signInBinding';
/** How long after the sign-in sheet the matching chat-key proof may follow without a sheet. */
export const BSM_FOLLOW_MS = 2 * 60 * 1000;

const obj = (p: unknown): Record<string, unknown> | null =>
  p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null;

const sameProtocol = (p: unknown, want: readonly [number, string]) =>
  Array.isArray(p) && p.length === 2 && p[0] === want[0] && p[1] === want[1];

const bytes = (v: unknown): number[] | null =>
  Array.isArray(v) && v.every((b) => Number.isInteger(b) && b >= 0 && b <= 255) ? (v as number[]) : null;

/**
 * A createSignature that names a sign-in protocol at all (valid or not): [2, 'bwallet sign in'] or the SSO hub's
 * [2, 'bwalletx id sign in'], in any case or spacing (the SDK derives the same key for ' Bwallet Sign In ').
 */
export const isLoginProtocolCall = (action: string, params: unknown) => isSignInCall(action, params);

/**
 * A pairing's origin is only what the relay read from a header that any non-browser client can set (audit H1). The
 * sign-on hub's signature signs every b*X site in, so a claim is not enough for it: an unproven pairing that says it is
 * the hub gets no sign-in at all, under either sign-in protocol (security review of PR #512, 4 Dec 2026).
 */
export const PAIRED_HUB_REFUSAL = `${APP_NAME} can't sign you in to id.bwalletx.com over a paired link: it can't confirm which site is asking. Use the ${APP_NAME} extension.`;

export const PAIRED_LINK_REFUSAL = `This can't be done from a paired phone. Open the page in ${APP_NAME}, or use the extension on that computer.`;

const told = (action: string, params: unknown, origin: string, why: string, words?: string) => {
  const r = signInRefused(action, params, origin, why);
  tellSignInRefused(r && words ? { ...r, words } : r, (text) => toast(text, 6000));
};

/** getPublicKey({ identityKey: true }) and nothing that changes what is returned. */
export const isIdentityKeyCall = (action: string, params: unknown) => {
  const p = obj(params);
  if (action !== 'getPublicKey' || !p || p.identityKey !== true) return false;
  return Object.keys(p).every((k) => k === 'identityKey' || k === 'reason' || (k === 'privileged' && !p.privileged));
};

/** The chat-key proof: what @1sat/actions signBsm sends (createSignature, then getPublicKey forSelf). */
const isBsmSign = (action: string, p: Record<string, unknown> | null) =>
  action === 'createSignature' &&
  !!p &&
  sameProtocol(p.protocolID, MESSAGE_SIGNING_PROTOCOL as [number, string]) &&
  p.keyID === 'identity' &&
  p.counterparty === 'self' &&
  p.data === undefined &&
  !p.privileged;
const isBsmKey = (action: string, p: Record<string, unknown> | null) =>
  action === 'getPublicKey' &&
  !!p &&
  sameProtocol(p.protocolID, MESSAGE_SIGNING_PROTOCOL as [number, string]) &&
  p.keyID === 'identity' &&
  p.forSelf === true &&
  !p.identityKey &&
  !p.privileged &&
  (p.counterparty === undefined || p.counterparty === 'self');

/**
 * Per pairing channel: the text the user approved on the sign-in sheet, so the chat-key proof over that same text
 * (and only that, once) needs no second sheet.
 */
type Follow = { hash: string; at: number; signed: boolean; keyGiven: boolean };
const follows = new Map<string, Follow>();

export const noteApprovedLogin = (channel: string, message: string, now = Date.now()) =>
  follows.set(channel, {
    hash: Utils.toHex(BSM.magicHash(Utils.toArray(message, 'utf8'))),
    at: now,
    signed: false,
    keyGiven: false,
  });

/** Whether this call is the approved login's chat-key proof (consumes it). */
export const takeBsmFollowUp = (channel: string, action: string, params: unknown, now = Date.now()): boolean => {
  const f = follows.get(channel);
  if (!f || now - f.at > BSM_FOLLOW_MS) return false;
  const p = obj(params);
  if (isBsmSign(action, p) && !f.signed) {
    const h = bytes(p!.hashToDirectlySign);
    if (!h || Utils.toHex(h) !== f.hash) return false;
    f.signed = true;
    return true;
  }
  if (isBsmKey(action, p) && f.signed && !f.keyGiven) {
    f.keyGiven = true;
    follows.delete(channel);
    return true;
  }
  return false;
};

export const forgetLogin = (channel: string) => {
  follows.delete(channel);
  dropLogins(channel);
};

/* ---------- the sheet ---------- */

/** What the sign-in sheet shows: "Sign in to <host>", the full origin under it. Both from the pairing, not the page. */
export type LoginAsk = {
  host: string;
  origin: string;
  handle: string;
  proven: boolean;
  /** Where the pairing's code came from (pairWords.ts); unset for a pairing stored before that was kept. */
  from?: PairFrom;
  /** The page's number was typed when this pairing was made. */
  number?: boolean;
};
/** One request, told apart from every other, the same site's next one too. */
export type OpenLogin = LoginAsk & { id: number };
type Pending = { ask: OpenLogin; channel?: string; resolve: (ok: boolean) => void };
let pending: Pending[] = [];
let lastId = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((f) => f());

/** Queue a sign-in sheet (one at a time, oldest first); resolves true on Approve. */
export const askLogin = (ask: LoginAsk, channel?: string): Promise<boolean> =>
  new Promise((resolve) => {
    pending.push({ ask: { ...ask, id: ++lastId }, channel, resolve });
    emit();
  });
/** Takes down the sheets of one pairing (it ended), or all of them (the wallet locked or opened another account). */
export const dropLogins = (channel?: string) => {
  const gone = pending.filter((p) => channel === undefined || p.channel === channel);
  if (!gone.length) return;
  pending = pending.filter((p) => !gone.includes(p));
  gone.forEach((p) => p.resolve(false));
  emit();
};
export const currentLogin = (): OpenLogin | null => pending[0]?.ask ?? null;
/** Answers the sheet on screen. With `id`, only if it is still that one. */
export const answerLogin = (ok: boolean, id?: number) => {
  const [p, ...rest] = pending;
  if (!p || (id !== undefined && p.ask.id !== id)) return;
  pending = rest;
  p.resolve(ok);
  emit();
};
export const onLoginAsk = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};

/* ---------- superseded Connect cards ---------- */

/**
 * Open Connect cards by origin. A site that got its sign-in through another (stored) pairing no longer needs the
 * fresh QR it also showed, so its card closes instead of staying on screen.
 */
const connectCards = new Map<symbol, { origin: string; close: () => void }>();
export const watchConnectCard = (origin: string, close: () => void) => {
  const id = Symbol('connect');
  connectCards.set(id, { origin, close });
  return () => void connectCards.delete(id);
};
export const closeConnectCardsFor = (origin: string) => {
  for (const [id, c] of [...connectCards])
    if (c.origin === origin) {
      connectCards.delete(id);
      c.close();
    }
};

/* ---------- one paired call ---------- */

type WalletLike = {
  createSignature: (a: never) => Promise<{ signature: number[] }>;
  getPublicKey: (a: never) => Promise<{ publicKey: string }>;
};
export type PairLoginDeps = {
  /** The wallet's own context (unlocked), or undefined while locked. */
  wallet: WalletLike | undefined;
  /** The account's name to show ("b0asex"); '' when it has none. */
  handle: () => string;
  /** The pairing proved its origin (PairSheet shows "claims to be" otherwise). */
  proven: boolean;
  /** Where the pairing's code came from: the sheet says so when the site is on another computer. */
  from?: PairFrom;
  number?: boolean;
  ask?: (a: LoginAsk, channel?: string) => Promise<boolean>;
  /** A sign-in went through for this origin: close any other Connect card it left open. */
  onSignedIn?: (origin: string) => void;
};
export type PairLoginReply = { result: unknown } | { error: { code: string; message: string } };

const LOCKED = { error: { code: 'LOCKED', message: `${APP_NAME} is locked. Unlock it on your phone.` } };

/**
 * A paired, Connected site's call, if it is part of a sign-in (see the top of this file); null for every other call,
 * which goes the normal way. `channel` is the pairing's own channel id, `sessionOrigin` its verified origin.
 */
export async function handlePairLoginCall(
  channel: string,
  sessionOrigin: string,
  action: string,
  params: unknown,
  deps: PairLoginDeps,
  now = Date.now(),
): Promise<PairLoginReply | null> {
  // A service link takes money rights, so it is not signed for an address the relay only reported. Said here in words
  // that fit; the checks further in refuse it too.
  if (isBoundSignCall(action, params) && !isLoginProtocolCall(action, params)) {
    const other = signInBindingRefusal(action, params, sessionOrigin, now);
    // Asked properly, it is still refused: the person is told where it does work, or they would see nothing at all.
    told(
      action,
      params,
      sessionOrigin,
      other ?? 'service link over a pairing',
      other ? undefined : PAIRED_LINK_REFUSAL,
    );
    return { error: { code: 'REJECTED', message: other ?? PAIRED_LINK_REFUSAL } };
  }
  if (isLoginProtocolCall(action, params)) {
    // Bound to THIS pairing's origin (services/signInBinding.ts, the same check as every other transport); the hub's
    // protocol only for a pairing whose origin is the hub.
    const req = parseSignInRequest(params, sessionOrigin, now);
    if (typeof req === 'string') {
      told(action, params, sessionOrigin, req);
      return { error: { code: 'REJECTED', message: req } };
    }
    if (!deps.proven && hubOrigins().includes(req.origin))
      return { error: { code: 'REJECTED', message: PAIRED_HUB_REFUSAL } };
    if (!deps.wallet) return LOCKED;
    const ok = await (deps.ask ?? askLogin)(
      {
        host: req.host,
        origin: req.origin,
        handle: plainName(deps.handle()),
        proven: deps.proven,
        ...(deps.from && { from: deps.from }),
        ...(deps.number && { number: true }),
      },
      channel,
    );
    if (!ok) return { error: { code: USER_DENIED_CODE, message: USER_DENIED_MESSAGE } };
    const { signature } = await deps.wallet.createSignature({
      protocolID: [...req.protocolID],
      keyID: req.keyID,
      counterparty: 'anyone',
      data: Utils.toArray(req.message, 'utf8'),
    } as never);
    noteApprovedLogin(channel, req.message, now);
    deps.onSignedIn?.(req.origin);
    return { result: { signature } };
  }
  // Locked (no wallet context yet): the normal path, which asks to unlock as it always did.
  if (!deps.wallet) return null;
  if (isIdentityKeyCall(action, params)) {
    return { result: await deps.wallet.getPublicKey({ identityKey: true } as never) };
  }
  if (takeBsmFollowUp(channel, action, params, now)) {
    const p = params as Record<string, unknown>;
    if (action === 'createSignature')
      return {
        result: await deps.wallet.createSignature({
          protocolID: MESSAGE_SIGNING_PROTOCOL,
          keyID: 'identity',
          counterparty: 'self',
          hashToDirectlySign: p.hashToDirectlySign,
        } as never),
      };
    return {
      result: await deps.wallet.getPublicKey({
        protocolID: MESSAGE_SIGNING_PROTOCOL,
        keyID: 'identity',
        forSelf: true,
      } as never),
    };
  }
  return null;
}

/* ---------- sign-in folded into Connect (same phone, @bwalletx/connect 0.9.0; P0 22 Nov 2026) ---------- */

/**
 * The sign-in a pairing link asks for with Connect (`ln` nonce, `lx` expiry), as the same createSignature params the
 * site would otherwise send after pairing. Checked exactly like that request (parseLoginRequest): the text is rebuilt
 * here for the relay-verified origin, so the link chooses nothing but the nonce and a near expiry. null when the link
 * asks for none, or for one that can't be signed (expired, too far ahead, malformed).
 */
export const foldedLoginRequest = (
  ln: string | undefined,
  lx: string | undefined,
  sessionOrigin: string,
  now = Date.now(),
): LoginRequest | null => {
  if (!ln || !lx) return null;
  let origin: string;
  try {
    origin = new URL(sessionOrigin).origin;
  } catch {
    return null;
  }
  const params = {
    protocolID: [2, LOGIN_PROTOCOL_NAME],
    keyID: ln,
    counterparty: 'anyone',
    data: Utils.toArray(loginMessage(origin, ln, lx), 'utf8'),
  };
  const req = parseLoginRequest(params, sessionOrigin, now);
  return typeof req === 'string' ? null : req;
};

/**
 * Sign a folded sign-in. The user approved it on the Connect card itself ("Connect and sign in to <host>"), which
 * names the host and the account just like the separate sign-in sheet, so there is no second sheet. Not remembered as
 * a grant, and it arms no follow-up: a chat-key proof the site asks for next gets its own sheet.
 */
export async function signFoldedLogin(
  channel: string,
  req: LoginRequest,
  wallet: WalletLike | undefined,
  now = Date.now(),
  /** The card's account (identity address). The signing wallet's identity key must be that account's (review 4, L6). */
  expectAccount?: string,
): Promise<{ k: string; sig: string } | 'wrong-account' | null> {
  if (!wallet) return null; // locked: plain Connect; the site then asks the usual way
  // Review 22 Nov 2026: never sign a challenge that expired while the card was up.
  const m = /\nExpires: (\S+)$/.exec(req.message);
  if (!m || !(Date.parse(m[1]) > now)) return null;
  const { publicKey } = await wallet.getPublicKey({ identityKey: true } as never);
  if (expectAccount !== undefined) {
    let address = '';
    try {
      address = PublicKey.fromString(publicKey).toAddress();
    } catch {
      address = '';
    }
    if (address !== expectAccount) return 'wrong-account';
  }
  const [{ signature }] = await Promise.all([
    wallet.createSignature({
      protocolID: [2, LOGIN_PROTOCOL_NAME],
      keyID: req.nonce,
      counterparty: 'anyone',
      data: Utils.toArray(req.message, 'utf8'),
    } as never),
  ]);
  // Review 3 (22 Nov 2026): a one-tap sign-in never arms the silent chat-key (BSM) follow-up (it would be answered
  // over the relay with no sheet). If the site asks for it, it gets the usual sheet.
  void channel;
  return { k: publicKey, sig: Utils.toHex(signature) };
}
