/**
 * A yes to "See a public key" is a yes to that and nothing more.
 *
 * The permissions manager keeps one grant per site, protocol and counterparty, with no note of what it was for: once a
 * site had been allowed to read a public key, it could sign, decrypt and make codes with that key too, and no sheet
 * said so. This keeps that note. A grant given only for a public key is remembered as such on this device; the first
 * time the site asks to use the key itself, the wallet asks with the words for that use, and one yes covers it from
 * then on. A no leaves the public key as it was.
 *
 * Unchanged, so nobody is asked twice for what one sheet already says: grants given before this version (what they were
 * for was never kept), grants first given for signing, encrypting or codes, a site's own key and our one-tap sign-ins
 * (their sheet says sign-in), and protocols that belong to the one site asking (services/pinnedProtocols.ts).
 */
import { pinnedAllowed, pinnedProtocol } from './pinnedProtocols';
import { canonicalCounterparty, isOneTapSignIn, isOneUseRequestID } from './sharedKeySigning';
import { isSiteKeyProtocol } from './siteIdentity';

/** Which grants are for a public key only, by `grantKey`. */
export type KeyOnlyStore = {
  has(key: string): Promise<boolean>;
  add(key: string): Promise<void>;
  delete(key: string): Promise<void>;
};

export const memoryKeyOnlyStore = (): KeyOnlyStore => {
  const s = new Set<string>();
  return { has: async (k) => s.has(k), add: async (k) => void s.add(k), delete: async (k) => void s.delete(k) };
};

type Area = {
  get: (k: string) => Promise<Record<string, unknown>>;
  set: (i: Record<string, unknown>) => Promise<void>;
};
/** Most notes kept: the oldest go first (a grant lasts 90 days by default). */
const MAX_NOTES = 5_000;
export const KEY_ONLY_GRANTS_KEY = (accountId: string) => `bwx-key-only-grants-v1:${accountId}`;

/** On this device, per account. What this session wrote is kept in memory too, so a failed write never loses it. */
export const chromeKeyOnlyStore = (accountId: string, area: () => Area): KeyOnlyStore => {
  const at = KEY_ONLY_GRANTS_KEY(accountId);
  let loaded: Promise<Set<string>> | undefined;
  const load = () =>
    (loaded ??= area()
      .get(at)
      .then((v) => new Set(Array.isArray(v?.[at]) ? (v[at] as unknown[]).filter((x) => typeof x === 'string') : []))
      .catch(() => new Set()) as Promise<Set<string>>);
  const save = (s: Set<string>) =>
    area()
      .set({ [at]: [...s].slice(-MAX_NOTES) })
      .catch((e: unknown) => console.warn('[keyOnlyGrants] not saved:', e));
  return {
    has: async (k) => (await load()).has(k),
    add: async (k) => {
      const s = await load();
      if (!s.has(k)) await save(s.add(k));
    },
    delete: async (k) => {
      const s = await load();
      if (s.delete(k)) await save(s);
    },
  };
};

type Args = { protocolID?: unknown; counterparty?: unknown; privileged?: unknown; privilegedReason?: unknown };
type Request = {
  type?: string;
  originator?: string;
  privileged?: boolean;
  protocolID?: unknown;
  counterparty?: string;
  usageType?: string;
};
type Fn = (args: unknown, originator?: string) => Promise<unknown>;

/** The calls that use the private side of a key, and the use each is asked for. */
const USES = [
  ['createSignature', 'signing'],
  ['decrypt', 'encrypting'],
  ['createHmac', 'hmac'],
  ['verifyHmac', 'hmac'],
] as const;

/** The grant a request or call falls under, as the manager keys it (level 1 has no counterparty). Null: not one. */
const grantKey = (site: string, privileged: unknown, protocolID: unknown, counterparty: unknown): string | null => {
  if (!site || !Array.isArray(protocolID) || protocolID.length !== 2 || typeof protocolID[1] !== 'string') return null;
  const level = protocolID[0];
  if (level !== 1 && level !== 2) return null;
  const cp = level === 1 ? '' : String(counterparty ?? 'self');
  return JSON.stringify([site, privileged === true, level, protocolID[1].trim().toLowerCase(), cp]);
};

export const KEY_USE_DENIED = 'Permission denied.';

/** Install on the permissions manager, inside guardSharedKeySigning (which spells every counterparty one way first). */
export function guardKeyOnlyGrants<T extends object>(
  manager: T,
  deps: { adminOriginator: string; store?: KeyOnlyStore },
): T {
  const m = manager as T & {
    prepareOriginator?: (o: string) => { normalized: string };
    enqueueAndFireEvent?: (r: Request, key: string) => Promise<boolean>;
    requestPermissionFlow?: (r: Request & { renewal: boolean; reason?: string }) => Promise<boolean>;
    grantPermission?: (p: { requestID: string; ephemeral?: boolean }) => Promise<unknown>;
    isAdminProtocol?: (p: unknown) => boolean;
    underlying?: Record<string, Fn | undefined>;
  } & Record<string, Fn | undefined>;
  if (
    typeof m.prepareOriginator !== 'function' ||
    typeof m.enqueueAndFireEvent !== 'function' ||
    typeof m.requestPermissionFlow !== 'function' ||
    typeof m.grantPermission !== 'function'
  )
    throw new Error('guardKeyOnlyGrants: the permissions manager is missing prepareOriginator or its request calls');
  const store = deps.store ?? memoryKeyOnlyStore();
  const siteOf = (o: string) => {
    try {
      return m.prepareOriginator!.call(manager, o).normalized;
    } catch {
      return ''; // the manager refuses it
    }
  };
  /** One sheet already says it all for these. */
  const saysItAll = (protocolID: unknown, site: string) =>
    isOneTapSignIn(protocolID) ||
    isSiteKeyProtocol(protocolID) ||
    (!!pinnedProtocol(protocolID) && pinnedAllowed(protocolID, site));

  // A yes for this time only ("Remember" off) stores nothing, so it changes no note either.
  const onlyNow = new Set<string>();
  const grant = m.grantPermission;
  m.grantPermission = (p) => {
    if (p?.ephemeral === true) onlyNow.add(p.requestID);
    return grant.call(manager, p);
  };
  /** Uses allowed for this time only: the call is made without a grant to stand on. */
  const thisTime = new Set<string>();

  // What each new yes was for. A request is only raised when no grant answers, so a public-key one starts a new note.
  const raise = m.enqueueAndFireEvent;
  /** Grants given for more than the public key while its own request was still open. */
  const widened = new Set<string>();
  /** Public-key requests on screen now: a use asked for meanwhile gets its own line, never the coming grant. */
  const open = new Map<string, number>();
  m.enqueueAndFireEvent = async (r, requestKey) => {
    const key =
      r?.type === 'protocol' && !isOneUseRequestID(requestKey)
        ? grantKey(siteOf(String(r.originator)), r.privileged, r.protocolID, r.counterparty)
        : null;
    if (!key || r.usageType === 'generic' || r.usageType === 'identityKey') return raise.call(manager, r, requestKey);
    if (r.usageType !== 'publicKey') {
      const ok = await raise.call(manager, r, requestKey);
      if (ok === true && !onlyNow.delete(requestKey)) {
        widened.add(key);
        thisTime.delete(key);
        await store.delete(key);
      } else if (ok === true) thisTime.add(key);
      return ok;
    }
    if (saysItAll(r.protocolID, siteOf(String(r.originator)))) return raise.call(manager, r, requestKey);
    widened.delete(key);
    open.set(key, (open.get(key) ?? 0) + 1);
    try {
      const ok = await raise.call(manager, r, requestKey);
      if (ok === true && !onlyNow.delete(requestKey) && !widened.has(key)) await store.add(key);
      return ok;
    } finally {
      const left = (open.get(key) ?? 1) - 1;
      if (left > 0) open.set(key, left);
      else open.delete(key);
    }
  };

  for (const [method, usageType] of USES) {
    const original = m[method];
    if (typeof original !== 'function') continue;
    (m as Record<string, Fn>)[method] = async (args, originator) => {
      const site = originator && originator !== deps.adminOriginator ? siteOf(originator) : '';
      const a = (args ?? {}) as Args;
      const counterparty = canonicalCounterparty(method, a.counterparty) as string | undefined;
      const key = grantKey(site, a.privileged, a.protocolID, counterparty);
      if (key && (open.has(key) || (await store.has(key))) && !m.isAdminProtocol?.call(manager, a.protocolID)) {
        const level = (a.protocolID as [number, string])[0];
        const ok = await m.requestPermissionFlow!.call(manager, {
          type: 'protocol',
          originator: originator as string,
          privileged: a.privileged === true,
          protocolID: a.protocolID,
          counterparty: level === 1 ? '' : (counterparty ?? 'self'),
          usageType,
          renewal: false,
          ...(typeof a.privilegedReason === 'string' ? { reason: a.privilegedReason } : {}),
        });
        if (ok !== true) throw Object.assign(new Error(KEY_USE_DENIED), { code: 'ERR_PERMISSION_DENIED' });
        const base = m.underlying?.[method];
        if (thisTime.delete(key) && base) return base.call(m.underlying, args, originator);
        // Allowed another way (a grouped sheet): the note goes with it.
        await store.delete(key);
      }
      return original.call(manager, args, originator);
    };
  }
  return manager;
}
