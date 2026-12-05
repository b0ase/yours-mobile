/**
 * Scam City drops, the wallet side (W4; contract v1, 5 Dec 2026: scamcity-drops-contract.md). Pure: no network, no
 * storage, nothing signed here.
 *
 * A dropper places a drop in the game. A picker walks to it and picks it up; the game issues a voucher signed with its
 * one drops key. The dropper's own wallet fetches its pending vouchers, checks each one here, and pays them from one
 * approval sheet (or a standing grant the dropper ticked): one BSV-21 output of `amountRaw` per voucher to the picker's
 * owner-signed ordinals address (contract §2a, §4). The game holds no key and signs no money transaction.
 */
import { PublicKey, Signature, Utils } from '@bsv/sdk';
import { isMainnetAddress } from '../names/address';

/**
 * The game's drops signing key (contract §1), pinned 5 Dec 2026. The wallet trusts this value only; the copy at
 * https://scammerscartel.com/.well-known/scamcity-drops.json is for people to compare. Rotating it needs a release.
 * An empty value accepts no voucher at all (fail closed).
 */
export const SCAMCITY_DROPS_PUBKEY = '029a0d194f00b6acfc0c0d7d61051e77597bfd7a1b221099920e1c983b70ecbe8e';

export const DROPS_API = 'https://scammerscartel.com/api/drops';
/** Hosts whose connection grant (or logged sign-in) lets this wallet look for vouchers (contract §7). */
export const SCAMCITY_HOSTS: readonly string[] = ['scammerscartel.com', 'www.scammerscartel.com'];
/** BRC-43 signing for the list request and the paid report (contract §3, §5). */
export const DROPS_PROTOCOL: [2, string] = [2, 'scamcity drops'];
export const DROPS_KEY_ID = '1';
/** A voucher older than this is refused (contract §2). */
export const VOUCHER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A voucher dated this far in the future is refused too (clock skew allowance). */
export const VOUCHER_FUTURE_SKEW_MS = 10 * 60 * 1000;
/** The game returns at most this many vouchers per list. */
export const MAX_VOUCHERS = 200;
/** Background checks run at most this often (contract §7). */
export const CHECK_INTERVAL_MS = 10 * 60 * 1000;

export type Voucher = {
  voucherId: string;
  dropId: string;
  dropperKey: string;
  pickerKey: string;
  /** $name, display only. */
  pickerHandle: string;
  /** The picker's owner-signed ordinals address (contract §2a). */
  pickerAddress: string;
  tokenId: string;
  amountRaw: string;
  pickedAt: number;
  gameSig: string;
};

export type DropStatus = 'live' | 'paused' | 'expired';
export type Drop = {
  dropId: string;
  name: string;
  tokenId: string;
  sym: string;
  dec: number;
  perPickupRaw: string;
  cap: number;
  paidCount: number;
  pendingCount: number;
  expiresAt: number;
  status: DropStatus;
};

const KEY_RE = /^0[23][0-9a-f]{64}$/;
const TOKEN_RE = /^[0-9a-f]{64}_\d{1,6}$/;
const ID_RE = /^[0-9a-zA-Z-]{1,64}$/;
const HEX_RE = /^[0-9a-f]+$/i;
const RAW_RE = /^[1-9]\d{0,37}$/;

const str = (x: unknown, max = 200): string | null => (typeof x === 'string' && x.length <= max ? x : null);
const num = (x: unknown): number | null => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null);

/** The exact signed message of a voucher (contract §2: fields joined with `|`, no spaces). */
export const voucherMessage = (v: Voucher) =>
  [
    'scamcity-drops',
    'v1',
    'voucher',
    v.voucherId,
    v.dropId,
    v.dropperKey,
    v.pickerKey,
    v.pickerAddress,
    v.tokenId,
    v.amountRaw,
    String(v.pickedAt),
  ].join('|');

/** The list request's signed message (contract §3). */
export const listMessage = (key: string, t: number) => `scamcity-drops|v1|list|key=${key}|t=${t}`;

/** Voucher ids in the order the paid report signs them: ascending, comma-joined (contract §5). */
export const sortedIds = (ids: readonly string[]) => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The paid report's signed message (contract §5). */
export const paidMessage = (key: string, t: number, txid: string, voucherIds: readonly string[]) =>
  `scamcity-drops|v1|paid|key=${key}|t=${t}|txid=${txid}|vouchers=${sortedIds(voucherIds).join(',')}`;

/** ECDSA (DER) by `pubkeyHex` over SHA-256 of the UTF-8 message. False for anything malformed or an empty key. */
export const verifyGameSig = (v: Voucher, pubkeyHex: string = SCAMCITY_DROPS_PUBKEY): boolean => {
  if (!KEY_RE.test(pubkeyHex) || !HEX_RE.test(v.gameSig) || v.gameSig.length > 200) return false;
  try {
    const pub = PublicKey.fromString(pubkeyHex);
    // PublicKey.verify hashes the message with SHA-256 once, as the contract says the game does.
    return pub.verify(Utils.toArray(voucherMessage(v), 'utf8'), Signature.fromDER(v.gameSig, 'hex'));
  } catch {
    return false;
  }
};

/** A voucher-shaped object from the game's JSON, or null (any field wrong). */
export const parseVoucher = (raw: unknown): Voucher | null => {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const v = {
    voucherId: str(r.voucherId, 64),
    dropId: str(r.dropId, 64),
    dropperKey: str(r.dropperKey, 66),
    pickerKey: str(r.pickerKey, 66),
    pickerHandle: str(r.pickerHandle, 64) ?? '',
    pickerAddress: str(r.pickerAddress, 40),
    tokenId: str(r.tokenId, 80),
    amountRaw: str(r.amountRaw, 40),
    pickedAt: num(r.pickedAt),
    gameSig: str(r.gameSig, 200),
  };
  if (
    !v.voucherId ||
    !ID_RE.test(v.voucherId) ||
    !v.dropId ||
    !ID_RE.test(v.dropId) ||
    !v.dropperKey ||
    !v.pickerKey ||
    !v.pickerAddress ||
    !v.tokenId ||
    v.amountRaw === null ||
    v.pickedAt === null ||
    !v.gameSig
  )
    return null;
  return v as Voucher;
};

const STATUSES: readonly DropStatus[] = ['live', 'paused', 'expired'];

/** Strip control characters and cap a display string from the game. */
const hidden = (c: number) =>
  c <= 0x1f ||
  c === 0x7f ||
  (c >= 0x200b && c <= 0x200f) || // zero-width and direction marks
  (c >= 0x202a && c <= 0x202e) || // bidi embeddings and overrides
  (c >= 0x2066 && c <= 0x2069); // bidi isolates
export const cleanText = (s: string, max: number) =>
  [...s]
    .filter((ch) => !hidden(ch.codePointAt(0) ?? 0))
    .join('')
    .trim()
    .slice(0, max);

export const parseDrop = (raw: unknown): Drop | null => {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const dropId = str(r.dropId, 64);
  const tokenId = str(r.tokenId, 80);
  const perPickupRaw = str(r.perPickupRaw, 40);
  const dec = num(r.dec);
  const cap = num(r.cap);
  const expiresAt = num(r.expiresAt);
  const status = STATUSES.find((s) => s === r.status);
  if (
    !dropId ||
    !ID_RE.test(dropId) ||
    !tokenId ||
    !TOKEN_RE.test(tokenId) ||
    !perPickupRaw ||
    !RAW_RE.test(perPickupRaw)
  )
    return null;
  if (dec === null || dec > 18 || cap === null || cap < 1 || cap > 1000 || expiresAt === null || !status) return null;
  return {
    dropId,
    name: cleanText(str(r.name, 200) ?? '', 60) || 'Drop',
    tokenId,
    sym: cleanText(str(r.sym, 40) ?? '', 16),
    dec,
    perPickupRaw,
    cap,
    paidCount: num(r.paidCount) ?? 0,
    pendingCount: num(r.pendingCount) ?? 0,
    expiresAt,
    status,
  };
};

export type ListResponse = { drops: Drop[]; vouchers: Voucher[]; malformed: number };

/** The list response (contract §3). Unreadable rows are counted, never paid. */
export const parseListResponse = (body: unknown): ListResponse => {
  const b = (body && typeof body === 'object' ? body : {}) as { drops?: unknown; vouchers?: unknown };
  const rawDrops = Array.isArray(b.drops) ? b.drops : [];
  const rawVouchers = Array.isArray(b.vouchers) ? b.vouchers.slice(0, MAX_VOUCHERS) : [];
  const drops = rawDrops.map(parseDrop).filter((d): d is Drop => !!d);
  const vouchers = rawVouchers.map(parseVoucher).filter((v): v is Voucher => !!v);
  return { drops, vouchers, malformed: rawDrops.length - drops.length + (rawVouchers.length - vouchers.length) };
};

export type Refusal = { voucherId: string; reason: string };

export const REFUSE = {
  sig: "The game's signature on this pickup doesn't check out.",
  notMine: "This pickup is for another wallet's drop.",
  self: 'The picker is the dropper.',
  amount: 'The amount is not a whole number above zero.',
  old: 'This pickup is more than 7 days old.',
  future: 'This pickup is dated in the future.',
  address: "The picker's address is not a plain receive address.",
  key: "The picker's key is not a valid public key.",
  token: 'The token id is not a BSV-21 id.',
  noDrop: "This pickup's drop is not in the list.",
  dropMismatch: "This pickup's token or amount differs from its drop.",
  duplicate: 'This picker already has a pickup in this batch.',
  ordMismatch: "The picker's signed receive address has changed since the pickup.",
  ordUnproven: "The picker's receive address isn't signed by their key.",
} as const;

/**
 * The contract §2 checks, plus shape checks on the keys, address and token id. `me` is this account's identity key.
 * Returns null when the voucher passes, else why it is refused.
 */
export const voucherProblem = (
  v: Voucher,
  me: string,
  now: number,
  pubkeyHex: string = SCAMCITY_DROPS_PUBKEY,
): string | null => {
  if (!verifyGameSig(v, pubkeyHex)) return REFUSE.sig;
  if (v.dropperKey !== me.toLowerCase()) return REFUSE.notMine;
  if (!KEY_RE.test(v.pickerKey)) return REFUSE.key;
  if (v.pickerKey === v.dropperKey) return REFUSE.self;
  if (!RAW_RE.test(v.amountRaw)) return REFUSE.amount;
  if (now - v.pickedAt > VOUCHER_MAX_AGE_MS) return REFUSE.old;
  if (v.pickedAt - now > VOUCHER_FUTURE_SKEW_MS) return REFUSE.future;
  if (!TOKEN_RE.test(v.tokenId)) return REFUSE.token;
  if (!isMainnetAddress(v.pickerAddress) || v.pickerAddress.trim() !== v.pickerAddress) return REFUSE.address;
  return null;
};

/** One sheet's worth: the pickups of one drop that passed every check. */
export type Batch = { drop: Drop; vouchers: Voucher[] };

/**
 * Group checked vouchers by drop (one transaction per drop, contract §4). A voucher must match its drop's token and
 * per-pickup amount; the same picker twice in one batch keeps the first and refuses the rest.
 */
export const groupBatches = (drops: readonly Drop[], vouchers: readonly Voucher[]) => {
  const byId = new Map(drops.map((d) => [d.dropId, d]));
  const batches = new Map<string, Batch>();
  const refused: Refusal[] = [];
  for (const v of vouchers) {
    const drop = byId.get(v.dropId);
    if (!drop) {
      refused.push({ voucherId: v.voucherId, reason: REFUSE.noDrop });
      continue;
    }
    if (drop.tokenId !== v.tokenId || drop.perPickupRaw !== v.amountRaw) {
      refused.push({ voucherId: v.voucherId, reason: REFUSE.dropMismatch });
      continue;
    }
    const b = batches.get(drop.dropId) ?? { drop, vouchers: [] };
    if (b.vouchers.some((x) => x.pickerKey === v.pickerKey || x.voucherId === v.voucherId)) {
      refused.push({ voucherId: v.voucherId, reason: REFUSE.duplicate });
      continue;
    }
    b.vouchers.push(v);
    batches.set(drop.dropId, b);
  }
  return { batches: [...batches.values()], refused };
};

/** Total raw units a batch pays. */
export const batchTotal = (vouchers: readonly Pick<Voucher, 'amountRaw'>[]) =>
  vouchers.reduce((s, v) => s + BigInt(v.amountRaw), 0n);

/** "$alice" for the sheet; a short key when the game sent no handle. */
export const pickerLabel = (v: Pick<Voucher, 'pickerHandle' | 'pickerKey'>) => {
  const h = cleanText(v.pickerHandle, 40).replace(/^\$/, '');
  return h ? `$${h}` : `${v.pickerKey.slice(0, 6)}…${v.pickerKey.slice(-4)}`;
};

/** The bare paymail alias in a pickerHandle ("$Alice" → "alice"), or null when it isn't one. */
export const handleAlias = (handle: string): string | null => {
  const a = handle.trim().replace(/^\$/, '').toLowerCase();
  return /^[a-z0-9](?:[a-z0-9_.-]{0,40}[a-z0-9])?$/.test(a) ? a : null;
};
