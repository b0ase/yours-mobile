import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { runInNewContext } from 'vm';
import { takeRoomTicker } from '../chat/segmentNav';
import { takePostRequest } from '../feed/postNav';
import type { NotifyTarget } from '../notify/notify';
import { openNotifyTarget } from '../notify/openTarget';
import { onTabRoute, showTab, TAB_SHOW, TAB_TAP, type MobileTab } from '../tabs/tabs';
import { takeSettingsScreen } from '../../utils/settingsSearch';
import { routeFromData, routeFromLocalExtra, routeFromQuery, routeToQuery } from './logic';
import { openPushRoute } from './openRoute';
import { takePlaceRoute } from './places';
import { onPushRoute, takeRouteFrom } from './register';

const ID = '04ea9a26-6e55-4b19-8c16-ee76b8d7397a';
const TXID = 'ab'.repeat(32);
const src = (f: string) => readFileSync(resolve(import.meta.dir, f), 'utf8');
const inFrame = (path: string) => `/m/bapp/bchatx?to=${encodeURIComponent(path)}`;

const realWindow = globalThis.window;
beforeAll(() => {
  (globalThis as { window?: unknown }).window = new EventTarget();
});
afterAll(() => {
  (globalThis as { window?: unknown }).window = realWindow;
});
beforeEach(() => {
  takePlaceRoute();
  takeSettingsScreen();
  takePostRequest();
  takeRoomTicker(true);
  takeRoomTicker(false);
});

/** Tap a push with this data: the tabs picked, and the browser pages opened. */
const tap = (data: Record<string, unknown>) => {
  const tabs: MobileTab[] = [];
  const pages: string[] = [];
  const r = routeFromData(data);
  if (r) openPushRoute(r, { tab: (t) => tabs.push(t), browser: (u) => pages.push(u) });
  return { tabs, pages, route: takePlaceRoute() };
};

describe('a tapped push opens what it is about', () => {
  test('a room or DM: Chat, with the ticker for the pages to look up', () => {
    expect(tap({ kind: 'b_answer', ticker: 'dm-ab' }).tabs).toEqual(['chat']);
    expect(takeRoomTicker(false)).toBe('DM-AB');
    tap({ aps: {}, data: { kind: 'room_message', ticker: 'DM-AB', dm: true } });
    expect(takeRoomTicker(true)).toBe('DM-AB');
  });
  test.each([
    ['co_sign_request', { documentId: ID, url: `/cosign/${ID}` }, inFrame('/contracts/mine/inbox')],
    ['licence_signed', { documentId: ID }, inFrame(`/contracts/signed/${ID}`)],
    ['licence_signed', { documentId: '../../x' }, inFrame('/contracts/mine/signed')],
    ['support_reply', { url: '/support/T-1001' }, inFrame('/support/T-1001')],
    ['support_reply', { url: 'https://elsewhere.test/support/T-1001' }, inFrame('/support')],
    ['job_review', { url: 'https://elsewhere.test/contracts/review' }, inFrame('/contracts/review')],
    ['invite_declined', { url: '/invite' }, inFrame('/invite')],
  ])('%s %j', (kind, data, route) => {
    expect(tap({ kind, ...data })).toEqual({ tabs: [], pages: [], route });
  });
  test('an ID check result: Settings › Verify your identity', () => {
    expect(tap({ kind: 'kyc', url: '/user/account?kyc=approved', decision: 'approved' }).tabs).toEqual(['settings']);
    expect(takeSettingsScreen()).toBe('verify');
  });
  test('money arriving: the Wallet', () => {
    expect(tap({ kind: 'paymail_received' }).tabs).toEqual(['bsv']);
  });
  test('a shared account request goes to its page from anywhere', () => {
    expect(tap({ kind: 'partner_account_request', ticker: 'CO', id: 'r1' }).route).toBe('/m/lock');
  });
  test('a kind we do not know opens nothing, and no address from a notification is ever opened', () => {
    const evil = 'https://elsewhere.test/x';
    for (const kind of ['something_new', 'co_sign_request', 'support_reply', 'kyc', 'paymail_received', 'test']) {
      const r = tap({ kind, url: evil, documentId: evil, id: evil });
      expect(r.pages).toEqual([]);
      expect(r.route ?? '').not.toContain('elsewhere');
    }
    expect(routeFromData({ kind: 'something_new', url: evil })).toBeNull();
  });
});

describe('a tap while the wallet is locked', () => {
  test('is held until the wallet is open, then opens once', () => {
    takeRouteFrom(routeFromData({ kind: 'room_message', ticker: 'DM-AB', dm: 'true' }));
    expect(takeRoomTicker(true)).toBeNull();
    const tabs: MobileTab[] = [];
    const go = { tab: (t: MobileTab) => void tabs.push(t), browser: null };
    onPushRoute((r) => openPushRoute(r, go))(); // unlocked: the engine starts listening
    expect(tabs).toEqual(['chat']);
    expect(takeRoomTicker(true)).toBe('DM-AB');
    onPushRoute((r) => openPushRoute(r, go))();
    expect(tabs).toEqual(['chat']);
  });
});

describe('a tapped row in the notifications list', () => {
  const open = (t: NotifyTarget) => {
    const did: string[] = [];
    openNotifyTarget(t, { navigate: (p) => did.push(p), select: (x) => did.push(`tab ${x}`) });
    return did;
  };
  test('a room or DM opens that conversation', () => {
    expect(open({ type: 'room', ticker: 'BUILD' })).toEqual(['tab chat']);
    expect(takeRoomTicker(false)).toBe('BUILD');
    open({ type: 'room', ticker: 'DM-AB', dm: true });
    expect(takeRoomTicker(true)).toBe('DM-AB');
  });
  test('a post opens that post', () => {
    expect(open({ type: 'post', txid: TXID, twetchId: 7 })).toEqual(['/m/feed']);
    expect(takePostRequest()).toEqual({ txid: TXID, twetchId: 7 });
  });
  test('the sheet and the page share the rule, and the Feed takes the post', () => {
    for (const f of ['../notify/NotificationsPage.tsx', '../notify/NotificationsPanel.tsx'])
      expect(src(f)).toMatch(/openNotifyTarget\([\s\S]{0,80}showTab\(/);
    expect(src('../wide/WideShell.tsx')).toMatch(/onOpenPost=\{\(t\) => openNotifyTarget\(t/);
    expect(src('../feed/FeedPage.tsx')).toMatch(/takePostRequest\(\)[\s\S]{0,200}onPostRequest\(take\)/);
  });
  test('the tab shows even when it was already the selected one, under another page', () => {
    const seen: string[] = [];
    const on = (e: Event) => void seen.push((e as CustomEvent<string>).detail);
    window.addEventListener(TAB_SHOW, on);
    showTab('chat', (t) => void seen.push(`select ${t}`));
    window.removeEventListener(TAB_SHOW, on);
    expect(seen).toEqual(['select chat', 'chat']);
  });
  test('a notice is not a tap on the bar: an open room, a draft or a half-filled Send form stays', () => {
    const taps: string[] = [];
    const on = (e: Event) => void taps.push((e as CustomEvent<string>).detail);
    window.addEventListener(TAB_TAP, on);
    for (const tab of ['chat', 'bsv', 'feed', 'settings'] as const) showTab(tab, () => undefined);
    window.removeEventListener(TAB_TAP, on);
    expect(taps).toEqual([]);
    // The room keeps its address, which is what keeps it open.
    expect(onTabRoute('/m/chat/BUILD', '/m/chat')).toBe(true);
    expect(onTabRoute('/m/chat', '/m/chat')).toBe(true);
    expect(onTabRoute('/m/chatter', '/m/chat')).toBe(false);
    expect(onTabRoute('/m/notifications', '/m/chat')).toBe(false);
    expect(onTabRoute('/m/settings/x', '/m/settings')).toBe(false);
    expect(src('../tabs/useBottomMenu.tsx')).toMatch(/onTabRoute\(path\.current, route\)\) navigate\(route\)/);
  });
});

describe('a notice made on this device', () => {
  test('a post and a payment go where the list would take them', () => {
    expect(routeFromLocalExtra({ target: { type: 'post', txid: TXID, twetchId: 7 } })).toEqual({
      segment: 'post',
      ticker: '',
      id: TXID,
      twetchId: 7,
    });
    expect(routeFromLocalExtra({ target: { type: 'wallet' } })).toEqual({
      segment: 'place',
      ticker: '',
      place: 'wallet',
    });
  });
});

describe('the web wallet’s service worker gives the same answers', () => {
  const sw = { self: { addEventListener() {}, location: { origin: '' } }, URL, Date, out: null as unknown };
  runInNewContext(`${src('../../web/push-sw.js')}\nout = routeQuery;`, sw);
  const routeQuery = sw.out as (d: Record<string, unknown>) => string;

  test.each([
    { kind: 'room_message', ticker: 'DM-AB', dm: true },
    { kind: 'b_answer', room: '$build' },
    { kind: 'room_message' },
    { kind: 'sign_request', ticker: 'DEAL', documentId: ID },
    { kind: 'sign_in' },
    { kind: 'space_live', url: 'bwalletx://space/lounge' },
    { kind: 'space_reminder', slug: 'lounge' },
    { kind: 'partner_account_request', ticker: 'CO', id: 'r1' },
    { kind: 'co_sign_request', documentId: ID },
    { kind: 'licence_signed', documentId: ID },
    { kind: 'licence_signed', documentId: 'x y' },
    { kind: 'support_reply', url: '/support/T-12' },
    { kind: 'support_reply' },
    { kind: 'job_review' },
    { kind: 'invite_declined' },
    { kind: 'kyc' },
    { kind: 'paymail_received' },
    { kind: 'call', ticker: 'X' },
    { kind: 'something_new', url: 'https://elsewhere.test' },
    { kind: '__proto__' },
    { kind: 'constructor' },
    { kind: 'toString', ticker: 'BUILD' },
    { kind: 'hasOwnProperty' },
    { kind: 7 },
  ])('%j', (data) => {
    const r = routeFromData(data);
    expect(routeQuery(data)).toBe(r ? routeToQuery(r) : '');
    if (r) expect(routeFromQuery(`?${routeToQuery(r)}`)).toEqual(r);
  });
});

test('the page opener is mounted beside the router’s pages, not inside one of them', () => {
  expect(src('../../../vite.config.mobile.ts')).toMatch(/<ErrorNavBridge \/><OpenPlace \/>/);
});
