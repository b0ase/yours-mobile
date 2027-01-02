import type { WalletInterface } from '@bsv/sdk';
import { Beef, Utils } from '@bsv/sdk';
import { BWALLET_PAYMAIL_API, BWALLET_PAYMAIL_DOMAIN } from './config';
import { gistStatement } from './proof';
import type { Fetch } from './names';
import { SIGN_KEY_ID, SIGN_PROTOCOL, signRequest } from './signRequest';

/**
 * Client for the bWallet paymail server (site/api/paymail.js).
 *
 * Auth: every write is signed by the account's identity key with BRC-43
 * protocol [2,'bwallet paymail'], keyID '1', counterparty 'anyone' over
 * signedMessage(action, fields) — the same canonical string the server rebuilds.
 * Nothing secret leaves the phone; the server learns only public keys.
 *
 * Receiving: the server parks P2P payments (BEEF + BRC-29 derivation) in an inbox.
 * collectPaymailInbox() fetches it, internalizes each payment into the wallet's default
 * basket as a "wallet payment" (sender = anyone key), then acks so the server marks it collected.
 */

// The request signing (BRC-43 [2,'bwallet paymail']) lives in signRequest.ts so modules that only sign (the Store's
// "heard of it?" check in the wallet's background) don't load this client and its build-time config.
export { NONCE_ACTIONS, SIGN_KEY_ID, SIGN_PROTOCOL, signRequest, signedMessage } from './signRequest';

export const paymailEnabled = () => !!BWALLET_PAYMAIL_DOMAIN && !!BWALLET_PAYMAIL_API;
export const paymailFor = (alias: string) => (paymailEnabled() ? `${alias}@${BWALLET_PAYMAIL_DOMAIN}` : undefined);

/** Same alias rule as the server. */
export const PAYMAIL_ALIAS_RE = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;
/** Verified social names (b0asex.x, theirname.gmail): only claimable after Continue with X / Google. */
export const SOCIAL_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?\.(x|gmail|github|linkedin)$/;
export const toAlias = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 32);

/** "This identity key receives ordinals at ordAddress", signed by the key (action 'ord'; names.ts checkOrdProof). */
export const signOrdProof = async (
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
  ordAddress: string,
  now = Date.now(),
) => {
  const { timestamp, signature } = await signRequest(wallet, 'ord', { ordAddress }, now);
  return { timestamp: String(timestamp), signature };
};

const api = (path: string) => `${BWALLET_PAYMAIL_API}/api/paymail/${path}`;

const postJson = async (f: Fetch, url: string, body: unknown) => {
  const r = await f(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j?.error || `HTTP ${r.status}`), { status: r.status, seq: j?.seq });
  return j;
};

export const claimPaymail = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
  alias: string,
  extra: {
    ordAddress?: string;
    name?: string;
    avatar?: string;
    social?: { ticket: string; secret: string };
    /**
     * A name reserved for an X account (names/xClaim.ts): the signed x-link attestation from auth.bwalletx.com/x
     * (the #bwx_x value). The server checks it is for the reserved X id and this wallet's key.
     */
    xAttestation?: string;
    /** The 1¢ name-fee payment (paymailConfig().nameFee): txid is signed; the tx hex helps a fresh tx through. */
    feeTxid?: string;
    feeTx?: string;
  } = {},
): Promise<string> => {
  if (!paymailEnabled()) throw new Error('Paymail is not configured');
  if (!PAYMAIL_ALIAS_RE.test(alias) && !SOCIAL_ALIAS_RE.test(alias)) throw new Error('Use a-z, 0-9, - or _ (up to 32)');
  const fields: Record<string, string> = { alias };
  if (extra.ordAddress) fields.ordAddress = extra.ordAddress;
  if (extra.name) fields.name = extra.name.slice(0, 64);
  if (extra.avatar) fields.avatar = extra.avatar.slice(0, 512);
  if (extra.feeTxid) fields.feeTxid = extra.feeTxid;
  const signed = await signRequest(wallet, 'register', fields);
  // A standing signature tying the ordinal address to this key (b_feedback 67): payers check it before a token send.
  const ordProof = extra.ordAddress ? await signOrdProof(wallet, extra.ordAddress) : undefined;
  // A verified social name (b0asex.x) carries the Continue with X / Google proof (src/mobile/social).
  const j = await postJson(f, api('register'), {
    ...signed,
    ...(ordProof ? { ordProof } : {}),
    ...(extra.social ? { social: extra.social } : {}),
    ...(extra.xAttestation ? { xAttestation: extra.xAttestation } : {}),
    ...(extra.feeTx ? { feeTx: extra.feeTx } : {}),
  });
  return String(j.paymail);
};

/**
 * Account deletion: remove this identity's paymail alias and its inbox from the paymail server
 * (site/lib/paymail.js `delete`). Collect the inbox first, or uncollected payments' derivation
 * data is lost with it.
 */
export const deletePaymail = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
): Promise<{ alias: string | null }> => {
  if (!paymailEnabled()) return { alias: null };
  const j = await postJson(f, api('delete'), await signRequest(wallet, 'delete', { confirm: 'DELETE' }));
  return { alias: typeof j.alias === 'string' ? j.alias : null };
};

/**
 * What the server says about an identity key's name. 'none' is ONLY the server's definite answer: the lookup handler's
 * 404 {"error":"not-found"} (site/lib/paymail.js `lookup`: no alias row for the key). Everything else that isn't a
 * name (429 rate-limited, 5xx, a 404 that isn't that body, bad JSON, no network, a timeout) is 'unknown': the wallet
 * couldn't tell, and must not treat a named account as unnamed because our server was slow.
 */
export type PaymailLookup = { state: 'name'; paymail: string } | { state: 'none' } | { state: 'unknown' };

/** The lookup at `url` (…/lookup?key=<identity key>). Never throws. */
export const lookupPaymailStateAt = async (f: Fetch, url: string): Promise<PaymailLookup> => {
  try {
    const r = await f(url);
    const j = (await r.json().catch(() => null)) as { paymail?: unknown; error?: unknown } | null;
    if (r.ok)
      return typeof j?.paymail === 'string' && j.paymail ? { state: 'name', paymail: j.paymail } : { state: 'unknown' };
    return r.status === 404 && j?.error === 'not-found' ? { state: 'none' } : { state: 'unknown' };
  } catch {
    return { state: 'unknown' };
  }
};

/** The name registered for this identity key, "definitely none", or "couldn't tell" (also when paymail is off). */
export const lookupPaymailState = async (f: Fetch, identityKey: string): Promise<PaymailLookup> =>
  paymailEnabled() ? lookupPaymailStateAt(f, `${api('lookup')}?key=${identityKey}`) : { state: 'unknown' };

/** The paymail already registered for this identity key (public lookup), or undefined. */
export const lookupPaymail = async (f: Fetch, identityKey: string): Promise<string | undefined> => {
  if (!paymailEnabled()) return undefined;
  const r = await f(`${api('lookup')}?key=${identityKey}`);
  if (!r.ok) return undefined;
  const j = await r.json().catch(() => null);
  return typeof j?.paymail === 'string' ? j.paymail : undefined;
};

export type WalletName = { paymail: string; kind: 'plain' | 'x' | 'gmail'; main: boolean };

/** Every paymail that receives for this identity key, main one flagged (public lookup). */
export const listPaymails = async (f: Fetch, identityKey: string): Promise<WalletName[]> => {
  if (!paymailEnabled()) return [];
  const r = await f(`${api('lookup')}?key=${identityKey}`);
  if (!r.ok) return [];
  const j = await r.json().catch(() => null);
  if (Array.isArray(j?.names)) return j.names as WalletName[];
  return typeof j?.paymail === 'string' ? [{ paymail: j.paymail, kind: 'plain', main: true }] : [];
};

/** Unlink one of this wallet's names; it becomes free for anyone. */
export const unlinkPaymail = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
  paymail: string,
): Promise<void> => {
  await postJson(f, api('unlink'), await signRequest(wallet, 'unlink', { alias: paymail.split('@')[0] }));
};

type NameSigner = Pick<WalletInterface, 'getPublicKey' | 'createSignature'>;
const aliasOf = (paymail: string) => paymail.split('@')[0].toLowerCase();

/**
 * Add an extra plain name to this wallet (it receives too; the main name stays main). With `fee` (the $1 extra-name
 * payment, paymailConfig().extraNameFee) the server checks that payment; without it, that bit-sign says this key
 * already paid for the name there (extraNames.ts).
 */
export const addPaymail = async (
  f: Fetch,
  wallet: NameSigner,
  alias: string,
  fee: { feeTxid?: string; feeTx?: string } = {},
  /** A name reserved for an X account: the signed x-link attestation (names/xClaim.ts), as for claimPaymail. */
  proof: { xAttestation?: string } = {},
): Promise<string> => {
  if (!paymailEnabled()) throw new Error('Paymail is not configured');
  const a = alias.trim().toLowerCase();
  if (!PAYMAIL_ALIAS_RE.test(a)) throw new Error('Use a-z, 0-9, - or _ (up to 32)');
  const fields: Record<string, string> = { alias: a };
  if (fee.feeTxid) fields.feeTxid = fee.feeTxid;
  const signed = await signRequest(wallet, 'names-add', fields);
  const j = await postJson(f, api('names-add'), {
    ...signed,
    ...(fee.feeTx ? { feeTx: fee.feeTx } : {}),
    ...(proof.xAttestation ? { xAttestation: proof.xAttestation } : {}),
  });
  return String(j.added);
};

/** Make one of this wallet's plain names the main one (what payments and the card show). */
export const makeMainPaymail = async (f: Fetch, wallet: NameSigner, paymail: string): Promise<string> => {
  const j = await postJson(
    f,
    api('names-primary'),
    await signRequest(wallet, 'names-primary', { alias: aliasOf(paymail) }),
  );
  return String(j.main);
};

/**
 * Provable names (docs PROVABLE-NAMES.md): attach the provider-signed proof from a Google sign-in started with this
 * wallet's identity key (startSocial proofKey) to this wallet's `name.gmail`. The server checks it as any wallet will.
 */
export const proveName = async (
  f: Fetch,
  wallet: NameSigner,
  alias: string,
  proof: { ticket: string; secret: string },
): Promise<void> => {
  const signed = await signRequest(wallet, 'prove', { alias: alias.toLowerCase() });
  await postJson(f, api('prove'), { ...signed, ticket: proof.ticket, secret: proof.secret });
};

/**
 * GitHub names (owner, 28 Oct 2026): the text the owner of `login.github` posts as a public gist: the statement line
 * and this wallet's signature of it. Signing proves nothing to us by itself; the gist's GitHub owner does.
 */
export const gistProofText = async (wallet: NameSigner, alias: string): Promise<string> => {
  const { publicKey } = await wallet.getPublicKey({ identityKey: true });
  const st = gistStatement(alias, publicKey);
  const { signature } = await wallet.createSignature({
    data: Utils.toArray(st, 'utf8'),
    protocolID: SIGN_PROTOCOL,
    keyID: SIGN_KEY_ID,
    counterparty: 'anyone',
  });
  return `${st}\n${Utils.toHex(signature)}\n`;
};
/** Ask the paymail server to check the gist (it fetches it from GitHub) and keep it as the name's proof. */
export const proveWithGist = async (f: Fetch, wallet: NameSigner, alias: string, gist: string): Promise<void> => {
  const signed = await signRequest(wallet, 'prove-gist', { alias: alias.toLowerCase(), gist: gist.trim() });
  await postJson(f, api('prove-gist'), signed);
};

/** Remove an extra name: it forwards to the main name for 90 days, then is released. */
export const removePaymail = async (f: Fetch, wallet: NameSigner, paymail: string): Promise<void> => {
  await postJson(f, api('names-remove'), await signRequest(wallet, 'names-remove', { alias: aliasOf(paymail) }));
};

/** Apps › Add app: this wallet's own app list, kept on the paymail server so a restore brings it back. */
export type SavedApp = { url: string; name: string };
type Signer = Pick<WalletInterface, 'getPublicKey' | 'createSignature'>;
export const loadUserApps = async (f: Fetch, wallet: Signer): Promise<SavedApp[]> => {
  if (!paymailEnabled()) return [];
  const j = await postJson(f, api('apps-get'), await signRequest(wallet, 'apps-get', {}));
  return Array.isArray(j?.apps) ? (j.apps as SavedApp[]) : [];
};
export const saveUserApps = async (f: Fetch, wallet: Signer, apps: SavedApp[]): Promise<void> => {
  if (!paymailEnabled()) return;
  await postJson(f, api('apps-put'), await signRequest(wallet, 'apps-put', { apps: JSON.stringify(apps) }));
};

export type PaymailAvailability = {
  state: 'free' | 'mine' | 'taken' | 'reserved' | 'invalid';
  message?: string;
};
/**
 * What a claim of `alias` by `identityKey` would meet, from the server's `available` op (same rules as
 * register, reserved names included). An older server without the op: fall back to pki (404 = free).
 */
export const paymailAvailability = async (
  f: Fetch,
  alias: string,
  identityKey?: string,
): Promise<PaymailAvailability> => {
  const q = new URLSearchParams({ alias, ...(identityKey ? { key: identityKey } : {}) });
  const r = await f(api(`available?${q.toString()}`));
  if (r.ok) {
    const j = (await r.json()) as { available?: boolean; reason?: string | null; message?: string };
    if (j.reason === 'mine') return { state: 'mine' };
    // Your own forward (an old or removed name): yours to claim back.
    if (j.reason === 'forward') return { state: 'free', message: j.message };
    if (j.available) return { state: 'free' };
    if (j.reason === 'reserved' || j.reason === 'invalid') return { state: j.reason, message: j.message };
    return { state: 'taken' };
  }
  const pki = await f(api(`id/${alias}@${BWALLET_PAYMAIL_DOMAIN}`));
  return { state: pki.status === 404 ? 'free' : 'taken' };
};

/** A name reserved for an X account: its public status (site/lib/paymail.js `x-hold`), or null if unreadable. */
export const fetchXHold = async (
  f: Fetch,
  alias: string,
): Promise<{
  alias: string;
  status: 'none' | 'held' | 'claimed' | 'expired' | 'taken';
  xHandle?: string | null;
} | null> => {
  if (!paymailEnabled()) return null;
  const r = await f(api(`x-hold?alias=${encodeURIComponent(alias)}`)).catch(() => null);
  return r && r.ok ? r.json().catch(() => null) : null;
};

/** The server's raw `available` answer for this wallet (status + available), or null if unreadable. */
export const paymailAvailableRaw = async (
  f: Fetch,
  alias: string,
  identityKey: string,
): Promise<{ status?: string; available?: boolean; message?: string } | null> => {
  if (!paymailEnabled()) return null;
  const q = new URLSearchParams({ alias, key: identityKey });
  const r = await f(api(`available?${q.toString()}`)).catch(() => null);
  return r && r.ok ? r.json().catch(() => null) : null;
};

/** Could anyone claim `alias@domain` right now? (reserved and taken names are not free) */
export const paymailAvailable = async (f: Fetch, alias: string): Promise<boolean> =>
  (await paymailAvailability(f, alias)).state === 'free';

export type InboxPayment = {
  reference: string;
  txid: string;
  beef: string | null;
  rawTx: string | null;
  sender?: string | null;
  /** When the server took it in (ISO). An older server doesn't say. */
  receivedAt?: string | null;
  outputs: { vout: number; satoshis: number; derivationPrefix: string; derivationSuffix: string }[];
};

/** AtomicBEEF for internalizeAction: from the stored BEEF, else from the network (raw-tx deliveries). */
export const atomicBeefFor = async (
  p: InboxPayment,
  fetchBeef?: (txid: string) => Promise<number[] | undefined>,
): Promise<number[]> => {
  if (p.beef) return Beef.fromString(p.beef, 'hex').toBinaryAtomic(p.txid);
  const b = fetchBeef && (await fetchBeef(p.txid));
  if (b) return Beef.fromBinary(b).toBinaryAtomic(p.txid);
  throw new Error('Payment has no BEEF yet');
};

/** The server gives this many at a time, the oldest first (site/lib/paymailStore.js listInbox). */
export const INBOX_PAGE = 50;
/**
 * When the server first took in what this wallet read from its inbox (ms), by transaction: the earliest it ever said, as one
 * transaction can come under two references. And who it said it came from. Lost with the page (readPaymailTimes asks
 * again), and full at some point: then it isn't known.
 */
const taken = new Map<string, { at: number; from?: string }>();
export const paymailTaken = (txid: string): { at: number; from?: string } | undefined => taken.get(txid);
export const noteReceived = (payments: Pick<InboxPayment, 'txid' | 'receivedAt' | 'sender'>[]): void => {
  for (const p of payments) {
    const at = Date.parse(p.receivedAt ?? '');
    const known = taken.get(p.txid);
    if (!at || (!known && taken.size >= 5000)) continue;
    const from = known?.from ?? p.sender ?? undefined;
    taken.set(p.txid, { at: Math.min(at, known?.at ?? at), ...(from ? { from } : {}) });
  }
};
const readInbox = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
): Promise<{ payments: InboxPayment[]; senderIdentityKey: string }> => {
  const inbox = await postJson(f, api('inbox'), await signRequest(wallet, 'inbox', {}));
  const payments = (inbox.payments ?? []) as InboxPayment[];
  noteReceived(payments);
  return { payments, senderIdentityKey: inbox.senderIdentityKey };
};
/** What waits in the inbox, read only. `more`: it was a full page, so there may be others. Throws when it can't be read. */
export const paymailInboxTxids = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
): Promise<{ txids: string[]; more: boolean }> => {
  if (!paymailEnabled()) return { txids: [], more: false };
  const { payments } = await readInbox(f, wallet);
  return { txids: payments.map((p) => p.txid), more: payments.length >= INBOX_PAGE };
};

/** The server's whole record of what came in, also what another page or device took in: only its times are kept. */
export const readPaymailTimes = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
): Promise<void> => {
  if (!paymailEnabled()) return;
  const hist = await postJson(f, api('history'), await signRequest(wallet, 'history', {}));
  noteReceived((hist.payments ?? []) as InboxPayment[]);
};

export const collectPaymailInbox = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature' | 'internalizeAction'>,
  fetchBeef?: (txid: string) => Promise<number[] | undefined>,
): Promise<{ collected: number; satoshis: number }> => {
  if (!paymailEnabled()) return { collected: 0, satoshis: 0 };
  const inbox = await readInbox(f, wallet);
  const done: string[] = [];
  let satoshis = 0;
  for (const p of inbox.payments) {
    try {
      const tx = await atomicBeefFor(p, fetchBeef);
      await wallet.internalizeAction({
        tx,
        outputs: p.outputs.map((o) => ({
          outputIndex: o.vout,
          protocol: 'wallet payment' as const,
          paymentRemittance: {
            derivationPrefix: o.derivationPrefix,
            derivationSuffix: o.derivationSuffix,
            senderIdentityKey: inbox.senderIdentityKey,
          },
        })),
        description: `Paymail payment${p.sender ? ` from ${p.sender}` : ''}`.slice(0, 50),
        labels: ['paymail'],
      });
      done.push(p.reference);
      satoshis += p.outputs.reduce((s, o) => s + Number(o.satoshis), 0);
    } catch (e) {
      // Already internalized (e.g. a previous ack failed) → ack it; anything else stays queued for next time.
      if (/already|duplicate|exists/i.test(String(e))) done.push(p.reference);
      else console.warn('[paymail] could not internalize', p.txid, e);
    }
  }
  if (done.length) await postJson(f, api('ack'), await signRequest(wallet, 'ack', { references: done.join(',') }));
  return { collected: done.length, satoshis };
};

export type PaymailRestoreDeps = {
  /** Does the wallet already hold this output (any basket)? */
  hasOutput: (txid: string, vout: number) => Promise<boolean>;
  /** On-chain verdict: true unspent, false spent, undefined unknown (unknown is restored: never hide money). */
  isUnspent: (txid: string, vout: number) => Promise<boolean | undefined>;
  fetchBeef?: (txid: string) => Promise<number[] | undefined>;
};

export type PaymailRestoreReport = {
  payments: number;
  restored: number;
  satoshis: number;
  alreadyHeld: number;
  spent: number;
  errors: string[];
};

/**
 * Restore from seed (incident 14 Oct 2026, $bug): every paymail payment ever received for this identity, collected
 * ones too, comes back from the server's record (site/lib/paymail.js `history`), and each output the wallet lacks and
 * the chain still holds is internalized again with its original derivation. Idempotent: held outputs are skipped and
 * the toolbox merges a known txid. Nothing is acked or changed on the server.
 */
export const restorePaymailHistory = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature' | 'internalizeAction'>,
  deps: PaymailRestoreDeps,
): Promise<PaymailRestoreReport> => {
  const report: PaymailRestoreReport = { payments: 0, restored: 0, satoshis: 0, alreadyHeld: 0, spent: 0, errors: [] };
  if (!paymailEnabled()) return report;
  const hist = await postJson(f, api('history'), await signRequest(wallet, 'history', {}));
  const payments = (hist.payments ?? []) as InboxPayment[];
  report.payments = payments.length;
  noteReceived(payments); // back in the wallet today, but received when it was
  for (const p of payments) {
    try {
      const wanted: InboxPayment['outputs'] = [];
      for (const o of p.outputs) {
        if (await deps.hasOutput(p.txid, o.vout)) {
          report.alreadyHeld++;
          continue;
        }
        if ((await deps.isUnspent(p.txid, o.vout)) === false) {
          report.spent++;
          continue;
        }
        wanted.push(o);
      }
      if (!wanted.length) continue;
      await wallet.internalizeAction({
        tx: await atomicBeefFor(p, deps.fetchBeef),
        outputs: wanted.map((o) => ({
          outputIndex: o.vout,
          protocol: 'wallet payment' as const,
          paymentRemittance: {
            derivationPrefix: o.derivationPrefix,
            derivationSuffix: o.derivationSuffix,
            senderIdentityKey: hist.senderIdentityKey,
          },
        })),
        description: `Paymail payment${p.sender ? ` from ${p.sender}` : ''}`.slice(0, 50),
        labels: ['paymail'],
      });
      report.restored++;
      report.satoshis += wanted.reduce((s, o) => s + Number(o.satoshis), 0);
    } catch (e) {
      report.errors.push(`${p.txid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return report;
};

export const paymailRestoreSummary = (r: PaymailRestoreReport) =>
  r.restored
    ? `Restored ${r.restored} paymail payment${r.restored === 1 ? '' : 's'} (${r.satoshis.toLocaleString()} sats)`
    : r.errors.length
      ? `Could not restore ${r.errors.length} paymail payment${r.errors.length === 1 ? '' : 's'}`
      : 'No paymail payments missing';

/** Why the paymail can't be changed to `alias`, or null if it can (mirrors site/lib/paymail.js `register`). */
export const nameChangeBlocked = (current: string | null | undefined, alias: string): string | null => {
  // Owner, 9 Oct 2026 (handle rule): users choose their handle, and a wallet with a verified .x / .gmail
  // name may pick a plain one (the verified name keeps receiving). Only a NEW .x / .gmail name is refused:
  // those come from a provider, not a choice.
  const now = (current ?? '').split('@')[0];
  if (!alias || now === alias || !SOCIAL_ALIAS_RE.test(alias)) return null;
  return 'Choose a plain handle (a-z, 0-9, - or _).';
};

export type NameFee = { address: string; usd: number };
/** Name prices by length (owner pricing, 27 Oct 2026): 5+ characters free, 4 = $10, 3 = $100, 1-2 = $1000. */
export type NamePrices = { address: string; tiers: Record<string, number> };
const asFee = (nf: { address?: unknown; usd?: unknown } | null | undefined): NameFee | null =>
  nf && typeof nf.address === 'string' && Number(nf.usd) > 0 ? { address: nf.address, usd: Number(nf.usd) } : null;
const asPrices = (p: { address?: unknown; tiers?: unknown } | null | undefined): NamePrices | null => {
  if (!p || typeof p.address !== 'string' || !p.tiers || typeof p.tiers !== 'object') return null;
  const tiers: Record<string, number> = {};
  for (const [k, v] of Object.entries(p.tiers as Record<string, unknown>)) if (Number(v) > 0) tiers[k] = Number(v);
  return { address: p.address, tiers };
};
/**
 * The server's name rules: `nameFee` = the old flat fee (now null) and `namePrices` = the price by length (null =
 * every name free). Never throws.
 */
export const paymailConfig = async (f: Fetch): Promise<{ nameFee: NameFee | null; namePrices: NamePrices | null }> => {
  if (!paymailEnabled()) return { nameFee: null, namePrices: null };
  try {
    const r = await f(api('config'));
    const j = r.ok ? await r.json() : null;
    return { nameFee: asFee(j?.nameFee), namePrices: asPrices(j?.namePrices) };
  } catch {
    return { nameFee: null, namePrices: null };
  }
};

/** What claiming `alias` costs (null = free). Social names (.x) are free. Pure; the server has the final say. */
export const nameFeeFor = (prices: NamePrices | null, alias: string): NameFee | null => {
  const a = alias.trim().toLowerCase();
  if (!prices || !a || a.includes('.')) return null;
  const usd = prices.tiers[String(a.length)] ?? 0;
  return usd > 0 ? { address: prices.address, usd } : null;
};

/** "$10" / "$1000" / "1¢". Pure. */
export const usdText = (usd: number): string =>
  usd >= 1 ? `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}` : `${Math.round(usd * 100)}¢`;

/** "$10 (≈ 12,345 sats)" at `rate` (USD per BSV), or "$10" without a rate. Pure. */
export const nameFeeLabel = (fee: NameFee | null, rate: number): string => {
  if (!fee) return '';
  const sats = rate > 0 ? Math.ceil((fee.usd / rate) * 1e8) : 0;
  return sats ? `${usdText(fee.usd)} (≈ ${sats.toLocaleString('en-US')} sats)` : usdText(fee.usd);
};

/** A legacy .gmail name shows the owner's Gmail address: the app asks them to choose a name. */
export const isGmailName = (paymail: string | null | undefined) => /\.gmail@/.test(paymail ?? '');

/** Display names (owner, 15 Oct 2026): a person's name beside the paymail, never blank. Same rules as site/lib/displayName.js. */
export const DISPLAY_NAME_MAX = 64;
const NAME_PLACEHOLDER_RE = /^(account\s*\d*|anonymous|anon|bwallet|bwalletx|yours|wallet|unknown|user)$/i;
const NAME_CONTROL_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const NAME_IMPERSONATE_RES = [
  /@\s*\S*/g,
  /\b[\w-]+\.(com|net|org|io|app|xyz|online|website|me|co|uk)\b/gi,
  /\bb?wallet\s*x\b/gi,
  /\bverified\b/gi,
  /\bofficial\b/gi,
  /\b(admin|support|staff|moderator)\b/gi,
  /[\u2713\u2714\u2705\u2611\u{1F512}\u{1F6E1}]/gu,
];

/** A name as typed → what the server stores ('' = nothing usable, e.g. "Anonymous" or "@bwalletx"). */
export const cleanDisplayName = (raw: string | null | undefined): string => {
  let s = String(raw ?? '')
    .normalize('NFC')
    .replace(NAME_CONTROL_RE, '');
  for (const re of NAME_IMPERSONATE_RES) s = s.replace(re, ' ');
  s = s
    .replace(/[<>]/g, '')
    .replace(/[([{]\s*[)\]}]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—·|:,.]+|[\s\-–—·|:,.]+$/g, '')
    .trim();
  if (NAME_PLACEHOLDER_RE.test(s)) return '';
  return Array.from(s).slice(0, DISPLAY_NAME_MAX).join('').trim();
};

/** The alias as a name: "mike" → "Mike". */
export const defaultDisplayName = (alias: string): string => {
  const base = String(alias || '')
    .split('@')[0]
    .replace(/\.(x|gmail|github|linkedin)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : '';
};

/** Set this wallet's display name on every one of its paymails (signed). Returns the name as stored. */
export const setDisplayName = async (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
  name: string,
): Promise<string> => {
  if (!paymailEnabled()) throw new Error('Paymail is not configured');
  const clean = cleanDisplayName(name);
  if (!clean) throw new Error('Type a name (letters, not a paymail)');
  const j = await postJson(f, api('set-name'), await signRequest(wallet, 'set-name', { name: clean }));
  return String(j.name ?? clean);
};

/** The public display name of one of our paymails ('' when unknown). Never throws. */
export const fetchDisplayName = async (f: Fetch, paymail: string): Promise<string> => {
  if (!paymailEnabled() || !paymail) return '';
  try {
    const r = await f(`${api('profile')}/${encodeURIComponent(paymail)}`);
    if (!r.ok) return '';
    const j = await r.json().catch(() => null);
    return cleanDisplayName(typeof j?.name === 'string' ? j.name : '');
  } catch {
    return '';
  }
};

let bindFlight: Promise<number> | null = null;
/**
 * Sign the binding for every name of this wallet that isn't signed by it yet (docs/NAME-BINDINGS.md). Silent:
 * it signs only "my name -> my key", which any wallet then checks before paying. Returns how many it signed.
 */
export const bindMyNames = (
  f: Fetch,
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
  identityKey: string,
): Promise<number> => {
  if (!paymailEnabled()) return Promise.resolve(0);
  if (bindFlight) return bindFlight;
  bindFlight = (async () => {
    const { checkBinding } = await import('./binding');
    let signed = 0;
    for (const n of await listPaymails(f, identityKey)) {
      const alias = aliasOf(n.paymail);
      const r = await f(api(`id/${alias}@${BWALLET_PAYMAIL_DOMAIN}`)).catch(() => null);
      const id = r?.ok
        ? ((await r.json().catch(() => null)) as { pubkey?: string; binding?: { seq?: number } } | null)
        : null;
      if (!id || String(id.pubkey ?? '').toLowerCase() !== identityKey.toLowerCase()) continue;
      if ((await checkBinding(alias, id.pubkey, id.binding)) === 'signed') continue;
      const seq = String((Number(id.binding?.seq) || 0) + 1);
      await postJson(f, api('bind'), await signRequest(wallet, 'bind', { alias, seq })).catch(() => undefined);
      signed++;
    }
    return signed;
  })().finally(() => {
    bindFlight = null;
  });
  return bindFlight;
};

let ordProofFlight: Promise<number> | null = null;
const ordPublishRefused = new Set<string>();
/**
 * b-Aware 102/250: payers refuse an ord address the host serves without its owner's signature (names.ts
 * UNSIGNED_ORD). Names registered before the proof existed, or from an older app, have none, so tokens to them would
 * be refused. On each name sync the owner's wallet signs its OWN ord address for every name of this wallet whose ord
 * answer is that address without a valid proof (a profile update of its own name: no fee, name and picture kept).
 * It never signs whatever the host serves: an address that isn't this account's is left alone. Returns how many.
 *
 * A name with NO ord address at all (the host answers 404 `no-ord-address`) gets this account's own address published,
 * with the proof, the same way (5 Dec 2026). Extra names (`names-add`, site/lib/paymailStore.js insertExtraAlias) are
 * stored without one, and a main name made from an extra name keeps that empty row, so `boase@` answered
 * no-ord-address and nobody could send tokens to it. Only names the lookup lists for this key are touched, and only
 * on that exact answer: a failed or unreadable lookup changes nothing.
 */
export const proveMyOrdAddress = (
  f: Fetch,
  wallet: NameSigner,
  ordAddress: string | undefined,
  at: { api: string; domain: string } = { api: BWALLET_PAYMAIL_API, domain: BWALLET_PAYMAIL_DOMAIN },
): Promise<number> => {
  if (!ordAddress || !at.api || !at.domain) return Promise.resolve(0);
  if (ordProofFlight) return ordProofFlight;
  const url = (path: string) => `${at.api}/api/paymail/${path}`;
  ordProofFlight = (async () => {
    const { checkOrdProof } = await import('./names');
    const { publicKey } = await wallet.getPublicKey({ identityKey: true });
    const r = await f(`${url('lookup')}?key=${publicKey}`).catch(() => null);
    const j = r?.ok ? ((await r.json().catch(() => null)) as { names?: { paymail?: unknown }[] } | null) : null;
    let signed = 0;
    for (const n of Array.isArray(j?.names) ? j.names : []) {
      if (typeof n?.paymail !== 'string' || !n.paymail) continue;
      const alias = aliasOf(n.paymail);
      const o = await f(url(`ord/${alias}@${at.domain}`)).catch(() => null);
      if (!o) continue;
      const ord = (await o.json().catch(() => null)) as {
        address?: unknown;
        ordProof?: unknown;
        error?: unknown;
      } | null;
      const missing = o.status === 404 && ord?.error === 'no-ord-address';
      if (!missing) {
        if (!o.ok || !ord || ord.address !== ordAddress) continue;
        if (ord.ordProof !== undefined && (await checkOrdProof(publicKey, ordAddress, ord.ordProof)) === 'ok') continue;
      }
      // A refused publish is tried once per session per name, not on every 150 s sync.
      const once = `${publicKey}:${alias}:${ordAddress}`;
      if (ordPublishRefused.has(once)) continue;
      const body = {
        ...(await signRequest(wallet, 'register', { alias, ordAddress })),
        ordProof: await signOrdProof(wallet, ordAddress),
      };
      if (
        await postJson(f, url('register'), body).then(
          () => true,
          () => false,
        )
      )
        signed++;
      else ordPublishRefused.add(once);
    }
    return signed;
  })().finally(() => {
    ordProofFlight = null;
  });
  return ordProofFlight;
};

/** Two-party handovers (docs/NAME-BINDINGS.md): the owner releases a name to a key; that key accepts. */
export type Handover = { alias: string; from_key: string; to_key: string; seq: number };

/** The name's current binding version (0 if never signed). */
export const bindingSeq = async (f: Fetch, alias: string): Promise<number> => {
  const r = await f(api(`id/${alias}@${BWALLET_PAYMAIL_DOMAIN}`)).catch(() => null);
  const j = r?.ok ? ((await r.json().catch(() => null)) as { binding?: { seq?: number } } | null) : null;
  return Number(j?.binding?.seq) || 0;
};

/** A version number no real name is near: one above it, in a server's answer, is never signed. */
const MAX_SERVED_SEQ = 2 ** 32;

export const releaseName = async (f: Fetch, wallet: NameSigner, alias: string, to: string): Promise<number> => {
  const release = async (seq: number) => {
    await postJson(f, api('handover-release'), await signRequest(wallet, 'release', { alias, to, seq: String(seq) }));
    return seq;
  };
  const seq = (await bindingSeq(f, alias)) + 1;
  try {
    return await release(seq);
  } catch (e) {
    // The name's record can be ahead of what is served (its last owner signed it): the server says where it is.
    const at = (e as { status?: number; seq?: unknown }).status === 409 ? Number((e as { seq?: unknown }).seq) : NaN;
    if (!Number.isSafeInteger(at) || at < seq || at > MAX_SERVED_SEQ) throw e;
    return release(at + 1);
  }
};

export const cancelRelease = async (f: Fetch, wallet: NameSigner, alias: string) =>
  postJson(f, api('handover-cancel'), await signRequest(wallet, 'release-cancel', { alias }));

/** Names offered to `key` and not yet accepted; null when the server couldn't be asked (not the same as "none"). */
export const handoversFor = async (f: Fetch, key: string): Promise<Handover[] | null> => {
  const r = await f(`${api('handovers-for')}?key=${key}`).catch(() => null);
  const j = r?.ok ? ((await r.json().catch(() => null)) as { handovers?: Handover[] } | null) : null;
  return Array.isArray(j?.handovers) ? j.handovers : null;
};

export const incomingHandovers = async (f: Fetch, key: string): Promise<Handover[]> =>
  (await handoversFor(f, key)) ?? [];

/**
 * The recipient's accept: its wallet signs the binding "this name → my key" at the release's seq. That signature is
 * the receipt. When names become 1Sat ordinals, sending the ordinal is the transfer and this same signature (asked
 * for on the same accept sheet, names/NameOfferSheet.tsx) is the recipient's binding (docs/NAME-BINDINGS.md).
 */
export const acceptHandover = async (
  f: Fetch,
  wallet: NameSigner,
  h: Handover,
  /** A social name (b0asex.x): the Continue with X / Google / GitHub sign-in as that exact account (server checks). */
  social?: { ticket: string; secret: string },
) =>
  postJson(f, api('handover-accept'), {
    ...(await signRequest(wallet, 'bind', { alias: h.alias, seq: String(h.seq) })),
    ...(social ? { social } : {}),
  });
