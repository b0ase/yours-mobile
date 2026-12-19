/**
 * Vouchers card (owner, 19 Dec 2026): the user's bVoucherX gift vouchers on the wallet home.
 *
 * Sign-in is bVoucherX's own holder sign-in (bvouchersx lib/wallet-vouchers.ts): the server makes a single-use
 * challenge for https://bvoucherx.com, the wallet signs it through the normal BRC-100 createSignature under
 * [2, 'bwallet sign in'] (no new key path), and the answer is the holder's vouchers. Before signing, the challenge is
 * rebuilt here and run through the same origin-bound validator every other sign-in uses (services/signInBinding.ts),
 * so this can only ever sign bVoucherX's own challenge.
 *
 * Consent: nothing is fetched until this account taps "Show my vouchers" (a per-account choice; a site connection is not
 * consent). Revoking bvoucherx.com in Connections, or deleting the account, forgets the choice and the cached list.
 * The list is cached on the device without codes; codes live in memory only and come back on the next refresh.
 */
import { Utils, type WalletInterface } from '@bsv/sdk';
import { LOGIN_PROTOCOL, loginMessage, parseSignInRequest } from '../../services/signInBinding';

export const BVX_ORIGIN = 'https://bvoucherx.com';
export const BVX_MY_URL = `${BVX_ORIGIN}/my`;
const CHALLENGE_URL = `${BVX_ORIGIN}/api/my/wallet/challenge`;
const VOUCHERS_URL = `${BVX_ORIGIN}/api/my/wallet/vouchers`;
const ART_PREFIX = `${BVX_ORIGIN}/api/shops/`;

export type VoucherStatus = 'issued' | 'redeemed' | 'revoked' | 'expired';
export type CodeHidden = 'listed' | 'confirming' | 'unavailable' | null;

export interface Voucher {
  id: string;
  shop: { slug: string; name: string };
  title: string;
  value: string;
  status: VoucherStatus;
  useBy: string | null;
  usedAt: string | null;
  livemode: boolean;
  code: string | null;
  codeHidden: CodeHidden;
  preview: { image: string | null; design: string; accent: { c: string; d: string } };
}

export type VoucherErrorKind = 'off' | 'rate' | 'signin' | 'failed';
export class VoucherError extends Error {
  constructor(
    readonly kind: VoucherErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export const ERROR_TEXT: Record<VoucherErrorKind, string> = {
  off: 'bVoucherX vouchers are not switched on yet. Try again later.',
  rate: 'Too many tries. Wait a minute and try again.',
  signin: 'bVoucherX could not check your sign-in. Try again.',
  failed: 'Could not load your vouchers just now. Try again.',
};

type Fetch = typeof fetch;

const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const STATUSES: readonly VoucherStatus[] = ['issued', 'redeemed', 'revoked', 'expired'];
const HIDDEN: readonly CodeHidden[] = ['listed', 'confirming', 'unavailable', null];
const COLOUR = /^#[0-9a-f]{6}$/i;

/** One voucher from the server, checked field by field; anything malformed is dropped. */
export const readVoucher = (raw: unknown): Voucher | null => {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const shop = (r.shop ?? {}) as Record<string, unknown>;
  const p = (r.preview ?? {}) as Record<string, unknown>;
  const a = (p.accent ?? {}) as Record<string, unknown>;
  const id = str(r.id, 64);
  const name = str(shop.name, 120);
  const slug = str(shop.slug, 80);
  const title = str(r.title, 160);
  const value = str(r.value, 24);
  const status = STATUSES.find((s) => s === r.status);
  if (!id || !name || slug === null || !title || !value || !status) return null;
  // Card art only from bVoucherX's own image route.
  const image = str(p.image, 600);
  return {
    id,
    shop: { slug, name },
    title,
    value,
    status,
    useBy: str(r.useBy, 40),
    usedAt: str(r.usedAt, 40),
    livemode: r.livemode !== false,
    code: str(r.code, 64),
    codeHidden: HIDDEN.includes(r.codeHidden as CodeHidden) ? (r.codeHidden as CodeHidden) : null,
    preview: {
      image: image && image.startsWith(ART_PREFIX) ? image : null,
      design: str(p.design, 16) ?? 'gold',
      accent: {
        c: typeof a.c === 'string' && COLOUR.test(a.c) ? a.c : '#F5B800',
        d: typeof a.d === 'string' && COLOUR.test(a.d) ? a.d : '#2e2205',
      },
    },
  };
};

const fail = (status: number): VoucherError =>
  status === 503
    ? new VoucherError('off', ERROR_TEXT.off)
    : status === 429
      ? new VoucherError('rate', ERROR_TEXT.rate)
      : status === 401
        ? new VoucherError('signin', ERROR_TEXT.signin)
        : new VoucherError('failed', ERROR_TEXT.failed);

const post = async (f: Fetch, url: string, body: unknown): Promise<Record<string, unknown>> => {
  let res: Response;
  try {
    res = await f(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch {
    throw new VoucherError('failed', ERROR_TEXT.failed);
  }
  if (!res.ok) throw fail(res.status);
  const j = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!j || typeof j !== 'object') throw new VoucherError('failed', ERROR_TEXT.failed);
  return j;
};

/** Sign in to bVoucherX with the wallet's identity key and read this holder's vouchers. */
export async function fetchVouchers(wallet: WalletInterface, f: Fetch = fetch, now = Date.now()): Promise<Voucher[]> {
  const { publicKey: identityKey } = await wallet.getPublicKey({ identityKey: true });
  const c = await post(f, CHALLENGE_URL, { identityKey });
  const nonce = str(c.nonce, 64);
  const expires = typeof c.expiresAt === 'number' ? c.expiresAt : Date.parse(String(c.expiresAt));
  if (!nonce || !Number.isFinite(expires)) throw new VoucherError('signin', ERROR_TEXT.signin);
  // Sign only the exact challenge for bVoucherX, and only if the shared validator agrees it is one.
  const message = loginMessage(BVX_ORIGIN, nonce, new Date(expires).toISOString());
  if (c.message !== message) throw new VoucherError('signin', ERROR_TEXT.signin);
  const args = {
    protocolID: [...LOGIN_PROTOCOL] as [2, string],
    keyID: nonce,
    counterparty: 'anyone' as const,
    data: Utils.toArray(message, 'utf8'),
  };
  if (typeof parseSignInRequest(args, BVX_ORIGIN, now) === 'string')
    throw new VoucherError('signin', ERROR_TEXT.signin);
  const { signature } = await wallet.createSignature(args);
  const j = await post(f, VOUCHERS_URL, { identityKey, nonce, signature: Array.from(signature) });
  if (!Array.isArray(j.vouchers)) throw new VoucherError('failed', ERROR_TEXT.failed);
  return j.vouchers.map(readVoucher).filter((v): v is Voucher => !!v);
}

// ── On-device store (per account) ─────────────────────────────────────────────────────────────────────────────

interface Saved {
  on: boolean;
  at: number;
  list: Voucher[];
}

/** Refresh quietly when the cached list is older than this. */
export const REFRESH_MS = 10 * 60 * 1000;
const EVENT = 'bwallet:vouchers';
export const vouchersKey = (account: string) => `bwallet.vouchers.${account || 'default'}`;

const read = (account: string): Saved => {
  try {
    const v = JSON.parse(localStorage.getItem(vouchersKey(account)) || 'null') as Partial<Saved> | null;
    if (v && typeof v === 'object')
      return {
        on: v.on === true,
        at: typeof v.at === 'number' ? v.at : 0,
        list: Array.isArray(v.list) ? v.list.map(readVoucher).filter((x): x is Voucher => !!x) : [],
      };
  } catch {
    /* unreadable: start again */
  }
  return { on: false, at: 0, list: [] };
};

const write = (account: string, s: Saved) => {
  try {
    // Codes are not kept on the device; they come back with the next refresh.
    const list = s.list.map((v) => ({ ...v, code: null }));
    localStorage.setItem(vouchersKey(account), JSON.stringify({ ...s, list }));
  } catch {
    /* storage unavailable: this session only */
  }
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
};

/** May this account fetch its vouchers? Only once this account tapped "Show my vouchers". */
export const vouchersAllowed = (account: string): boolean => read(account).on;

export const allowVouchers = (account: string) => write(account, { ...read(account), on: true });

/** The cached list (no codes) and when it was fetched. */
export const cachedVouchers = (account: string): { at: number; list: Voucher[] } => {
  const s = read(account);
  return { at: s.at, list: s.list };
};

/** Store a fetched list. Never grants consent: only allowVouchers does, so a revoke in between is honoured. */
export const saveVouchers = (account: string, list: Voucher[], at = Date.now()) => {
  const s = read(account);
  if (s.on) write(account, { on: true, at, list });
};

/** Is this originator (a host or an origin) bVoucherX? */
export const isBvoucherx = (originator: string): boolean => {
  const h = originator.trim().toLowerCase();
  const host = /^[a-z][a-z0-9+.-]*:\/\//.test(h)
    ? (() => {
        try {
          return new URL(h).host;
        } catch {
          return '';
        }
      })()
    : h.replace(/\/.*$/, '');
  return host === new URL(BVX_ORIGIN).host;
};

/** Forget every account's voucher choice and cached list on this device (Connections › revoke bvoucherx.com). */
export const forgetAllVouchers = () => {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('bwallet.vouchers.')) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch {
    /* storage unavailable */
  }
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
};

export const onVouchersChange = (fn: () => void) => {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
};

// ── Wording ───────────────────────────────────────────────────────────────────────────────────────────────────

const DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const day = (iso: string | null) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? DATE.format(t) : null;
};

/** "Use by 3 Mar 2027", "Used 1 Dec 2026", "Expired", "Cancelled". */
export const statusLine = (v: Pick<Voucher, 'status' | 'useBy' | 'usedAt'>): string => {
  if (v.status === 'redeemed') return day(v.usedAt) ? `Used ${day(v.usedAt)}` : 'Used';
  if (v.status === 'revoked') return 'Cancelled';
  if (v.status === 'expired') return 'Expired';
  return day(v.useBy) ? `Use by ${day(v.useBy)}` : 'No time limit';
};

/** Why an issued voucher shows no code here. */
export const hiddenText = (v: Pick<Voucher, 'status' | 'code' | 'codeHidden'>): string | null => {
  if (v.status !== 'issued' || v.code) return null;
  if (v.codeHidden === 'listed') return 'The code is hidden while this voucher is listed on bVoucherX.';
  if (v.codeHidden === 'confirming') return 'The code shows once its payment is confirmed.';
  if (v.codeHidden === 'unavailable') return 'Open bVoucherX to see this code.';
  return 'Refresh to show the code.';
};

/** The code without its dashes, for the QR (what a till scans). */
export const qrText = (code: string) => code.replace(/[^A-Za-z0-9]/g, '');
