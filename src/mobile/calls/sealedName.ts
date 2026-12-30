/**
 * What somebody called a friend ("Mum"), so that the calls server can keep it for the person's other devices and not read
 * it: sealed with the wallet's own key, which every device with the same account has.
 *
 * Inside is whose name it is, so one friend's name can't be handed back for another's, and spaces up to a round number of
 * bytes, so its length says nothing about the name.
 */
import { Utils } from '@bsv/sdk';
import type { Friend } from './api';
import { isShortKey } from './machine';

export const NAMES_PROTOCOL: [2, string] = [2, 'bwallet friend names'];
/** One key for the whole list: a list of 500 needs it once. */
export const NAMES_KEY_ID = 'friends 1';
const V1 = 'v1.';
const ROUND = 512;

/** What a friend without a name is called, here and in every older wallet. Beside a sealed name the server has this. */
export const noName = (key: string) => key.slice(0, 10);
/** A short key ("02ab12…cd34") is no name either: it is what somebody added from a call is called until they are named. */
export const hasName = (f: { key: string; name: string }) => f.name !== noName(f.key) && !isShortKey(f.name);
/** As the server has always kept names. */
export const cleanName = (key: string, name: string): string =>
  name
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, 80) || noName(key);

/** The wallet's own: only it can open what it sealed. */
export interface Sealer {
  seal: (plain: number[]) => Promise<number[]>;
  open: (sealed: number[]) => Promise<number[]>;
}

export const sealName = async (s: Sealer, f: { key: string; name: string }): Promise<string> => {
  const plain = Utils.toArray(JSON.stringify({ k: f.key, n: cleanName(f.key, f.name) }), 'utf8');
  while (plain.length % ROUND) plain.push(0x20);
  return V1 + Utils.toBase64(await s.seal(plain));
};
/** The name, or null: not sealed by this wallet, not whole, about somebody else, or of a kind this version doesn't know. */
export const openName = async (s: Sealer, key: string, sealed: string): Promise<string | null> => {
  if (!sealed.startsWith(V1)) return null;
  try {
    const v = JSON.parse(Utils.toUTF8(await s.open(Utils.toArray(sealed.slice(V1.length), 'base64')))) as {
      k?: unknown;
      n?: unknown;
    };
    return v.k === key && typeof v.n === 'string' ? cleanName(key, v.n) : null;
  } catch {
    return null;
  }
};

/** A row as the server gives it. */
export type FriendRow = Friend & { updated_at?: string; sealed_name?: string | null };
/**
 * A friend as read, and what the server has:
 *  - `plain`: a name anybody could read there. An older wallet wrote it, or it is from before.
 *  - `sealed`: a sealed one, opened.
 *  - `unread`: a sealed one that couldn't be opened now. `none`: no name at all. In both, `name` is the start of the key.
 */
export type ReadFriend = Friend & { how: 'plain' | 'sealed' | 'unread' | 'none' };

/** An older wallet writes over the readable name and leaves the sealed one alone: a readable name is always the newer. */
export const readRow = async (s: Sealer, r: FriendRow): Promise<ReadFriend> => {
  const f: Friend = { key: r.key, name: r.name, avatar: r.avatar ?? null, ...(r.updated_at && { at: r.updated_at }) };
  if (hasName(r)) return { ...f, how: 'plain' };
  if (!r.sealed_name) return { ...f, how: 'none' };
  const name = await openName(s, r.key, r.sealed_name);
  return name === null ? { ...f, how: 'unread' } : { ...f, name, how: 'sealed' };
};
