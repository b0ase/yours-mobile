import {
  checkBinding,
  checkForward,
  keyChange,
  trustCurrentKey,
  trustForwardSigner,
  trustedKeyFor,
  type BindingStatus,
} from './binding';
import { checkNameProof, followProofKey, PROOF_PROVIDERS, trustProofSub, UNKNOWN_KEY, type ProofCheck } from './proof';
import { ProtoWallet, Utils } from '@bsv/sdk';
import { SIGN_KEY_ID, SIGN_PROTOCOL, signedMessage } from './paymail';
import { AMOUNT_HINT, cleanRecipient, isMainnetAddress, looksLikeAmount } from './address';
import { BWALLET_PAYMAIL_API, BWALLET_PAYMAIL_DOMAIN, LEGACY_PAYMAIL_DOMAINS, SIBLING_PAYMAIL_DOMAINS } from './config';

/** Other domains every name answers on (legacy bwallet.space, sibling bmailx.com). Tolerates mocked config. */
const alsoOurs = (): string[] => [...(LEGACY_PAYMAIL_DOMAINS ?? []), ...(SIBLING_PAYMAIL_DOMAINS ?? [])];
import { isPlaceholderName } from './handlePrompt';
import { compressedKey, keyAddress, knownKeyLabel, parsePubKey, shortKey } from './pubkeyRecipient';
import { APP_NAME, STORE_BUILD } from '../storeBuild';
import { checkOpnsOnChain } from './opnsChain';
import { findRegisteredListing } from './opnsListing';

/**
 * "Send to a name": classify what the user typed in a recipient box and resolve it to
 * something upstream's send code already understands (a P2PKH address or a paymail).
 *
 *   1ABC…            → address (passed straight through)
 *   $boase           → our paymail boase@<BWALLET_PAYMAIL_DOMAIN> (or the legacy bwallet.space)
 *                      ONLY. Handles are bWalletX handles: never HandCash or any other
 *                      service (owner, 13 Oct 2026), else "No bWalletX user called $boase".
 *   $name@domain     → the paymail name@domain (explicit; flagged `external` if not ours)
 *   name@domain.tld  → paymail (bsvalias capability discovery; flagged `external` if not ours)
 *   satchmo          → our paymail satchmo@<BWALLET_PAYMAIL_DOMAIN> first, else the
 *                      OpNS name (1Sat on-chain name) → current owner address
 *
 * Every network call goes through an injectable fetch so tests can mock it.
 * Nothing here signs or broadcasts.
 */

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export type Parsed =
  | { kind: 'empty' }
  | { kind: 'address'; address: string }
  | { kind: 'handle'; handle: string }
  | { kind: 'paymail'; paymail: string }
  | { kind: 'opns'; name: string }
  | { kind: 'pubkey'; key: string; compressed: boolean }
  | { kind: 'invalid'; reason: string };

const PAYMAIL_RE = /^([a-z0-9._+-]{1,64})@([a-z0-9-]+(\.[a-z0-9-]+)+)$/i;
const HANDLE_RE = /^\$([a-z0-9_.-]{1,50})$/i;
// OpNS names: the covenant only accepts a-z, 0-9 and - (opns.md "Character set").
const OPNS_RE = /^[a-z0-9-]{1,64}$/i;

export const parseRecipient = (raw: string): Parsed => {
  const s = cleanRecipient(raw);
  if (!s) return { kind: 'empty' };
  if (isMainnetAddress(s)) return { kind: 'address', address: s };
  // A raw public key (send to any key, 24 Oct 2026): checked before names, since hex also fits the OpNS charset.
  const k = parsePubKey(s);
  if (k && 'error' in k) return { kind: 'invalid', reason: k.error };
  if (k) return { kind: 'pubkey', key: k.hex, compressed: k.compressed };
  // "$0.01" / "5" / "£1": an amount in the wrong box, never a $handle or OpNS name.
  if (looksLikeAmount(s)) return { kind: 'invalid', reason: AMOUNT_HINT };
  const h = s.match(HANDLE_RE);
  if (h) {
    const handle = h[1].toLowerCase();
    return { kind: 'handle', handle };
  }
  // `$name@domain` is a paymail with a `$` in front: accept it as the paymail.
  if (s.startsWith('$') && s.includes('@') && PAYMAIL_RE.test(s.slice(1))) {
    return { kind: 'paymail', paymail: s.slice(1).toLowerCase() };
  }
  if (s.startsWith('$')) return { kind: 'invalid', reason: 'Handles look like $name' };
  if (s.includes('@')) {
    return PAYMAIL_RE.test(s)
      ? { kind: 'paymail', paymail: s.toLowerCase() }
      : { kind: 'invalid', reason: 'Not a valid paymail' };
  }
  // Long base58-ish strings that failed address validation are mistyped addresses, not names.
  if (s.length >= 26 && /^[13mn][1-9A-HJ-NP-Za-km-z]+$/.test(s)) {
    return { kind: 'invalid', reason: 'Not a valid address' };
  }
  if (OPNS_RE.test(s)) return { kind: 'opns', name: s.toLowerCase() };
  return { kind: 'invalid', reason: 'Enter an address, $handle, paymail or name' };
};

export type Via = 'address' | 'p2p-paymail' | 'paymail-address' | 'opns-owner' | 'pubkey';

export const VIA_LABEL: Record<Via, string> = {
  address: 'Bitcoin address',
  'p2p-paymail': 'Paymail P2P (fresh derived address each payment)',
  'paymail-address': 'Paymail address',
  'opns-owner': 'OpNS name owner address',
  pubkey: "Public key (the key's plain address)",
};

export type Resolved = {
  input: string;
  /** What to hand upstream's send: a paymail (BSV P2P path) or an address. */
  target: string;
  targetKind: 'paymail' | 'address';
  via: Via;
  displayName?: string;
  avatar?: string;
  /** Paymail identity pubkey (pki) or OpNS-bound identity key, when known. */
  pubkey?: string;
  /** A bWalletX name's owner-signed binding to `pubkey` (names/binding.ts): signed, not yet signed, or bad. */
  nameBinding?: BindingStatus;
  /** This wallet already remembered a key for the typed name, and the one served now is it (or was handed on by it). */
  keyKnown?: boolean;
  /**
   * The typed bWalletX name is an explicit forward its owner's wallet set (a rename or a removed extra name):
   * payments go to this name (bare alias), whose binding `nameBinding` describes. Shown, never swapped silently.
   */
  forwardsTo?: string;
  /** The key that signed the followed forward (set only with `forwardsTo`); confirm() remembers it for the typed name. */
  forwardSigner?: string;
  /** The version (seq) of the typed name's own signed binding; unset for a forward or an unsigned name. */
  bindingSeq?: number;
  /** A provable name's provider-signed proof (names/proof.ts, docs PROVABLE-NAMES.md): set only for `name.gmail`. */
  nameProof?: ProofCheck;
  /** Where tokens (BSV-21 / ordinals) would go, if this name can receive them. */
  ordAddress?: string;
  /** A $name that wasn't ours but a lookalike is (0/o, 1/l/i): "did you mean $b0asey?" (12 Oct 2026). */
  didYouMean?: string;
  /**
   * The domain of an explicitly typed paymail that is NOT a bWalletX domain (e.g. "handcash.io").
   * Only ever set for a full name@domain the user typed; a $handle never resolves outside bWalletX.
   */
  external?: string;
  /** The ordinal address came with a valid signature by `pubkey` (checkOrdProof). False: an outside host's, unsigned. */
  ordVerified?: boolean;
  /** The ordinal address came with a proof that does NOT verify against `pubkey`: ordAddress is dropped. */
  ordProofBad?: boolean;
  /** Our host served an ordinal address with no owner signature at all (b-Aware 102/250): ordAddress is dropped. */
  ordUnsigned?: boolean;
  /** A raw public key exactly as typed (via 'pubkey'); `pubkey` holds its compressed form. */
  rawKey?: string;
  /**
   * OpNS only (opnsChain.ts): 'chain' = the owner output was checked on WhatsOnChain and against the 1sat name index;
   * 'index' = only the OpNS index's word (a check source couldn't be reached or doesn't know the name yet).
   */
  opnsChecked?: 'chain' | 'index';
  /** OpNS only: `pubkey` comes from an identity binding its key signed on the owner output, not an index string. */
  opnsKeySigned?: boolean;
};

export class ResolveError extends Error {}
/** Our paymail host answered that it has no such name (pki: 404). The only paymail failure a bare name may pass over. */
export class NoSuchPaymailError extends ResolveError {}
/** The paymail host gave no usable answer (network error, an error status, no paymail document): nothing about the name. */
export class PaymailUnreachableError extends ResolveError {}
/** A bare name refused because our paymail host couldn't be asked: it is never sent to OpNS instead. */
export const PAYMAIL_UNREACHABLE = (paymail: string) =>
  `Couldn't reach the paymail server for ${paymail}. Try again in a moment.`;

/**
 * The confirm-card line for an explicitly typed paymail outside bWalletX: the full paymail and its
 * domain, so it is never mistaken for a bWalletX handle ("boase@handcash.io — outside bWalletX").
 */
export const externalLabel = (r: Pick<Resolved, 'input' | 'external'>): string | undefined =>
  r.external ? `${r.input.replace(/^\$/, '').toLowerCase()} — outside ${APP_NAME}` : undefined;

/**
 * Whether an OpNS name is bound to a wallet (signed identity key, opns.idKey) or only held at an address.
 * Display only: Send still pays the holder's address either way (pay-to-name is a later stage).
 */
export const opnsBinding = (r: Pick<Resolved, 'via' | 'pubkey'>): 'bound' | 'unbound' | null =>
  r.via !== 'opns-owner' ? null : r.pubkey ? 'bound' : 'unbound';

export const SERVICES = {
  doh: 'https://dns.google.com/resolve',
  opnsApi: 'https://ordinals.gorillapool.io/api/opns',
  opnsOrigin: 'https://api.1sat.app/1sat/opns/origin',
  opnsMine: 'https://api.1sat.app/1sat/opns/mine',
  inscriptionLatest: 'https://ordinals.gorillapool.io/api/inscriptions',
};

// Response shapes we read (all fields optional: these are third-party servers).
type DohResponse = { Answer?: { type: number; data?: unknown }[] };
type BsvaliasDoc = { capabilities?: Capabilities };
type Fields = Record<string, unknown>;
type OpnsRecord = { owner?: unknown; outpoint?: unknown; origin?: unknown; map?: Fields };
type Outpoint = { outpoint?: unknown };
type Inscription = {
  owner?: unknown;
  outpoint?: unknown;
  spend?: unknown;
  data?: { map?: Fields };
};

const getJson = async <T>(f: Fetch, url: string, init?: RequestInit): Promise<T> => {
  const res = await f(url, init);
  if (!res.ok) throw new ResolveError(`HTTP ${res.status}`);
  return res.json();
};

const tryJson = async <T>(f: Fetch, url: string, init?: RequestInit): Promise<T | undefined> => {
  try {
    return await getJson<T>(f, url, init);
  } catch {
    return undefined;
  }
};

/** Like tryJson, and says how the server answered: its HTTP status, or 0 for no usable answer (network, bad JSON). */
const statusJson = async <T>(f: Fetch, url: string, init?: RequestInit): Promise<{ status: number; body?: T }> => {
  try {
    const res = await f(url, init);
    return res.ok ? { status: res.status, body: (await res.json()) as T } : { status: res.status };
  } catch {
    return { status: 0 };
  }
};

/** Our paymail server, which answers for every one of our domains. */
const OUR_PAYMAIL_HOSTS = new Set(
  ['pay.bwallet.space', BWALLET_PAYMAIL_API ? new URL(BWALLET_PAYMAIL_API).host : ''].filter(Boolean),
);
const OUR_PAYMAIL_DOMAINS = new Set(
  ['bwalletx.com', BWALLET_PAYMAIL_DOMAIN, ...LEGACY_PAYMAIL_DOMAINS, ...SIBLING_PAYMAIL_DOMAINS].filter(Boolean),
);

/** The SRV target discoverHost found for each paymail domain: capability URLs may point there too. */
const srvTargets = new Map<string, string>();

/** An IP literal, or a name that only means something on a private network. */
const privateHost = (hostname: string) => {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return (
    !h ||
    h.startsWith('[') ||
    h.includes(':') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ||
    /^(0x[0-9a-f]+|\d+)$/.test(h) ||
    !h.includes('.') ||
    /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa|arpa)$/.test(h)
  );
};

/**
 * A paymail capability URL for this alias, checked (b-Aware 26 Oct 2026, N3-5): it must be https on the paymail
 * domain itself or on its SRV target, never an IP address or a private host. A host's document can otherwise send the
 * wallet to http, to another site, or to something on the user's own network. Throws ResolveError when unsafe.
 */
export const fill = (tpl: string, alias: string, domain: string) => {
  const url = tpl.replace('{alias}', encodeURIComponent(alias)).replace('{domain.tld}', domain);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ResolveError(`${domain} gave a capability URL that is not a URL`);
  }
  const d = domain.toLowerCase();
  const host = u.host.toLowerCase();
  const srv = srvTargets.get(d);
  const ok =
    host === d ||
    host.endsWith(`.${d}`) ||
    (!!srv && host === srv) ||
    // Our own names are served by our paymail host (bwalletx.com has no SRV record; its document points there).
    (OUR_PAYMAIL_DOMAINS.has(d) && OUR_PAYMAIL_HOSTS.has(host));
  if (u.protocol !== 'https:' || u.username || u.password || privateHost(u.hostname) || !ok)
    throw new ResolveError(`${domain} gave an unsafe capability URL`);
  return u.toString();
};

/** bsvalias host via SRV (handcash.io → cloud.handcash.io), else the domain itself. */
export const discoverHost = async (f: Fetch, domain: string): Promise<string> => {
  const dns = await tryJson<DohResponse>(f, `${SERVICES.doh}?name=_bsvalias._tcp.${domain}&type=SRV`);
  const ans = dns?.Answer?.find((a) => a.type === 33);
  if (ans?.data) {
    const parts = String(ans.data).trim().split(/\s+/);
    const host = parts[3]?.replace(/\.$/, '');
    const port = parts[2];
    if (host && !privateHost(host)) {
      const target = (port && port !== '443' ? `${host}:${port}` : host).toLowerCase();
      srvTargets.set(domain.toLowerCase(), target);
      return target;
    }
  }
  return domain;
};

export type Capabilities = Record<string, string | boolean>;

export const getCapabilities = async (f: Fetch, domain: string): Promise<Capabilities> => {
  const host = await discoverHost(f, domain);
  let doc = await tryJson<BsvaliasDoc>(f, `https://${host}/.well-known/bsvalias`);
  if (!doc?.capabilities && host !== domain)
    doc = await tryJson<BsvaliasDoc>(f, `https://${domain}/.well-known/bsvalias`);
  if (!doc?.capabilities) throw new PaymailUnreachableError(`${domain} doesn't host paymail`);
  return doc.capabilities as Capabilities;
};

// bsvalias BRFC ids.
export const CAP = {
  pki: 'pki',
  paymentDestination: 'paymentDestination',
  publicProfile: 'f12f968c92d6',
  p2pDestination: '2a40af698840',
  receiveBeef: '5c55a7fdb7bb',
} as const;

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/** 1Sat paymail ordinal-receive capability (`ordAddress`); any url-valued key naming "ord". */
export const ordCapability = (caps: Capabilities): string | undefined =>
  str(caps.ordAddress) ??
  Object.entries(caps)
    .find(([k, v]) => /ord/i.test(k) && str(v))?.[1]
    ?.toString();

export const scriptToAddress = (hex: string): string | undefined => {
  const m = hex.match(/^76a914([0-9a-f]{40})88ac$/i);
  return m ? Utils.toBase58Check(Utils.toArray(m[1], 'hex'), [0]) : undefined;
};

/**
 * The bare target alias of a forward our host declared for `alias` ({from, to} paymails), or undefined. Only a
 * forward FROM the typed name to a different name has the right shape. This is the SHAPE only and says nothing about
 * trust: the host's word is not enough. resolvePaymail follows a forward only after checkForward (owner signature).
 */
export const forwardTarget = (alias: string, fw: unknown): string | undefined => {
  if (!fw || typeof fw !== 'object') return undefined;
  const f = fw as { from?: unknown; to?: unknown };
  const from = String(f.from ?? '')
    .split('@')[0]
    .toLowerCase();
  const to = String(f.to ?? '')
    .split('@')[0]
    .toLowerCase();
  if (!from || !to || from !== alias.toLowerCase() || to === from || !/^[a-z0-9._-]{1,64}$/.test(to)) return undefined;
  return to;
};

type KeyFields = Pick<Resolved, 'via' | 'pubkey' | 'opnsChecked' | 'opnsKeySigned'>;

/**
 * An OpNS name whose `pubkey` is only the index's opns.idKey string: not an identity binding its key signed on the
 * owner output that was checked on chain. Such a key is shown (opnsTrustLabel) but never acted on (b-Aware
 * opns-indexer: the spec wants opns.idKey bound by a signature the wallet checks).
 */
export const opnsKeyUnverified = (r: KeyFields): boolean =>
  r.via === 'opns-owner' && !!r.pubkey && !(r.opnsChecked === 'chain' && r.opnsKeySigned);

/**
 * The identity key a resolved name may be acted on with (call it, verify a caller, save it as a friend, hand it a
 * name, pin it): `pubkey`, except an OpNS key that only the index vouches for (opnsKeyUnverified), which gives none.
 */
export const trustedKey = (r: KeyFields): string | undefined => (opnsKeyUnverified(r) ? undefined : r.pubkey);

/** Why an OpNS key that only the index vouches for can't be used to call, save or hand a name to. */
export const OPNS_KEY_UNVERIFIED = (name: string) =>
  `${name}'s wallet key comes only from the OpNS index and is not signed on chain, so it can't be used here yet.`;

/**
 * Remember the paid key for the typed name and, for a followed forward, who signed it (only that key may forward the
 * name next time). Used by NameInput's confirm() and by its "I've checked with them: trust the new wallet" override.
 */
export const trustResolvedKey = (
  r: Pick<
    Resolved,
    | 'input'
    | 'pubkey'
    | 'forwardsTo'
    | 'forwardSigner'
    | 'via'
    | 'opnsChecked'
    | 'opnsKeySigned'
    | 'bindingSeq'
    | 'nameProof'
  >,
) => {
  // An OpNS key is remembered only when checked on chain and signed by that key, never on the index's word alone.
  const key = trustedKey(r);
  if (!key) return;
  const typed = r.input.replace(/^\$/, '').split('@')[0];
  trustCurrentKey(typed, key, r.forwardsTo ? undefined : r.bindingSeq);
  if (r.forwardsTo && r.forwardSigner) trustForwardSigner(typed, r.forwardSigner);
  // proofKeyOverride's stop: accept this key for the name the proof was checked for (a forward's target).
  const p = r.nameProof;
  // Its time floor is now: an older token for another key can't take the name back (fifth review).
  if (p?.status === 'unchecked' && p.overridable && p.alias) followProofKey(p.alias, key, p.seq);
};

/**
 * Remember the provider account that proves the name (on a confirmed payment, or "trust the new account"), under the
 * name the proof was checked for: a forward's target, not the typed name.
 */
export const trustProvenAccount = (r: Pick<Resolved, 'input' | 'nameProof'>) => {
  const p = r.nameProof;
  if (!p?.sub) return;
  trustProofSub(p.alias ?? r.input.replace(/^\$/, '').split('@')[0], p.sub);
};

/**
 * "boase@ forwards to b0asex@ (same owner)": the confirm-card line for a forwarded bWalletX name. `forwardsTo` is set
 * only from a forward the typed name's owner signed, so "same owner" is said only when that signature verified AND the
 * wallet lets the payment proceed. A refused resolve (key changed, name mismatch, bad proof) shows the refusal alone.
 */
export const forwardLabel = (r: Resolved, asset: Parameters<typeof destinationFor>[1] = 'bsv'): string | undefined => {
  // Only beside a destination this send can actually pay (the same check the card refuses on).
  if (!r.forwardsTo || !destinationFor(r, asset).ok) return undefined;
  const from = r.input.replace(/^\$/, '').split('@')[0].toLowerCase();
  return `${from}@ forwards to ${r.forwardsTo}@ (same owner)`;
};

/**
 * What a signed name's line says. The first time, the signature only shows that the name and the key it gives now
 * belong together, so it says that and no more; once the payer has used or trusted that key, it says it is the same one.
 */
export const signedLabel = (
  r: Pick<Resolved, 'nameBinding' | 'keyKnown' | 'forwardsTo'>,
): { known: boolean; text: string } | undefined => {
  if (r.nameBinding !== 'signed') return undefined;
  const known = r.keyKnown === true;
  const as = r.forwardsTo ? ` as ${r.forwardsTo}@` : '';
  return {
    known,
    text: known
      ? `Signed${as}, and it matches the key you know for this name`
      : `First time here: signed${as} by the key this name gives now. Check with them before a large amount`,
  };
};

export const resolvePaymail = async (f: Fetch, paymail: string, input = paymail): Promise<Resolved> => {
  const [alias, domain] = paymail.split('@');
  const caps = await getCapabilities(f, domain);
  const r: Partial<Resolved> = { input };
  // An optional capability with an unsafe URL is skipped, like one that doesn't answer.
  const capJson = <T>(tpl: string, init?: RequestInit): Promise<T | undefined> =>
    capAnswer<T>(tpl, init).then((a) => a.body);
  const capAnswer = <T>(tpl: string, init?: RequestInit): Promise<{ status: number; body?: T }> => {
    let url: string;
    try {
      url = fill(tpl, alias, domain);
    } catch {
      return Promise.resolve({ status: 0 });
    }
    return statusJson<T>(f, url, { ...init, redirect: 'error' });
  };
  if (!isOurDomain(domain)) r.external = domain.toLowerCase();

  const prof = str(caps[CAP.publicProfile]);
  if (prof) {
    const p = await capJson<Fields>(prof);
    // "Anonymous" / "Account 1" from an old profile is no name: the UI shows the paymail instead.
    r.displayName = str(p?.name) && !isPlaceholderName(str(p?.name)) ? str(p?.name) : undefined;
    r.avatar = str(p?.avatar);
  }
  const pki = str(caps[CAP.pki]);
  if (pki) {
    const { status: pkiStatus, body: id } = await capAnswer<
      Fields & { binding?: unknown; forward?: unknown; proof?: unknown }
    >(pki);
    r.pubkey = str(id?.pubkey);
    // Our names carry the owner's signed binding: check it here rather than trust our server.
    if (!r.external && r.pubkey) {
      // Only a forward the typed name's owner signed (and that hasn't expired) counts; an unsigned one is ignored and
      // the typed name's own binding is checked against the served key below, so a mismatch refuses.
      const fw = await checkForward(alias, id?.forward, forwardTarget);
      const to = fw?.to;
      if (fw) {
        r.forwardsTo = fw.to;
        r.forwardSigner = fw.signer;
      }
      // A forward's binding is the target's: check it against the target name, never the typed one.
      const boundTo = to ?? alias;
      const servedFor = String((id?.binding as { alias?: unknown } | undefined)?.alias ?? '').toLowerCase();
      const status =
        servedFor && servedFor !== boundTo.toLowerCase()
          ? 'mismatch'
          : await checkBinding(boundTo, r.pubkey, id?.binding);
      const served = id?.binding as { handover?: { from?: string }; seq?: number } | undefined;
      const from = served?.handover?.from;
      // The binding's version counts only for the typed name's own binding (a forward's is the target's).
      if (status === 'signed' && !to && Number.isInteger(served?.seq)) r.bindingSeq = served?.seq;
      // The key-change stop stays on the TYPED name: a forward never resets what this wallet remembers for it.
      r.nameBinding = status === 'mismatch' ? status : keyChange(alias, r.pubkey, status, from, r.bindingSeq);
      r.keyKnown = r.nameBinding === 'signed' && !!trustedKeyFor(alias); // keyChange stops on any other key
      // Provable names: the provider's own signature says which wallet this name belongs to; checked here.
      // A forward's proof is the target's (the server serves the target row), so check it against the target.
      // Its binding version (and handover signer) goes with it, only when that binding checked out: the kept proven key
      // follows a signed handover and never moves back to an older version.
      const proofBinding = status === 'signed' ? { seq: served?.seq, handoverFrom: from } : {};
      r.nameProof = (await checkNameProof(f, boundTo, r.pubkey, id?.proof, proofBinding)) ?? undefined;
    }
    // Our host only pays names it knows (pki answers with a key). Without this an unknown alias resolved as payable
    // and failed later at send time as "the paymail host answered 404" (owner, 25 Oct 2026: bwalletx@bwalletx.com).
    // Only our host's 404 says the name isn't ours (b-Aware, 8 Dec 2026); a network error, an error status or an
    // answer with no key is our host not answering, never "no such user".
    if (!r.external && !r.pubkey)
      throw pkiStatus === 404
        ? new NoSuchPaymailError(noSuchUser(paymail.toLowerCase()))
        : new PaymailUnreachableError(PAYMAIL_UNREACHABLE(paymail.toLowerCase()));
  }

  const ord = ordCapability(caps);
  if (ord) {
    const o = await capJson<Fields & { ordProof?: unknown }>(ord);
    const address = str(o?.address);
    if (address) {
      // b_feedback 67, b-Aware 102/250: the host could swap the address. On our names (key pinned by the owner's
      // signed binding) use it only with the key owner's signature over it; a missing one is refused like a bad one
      // (fail closed). An outside host also serves the key a proof is checked against, so a proof proves nothing
      // there and none serves one: its address is kept as 'unverified' (the pay sheet says so), as for BSV.
      const proof = o?.ordProof === undefined ? 'none' : await checkOrdProof(r.pubkey, address, o.ordProof);
      if (proof === 'bad') r.ordProofBad = true;
      else if (proof === 'none' && !r.external) r.ordUnsigned = true;
      else {
        r.ordAddress = address;
        r.ordVerified = proof === 'ok';
      }
    }
  }

  // Prefer P2P (BRC-29-style per-payment outputs) — upstream sendBsv handles it natively.
  const p2p = str(caps[CAP.p2pDestination]);
  if (p2p && (str(caps[CAP.receiveBeef]) || str(caps['5f1323cddf31']))) {
    return { ...r, target: paymail, targetKind: 'paymail', via: 'p2p-paymail' } as Resolved;
  }
  // Fallback: basic address resolution (some servers require a signed request; try unsigned). Not for our own names: our
  // host always gives an address the wallet can check against the name's signed key, so one it can't check, offered in
  // its place, is never paid.
  const pd = str(caps[CAP.paymentDestination]);
  if (pd && r.external) {
    const out = await capJson<{ output?: string }>(pd, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderHandle: 'bwallet@bwallet', dt: new Date().toISOString(), purpose: 'payment' }),
    });
    const address = out?.output ? scriptToAddress(out.output) : undefined;
    if (address) return { ...r, target: address, targetKind: 'address', via: 'paymail-address' } as Resolved;
  }
  if (r.pubkey === undefined && !prof) throw new ResolveError(`${paymail} not found`);
  throw new ResolveError(`${paymail} can't receive payments`);
};

export const resolveOpns = async (f: Fetch, name: string): Promise<Resolved> => {
  // Primary: GorillaPool OpNS index (owner + MAP, incl. opns.idKey).
  const rec = await tryJson<OpnsRecord>(f, `${SERVICES.opnsApi}/${encodeURIComponent(name)}`);
  let owner = str(rec?.owner);
  let pubkey = str(rec?.map?.['opns.idKey']);
  let outpoint = str(rec?.outpoint);
  let origin = str(rec?.origin);
  if (!owner) {
    // Fallback: 1sat-stack origin → latest inscription location.
    const o = await tryJson<Outpoint>(f, `${SERVICES.opnsOrigin}/${encodeURIComponent(name)}`);
    origin = str(o?.outpoint);
    if (!origin) throw new ResolveError(`No one has the name "${name}"`);
    const latest = await tryJson<Inscription>(
      f,
      `${SERVICES.inscriptionLatest}/${origin.replace('.', '_')}/latest?script=false`,
    );
    owner = str(latest?.owner);
    outpoint = str(latest?.outpoint);
    pubkey ??= str(latest?.data?.map?.['opns.idKey']);
    if (!owner) throw new ResolveError(`Couldn't locate the owner of "${name}"`);
  }
  // One index's answer is not enough (b-Aware opns-indexer): check the coin and the name on other sources.
  const check = await checkOpnsOnChain(f, { name, owner, outpoint, origin, idKey: pubkey });
  if (check.status === 'refused') throw new ResolveError(check.reason);
  return {
    input: name,
    target: owner,
    targetKind: 'address',
    via: 'opns-owner',
    displayName: name,
    pubkey: check.idKey,
    ordAddress: owner,
    opnsChecked: check.status,
    opnsKeySigned: check.keySigned,
  };
};

/**
 * The confirm-card line under a bound OpNS name. "Verified on chain" only when the owner output was checked on
 * other sources AND the key is a binding its key signed there; anything less is "From the OpNS name list".
 */
export const opnsTrustLabel = (
  r: Pick<Resolved, 'via' | 'pubkey' | 'opnsChecked' | 'opnsKeySigned'>,
): { verified: boolean; text: string } | undefined => {
  if (opnsBinding(r) !== 'bound') return undefined;
  const key = shortKey(r.pubkey ?? '');
  return r.opnsChecked === 'chain' && r.opnsKeySigned
    ? { verified: true, text: `Verified on chain · bound to ${key}` }
    : { verified: false, text: `From the OpNS name list · bound to ${key} (not checked on chain)` };
};

/**
 * A bare name: our own paymail (name@<domain>) first, then OpNS. Inside bWallet people see each
 * other's paymail without the domain, so typing what you see must reach the same person.
 * Only our host's definite "no such name" (NoSuchPaymailError) moves on to OpNS (b-Aware, 8 Dec 2026): when the host
 * can't be reached or answers with an error, the payment is refused, never sent to whoever holds the OpNS name. Any
 * other failure about the paymail (a changed key, no way to receive) is refused with its own reason.
 */
export const resolveBareName = async (
  f: Fetch,
  name: string,
  domain: string = BWALLET_PAYMAIL_DOMAIN,
): Promise<Resolved> => {
  if (domain && PAYMAIL_RE.test(`${name}@${domain}`)) {
    const paymail = `${name}@${domain}`;
    try {
      return await resolvePaymail(f, paymail, name);
    } catch (e) {
      if (!(e instanceof NoSuchPaymailError)) {
        if (e instanceof ResolveError && !(e instanceof PaymailUnreachableError)) throw e;
        throw new PaymailUnreachableError(PAYMAIL_UNREACHABLE(paymail.toLowerCase()));
      }
      /* not one of ours → OpNS */
    }
  }
  return resolveOpns(f, name);
};

/** A bWalletX paymail domain: the configured one (bwalletx.com), a sibling (bmailx.com) or a legacy one (bwallet.space). */
export const isOurDomain = (d: string, domain: string = BWALLET_PAYMAIL_DOMAIN) => {
  const x = d.toLowerCase();
  return (!!domain && x === domain.toLowerCase()) || alsoOurs().includes(x);
};

export const noSuchUser = (input: string) => `No ${APP_NAME} user called ${input}`;

/**
 * A `$name` is a bWalletX handle and nothing else (owner, 13 Oct 2026): name@<domain> (bwalletx.com),
 * then the legacy bwallet.space. It NEVER falls back to HandCash or any other service: a newcomer
 * would think handles are universal and pay a stranger. Ours only counts when the server knows the
 * alias (pki answers with a key). Unknown → a lookalike of ours ("did you mean"), else noSuchUser.
 */
export const resolveHandle = async (
  f: Fetch,
  p: { handle: string },
  domain: string = BWALLET_PAYMAIL_DOMAIN,
): Promise<Resolved> => {
  const input = `$${p.handle}`;
  const domains = [...new Set([domain.toLowerCase(), ...LEGACY_PAYMAIL_DOMAINS].filter(Boolean))];
  for (const d of domains) {
    if (!PAYMAIL_RE.test(`${p.handle}@${d}`)) continue;
    try {
      const ours = await resolvePaymail(f, `${p.handle}@${d}`, input);
      if (ours.pubkey) {
        const { external: _ours, ...rest } = ours; // our own domain, whatever the build calls it
        return rest;
      }
    } catch {
      /* not at this domain → next */
    }
  }
  const didYouMean = domain ? await ourLookalike(f, p.handle, domain) : undefined;
  if (didYouMean) throw new ResolveError(`${noSuchUser(input)}. Did you mean ${didYouMean}?`);
  throw new ResolveError(noSuchUser(input));
};

/** Swaps people mix up when reading a handle: 0↔o, 1↔l, 1↔i. Single swaps only, at most 8. */
export const lookalikes = (handle: string): string[] => {
  const swap: Record<string, string[]> = { '0': ['o'], o: ['0'], '1': ['l', 'i'], l: ['1'], i: ['1'] };
  const out = new Set<string>();
  for (let i = 0; i < handle.length && out.size < 8; i++)
    for (const r of swap[handle[i]] ?? []) out.add(handle.slice(0, i) + r + handle.slice(i + 1));
  out.delete(handle);
  return [...out];
};

/** The first lookalike of `handle` that IS one of our names, as `$name`, or undefined. */
export const ourLookalike = async (f: Fetch, handle: string, domain: string): Promise<string | undefined> => {
  const found = await Promise.all(
    lookalikes(handle).map(async (h) => {
      try {
        // Only "does our server know this alias" (pki answers with a key); payment capabilities don't matter here.
        const pki = str((await getCapabilities(f, domain))[CAP.pki]);
        const key = pki
          ? str((await tryJson<Fields>(f, fill(pki, h, domain), { redirect: 'error' }))?.pubkey)
          : undefined;
        return key ? `$${h}` : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return found.find(Boolean);
};

/** A raw public key: shown as "Public key 04678a…1d5f" (or its known label), paying the key's own P2PKH address. */
export const resolvePubKey = (key: string): Resolved => {
  const address = keyAddress(key);
  return {
    input: key,
    target: address,
    targetKind: 'address',
    via: 'pubkey',
    displayName: knownKeyLabel(key) ?? `Public key ${shortKey(key)}`,
    pubkey: compressedKey(key),
    rawKey: key,
    ordAddress: address,
  };
};

export const resolveRecipient = async (
  f: Fetch,
  p: Parsed,
  domain: string = BWALLET_PAYMAIL_DOMAIN,
): Promise<Resolved> => {
  switch (p.kind) {
    case 'address':
      return { input: p.address, target: p.address, targetKind: 'address', via: 'address', ordAddress: p.address };
    case 'pubkey':
      return resolvePubKey(p.key);
    case 'handle':
      return resolveHandle(f, p, domain);
    case 'paymail':
      return resolvePaymail(f, p.paymail);
    case 'opns':
      return resolveBareName(f, p.name, domain);
    default:
      throw new ResolveError(p.kind === 'invalid' ? p.reason : 'Enter a recipient');
  }
};

export const TOKENS_UNSUPPORTED = "This name can't receive tokens";

/** The host served an ordinal address its key owner didn't sign. */
export const BAD_ORD_PROOF =
  "This name's ordinal address isn't signed by its owner's key, so it may have been swapped. Not sending tokens to it.";

/**
 * b-Aware 102/250: our host served a name's ordinal address with NO owner signature. Tokens, NFTs and names are never
 * sent to it (fail closed): the host alone could have swapped in anyone's address. A typed 1… address still works.
 * (An outside host's unsigned address is used, marked 'unverified': see resolvePaymail.)
 */
export const UNSIGNED_ORD = `This name's ordinals address isn't signed by its owner, so ${APP_NAME} can't be sure it's theirs. Not sending tokens to it. Ask them for their ordinals address (1…) and send to that instead.`;

/** Shown on the pay sheet when bWalletX can't check the destination against the payee's key. */
export const NOT_VERIFIED_NOTE = `Not verified: this name's host doesn't let ${APP_NAME} check the payment address against the owner's key.`;

/** "ord" proof (paymail.ts signOrdProof) by `pubkey` over `address`: ok, bad, or none (nothing to check against). */
export const checkOrdProof = async (
  pubkey: string | undefined,
  address: string,
  proof: unknown,
): Promise<'ok' | 'bad' | 'none'> => {
  const p = proof as { timestamp?: unknown; signature?: unknown } | null;
  if (!p || typeof p !== 'object') return 'bad';
  if (!pubkey || typeof p.timestamp !== 'string' || typeof p.signature !== 'string') return 'bad';
  try {
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(
        signedMessage('ord', { ordAddress: address, identityKey: pubkey, timestamp: p.timestamp }),
        'utf8',
      ),
      signature: Utils.toArray(p.signature, 'hex'),
      protocolID: SIGN_PROTOCOL,
      keyID: SIGN_KEY_ID,
      counterparty: pubkey,
    });
    return valid ? 'ok' : 'bad';
  } catch {
    return 'bad';
  }
};

/**
 * Whether the destination a send will use is checked against the payee's key: P2P paymail outputs are re-derived
 * at send time (utils/paymailDestination.ts), which only our host supports; token sends need a signed ord address
 * (on our names an unsigned or badly signed one is refused by destinationFor; an outside host's is 'unverified').
 * 'unverified' puts NOT_VERIFIED_NOTE on the pay sheet; null means there's nothing a host could swap.
 */
export const destinationCheck = (
  r: Pick<Resolved, 'via' | 'external' | 'ordVerified'>,
  asset: 'bsv' | 'token',
): 'verified' | 'unverified' | null => {
  if (r.via !== 'p2p-paymail' && r.via !== 'paymail-address') return null;
  if (asset === 'token') return r.ordVerified ? 'verified' : 'unverified';
  if (r.via === 'paymail-address') return 'unverified';
  return r.external ? 'unverified' : 'verified';
};

/** Pick the destination for a send. Tokens only go to a name with an ordinal-receive address. */
/**
 * "No binding, no payment" (OpNS docs; BWALLETX-MEDIA-SPEC §6.4): an OpNS name pays only once its holder has
 * published a binding to their identity key. Never fall back to whoever holds the name ordinal right now: a
 * sold, listed or never-published name would silently take the money.
 */
export const UNBOUND_NAME =
  "This name can't receive payments yet. Ask its owner to publish it, or pay their address instead.";

/** A bWalletX name whose served key doesn't match its owner's signed binding: never pay it. */
export const BAD_BINDING =
  "This name's signed binding doesn't match its key, so it may have been changed without its owner. Not paying it.";

/**
 * Our host answered the typed name with a different name's binding and no forward (28 Oct 2026: boase@ came back
 * as b0asex@). Nothing shows the typed name's owner chose that wallet, so it is never paid; no "Pay anyway".
 */
export const NAME_MISMATCH = `This name isn't set up in ${APP_NAME}: the server answered with a different name's wallet, and its owner hasn't signed this name or set it to forward. Not paying it. Ask them for their exact name.`;

/** Shown under a bWalletX name whose owner hasn't signed its binding yet. Payable: the key is still remembered. */
export const UNSIGNED_NOTE = `Not signed by its owner yet: ${APP_NAME} can't prove the owner chose this wallet. If it's a large amount, check the name with them first.`;

/** BRC-169 4.4: the name points to a different key than before, with no signed handover. */
export const KEY_CHANGED =
  "This name now points to a different wallet than before, and its owner didn't sign a handover. Not paying it.";

/** A provable name (name.gmail) whose provider-signed proof is missing, doesn't check out, or names a new account. */
export const proofRefusal = (r: Pick<Resolved, 'nameProof'>): string | undefined => {
  const p = r.nameProof;
  if (!p || p.status === 'proven' || p.status === 'unproven') return undefined;
  const who = p.provider === 'github' ? 'GitHub' : PROOF_PROVIDERS[p.provider].label;
  if (p.status === 'missing')
    return `This name has no proof from ${who}, so it may not belong to who it says. Not paying it.`;
  if (p.status === 'sub-changed')
    return `This name is now proven by a different ${who} account than before. Not paying it.`;
  if (p.status === 'unchecked' && p.reason === UNKNOWN_KEY)
    return `This name's ${who} proof is signed with a key this wallet never saw ${who} publish, so it can't be checked. Not paying it.`;
  if (p.status === 'unchecked') return `This version of ${APP_NAME} can't check ${who} proofs. Not paying it.`;
  return `This name's proof from ${who} doesn't check out, so it may have been moved without its owner. Not paying it.`;
};

/**
 * A name this wallet saw proven before it kept the proven wallet key (before this update), whose proof is now signed
 * by a provider key it never saw published (e.g. one rotated out before this wallet kept its own copy): Send stops,
 * and like a key change (BRC-169 4.4) the payer may deliberately get through after checking with the person. The
 * override trusts the served key for the proven name (trustResolvedKey), after which it pays as unproven, with no
 * badge. Not offered for any other stop, nor for a name whose proven key this wallet kept (second review, finding 1).
 */
export const proofKeyOverride = (r: Pick<Resolved, 'pubkey' | 'nameBinding' | 'nameProof'>): boolean =>
  !!r.pubkey &&
  r.nameProof?.status === 'unchecked' &&
  r.nameProof.reason === UNKNOWN_KEY &&
  !!r.nameProof.overridable &&
  r.nameBinding !== 'bad' &&
  r.nameBinding !== 'mismatch' &&
  // A key change has its own override, which trusts the same key (and the proof key too: trustResolvedKey).
  r.nameBinding !== 'changed';

/** Why nothing shows that this name's owner chose the key or address it answers with, or undefined. */
const bindingRefusal = (r: Pick<Resolved, 'nameBinding' | 'nameProof'>): string | undefined => {
  if (r.nameBinding === 'bad') return BAD_BINDING;
  if (r.nameBinding === 'mismatch') return NAME_MISMATCH;
  if (r.nameBinding === 'changed') return KEY_CHANGED;
  return proofRefusal(r);
};

/**
 * The wallet key a name is acted on with, lowercased: called, saved as a friend, paid a wage or a door ticket, mailed,
 * sent an offer or handed a name. Refuses (throws the words to show) what Send refuses, and an OpNS key only the index
 * vouches for. Every feature takes a name's key from here, never `pubkey` itself. '' when the name has no key.
 */
export const identityKeyOf = (
  r: Pick<Resolved, 'input' | 'via' | 'pubkey' | 'opnsChecked' | 'opnsKeySigned' | 'nameBinding' | 'nameProof'>,
): string => {
  if (opnsKeyUnverified(r)) throw new ResolveError(OPNS_KEY_UNVERIFIED(r.input));
  const refused = bindingRefusal(r);
  if (refused) throw new ResolveError(refused.replace('Not paying it.', 'Not using it.'));
  const key = (r.pubkey ?? '').toLowerCase();
  return /^0[23][0-9a-f]{64}$/.test(key) ? key : '';
};

export const destinationFor = (
  r: Resolved,
  asset: 'bsv' | 'token',
): { ok: true; to: string } | { ok: false; error: string } => {
  if (opnsBinding(r) === 'unbound') return { ok: false, error: UNBOUND_NAME };
  const refused = bindingRefusal(r);
  if (refused) return { ok: false, error: refused };
  if (asset === 'bsv') return { ok: true, to: r.target };
  if (r.ordProofBad) return { ok: false, error: BAD_ORD_PROOF };
  if (r.ordUnsigned) return { ok: false, error: UNSIGNED_ORD };
  if (r.ordAddress) return { ok: true, to: r.ordAddress };
  return { ok: false, error: TOKENS_UNSUPPORTED };
};

export type Availability =
  | {
      status: 'taken';
      name: string;
      owner?: string;
      origin: string;
      listing?: { outpoint: string; price: number; seller?: string };
    }
  | { status: 'available'; name: string; mineFrom?: string }
  | { status: 'invalid'; name: string; reason: string };

/**
 * Read-only OpNS availability: origin exists → taken; else the mine tree's nearest parent.
 * For sale? (queue item 31) The 1Sat order book, searched for this exact name, keeping only a listing whose coin is
 * the registered name (opnsListing.ts isRegisteredListing, the rule the buy itself checks). GorillaPool's latest
 * inscription carried no listing price for names listed there (haven, 0.6 BSV, read as just "taken"). An order book
 * that can't be read leaves the name taken without a Buy.
 */
export const checkOpnsAvailability = async (
  f: Fetch,
  raw: string,
  store: boolean = STORE_BUILD,
): Promise<Availability> => {
  const name = raw.trim().toLowerCase().replace(/^@/, '');
  if (!OPNS_RE.test(name)) return { status: 'invalid', name, reason: 'Letters, numbers and - only' };
  const o = await tryJson<Outpoint>(f, `${SERVICES.opnsOrigin}/${encodeURIComponent(name)}`);
  const originOutpoint = str(o?.outpoint);
  if (originOutpoint) {
    // A store build never learns of a listing: a taken name is just taken there (no price, no Buy, no market call).
    const [rec, latest, listed] = await Promise.all([
      tryJson<OpnsRecord>(f, `${SERVICES.opnsApi}/${encodeURIComponent(name)}`),
      // Who holds it (the latest location), when the OpNS record doesn't say.
      tryJson<Inscription>(f, `${SERVICES.inscriptionLatest}/${originOutpoint.replace('.', '_')}/latest?script=false`),
      store ? undefined : findRegisteredListing(f, name, originOutpoint).catch(() => undefined),
    ]);
    const listing = listed && { outpoint: listed.outpoint, price: listed.priceSats, seller: listed.seller };
    return {
      status: 'taken',
      name,
      origin: originOutpoint,
      owner: str(rec?.owner ?? latest?.owner),
      ...(listing && { listing }),
    };
  }
  const mine = await tryJson<Outpoint>(f, `${SERVICES.opnsMine}/${encodeURIComponent(name)}`);
  return { status: 'available', name, mineFrom: str(mine?.outpoint) };
};

/**
 * How a name is shown inside bWallet: our own paymail without "@<domain>" (alice@bwallet.space → alice).
 * Other domains, $handles and OpNS names are unchanged. The Receive screen shows the full address.
 */
export const bareName = (name: string, domain: string = BWALLET_PAYMAIL_DOMAIN) => {
  if (!name || !domain) return name;
  // bwallet.space is the earlier domain and bmailx.com the sibling; every name answers there too.
  for (const d of new Set([domain.toLowerCase(), ...alsoOurs()])) {
    const suffix = `@${d}`;
    if (name.toLowerCase().endsWith(suffix) && name.length > suffix.length) return name.slice(0, -suffix.length);
  }
  return name;
};

/** bWallet-hosted paymail (name@BWALLET_PAYMAIL_DOMAIN), or undefined when paymail is off (docs/NAMES.md). */
export const bwalletPaymail = (name: string) =>
  BWALLET_PAYMAIL_DOMAIN ? `${name}@${BWALLET_PAYMAIL_DOMAIN}` : undefined;

/** Both addresses of one name, primary first: name@bwalletx.com, name@bmailx.com. [] when paymail is off. */
export const bwalletPaymails = (name: string, domain: string = BWALLET_PAYMAIL_DOMAIN): string[] =>
  domain ? [...new Set([domain.toLowerCase(), ...(SIBLING_PAYMAIL_DOMAINS ?? [])])].map((d) => `${name}@${d}`) : [];
