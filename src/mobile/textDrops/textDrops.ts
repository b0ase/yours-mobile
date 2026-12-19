/**
 * Send by text (bwalletx.com/sms; RB 19 Dec 2026): pay a UK mobile number by text. The server side is bit-sign
 * /api/bitsign/sms/* (AWS End User Messaging, sender BWALLETX). OFF unless VITE_BWX_SMS=1 (storeBuild.ts).
 *
 * Non-custodial:
 * - The wallet derives a one-time key from its OWN seed (HMAC under [2,'bwx text drop'], keyID drop-<n>) and pays it.
 *   Nothing secret is stored: the sender can always re-derive the key and take an unclaimed text back, even on a new
 *   device after a restore (findDropKey scans the indexes).
 * - The claim link is https://web.bwalletx.com/claim/t/<code>#k=<WIF>&o=<opt-out token>. The key rides only in the
 *   fragment, which a browser never sends to a server. To put it in a text it passes once through bit-sign's memory
 *   and AWS; neither stores or logs it, and each text is capped (MAX_SATS). bit-sign checks the key is the key of the
 *   paid address and that the payment is on the network and unspent before it texts anything.
 * - The opt-out token (`&o=`) is made by bit-sign and appears only in the text: the sender never sees it, so a sender
 *   can't stop texts to the person they paid. Turning texts back on needs that person signed in with the number
 *   verified (textsOn).
 * - Request bodies are built field by field (never by spreading a local record), and a phone number never goes into
 *   a log line here.
 */
import type { wocAddressHistory as WocAddressHistory } from '../../services/seedChange';
import { P2PKH, PrivateKey, Utils, type WalletInterface } from '@bsv/sdk';

export const TEXT_DROP_PROTOCOL: [2, string] = [2, 'bwx text drop'];
/** bit-sign TEXT_DROP_MIN_SATS / TEXT_DROP_MAX_SATS. */
export const MIN_SATS = 1_000;
export const MAX_SATS = 10_000_000;
export const TTL_DAYS = 14;
export const CLAIM_URL_BASE = 'https://web.bwalletx.com/claim/t/';

const WIF_RE = /^[1-9A-HJ-NP-Za-km-z]{51,52}$/;
const CODE_RE = /^[A-Za-z0-9_-]{10,32}$/;

/** "07700 900123", "+44 7700 900123", "0044…", "447…" → "+447700900123"; anything that is not a UK mobile → null. */
export function ukMobile(input: string): string | null {
  let s = input.trim().replace(/[\s().-]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  if (/^07\d{9}$/.test(s)) s = `+44${s.slice(1)}`;
  else if (/^447\d{9}$/.test(s)) s = `+${s}`;
  else if (/^\+440?7\d{9}$/.test(s)) s = `+44${s.slice(s.length - 10)}`;
  return /^\+447\d{9}$/.test(s) ? s : null;
}

/** Shown in the UI and nowhere else: "07•••••0123". */
export const maskUk = (e164: string) => `07•••••${e164.slice(-4)}`;

type Hmac = Pick<WalletInterface, 'createHmac'>;

/** The one-time key for text number `n`: an HMAC from the wallet's own seed, so it can always be made again. */
export async function deriveDropKey(wallet: Hmac, n: number): Promise<PrivateKey> {
  if (!Number.isInteger(n) || n < 0) throw new Error('bad drop index');
  const { hmac } = await wallet.createHmac({
    data: Utils.toArray(`bwx text drop:${n}`, 'utf8'),
    protocolID: TEXT_DROP_PROTOCOL,
    keyID: `drop-${n}`,
    counterparty: 'self',
  });
  return new PrivateKey(Utils.toHex(hmac), 16);
}

export const addressOf = (k: PrivateKey) => k.toPublicKey().toAddress().toString();

/**
 * Has an address ever been used on chain or in the mempool? true / false, or null when it can't be told. A one-time
 * key must never be one that already held money (a text from another device, or a cleared index hint).
 * Uses the wallet's own WhatsOnChain history reader (services/seedChange.ts wocAddressHistory): every page, confirmed
 * and unconfirmed; a 404 on an unused address is "no history"; a non-empty `error`, a body that isn't a history page,
 * or anything still unclear after retries is "can't tell". Loaded on demand, so the start-up claim code stays small.
 */
export async function addressHasHistory(
  address: string,
  woc: Parameters<typeof WocAddressHistory>[0] = {},
): Promise<boolean | null> {
  try {
    const { wocAddressHistory } = await import('../../services/seedChange');
    const txids = await wocAddressHistory(woc)(address);
    return txids === undefined ? null : txids.length > 0;
  } catch {
    return null;
  }
}

/**
 * The first index ≥ `from` whose address is fresh: not in the server's list of this sender's texts, and no history on
 * chain. Fails CLOSED: if the chain can't be asked, it throws and nothing is paid.
 */
export async function nextDropKey(
  wallet: Hmac,
  from: number,
  used: ReadonlySet<string>,
  hasHistory: (address: string) => Promise<boolean | null> = addressHasHistory,
  limit = 100,
): Promise<{ n: number; key: PrivateKey; address: string }> {
  for (let n = Math.max(0, from); n < from + limit; n++) {
    const key = await deriveDropKey(wallet, n);
    const address = addressOf(key);
    if (used.has(address)) continue;
    const seen = await hasHistory(address);
    if (seen === null) throw new Error("Couldn't check the network. Nothing was sent. Try again.");
    if (!seen) return { n, key, address };
  }
  throw new Error('No free text key found');
}

/** Re-derive the key behind one of this wallet's texts (to take it back). Scans 0…upto. */
export async function findDropKey(wallet: Hmac, address: string, upto: number): Promise<PrivateKey | null> {
  for (let n = 0; n <= upto; n++) {
    const key = await deriveDropKey(wallet, n);
    if (addressOf(key) === address) return key;
  }
  return null;
}

/** What the wallet sends as the fragment: the key and nothing else (the server adds the opt-out token itself). */
export function claimFragment(wif: string): string {
  if (!WIF_RE.test(wif)) throw new Error('bad key');
  return `k=${wif}`;
}

export interface ClaimLink {
  code: string;
  wif: string;
  /** The per-text opt-out token the server put in the texted link (`&o=`); only the person texted has it. */
  optOut: string | null;
}

/** Parse /claim/t/<code> (path or full URL) plus its fragment `k=<WIF>[&o=<token>]`. Both come from the fragment. */
export function parseClaimLink(pathOrUrl: string, hash: string): ClaimLink | null {
  const m = /\/claim\/t\/([A-Za-z0-9_-]{10,32})\/?(?:[?#]|$)/.exec(pathOrUrl);
  const f = /^#?k=([1-9A-HJ-NP-Za-km-z]{51,52})(?:&o=([A-Za-z0-9_-]{22}))?$/.exec(hash.trim());
  if (!m || !f) return null;
  try {
    PrivateKey.fromWif(f[1]);
  } catch {
    return null;
  }
  return { code: m[1], wif: f[1], optOut: f[2] ?? null };
}

/** Does this key pay the address the server recorded? (A wrong or edited link must not sweep anything.) */
export const keyMatches = (wif: string, address: string): boolean => {
  try {
    return addressOf(PrivateKey.fromWif(wif)) === address;
  } catch {
    return false;
  }
};

export const p2pkhHex = (address: string) => new P2PKH().lock(address).toHex();

// ── where the next index starts on this device (a hint only: nextDropKey skips used addresses) ──

const indexSlot = (identity: string) => `bwx.textdrops.next.${identity.slice(0, 16)}`;
export const loadNextIndex = (identity: string, store: Pick<Storage, 'getItem'> = localStorage): number => {
  const n = Number(store.getItem(indexSlot(identity)));
  return Number.isInteger(n) && n >= 0 ? n : 0;
};
export const saveNextIndex = (identity: string, n: number, store: Pick<Storage, 'setItem'> = localStorage) =>
  store.setItem(indexSlot(identity), String(n));

// ── the server (bit-sign) ──

export type Caller = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
  auth?: boolean,
) => Promise<unknown>;

export type DropStatus = 'sent' | 'claimed' | 'reclaimed' | 'failed';
const STATUSES: readonly DropStatus[] = ['sent', 'claimed', 'reclaimed', 'failed'];

export interface MyDrop {
  code: string;
  to: string;
  funded_address: string;
  funding_txid: string;
  amount_sats: number;
  status: DropStatus;
  expires_at: string;
}

export interface PublicDrop {
  funded_address: string;
  funding_txid: string;
  amount_sats: number;
  status: DropStatus;
  expires_at: string;
  sender_handle: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const status = (v: unknown): DropStatus => (STATUSES.includes(v as DropStatus) ? (v as DropStatus) : 'sent');

export const mayTakeBack = (d: Pick<MyDrop, 'status' | 'expires_at'>, now = Date.now()) =>
  d.status === 'failed' || (d.status === 'sent' && Date.parse(d.expires_at) <= now);

export function parseMyDrops(v: unknown): { testing: boolean; drops: MyDrop[] } {
  const o = (v ?? {}) as { testing?: unknown; drops?: unknown };
  const list = Array.isArray(o.drops) ? o.drops : [];
  return {
    testing: o.testing === true,
    drops: list
      .map((x) => x as Record<string, unknown>)
      .filter((x) => CODE_RE.test(str(x.code)))
      .map((x) => ({
        code: str(x.code),
        to: str(x.to),
        funded_address: str(x.funded_address),
        funding_txid: str(x.funding_txid),
        amount_sats: num(x.amount_sats),
        status: status(x.status),
        expires_at: str(x.expires_at),
      })),
  };
}

export function parsePublicDrop(v: unknown): PublicDrop | null {
  const d = (v as { drop?: unknown })?.drop as Record<string, unknown> | undefined;
  if (!d || !str(d.funded_address) || !/^[0-9a-f]{64}$/.test(str(d.funding_txid))) return null;
  return {
    funded_address: str(d.funded_address),
    funding_txid: str(d.funding_txid),
    amount_sats: num(d.amount_sats),
    status: status(d.status),
    expires_at: str(d.expires_at),
    sender_handle: str(d.sender_handle),
  };
}

/** The send body, field by field: the number, where the money is, and the fragment. Never a local record. */
export function sendBody(a: {
  to: string;
  fundedAddress: string;
  fundingTxid: string;
  beef: string;
  amountSats: number;
  wif: string;
}): Record<string, unknown> {
  const to = ukMobile(a.to);
  if (!to) throw new Error('Enter a UK mobile number');
  if (!Number.isInteger(a.amountSats) || a.amountSats < MIN_SATS || a.amountSats > MAX_SATS)
    throw new Error('bad amount');
  return {
    to,
    funded_address: a.fundedAddress,
    funding_txid: a.fundingTxid,
    beef: a.beef,
    amount_sats: a.amountSats,
    fragment: claimFragment(a.wif),
  };
}

const enc = encodeURIComponent;

export class TextDropsApi {
  constructor(private readonly call: Caller) {}

  async myPhone(): Promise<{ masked: string } | null> {
    const r = (await this.call('GET', '/api/bitsign/me/phone')) as { phone?: { masked?: unknown } | null };
    return r?.phone ? { masked: str(r.phone.masked) } : null;
  }
  startPhone(e164: string) {
    return this.call('POST', '/api/bitsign/me/phone/start', { e164 });
  }
  verifyPhone(code: string) {
    return this.call('POST', '/api/bitsign/me/phone/verify', { code: code.trim() });
  }
  /** Every server check (verified sender, UK mobile, opt-out, limits) before anything is paid. Sends nothing. */
  /** Pass the one-time address too: the server refuses one any earlier text used. */
  async check(to: string, amountSats: number, fundedAddress?: string): Promise<{ to: string; testing: boolean }> {
    const body: Record<string, unknown> = { to, amount_sats: amountSats };
    if (fundedAddress) body.funded_address = fundedAddress;
    const r = (await this.call('POST', '/api/bitsign/sms/drops/check', body)) as Record<string, unknown>;
    return { to: str(r.to), testing: r.testing === true };
  }
  send(body: Record<string, unknown>) {
    return this.call('POST', '/api/bitsign/sms/drops', body);
  }
  /** My texts. Throws on a malformed answer: a send must never treat "couldn't read the list" as "no texts yet". */
  async mine() {
    const v = await this.call('GET', '/api/bitsign/sms/drops');
    if (!Array.isArray((v as { drops?: unknown } | null)?.drops)) {
      throw new Error("Couldn't read your texts. Nothing was sent. Try again.");
    }
    return parseMyDrops(v);
  }
  reclaimed(code: string, sweepTxid: string) {
    return this.call('POST', `/api/bitsign/sms/drops/${enc(code)}/reclaimed`, { sweep_txid: sweepTxid });
  }
  async lookup(code: string): Promise<PublicDrop | null> {
    return parsePublicDrop(await this.call('GET', `/api/public/sms-drops/${enc(code)}`, undefined, false));
  }
  claimed(code: string, sweepTxid: string) {
    return this.call('POST', `/api/bitsign/sms/drops/${enc(code)}/claimed`, { sweep_txid: sweepTxid }, false);
  }
  /** "Stop texts" from a texted link: needs that text's own opt-out token, not just the code. */
  stopTexts(code: string, token: string) {
    return this.call('POST', `/api/public/sms-drops/${enc(code)}/opt-out`, { token }, false);
  }
  /** Texts back on for MY verified number (signed in). A link alone can't do this. */
  textsOn() {
    return this.call('POST', '/api/bitsign/me/phone/texts-on');
  }
}

/** The server's own words for a refusal (`message`), else the error text. */
export const refusalText = (e: unknown): string => {
  const data = (e as { data?: unknown })?.data as { message?: unknown } | undefined;
  if (data && typeof data.message === 'string' && data.message) return data.message;
  return e instanceof Error ? e.message : String(e);
};
