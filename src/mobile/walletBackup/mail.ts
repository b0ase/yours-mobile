/**
 * bMail in the backup: the marks on letters (read, archived, pinned …), the person's own copies of what they sent, who
 * they wrote to, trust and block, and their price. Not the letters that arrived: those are sealed to the account and stay
 * on the relay. Not what went with a sent letter either (an NFT, an agreement, an offer, a signed note), nor credits.
 */
import { emptyMail, updateMail, type MailState, type Received, type Sent } from '../bmail/store';
import { isObject, type Items, type Source } from './sources';

const DAY = 86_400_000;
/** Letters stay on the relay for 30 days, so older marks have nothing left to come back to. */
export const MARKS_KEEP_MS = 180 * DAY;
export const SENT_MAX = 1000;
/** Most characters of sent letters kept per account, newest first, so mail alone can't fill the copy. */
export const SENT_CHARS = 1_000_000;

const FLAGS = ['read', 'archived', 'deleted', 'spam', 'pinned'] as const;
const marksOf = (r: Received): Record<string, unknown> => ({
  ...Object.fromEntries(FLAGS.filter((f) => r[f]).map((f) => [f, true])),
  ...(r.deleted && r.deletedAt ? { deletedAt: r.deletedAt } : {}),
});
const SENT = ['id', 'to', 'toLabel', 'at', 'subject', 'body', 'sats', 'replyPaidSats', 'txid', 'inReplyTo'] as const;
const sentOf = (s: Sent): Record<string, unknown> =>
  Object.fromEntries(SENT.filter((f) => s[f] !== undefined).map((f) => [f, s[f]]));

const PEOPLE = { c: 'contacts', b: 'blocked', t: 'trusted' } as const;

const stateOf = (raw: string | null): Partial<MailState> | null => {
  try {
    const j: unknown = JSON.parse(raw ?? 'null');
    return isObject(j) ? (j as Partial<MailState>) : null;
  } catch {
    return null;
  }
};
const arr = <T>(x: T[] | undefined): T[] => (Array.isArray(x) ? x : []);

export const mailSource: Source = {
  key: 'bw-bmail:*',
  kind: 'letters',
  by: 'pub',
  // Letters are trimmed and cleared by the wallet itself. People leave these lists only when the person takes them off.
  gone: (item) => /^[ms]:/.test(item),
  read: (raw, _a, { known }) => {
    const s = stateOf(raw);
    if (!s) return null;
    const out: Items = new Map();
    for (const r of arr(s.received)) {
      const marks = marksOf(r);
      // An unmarked letter says something only when it was marked before (moved back out of the archive).
      if (Object.keys(marks).length || known(`m:${r.id}`)) out.set(`m:${r.id}`, marks);
    }
    for (const x of arr(s.sent)) if (typeof x?.id === 'string') out.set(`s:${x.id}`, sentOf(x));
    for (const [p, f] of Object.entries(PEOPLE)) for (const k of arr(s[f])) out.set(`${p}:${k}`, 1);
    if (typeof s.priceUsd === 'number') out.set('price', s.priceUsd);
    return out;
  },
  write: (raw, changes) => {
    const was = stateOf(raw);
    const s: MailState = { ...emptyMail(), ...was };
    const received = new Map(arr(s.received).map((r) => [r.id, r]));
    const sent = new Map(arr(s.sent).map((x) => [x.id, x]));
    const people = { c: new Set(arr(s.contacts)), b: new Set(arr(s.blocked)), t: new Set(arr(s.trusted)) };
    for (const [item, v] of changes) {
      const at = item.indexOf(':');
      const [p, id] = [item.slice(0, at), item.slice(at + 1)];
      if (item === 'price') {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) s.priceUsd = v;
      } else if (p === 'm') {
        const r = received.get(id);
        // Not here (yet): its marks wait in the backup until the letter is.
        if (!r || !isObject(v)) continue;
        const flags = Object.fromEntries(FLAGS.map((f) => [f, v[f] === true]));
        received.set(id, { ...r, ...flags, deletedAt: typeof v.deletedAt === 'number' ? v.deletedAt : undefined });
      } else if (p === 's') {
        // One already here can hold more than the backup's (what went with it): never written over.
        if (!sent.has(id) && isObject(v) && v.id === id && typeof v.at === 'number') sent.set(id, v as unknown as Sent);
      } else if (p === 'c' || p === 'b' || p === 't') {
        if (v === null) people[p].delete(id);
        else people[p].add(id);
      }
    }
    return JSON.stringify({
      ...s,
      received: arr(s.received).map((r) => received.get(r.id) ?? r),
      sent: [...sent.values()].sort((a, b) => b.at - a.at).slice(0, SENT_MAX),
      contacts: [...people.c],
      blocked: [...people.b],
      trusted: [...people.t],
    });
  },
  changed: (a) => a && updateMail(a.pub, (s) => s),
  drop: (items, now) => {
    const old = items.filter((i) => i.item.startsWith('m:') && i.at < now - MARKS_KEEP_MS).map((i) => i.item);
    let left = SENT_CHARS;
    let n = 0;
    const when = (v: unknown) => (isObject(v) && typeof v.at === 'number' ? v.at : 0);
    const over = items
      .filter((i) => i.item.startsWith('s:') && i.v !== null)
      .sort((a, b) => when(b.v) - when(a.v) || (a.item < b.item ? -1 : 1))
      .filter((i) => {
        left -= JSON.stringify(i.v).length;
        return ++n > SENT_MAX || left < 0;
      })
      .map((i) => i.item);
    return [...old, ...over];
  },
};
