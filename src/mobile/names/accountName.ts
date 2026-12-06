import { listOpns, type OneSatContext } from '@1sat/actions';
import { loadBapIdentity } from '../../utils/bapIdentityCache';
import { PublicKey, type WalletOutput } from '@bsv/sdk';
import { getMyName, setMyName } from './myName';
import { opnsNameOf } from './opnsName';
import {
  bindMyNames,
  collectPaymailInbox,
  lookupPaymailState,
  paymailEnabled,
  proveMyOrdAddress,
  type PaymailLookup,
} from './paymail';
import { syncBchatHandle } from './bchatHandle';
import { authorNameSigned } from '../feed/authorBindingState';
import { requestBalanceRefresh } from '../../hooks/balanceRefresh';

/**
 * Per-account naming. One identity key per account; each account has:
 *   displayName — the published BAP profile name (Settings → Identity), else the account name
 *   handle      — the OpNS name this identity owns / has bound (from the wallet's opns basket)
 *   paymail     — the bWallet paymail registered to this identity key (server lookup)
 *
 * The chain (and the paymail server) are the source of truth. localStorage is only a cache so
 * the top bar paints instantly; syncAccountNames() refreshes it.
 */

const K = {
  profile: (id: string) => `bwallet.profile.${id}`,
  opns: (id: string) => `bwallet.opns.${id}`,
  paymail: (id: string) => `bwallet.paymail.${id}`,
  primary: (id: string) => `bwallet.primaryName.${id}`,
};
const EVENT = 'bwallet-name-changed';

const read = (k: string) => {
  try {
    return localStorage.getItem(k) ?? '';
  } catch {
    return '';
  }
};
const write = (k: string, v: string) => {
  try {
    if (v) localStorage.setItem(k, v);
    else localStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
};
const changed = () => {
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
};

export type OwnedName = { name: string; id: string; published: boolean };

export const getCachedProfileName = (id?: string) => (id ? read(K.profile(id)) : '');
export const setCachedProfileName = (id: string, name: string) => {
  if (read(K.profile(id)) === name) return;
  write(K.profile(id), name);
  changed();
};
export const getOwnedNames = (id?: string): OwnedName[] => {
  if (!id) return [];
  try {
    return JSON.parse(read(K.opns(id)) || '[]');
  } catch {
    return [];
  }
};
export const getPaymail = (id?: string) => (id && paymailEnabled() ? read(K.paymail(id)) : '');
export const setPaymail = (id: string, p: string) => {
  write(K.paymail(id), p);
  changed();
};

/**
 * Primary name (24 Oct 2026): an identity with several names ($b0asey paymail, $richardwboase OpNS) picks the one
 * shown. Kept per identity on this device; there is no server or on-chain field for it yet (see PR notes).
 */
export const getPrimaryName = (id?: string) => (id ? read(K.primary(id)) : '');
export const setPrimaryName = (id: string, name: string) => {
  write(K.primary(id), name);
  changed();
};
/** The chosen name if this identity still has it, else '' (the usual paymail-then-OpNS order applies). */
export const pickPrimary = (candidates: readonly string[], preferred: string): string => {
  const p = (preferred || '').trim().toLowerCase();
  return (p && candidates.find((c) => c.toLowerCase() === p)) || '';
};

/**
 * Which OpNS name to show. Keep the cached choice if this identity still owns it; else the
 * single bound (published) name; else the only name owned; else nothing (the user picks).
 */
export const pickName = (owned: OwnedName[], cached: string): string => {
  const names = owned.map((o) => o.name);
  if (cached && names.includes(cached)) return cached;
  const published = owned.filter((o) => o.published);
  if (published.length === 1) return published[0].name;
  if (owned.length === 1) return owned[0].name;
  return '';
};

const idOf = (o: WalletOutput) => o.tags?.find((t) => t.startsWith('id:'))?.slice(3) ?? o.outpoint;

export const ownedFromOutputs = (outputs: WalletOutput[]): OwnedName[] => {
  const byName = new Map<string, OwnedName>();
  for (const o of outputs) {
    const name = opnsNameOf(o);
    if (!name) continue;
    const published = !!o.tags?.includes('opns:published');
    const prev = byName.get(name);
    if (!prev || (published && !prev.published)) byName.set(name, { name, id: idOf(o), published });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
};

/** Label for the top bar / Receive: "Testytester · testytester@domain". */
export const payableLabel = (displayName: string, handle: string, paymail: string) => {
  const payable = paymail || handle;
  if (!payable) return displayName;
  if (!displayName || displayName.toLowerCase() === payable.toLowerCase()) return payable;
  return `${displayName} · ${payable}`;
};

const lastSync = new Map<string, number>();

let inboxFlight: Promise<number> | null = null;
let inboxAgain = false;
/**
 * Collect the paymail inbox now (one run at a time) and refresh the balance when anything came in.
 * The paymail server records a p2p payment (with its BEEF) the moment the sender delivers it, so the
 * wallet can internalize it straight away as unconfirmed; this used to run only inside the 150 s
 * name sync, and the balance then waited for the next address resync (latency audit, 15 Oct 2026).
 * `fresh`: the server just said a payment arrived (paymailLive.ts). If a run is already under way it may have read
 * the inbox before that payment, so one more run follows it.
 */
export const collectPaymailNow = (ctx: OneSatContext, { fresh = false }: { fresh?: boolean } = {}): Promise<number> => {
  if (!paymailEnabled()) return Promise.resolve(0);
  if (inboxFlight) {
    if (fresh) inboxAgain = true;
    return inboxFlight;
  }
  const f = (u: string, i?: RequestInit) => fetch(u, i);
  inboxFlight = collectPaymailInbox(f, ctx.wallet, async (txid) =>
    ctx.services ? (await ctx.services.getBeefForTxid(txid)).toBinary() : undefined,
  )
    .then((r) => {
      if (r.collected > 0) requestBalanceRefresh();
      return r.collected;
    })
    .finally(() => {
      inboxFlight = null;
      if (inboxAgain) {
        inboxAgain = false;
        void collectPaymailNow(ctx).catch(() => undefined);
      }
    });
  return inboxFlight;
};

/**
 * The identity address the wallet context actually signs as. Right after Add account / a switch, the
 * top bar already shows the new account while `apiContext` can still be the previous account's wallet;
 * syncing then cached the OTHER account's profile name / paymail / OpNS names under the new id
 * (owner, 6 Oct 2026: a new agent account showed the first account's name). Null if unknown.
 */
export const ctxIdentityAddress = async (ctx: OneSatContext): Promise<string | null> => {
  try {
    const { publicKey } = await ctx.wallet.getPublicKey({ identityKey: true });
    return PublicKey.fromString(publicKey).toAddress();
  } catch {
    return null;
  }
};

/**
 * Bring the cached paymail name in line with the server. The cache is cleared ONLY on the server's definite "no
 * name" (paymail.ts PaymailLookup): a 429, a 5xx or no network used to wipe a named account's name here, and the Feed
 * then refused its posts (review, 15 Nov 2026). "Couldn't tell" leaves the cache as it is and throws, so the sync
 * reports that it could not check. Returns the name, or '' for a definite none.
 */
export const syncPaymailCache = async (
  f: (u: string, i?: RequestInit) => Promise<Response>,
  identityAddress: string,
  identityKey: string,
  lookup: (
    f: (u: string, i?: RequestInit) => Promise<Response>,
    key: string,
  ) => Promise<PaymailLookup> = lookupPaymailState,
): Promise<string> => {
  const r = await lookup(f, identityKey);
  if (r.state === 'unknown') throw new Error('Could not check the name just now');
  const p = r.state === 'name' ? r.paymail : '';
  if (p !== read(K.paymail(identityAddress))) setPaymail(identityAddress, p);
  return p;
};

/**
 * Refresh profile name, OpNS names and paymail for the current account; collect paymail inbox.
 * Resolves true only when every lookup answered (false: skipped or something failed), so callers can
 * tell "has no name" from "couldn't check yet".
 */
export const syncAccountNames = async (
  ctx: OneSatContext,
  identityAddress: string,
  /** ordAddress: this account's own ordinals address, signed for its names when the host has no proof (b-Aware 102). */
  opts: { force?: boolean; minIntervalMs?: number; ordAddress?: string } = {},
): Promise<boolean> => {
  if (!identityAddress) return false;
  const now = Date.now();
  if (!opts.force && now - (lastSync.get(identityAddress) ?? 0) < (opts.minIntervalMs ?? 120_000)) return false;
  // Only write this account's caches from this account's own wallet (see ctxIdentityAddress).
  if ((await ctxIdentityAddress(ctx)) !== identityAddress) return false;
  lastSync.set(identityAddress, now);
  const f = (u: string, i?: RequestInit) => fetch(u, i);

  const results = await Promise.allSettled([
    (async () => {
      // Unpublished: no profile name (also clears a name cached here by mistake for another account).
      // Shared with the profile screens: one BAP load per session unless forced (utils/bapIdentityCache.ts).
      const bap = await loadBapIdentity(ctx, identityAddress, { force: opts.force });
      if (!bap.isPublished) return setCachedProfileName(identityAddress, '');
      const res = bap.profile;
      if (!res || res.error) return;
      // Always this identity's own answer, even '': a name cached here for another account (before the
      // ctxIdentityAddress guard) is replaced, not kept forever (owner, 8 Oct 2026: "b0ase" on another account's Receive).
      const name = typeof res.profile?.name === 'string' ? res.profile.name.trim() : '';
      setCachedProfileName(identityAddress, name);
    })(),
    (async () => {
      const r = await listOpns.execute(ctx, { includeTags: true, limit: 100 });
      const owned = ownedFromOutputs(r.outputs);
      write(K.opns(identityAddress), JSON.stringify(owned));
      const pick = pickName(owned, getMyName(identityAddress));
      if (pick !== getMyName(identityAddress)) setMyName(identityAddress, pick);
      else changed();
    })(),
    (async () => {
      if (!paymailEnabled()) return;
      const { publicKey } = await ctx.wallet.getPublicKey({ identityKey: true });
      const p = await syncPaymailCache(f, identityAddress, publicKey);
      if (p) {
        // One identity: a bChat session still on its `yours-*` default takes the paymail name.
        void syncBchatHandle(ctx, p);
        // Sign "my names -> my key" so payers can check it without trusting our server (NAME-BINDINGS.md).
        void bindMyNames(f, ctx.wallet, publicKey)
          // A name just signed: a feed-author binding refused for "name not signed" may be tried again.
          .then((signed) => signed > 0 && authorNameSigned(identityAddress))
          .catch(() => undefined);
        // b-Aware 102/250: payers refuse an unsigned ord address, so sign this account's own one where it has none.
        void proveMyOrdAddress(f, ctx.wallet, opts.ordAddress).catch(() => undefined);
        await collectPaymailNow(ctx);
      }
    })(),
  ]);
  return results.every((r) => r.status === 'fulfilled');
};

export const onAccountNamesChange = (cb: () => void) => {
  window.addEventListener(EVENT, cb);
  return () => window.removeEventListener(EVENT, cb);
};
