import { CallsClientError, getCallsClient } from './store';
import type { Friend } from './api';

/**
 * Friends (the Calls contact list): stored on bit-sign against the identity key so they
 * follow the wallet across devices, with a per-identity local cache so the list paints
 * instantly and survives being offline. A refresh takes the server's list, with this device's
 * unsaved changes on top: an edit the server hasn't confirmed is kept, shown and sent again
 * until it has (before 29 Dec 2026 the next refresh dropped it, and the contact was lost).
 */
export type { Friend };

const cacheKey = (identityKey: string) => `bwallet.calls.friends.${identityKey}`;
let friends: Friend[] = [];
let owner: string | null = null;
const listeners = new Set<(f: Friend[]) => void>();

/** Changes the server hasn't confirmed, per identity: a friend to save, or null for one to remove. */
type Unsaved = Record<string, Friend | null>;
const unsavedKey = (identityKey: string) => `bwallet.calls.friends.unsaved.${identityKey}`;
export const readUnsaved = (identityKey: string): Unsaved => {
  try {
    const v = JSON.parse(localStorage.getItem(unsavedKey(identityKey)) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};
const setUnsaved = (me: string, change: (u: Unsaved) => void) => {
  const u = readUnsaved(me);
  change(u);
  try {
    if (Object.keys(u).length) localStorage.setItem(unsavedKey(me), JSON.stringify(u));
    else localStorage.removeItem(unsavedKey(me));
  } catch {
    /* storage full or off: this visit only */
  }
};
/** The server's list with this device's unconfirmed changes on top. */
export const withUnsaved = (list: Friend[], u: Unsaved): Friend[] => [
  ...list.filter((f) => !(f.key in u)),
  ...Object.values(u).filter((f): f is Friend => !!f && typeof f.key === 'string' && typeof f.name === 'string'),
];
const same = (a: Friend | null | undefined, b: Friend | null) => JSON.stringify(a) === JSON.stringify(b);
/** Send one change; forget it only once the server has it, and only if it wasn't changed again meanwhile. */
const send = async (c: Client, me: string, key: string, f: Friend | null) => {
  if (f) await c.saveFriend(f);
  else await c.removeFriend(key);
  setUnsaved(me, (u) => {
    if (same(u[key], f)) delete u[key];
  });
};
type Client = NonNullable<ReturnType<typeof getCallsClient>>;

const emit = () => listeners.forEach((l) => l(friends));
const sort = (list: Friend[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));

export const readCache = (identityKey: string): Friend[] => {
  try {
    const v = JSON.parse(localStorage.getItem(cacheKey(identityKey)) || '[]');
    return Array.isArray(v) ? v.filter((f) => f && typeof f.key === 'string' && typeof f.name === 'string') : [];
  } catch {
    return [];
  }
};

const writeCache = () => {
  if (!owner) return;
  try {
    localStorage.setItem(cacheKey(owner), JSON.stringify(friends));
  } catch {
    /* storage unavailable */
  }
};

export const getFriends = () => friends;
export const onFriends = (fn: (f: Friend[]) => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** Whose list this is, with that identity's cached list loaded: an edit never lands in another account's list. */
async function ownerOf(c: Client): Promise<string> {
  const me = c.identityKey ?? (await c.signIn()).identityKey;
  if (owner !== me) {
    owner = me;
    friends = sort(withUnsaved(readCache(me), readUnsaved(me)));
    emit();
  }
  return me;
}

/** Load the cache for this identity, then refresh from the server. */
export async function refreshFriends(): Promise<Friend[]> {
  const c = getCallsClient();
  if (!c) return friends;
  const me = await ownerOf(c);
  for (const [key, f] of Object.entries(readUnsaved(me))) await send(c, me, key, f).catch(() => undefined);
  const list = await c.friends();
  // The account changed while this was loading: its own refresh fills the list.
  if (owner !== me) return friends;
  friends = sort(withUnsaved(list, readUnsaved(me)));
  writeCache();
  emit();
  return friends;
}

export const isFriend = (key: string) => friends.some((f) => f.key === key);

/**
 * Add (or rename) a friend. Exported for the Feed: call it with a profile's identity key,
 * display name and avatar URL. Throws CallsClientError when the wallet is locked.
 */
export async function addFriend(f: { key: string; name: string; avatar?: string | null }): Promise<void> {
  const c = getCallsClient();
  if (!c) throw new CallsClientError('Unlock bWallet to add friends');
  const key = f.key.trim().toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(key)) throw new CallsClientError('Not an identity key');
  const friend: Friend = { key, name: f.name.trim().slice(0, 80) || key.slice(0, 10), avatar: f.avatar ?? null };
  const me = await ownerOf(c);
  setUnsaved(me, (u) => {
    u[key] = friend;
  });
  friends = sort([...friends.filter((x) => x.key !== key), friend]);
  writeCache();
  emit();
  await send(c, me, key, friend);
  await refreshFriends().catch(() => undefined);
}

export async function removeFriend(key: string): Promise<void> {
  const c = getCallsClient();
  if (!c) throw new CallsClientError('Unlock bWallet to edit friends');
  const me = await ownerOf(c);
  setUnsaved(me, (u) => {
    u[key] = null;
  });
  friends = friends.filter((x) => x.key !== key);
  writeCache();
  emit();
  await send(c, me, key, null);
}
