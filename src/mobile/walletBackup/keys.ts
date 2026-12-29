/**
 * What the backup saves: this list and nothing else. A storage key that isn't here is never read for a copy and never
 * written from one, and keys.test.ts fails until every key in the source is either here or in its NOT_SAVED list with why.
 *
 * Before adding one: could it hold a key, a password, a session, a permission, or anything that lets something act or pay?
 * Then it doesn't belong here. `prefs` below shows how to save part of a value.
 */
import { CARD_DESIGN_EVENT } from '../wallet/cardDesign';
import { CARD_CUSTOM_EVENT } from '../wallet/cardLook';
import { FAVOURITES_CHANGED } from '../phone/homeFavourites';
import { parseScreens } from '../phone/appScreens';
import { setAppScreens } from '../phone/appScreensStore';
import { normaliseDock } from '../phone/dockModel';
import { setDock } from '../phone/dockStore';
import { shareableIcon } from '../accountSync/bundle';
import { loadPrefs, savePrefs } from '../chat/listPrefs';
import { mailSource } from './mail';
import { potSource, subscriptionSource } from './payments';
import { ORDER } from './records';
import { entries, fields, isObject, list, names, NO_CTX, text, value, type Items, type Source } from './sources';

const tell = (event: string) => () => {
  try {
    window.dispatchEvent(new Event(event));
  } catch {
    /* no window (tests) */
  }
};
const prop = (f: string) => (x: unknown) => (isObject(x) ? text(x[f]) : undefined);

/** Gains: coins marked as the person's own, and values they typed in. Each one a record, so two devices add up. */
const gainsOf = (raw: string | null): Items | null => {
  try {
    const j: unknown = JSON.parse(raw ?? 'null');
    if (!isObject(j)) return null;
    const out: Items = new Map();
    for (const t of Array.isArray(j.ownWallet) ? j.ownWallet : []) if (text(t)) out.set(`o:${t}`, 1);
    for (const [k, n] of Object.entries(isObject(j.lotValue) ? j.lotValue : {}))
      if (typeof n === 'number') out.set(`v:${k}`, n);
    return out;
  } catch {
    return null;
  }
};
const gains: Source = {
  key: 'bwx.gains.overrides',
  kind: 'notes',
  read: gainsOf,
  write: (raw, changes) => {
    const m = gainsOf(raw) ?? new Map<string, unknown>();
    for (const [k, v] of changes) {
      if (v === null) m.delete(k);
      else m.set(k, v);
    }
    const of = (p: string) => [...m].filter(([k]) => k.startsWith(p)).map(([k, v]) => [k.slice(2), v] as const);
    return JSON.stringify({ ownWallet: of('o:').map(([k]) => k), lotValue: Object.fromEntries(of('v:')) });
  },
};

/** An account's own name or icon, as stored with the account. A picture kept as data stays on the device: too big. */
const accountField = (field: 'name' | 'icon', ok: (v: string) => string): Source => ({
  key: `Account.${field}`,
  kind: 'settings',
  at: 'account',
  shared: true,
  gone: 'keep',
  claims: () => true,
  read: (raw) => (raw && ok(raw) ? new Map([['', ok(raw)]]) : new Map()),
  write: (raw, changes) => {
    const v = changes.get('');
    // One here that can't be saved is still the person's own choice.
    if (typeof v !== 'string' || !ok(v) || (raw && !ok(raw))) return undefined;
    return ok(v);
  },
  changed: tell('bwallet-name-changed'),
});

/**
 * The chat list: pins and their order, muted, archived, hidden. One record a chat, so two devices add up. "Marked unread"
 * stays: it is about what was read here.
 */
const CHAT_KEY = 'bwallet:chat-list-prefs:';
const chatPrefs = (raw: string | null): Record<string, unknown> | null => {
  try {
    const j: unknown = JSON.parse(raw ?? 'null');
    return isObject(j) ? j : null;
  } catch {
    return null;
  }
};
const chats: Source = {
  key: `${CHAT_KEY}*`,
  kind: 'chats',
  by: 'chat',
  read: (raw) => {
    const p = chatPrefs(raw);
    if (!p) return null;
    const out: Items = new Map();
    const each = (x: unknown) => (Array.isArray(x) ? x.filter((k): k is string => !!text(k)) : []);
    for (const k of each(p.pinned)) out.set(`p:${k}`, 1);
    if (each(p.pinned).length) out.set(ORDER, each(p.pinned));
    for (const k of each(p.muted)) out.set(`m:${k}`, 1);
    for (const [f, of] of [
      ['a', p.archived],
      ['h', p.hidden],
    ] as const)
      for (const [k, at] of Object.entries(isObject(of) ? of : {}))
        if (typeof at === 'number') out.set(`${f}:${k}`, at);
    return out;
  },
  write: (raw, changes) => {
    const p = chatPrefs(raw) ?? { marked: [] };
    const have = chats.read(raw, null, NO_CTX) ?? new Map<string, unknown>();
    for (const [k, v] of changes) {
      if (v === null) have.delete(k);
      else have.set(k, v);
    }
    const of = (f: string) => [...have].filter(([k]) => k.startsWith(f)).map(([k, v]) => [k.slice(2), v] as const);
    const pinned = of('p:').map(([k]) => k);
    const order = have.get(ORDER);
    const first = Array.isArray(order) ? order.filter((k): k is string => pinned.includes(k as string)) : [];
    return JSON.stringify({
      ...p,
      pinned: [...new Set([...first, ...pinned])],
      muted: of('m:').map(([k]) => k),
      archived: Object.fromEntries(of('a:')),
      hidden: Object.fromEntries(of('h:')),
    });
  },
  // Written again as it is: that is how the open chat list hears of it.
  changed: (_a, key) => savePrefs(key.slice(CHAT_KEY.length), loadPrefs(key.slice(CHAT_KEY.length))),
};

const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

/**
 * Settings that only change how things look or read. Left out on purpose: one-tap pay and its limit, automatic index
 * fees, tip and paid-like amounts, and asking for Face ID / fingerprint. A copy must never loosen those.
 */
const PREFS = [
  'defaultFeed',
  'autoplay',
  'animatedBackgrounds',
  'notify',
  'bmailDetail',
  'twetchUserId',
  'filterStrong',
  'sounds',
  'taxCountry',
];

/**
 * Pots come before their subscriptions: a subscription only comes back to a pot that is here. Nothing about calendars is
 * kept on the device today; when something is, its key goes in this list.
 */
export const SAVED: readonly Source[] = [
  mailSource,
  potSource,
  subscriptionSource,

  list({ key: 'bwallet.feed.bookmarks', kind: 'posts', idOf: prop('txid') }),
  list({
    key: 'bwallet.feed.favourites',
    kind: 'settings',
    idOf: (x) => (isObject(x) ? text(x.kind === 'source' ? x.id : x.address) : undefined),
  }),
  list({ key: 'bwallet.feed.follows', kind: 'settings', idOf: prop('address') }),
  list({ key: 'bwallet.feed.blocks', kind: 'settings', idOf: prop('address') }),
  names({ key: 'bwallet.feed.mutes', kind: 'settings' }),
  entries({ key: 'bwallet.feed.muteNames', kind: 'settings' }),
  names({ key: 'bwallet.feed.pins', kind: 'settings' }),
  names({ key: 'bwallet.chat.blocked', kind: 'settings', empties: true }),

  value({ key: 'bwx:albums:*', kind: 'notes' }),
  gains,

  value({ key: 'bw-card-design:*', kind: 'settings', by: 'pub', clears: true, changed: tell(CARD_DESIGN_EVENT) }),
  value({ key: 'bw-card-art:*', kind: 'settings', by: 'pub', clears: true, changed: tell(CARD_DESIGN_EVENT) }),
  entries({ key: 'bw-card-custom', kind: 'settings', changed: tell(CARD_CUSTOM_EVENT) }),
  value({ key: 'bw-card-unit', kind: 'settings' }),

  value({ key: 'bwallet.name.*', kind: 'settings', clears: true, changed: tell('bwallet-name-changed') }),
  value({ key: 'bwallet.primaryName.*', kind: 'settings', clears: true, changed: tell('bwallet-name-changed') }),

  accountField('name', (v) => v.trim().slice(0, 64)),
  accountField('icon', shareableIcon),
  chats,
  // At most 8 KB as it is (signature.ts SIG_MAX_BYTES); the reader refuses anything that isn't a drawing.
  value({
    key: 'bwallet.signature.*',
    kind: 'notes',
    clears: true,
    max: 200 * 1024,
    changed: tell('bwallet-signature-changed'),
  }),

  value({ key: 'bwallet.home.layout.*', kind: 'settings', changed: tell('bwallet:home-layout') }),
  // These two are kept in memory while the wallet is open, so they are handed over instead of only written.
  value({ key: 'bwallet:dock:v1', kind: 'settings', changed: () => setDock(normaliseDock(stored('bwallet:dock:v1'))) }),
  value({
    key: 'bwallet:app-screens:v1',
    kind: 'settings',
    changed: () => {
      const screens = parseScreens(stored('bwallet:app-screens:v1'));
      if (screens) setAppScreens(screens);
    },
  }),
  names({ key: 'bwallet:favourite-apps', kind: 'settings', changed: tell(FAVOURITES_CHANGED) }),
  names({ key: 'bwallet.accounts.pinned', kind: 'settings' }),
  names({ key: 'bwallet:pinned-token-rows', kind: 'settings', changed: tell('bwallet:token-rows') }),
  names({ key: 'bwallet:archived-token-rows', kind: 'settings', changed: tell('bwallet:token-rows') }),
  value({ key: 'bwx:xrows:*', kind: 'settings' }),
  names({ key: 'bwallet.exchange.favs', kind: 'settings' }),

  fields({ key: 'bwallet.prefs', kind: 'settings', only: PREFS, changed: tell('bwallet-prefs') }),
  value({ key: 'bwx.displayCurrency', kind: 'settings', changed: tell('bwx:display-currency') }),
  value({ key: 'bw.chat.roomFilter.v2', kind: 'settings' }),
  value({ key: 'bwx.accent.*', kind: 'settings', clears: true }),
  value({ key: 'bwx.mix.*', kind: 'settings', clears: true }),
  value({ key: 'bwx.pack.*', kind: 'settings', clears: true }),
];
