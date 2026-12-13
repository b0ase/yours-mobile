import { paymailFor, type Handover, type WalletName } from './paymail';
import { shortKey } from './pubkeyRecipient';

/**
 * Sending a name like sending a coin (RB, 13 Dec 2026). The sender's wallet signs a release; the name moves only when
 * the recipient's wallet signs to accept it (docs/NAME-BINDINGS.md, "Handovers"). This module is the wallet's memory
 * around that: which offers this device was already asked about (Deny means "not now", never asked again
 * automatically), which names it sent and is waiting on, and how a wallet key is shown (its paymail, not a bare key).
 * Pure apart from localStorage, which every function takes as a parameter so tests pass their own.
 */

export type KV = Pick<Storage, 'getItem' | 'setItem'>;

const local = (): KV | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

const read = <T>(kv: KV | null, k: string, fallback: T): T => {
  try {
    const v = JSON.parse(kv?.getItem(k) ?? 'null') as T | null;
    return v ?? fallback;
  } catch {
    return fallback;
  }
};

const write = (kv: KV | null, k: string, v: unknown) => {
  try {
    kv?.setItem(k, JSON.stringify(v));
  } catch {
    // storage full or unavailable: the worst case is one repeated sheet
  }
};

const lc = (s: string) => s.toLowerCase();
const aliasOf = (paymail: string) => lc(paymail.split('@')[0]);

/** A name's full paymail when paymail is on ("b0asex@bwalletx.com"), else the bare name. */
export const offeredName = (alias: string) => paymailFor(alias) ?? alias;

/** One offer = one name at one version. Sending the same name again is a new offer (its version goes up). */
export const offerId = (h: Pick<Handover, 'alias' | 'seq'>) => `${lc(h.alias)}#${h.seq}`;

// ── Offers this wallet denied ────────────────────────────────────────────────

const DENIED = (me: string) => `bwallet.names.denied.${lc(me)}`;
/** Enough for every offer a wallet will realistically see; the oldest drop off first. */
export const MAX_DENIED = 100;

export const loadDenied = (me: string, kv: KV | null = local()): string[] => {
  const v = read<unknown>(kv, DENIED(me), []);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
};

/** Deny: close the sheet and never open it again for this offer. It stays under Pending names to accept later. */
export const denyOffer = (me: string, h: Pick<Handover, 'alias' | 'seq'>, kv: KV | null = local()) => {
  const id = offerId(h);
  const prev = loadDenied(me, kv).filter((x) => x !== id);
  write(kv, DENIED(me), [...prev, id].slice(-MAX_DENIED));
};

/**
 * The offers that open a sheet, oldest name first: made to this key, not denied on this device, one per name (the
 * highest version if a list ever repeats a name). Everything else waits quietly under Pending names.
 */
export const offersToPrompt = (offers: readonly Handover[], denied: readonly string[], me: string): Handover[] => {
  const byAlias = new Map<string, Handover>();
  for (const h of offers) {
    if (!h || typeof h.alias !== 'string' || lc(String(h.to_key)) !== lc(me)) continue;
    if (denied.includes(offerId(h))) continue;
    const prev = byAlias.get(lc(h.alias));
    if (!prev || h.seq > prev.seq) byAlias.set(lc(h.alias), h);
  }
  return [...byAlias.values()];
};

// ── Names this wallet sent and is waiting on ─────────────────────────────────

export type SentName = {
  alias: string;
  /** The recipient's identity key. */
  to: string;
  /** How the recipient is shown: their paymail when known (sendTarget). */
  label: string;
  seq: number;
  at: number;
};

const SENT = (me: string) => `bwallet.names.sent.${lc(me)}`;

export const loadSent = (me: string, kv: KV | null = local()): Record<string, SentName> => {
  const v = read<unknown>(kv, SENT(me), {});
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, SentName> = {};
  for (const [k, s] of Object.entries(v as Record<string, Partial<SentName>>))
    if (s && typeof s.to === 'string' && typeof s.label === 'string' && Number.isInteger(s.seq))
      out[lc(k)] = { alias: lc(k), to: s.to, label: s.label, seq: Number(s.seq), at: Number(s.at) || 0 };
  return out;
};

export const rememberSent = (me: string, s: SentName, kv: KV | null = local()) =>
  write(kv, SENT(me), { ...loadSent(me, kv), [lc(s.alias)]: { ...s, alias: lc(s.alias) } });

export const forgetSent = (me: string, alias: string, kv: KV | null = local()) => {
  const all = loadSent(me, kv);
  if (!(lc(alias) in all)) return;
  delete all[lc(alias)];
  write(kv, SENT(me), all);
};

/**
 * Is a remembered send still waiting? No once the name has left this wallet (they accepted), or once the recipient's
 * list (read successfully) no longer holds this offer from this wallet (cancelled on another device, or replaced).
 * `theirs` null = the server couldn't be asked: keep showing it rather than guess.
 */
export const stillWaiting = (
  s: SentName,
  myAliases: readonly string[],
  theirs: readonly Handover[] | null,
  me: string,
): boolean => {
  if (!myAliases.map(lc).includes(lc(s.alias))) return false;
  if (theirs === null) return true;
  return theirs.some((h) => lc(h.alias) === lc(s.alias) && h.seq === s.seq && lc(h.from_key) === lc(me));
};

// ── Showing a wallet key ─────────────────────────────────────────────────────

/**
 * How a wallet is shown on the send and accept sheets: its main paymail (never the name on offer, which still points
 * at the sender until accepted), else any other of its names, else one of this device's own accounts, else a short key.
 */
export const keyLabel = (
  key: string,
  o: { names?: readonly WalletName[] | null; except?: string; account?: string } = {},
): string => {
  const except = o.except ? lc(o.except) : '';
  const usable = (o.names ?? []).filter((n) => n && typeof n.paymail === 'string' && aliasOf(n.paymail) !== except);
  const pick = usable.find((n) => n.main) ?? usable.find((n) => n.kind === 'plain') ?? usable[0];
  if (pick) return pick.paymail;
  if (o.account) return o.account;
  return shortKey(key);
};

// ── Copy (no "seq", "binding" or "release" in anything a person reads) ──────

export const SEND_NOTE = 'The name moves only when they accept. You can cancel until then.';
export const waitingLine = (label: string) => `Sent to ${label} · waiting for them to accept`;
export const sentToYouLine = (alias: string, from: string) => `${offeredName(alias)} was sent to you by ${from}`;

/** The in-app (and, if allowed, OS) notice for a new offer. Filed with incoming payments. */
export const nameOfferNotice = (h: Pick<Handover, 'alias'>) => ({
  kind: 'token' as const,
  title: 'A name was sent to you',
  body: `${offeredName(h.alias)}. Open your wallet to accept or deny it.`,
});

// ── Telling open screens that names changed ──────────────────────────────────

/** Fired after a send, cancel, accept or deny, so the names list and the pending box re-read. */
export const NAMES_CHANGED = 'bwallet:names-changed';
export const announceNamesChanged = () => {
  try {
    window.dispatchEvent(new Event(NAMES_CHANGED));
  } catch {
    // no window (tests, workers)
  }
};
