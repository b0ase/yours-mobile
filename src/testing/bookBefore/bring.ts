/*
 * FROZEN: the address book as it was before edits had dates (bwallet 2f90ebcf). Tests only, never in the app: it writes
 * the old books that mobile/book/sideBySide.test.ts opens with today's code. Only the import paths differ. Don't fix it.
 */
/**
 * Bringing an account's people into the address book, once per account: what every older list on this device holds.
 * Reads only; the old places keep what they have. Who can write free, who is trusted and who is blocked stays exactly
 * as it was, mailbox by mailbox.
 */
import { loadFavourites } from '../../mobile/calls/phone';
import { loadLocal } from '../../mobile/friends/model';
import { loadRecents } from '../../mobile/wallet/send/sendLogic';
import { storedMail } from '../../mobile/bmail/store';
import type { Friend } from '../../mobile/calls/friends';
import {
  blankCard,
  cardId,
  cleanIdent,
  findCard,
  isPersonal,
  joinCards,
  withFrom,
  type Acct,
  type Card,
  type Ident,
  type Recs,
  type Src,
} from './cards';

/** Change one card, or make it. Returns its id. */
export type Put = (id: string, change: (c: Card | null) => Card) => void;

const NOTES = 'bwallet.abook.notes.';
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** The old lists' ids ("h:alice", "k:02…", "a:1…") and note names ("alice@x.com", "$alice", a key, an address). */
export const identOf = (id: string): Ident => {
  const s = id.trim();
  if (/^h:/.test(s)) return { handle: s.slice(2) };
  if (/^k:/.test(s)) return { identityKey: s.slice(2) };
  if (/^a:/.test(s)) return { address: s.slice(2) };
  if (/^\$/.test(s)) return { handle: s };
  if (s.includes('@')) return { paymail: s };
  if (/^0[23][0-9a-f]{64}$/i.test(s)) return { identityKey: s };
  return { address: s };
};

/** Find the person, or start a card, and note where they came from. */
export const meet = (recs: Recs, put: Put, i: Ident, from: { src: Src; acct: string }, more: Partial<Card> = {}) => {
  const c = cleanIdent(i);
  if (!c.identityKey && !c.handle && !c.paymail && !c.address) return;
  const id = findCard(recs, c) ?? cardId(c);
  put(id, (was) => withFrom(joinCards(was ?? blankCard(c, more.name), { ...blankCard(c, more.name), ...more }), from));
};

export const bringAccount = (recs: Recs, put: Put, a: Acct, friends: Friend[], store: Storage = localStorage) => {
  const from = (src: Src) => ({ src, acct: a.key });
  // Friends write free today, in this account's mailbox.
  for (const f of friends)
    meet(recs, put, { identityKey: f.key }, from('friend'), { name: f.name, avatar: f.avatar, writesFree: [a.key] });
  // What they wrote about people: only added to somebody already here, or kept on a card of its own.
  const about = (i: Ident, more: Partial<Card>) => {
    if (isPersonal({ ...blankCard(i), ...more })) meet(recs, put, i, from('note'), more);
  };
  const local = loadLocal(a.address, store);
  for (const [id, nick] of Object.entries(local.nicknames)) about(identOf(id), { nick });
  for (const [id, notes] of Object.entries(local.notes)) about(identOf(id), { notes });
  const prefix = `${NOTES}${a.address}.`;
  for (let n = 0; n < store.length; n++) {
    const k = store.key(n);
    if (!k?.startsWith(prefix)) continue;
    try {
      const v = obj(JSON.parse(store.getItem(k) ?? 'null'));
      about(identOf(k.slice(prefix.length)), { email: str(v.email), phone: str(v.phone), notes: str(v.text) });
    } catch {
      /* not a note */
    }
  }
  for (const f of loadFavourites(a.address))
    about(f.identityKey ? { identityKey: f.identityKey } : f.handle ? { handle: f.handle } : identOf(f.id), {
      name: f.name,
      avatar: f.avatar,
      favourite: true,
    });
  // People they paid by name. Not in the lists: Friends suggests them, as before.
  for (const r of loadRecents(a.address, store)) {
    const paymail = r.input.includes('@') ? r.input : null;
    if (paymail || r.input.startsWith('$'))
      meet(recs, put, paymail ? { paymail } : { handle: r.input }, from('recent'), { avatar: r.avatar ?? null });
  }
  const mail = storedMail(a.key, store);
  for (const k of mail.trusted ?? []) meet(recs, put, { identityKey: k }, from('mail'), { trusted: [a.key] });
  for (const k of mail.blocked ?? []) meet(recs, put, { identityKey: k }, from('mail'), { blocked: [a.key] });
};
