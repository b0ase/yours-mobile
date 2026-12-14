/**
 * Review & sign for a room document goes through the bChatX VAULT, not the wallet's native seal (owner, 1 Dec 2026:
 * "go on a and c").
 *
 * Why: the native path (NativeSealPage.tsx → nativeSeal.ts) has failed "sometimes" for over a month. It resyncs every
 * coin when the pad opens, pays after 8 s while that job still runs, calls the wallet as admin (coin preflight,
 * spent-coin retry, storage failover) and holds any unclear error as "may have paid". Share Certificate 012 failed
 * that way at 18:05Z on 1 Dec; the same document sealed in the vault (bchatx.com/contracts/mine, bit-sign
 * bwalletx-seal.ts, a normal site call to the wallet) at 18:40Z.
 *
 * So every room entry (a document's own button, the room's banner, Signed › waiting, the phone QR) opens
 * `https://www.bchatx.com/contracts/mine?openDoc=<signature id>` inside the wallet's bChatX frame (bit-sign #803: the
 * id stays in the URL and opens the signing view). The frame's BRC-100 bridge reaches the wallet and its approval
 * sheets draw over the frame (signLink.bchatxFrameRoute).
 *
 * ⚠ HELD SEALS STILL FINISH NATIVELY, and that is decided BEFORE any room or ticker check: a held seal never reaches
 * the vault, even from a row with no room (it could be sealed, and paid, twice). A seal held on this device (it may
 * have been paid) goes to the native screen, which recovers it; the Signed screen's Finish is untouched. Only NEW native seals stop, behind
 * storeBuild.NATIVE_SEAL_NEW_ENABLED (off unless VITE_NATIVE_SEAL_NEW=1). Store builds are unchanged: no native
 * screen and no vault there, the room's own bChatX page as before.
 *
 * Nothing here signs or pays. PURE apart from the injected request / send (vaultSign.test.ts). ⚠ Imported by the QR
 * handler in every build: no store-blocklisted words in its strings (docs/STORE-AUDIT.md), no nativeSeal.ts import.
 */
import { Hash, Utils } from '@bsv/sdk';
import { type ErrorContext } from '../errors/errorReport';
import { scrubReportText } from '../../utils/reportScrub';
import { MISMATCH, openPendingForLink, type RoomReq } from './nativeSealSource';
import { signDocUrl } from './pendingDoc';
import { bchatxFrameRoute, type SignLink } from './signLink';

/** The vault's page on bChatX (bit-sign src/app/user/account, served at /contracts/mine). */
export const VAULT_ORIGIN = 'https://www.bchatx.com';
export const VAULT_PATH = '/contracts/mine';
/** bit-sign src/lib/vault-doc-url.ts OPEN_DOC_PARAM. */
export const VAULT_OPEN_DOC_PARAM = 'openDoc';
/** The vault's own id rule (vault-doc-url.ts ID_RE): anything else is never put in the URL. */
const VAULT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

/** The vault opened on one document (its bit-sign signature id), or null for anything that isn't a plain id. */
export const vaultSignUrl = (signatureId: string | null | undefined): string | null => {
  const id = (signatureId || '').trim();
  if (!VAULT_ID_RE.test(id)) return null;
  const u = new URL(VAULT_PATH, VAULT_ORIGIN);
  u.searchParams.set(VAULT_OPEN_DOC_PARAM, id);
  return u.toString();
};

/** The in-app route that opens the vault on that document inside the bChatX frame, or null. */
export const vaultSignRoute = (signatureId: string | null | undefined): string | null =>
  bchatxFrameRoute(vaultSignUrl(signatureId));

/** True for a vault signing URL (so a frame that fails to open it can be reported). */
export const isVaultSignUrl = (raw: string | null | undefined): boolean => {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return (
      u.origin === VAULT_ORIGIN &&
      u.pathname === VAULT_PATH &&
      VAULT_ID_RE.test(u.searchParams.get(VAULT_OPEN_DOC_PARAM) || '')
    );
  } catch {
    return false;
  }
};

export type SignFlags = {
  /** The native seal screen is built (storeBuild.NATIVE_SEAL_ENABLED: bWalletX, never a store build). */
  nativeBuilt: boolean;
  /** NEW native seals may start (storeBuild.NATIVE_SEAL_NEW_ENABLED; off by default since 1 Dec 2026). */
  nativeNew: boolean;
};

/** Where one room document's Review & sign goes. */
export type SignWhere =
  /** The native screen: a held seal to finish (or new native seals switched back on). */
  | { kind: 'native'; route: string }
  /** The vault (or, in a store build, the room's page) in the bChatX frame. */
  | { kind: 'frame'; route: string; url: string }
  /** bChatX can't be framed here: the same page in the wallet's browser. */
  | { kind: 'browser'; url: string }
  /** A held seal with no room known anywhere, so the native screen can't open: nothing opens, never the vault. */
  | { kind: 'held' }
  /** A store build and a row with no room: there is no room page to open. The caller shows the document itself. */
  | { kind: 'needs-room' };

/**
 * Where Review & sign for `docId` (a signature id) goes.
 *   - a seal of it held on this device → the native screen, which finishes it (never sign it twice), in the held
 *     record's room, else the caller's; with neither, 'held';
 *   - new native seals switched back on (VITE_NATIVE_SEAL_NEW=1) → the native screen, as before 1 Dec;
 *   - bWalletX → the vault, `contracts/mine?openDoc=<id>`, in the bChatX frame;
 *   - a store build → the room's bChatX page on that document, unchanged ('needs-room' for a row with no room).
 * Null for a bad ticker or id.
 */
export const roomSignWhere = (o: {
  ticker: string;
  docId: string;
  /** The document's sha256 from a scanned QR, if any (store builds: the room's hash-checked page). */
  hash?: string | null;
  /** A seal of this document is held on this device (sealStore.heldSealStateFor !== null). */
  held: boolean;
  /** The held record itself (sealStore.heldSealRefFor): its document id and room win over the caller's. */
  heldRef?: { documentId: string; ticker: string } | null;
  flags: SignFlags;
}): SignWhere | null => {
  // ⚠ First, before any room or ticker check: a held seal only ever goes to be finished.
  if (o.flags.nativeBuilt && o.held) {
    const id = o.heldRef?.documentId || o.docId;
    const route = nativeSealPath(o.heldRef?.ticker ?? '', id) ?? nativeSealPath(o.ticker, id);
    return route ? { kind: 'native', route } : { kind: 'held' };
  }
  const native = o.flags.nativeBuilt && o.flags.nativeNew ? nativeSealPath(o.ticker, o.docId) : null;
  if (native) return { kind: 'native', route: native };
  const url = o.flags.nativeBuilt ? vaultSignUrl(o.docId) : signDocUrl(o.ticker, o.docId, o.hash);
  if (!url) return !o.flags.nativeBuilt && !o.ticker && vaultSignUrl(o.docId) ? { kind: 'needs-room' } : null;
  const route = bchatxFrameRoute(url);
  return route ? { kind: 'frame', route, url } : { kind: 'browser', url };
};

/**
 * Act on roomSignWhere's answer. True when it went somewhere. `noRoute` (the failure report) runs only for null: 'held'
 * and 'needs-room' are handled answers, where the caller shows the document and its own words.
 */
export const followSignWhere = (
  where: SignWhere | null,
  deps: { navigate: (route: string) => void; browse: (url: string) => void; noRoute: () => void },
): boolean => {
  if (!where) {
    deps.noRoute();
    return false;
  }
  if (where.kind === 'held' || where.kind === 'needs-room') return false;
  if (where.kind === 'browser') deps.browse(where.url);
  else deps.navigate(where.route);
  return true;
};

/**
 * The native screen's route (MobileRoutes "seal/:ticker/:doc"), same rules as nativeSeal.nativeSealRoute. Written out
 * here so the QR handler (useSignLinks, in every build) never imports nativeSeal.ts into a store bundle.
 */
export const nativeSealPath = (ticker: string, docId: string): string | null => {
  const t = (ticker || '').trim().replace(/^\$/, '').toUpperCase();
  if (!/^[A-Z0-9_.-]{1,64}$/.test(t) || !/^[A-Za-z0-9-]{1,64}$/.test(docId || '')) return null;
  return `/m/seal/${encodeURIComponent(t)}/${encodeURIComponent(docId)}`;
};

/**
 * The native screen opened (an old link, a bookmark, Back): where it sends a document with nothing held on this device
 * (the vault, in the frame), or null to show the screen (a held seal to finish, or new native seals switched on).
 */
export const sealScreenRedirect = (docId: string, o: { held: boolean; nativeNew: boolean }): string | null =>
  o.held || o.nativeNew ? null : (vaultSignRoute(docId) ?? '/m/chat');

const sha256Hex = (text: string) => Utils.toHex(Hash.sha256(Utils.toArray(text, 'utf8')));

export type QrVaultOutcome =
  | { ok: true; documentId: string; built: boolean }
  | { ok: false; text: string; status?: number };

/**
 * A scanned "Sign on your phone" QR → the signature id the vault opens, after the same checks as before:
 *   - the room's pending CONTRACT is the QR's document → its html must hash to the QR's sha256 (bit-sign
 *     phone-sign-link.checkPendingMatchesRef: same id AND same bytes), else nothing opens;
 *   - the QR names an UPLOAD (nothing pending) → the room builds the contract from it, the server checking the upload
 *     against the QR's sha256 and echoing it (nativeSealSource.openPendingForLink, the call "Sign here" makes). The
 *     vault can only open a contract, never an upload, so this is the "Massey s561" media id mapped to its contract.
 * Nothing here signs or pays.
 */
export async function resolveQrForVault(req: RoomReq, s: SignLink): Promise<QrVaultOutcome> {
  const hash = (s.hash || '').toLowerCase();
  if (!HASH_RE.test(hash)) return { ok: false, text: MISMATCH };
  const out = await openPendingForLink(req, s.ticker, s.docId, hash);
  if (!out.ok) return { ok: false, text: out.text };
  // Built from the upload: the server checked the upload's sha256 and echoed it (openPendingForLink refuses otherwise).
  if (!out.built && sha256Hex(out.pending.html) !== hash) return { ok: false, text: MISMATCH };
  return { ok: true, documentId: out.pending.documentId, built: out.built };
}

// ─── Reporting ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Device-log prefix for a failure on the vault path, like sealReport.SEAL_FAILURE_PREFIX. */
export const VAULT_SIGN_FAILURE_PREFIX = '[vault-sign-failure]';
export const VAULT_SIGN_MESSAGE_MAX = 500;

export type VaultSignStep =
  /** No route at all for the document (a bad ticker / id). */
  | 'route'
  /** The scanned QR didn't resolve to a contract (refused, mismatch, build refused). */
  | 'qr'
  /** The bChatX session / room request threw while resolving the QR. */
  | 'qr_request'
  /** The wallet's browser refused to open the page (bChatX can't be framed here). */
  | 'browser'
  /** The bChatX frame couldn't open the vault page. */
  | 'frame';

export type VaultSignFailure = {
  step: VaultSignStep;
  /** The raw error (an Error, a server's words, anything thrown). */
  error: unknown;
  ticker?: string;
  docId?: string;
  /** Where it came from: 'card', 'banner', 'signed', 'qr', 'frame'. */
  from?: string;
};

const rawText = (e: unknown): string => {
  if (typeof e === 'string') return e;
  if (e instanceof Error) return `${e.name && e.name !== 'Error' ? `${e.name}: ` : ''}${e.message}`;
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    return String(e);
  }
};

/**
 * The report text. The raw message is kept (owner, 1 Dec 2026: "every failure logged with its raw message"), scrubbed
 * of money and identity details (owner, 14 Dec 2026: utils/reportScrub.ts takes out txids, addresses, keys, paymails,
 * handles, derivation details and amounts; recovery words and keys as before). The room's ticker and the document id
 * are references to the room's own document, never the person's keys, and are what support needs to find it; the
 * ticker is written without its "$" so the scrubber doesn't read it as a handle.
 */
export const vaultSignFailureText = (f: VaultSignFailure, ctx: ErrorContext = {}): string =>
  [
    `Room signing (vault path) failed at step ${f.step}${f.from ? ` from ${f.from}` : ''}.`,
    f.ticker || f.docId
      ? `Document: ${f.ticker ? `room ${f.ticker.replace(/^\$/, '')} ` : ''}${f.docId ?? ''}`.trim()
      : '',
    `Message: ${scrubReportText(rawText(f.error)).slice(0, VAULT_SIGN_MESSAGE_MAX) || '(no message)'}`,
    [
      ctx.version && `Version: ${ctx.version}`,
      ctx.channel && `Platform: ${ctx.channel}`,
      ctx.edition && `Edition: ${ctx.edition}`,
      ctx.time && `Time: ${ctx.time}`,
    ]
      .filter(Boolean)
      .join(' · '),
  ]
    .filter(Boolean)
    .join('\n');

/** One report per step + document + message in this context (a repeated tap doesn't flood b's log). */
const reported = new Set<string>();
const REPORTED_CAP = 200;
export const resetVaultSignReports = () => reported.clear();

/**
 * Log and report one failure on the vault path. Never throws and never waits. `send` is the existing "Report to b"
 * path (agent/reportSend.sendOrQueueReport: bit-sign's b_feedback, or the outbox when it can't go now).
 */
export function reportVaultSignFailure(
  f: VaultSignFailure,
  deps: { send: (text: string) => unknown; ctx?: ErrorContext; warn?: (...a: unknown[]) => void },
): void {
  try {
    const text = vaultSignFailureText(f, deps.ctx);
    const k = `${f.step}|${f.ticker ?? ''}|${f.docId ?? ''}|${rawText(f.error).slice(0, 120)}`;
    if (reported.has(k)) return;
    if (reported.size >= REPORTED_CAP) reported.clear();
    reported.add(k);
    (deps.warn ?? console.warn)(VAULT_SIGN_FAILURE_PREFIX, text.replace(/\n/g, ' | '));
    void Promise.resolve()
      .then(() => deps.send(text))
      .catch(() => undefined);
  } catch {
    /* a report never changes what the user sees */
  }
}
