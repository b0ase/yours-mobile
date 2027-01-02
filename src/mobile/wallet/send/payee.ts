import { isOurDomain, parseRecipient, trustedKey, type Resolved } from '../../names/names';
import { keyFingerprint } from '../identityLine';

/**
 * Payee safety at payment time (owner, 15 Oct 2026). Names stay open to "hacker spellings" (b0ase and
 * boase are different people), so nothing is blocked at registration. Instead the confirm sheet says
 * when this wallet has never paid a paymail before, and warns when a name has the same "shape" as a
 * DIFFERENT name this wallet has paid or saved as a contact. Pure helpers plus a small local store.
 */

/** Canonical bWalletX domain for comparisons (not imported from names/config: some tests mock that module). */
const OUR_DOMAIN = 'bwalletx.com';

/** A paymail this wallet knows: paid before or saved as a contact. */
export type KnownPayee = { paymail: string; label: string; avatar?: string };

/** Lowercase name@domain; any bWalletX domain counts as one. '' when `target` isn't a paymail. */
export const canonPaymail = (target: string): string => {
  const t = (target || '').trim().toLowerCase().replace(/^\$/, '');
  const m = t.match(/^([^@\s]+)@([a-z0-9.-]+\.[a-z]{2,})$/);
  if (!m) return '';
  return `${m[1]}@${isOurDomain(m[2]) || m[2] === OUR_DOMAIN ? OUR_DOMAIN : m[2]}`;
};

/**
 * The key a payee is remembered and compared under: its canonical paymail, or `opns:<name>` for an OpNS name. OpNS names
 * used to get no first-payment or look-alike warning at all (b-Aware 899, 15 Dec 2026).
 */
export const canonPayee = (target: string): string => {
  const pm = canonPaymail(target);
  if (pm) return pm;
  const r = parseRecipient((target || '').trim().replace(/^opns:/i, ''));
  return r.kind === 'opns' ? `opns:${r.name}` : '';
};

const CHAR: Record<string, string> = { '0': 'o', '1': 'l', i: 'l', '5': 's', '2': 'z', '8': 'b', '9': 'g', q: 'g' };

/**
 * A name reduced to how it looks: lowercase; strip $, the @domain and - _ .; rn→m, vv→w;
 * 0/o, 1/l/i, 5/s, 2/z, 8/b, 9/g/q. "b0ase", "boase" and "B0-ASE" all give "boase".
 */
export const shape = (name: string): string => {
  const local = (name || '')
    .trim()
    .toLowerCase()
    .replace(/^\$/, '')
    .replace(/^opns:/, '')
    .split('@')[0];
  return local
    .replace(/[-_.]/g, '')
    .replace(/rn/g, 'm')
    .replace(/vv/g, 'w')
    .replace(/./g, (c) => CHAR[c] ?? c);
};

/**
 * The known payee that LOOKS like `target` but is a different paymail, or null. An exact match of a
 * known payee is trusted (null), and so is a target that isn't a paymail.
 */
export const lookalikeOf = (target: string, known: KnownPayee[]): KnownPayee | null => {
  const t = canonPayee(target);
  if (!t) return null;
  if (known.some((k) => canonPayee(k.paymail) === t)) return null;
  const s = shape(t);
  if (!s) return null;
  return known.find((k) => canonPayee(k.paymail) && shape(k.paymail) === s) ?? null;
};

/* ── Paid-before store (per account, updated only after a successful send) ─────────────── */

type Store = Pick<Storage, 'getItem' | 'setItem'>;
const KEY = (acct: string) => `bwallet.send.paid.${acct}`;
export const MAX_PAID = 500;

const storage = (): Store | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export type PaidPayee = KnownPayee & { at: number };

export const loadPaid = (acct: string, s: Store | null = storage()): PaidPayee[] => {
  if (!acct || !s) return [];
  try {
    const v = JSON.parse(s.getItem(KEY(acct)) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => x && typeof x.paymail === 'string' && typeof x.label === 'string') : [];
  } catch {
    return [];
  }
};

/** Remember paid paymails (addresses are ignored), newest first, one row per paymail. */
export const recordPaid = (acct: string, add: KnownPayee[], now = Date.now(), s: Store | null = storage()) => {
  if (!acct || !s) return;
  const rows = add.filter((a) => canonPayee(a.paymail)).map((a) => ({ ...a, at: now }));
  if (!rows.length) return;
  const seen = new Set<string>();
  const out: PaidPayee[] = [];
  for (const r of [...rows, ...loadPaid(acct, s)]) {
    const k = canonPayee(r.paymail);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  try {
    s.setItem(KEY(acct), JSON.stringify(out.slice(0, MAX_PAID)));
  } catch {
    /* storage full / blocked: the warning just has less to compare against */
  }
};

export const hasPaid = (acct: string, target: string, s: Store | null = storage()): boolean => {
  const t = canonPayee(target);
  return !!t && loadPaid(acct, s).some((p) => canonPayee(p.paymail) === t);
};

// Contacts the Send card already loaded (useContacts), so the confirm sheet can compare against them.
let contactPayees: KnownPayee[] = [];
export const noteContacts = (list: KnownPayee[]) => {
  contactPayees = list.filter((c) => canonPaymail(c.paymail));
};

/** What the confirm sheet shows under a recipient. */
export type PayeeNote = {
  name?: string;
  avatar?: string;
  /** Identity key fingerprint (abc123…wxyz), once PKI resolved it. */
  fingerprint?: string;
  /** This wallet has never paid this paymail. */
  firstTime?: boolean;
  /** A different, known name with the same shape. */
  lookalike?: { name: string; avatar?: string };
  /** The name resolves to this wallet's own identity key (SELF_PAY_NOTE). Informational: the payment is not blocked. */
  self?: boolean;
};

/**
 * Shown when the payee is this wallet itself (owner, 11 Nov 2026: 1¢ to his own boase@bwalletx.com read as the wallet
 * paying itself a penny). The payment comes straight back; only the fee leaves.
 */
export const SELF_PAY_NOTE = 'This is you. Only the network fee will be spent.';

/** Same compressed public key (hex, any case). */
export const sameKey = (a: string | undefined, b: string | undefined): boolean =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The name a payment is going to when what is paid is an address (an OpNS name, or a paymail whose host gives one
 * address), as canonPayee writes it. Undefined when the target says it itself, or nobody was named.
 */
const namedPayee = (r: Pick<Resolved, 'input' | 'via'>): string | undefined => {
  if (r.via !== 'opns-owner' && r.via !== 'paymail-address') return undefined;
  const p = parseRecipient(r.input);
  return (p.kind === 'handle' ? canonPayee(`${p.handle}@${OUR_DOMAIN}`) : canonPayee(r.input)) || undefined;
};

/**
 * What the Send card remembers about a resolved payee for the confirm sheet (notePending → payeeNote). The key is
 * trustedKey: an OpNS name's owner writes opns.idKey, so a key only the index vouches for could be the payer's own
 * ("This is you") or anyone else's fingerprint while the BSV goes to the name's holder.
 */
export const sendPayeeMeta = (
  r: Pick<Resolved, 'input' | 'avatar' | 'via' | 'pubkey' | 'opnsChecked' | 'opnsKeySigned'>,
  label: string,
): { input: string; label: string; avatar?: string; pubkey?: string; payee?: string } => {
  const pubkey = trustedKey(r);
  const payee = namedPayee(r);
  return { input: r.input, label, avatar: r.avatar, ...(pubkey ? { pubkey } : {}), ...(payee ? { payee } : {}) };
};

export const payeeNote = (
  acct: string,
  /** What is paid: a paymail or an address. `meta.payee` is the name when that is an address. */
  target: string,
  meta: { label?: string; avatar?: string; pubkey?: string; payee?: string } | undefined,
  s: Store | null = storage(),
  contacts: KnownPayee[] = contactPayees,
  /** This wallet's identity key (getPublicKey({ identityKey: true })), to say when the payee is the wallet itself. */
  ownKey?: string,
): PayeeNote | undefined => {
  // A paymail or an OpNS name: both get the first-payment and look-alike checks.
  const payee = meta?.payee ?? target;
  const named = canonPayee(payee);
  const isPaymail = !!named;
  const fingerprint = keyFingerprint(meta?.pubkey) || undefined;
  if (!isPaymail && !meta) return undefined;
  if (sameKey(meta?.pubkey, ownKey)) return { name: meta?.label, avatar: meta?.avatar, fingerprint, self: true };
  const paid = loadPaid(acct, s);
  const look = isPaymail ? lookalikeOf(payee, [...paid, ...contacts]) : null;
  return {
    name: meta?.label,
    avatar: meta?.avatar,
    fingerprint,
    firstTime: isPaymail && !paid.some((p) => canonPayee(p.paymail) === named),
    lookalike: look ? { name: look.label || look.paymail, avatar: look.avatar } : undefined,
  };
};
