import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { ConnectedSites } from '../../services/connectedSites';
import { SITE_NEWS_KEY } from '../../services/siteNews';

/**
 * A site's look comes off when it is no longer connected, wherever that happened: its own Disconnect, Block, or a
 * permission taken back. The background's one place that knows tells every wallet page (services/siteNews.ts).
 */
type Listener = (ch: Record<string, { newValue?: unknown }>, area: string) => void;
const g = globalThis as Record<string, unknown>;
const had = Object.fromEntries(['window', 'localStorage', 'chrome', 'document'].map((k) => [k, g[k]]));

const disk = new Map<string, unknown>(); // chrome.storage.local
const page = new Map<string, string>(); // localStorage
const heard = new Set<Listener>();
let grants: string[] = [];
const area = {
  get: async (k: string) => (disk.has(k) ? { [k]: structuredClone(disk.get(k)) } : {}),
  set: async (o: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(o)) disk.set(k, structuredClone(v));
    for (const f of heard) f(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { newValue: v }])), 'local');
  },
};
const events = new EventTarget();
g.window = events;
g.localStorage = {
  getItem: (k: string) => page.get(k) ?? null,
  setItem: (k: string, v: string) => void page.set(k, v),
};
g.chrome = {
  storage: { local: area, onChanged: { addListener: (f: Listener) => heard.add(f) } },
  runtime: {
    sendMessage: async () => ({ success: true, data: { groups: grants.map((originator) => ({ originator })) } }),
  },
};
const fresh = (f: string) => import(`${f}?gone`) as Promise<never>;
const T = (await fresh('./connectSiteTheme.ts')) as unknown as typeof import('./connectSiteTheme');
const settle = () => new Promise((r) => setTimeout(r, 5));
afterAll(() => {
  for (const [k, v] of Object.entries(had)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});

const hosts = async () => grants;
const connected = (site: string) => T.ensureSiteConnected(site, hosts);
let sites: ConnectedSites;
beforeEach(() => {
  disk.clear();
  page.clear();
  page.set('bwx.connectTheme.connected', JSON.stringify(['shop.example', 'other.example']));
  grants = [];
  sites = new ConnectedSites(() => area);
});

describe('a site that is no longer connected', () => {
  for (const spelling of ['shop.example', 'https://shop.example', 'shop.example:8443', 'SHOP.example.'])
    test(`loses its look in an open wallet page: ${spelling}`, async () => {
      let looks = 0;
      const look = () => void looks++;
      events.addEventListener(T.CONNECT_THEME_EVENT, look);
      await sites.note('shop.example', 'me');
      page.set('bwx.connectTheme.connected', JSON.stringify(['shop.example', 'shop.example:8443', 'other.example']));
      page.set(
        'bwx.connectTheme.cache',
        JSON.stringify({ 'shop.example': {}, 'shop.example:8443 /x': {}, 'other.example': {} }),
      );
      await sites.forget(spelling);
      events.removeEventListener(T.CONNECT_THEME_EVENT, look);
      expect(looks).toBeGreaterThan(0);
      for (const s of ['https://shop.example', 'https://shop.example:8443', 'shop.example.']) {
        expect([s, T.siteConnected(s), T.siteGone(s), await connected(s)]).toEqual([s, false, true, false]);
      }
      expect(await connected('https://other.example')).toBe(true);
      expect(Object.keys(JSON.parse(page.get('bwx.connectTheme.cache')!))).toEqual(['other.example']);
    });

  test('does not get it back from permissions it still holds, only from the person', async () => {
    grants = ['shop.example'];
    await sites.forget('shop.example');
    expect(await connected('https://shop.example')).toBe(false);
    await sites.allowed('shop.example');
    expect(await connected('https://shop.example')).toBe(true);
    await sites.forget('shop.example');
    await sites.note('shop.example', 'me'); // its identity key again
    expect(await connected('https://shop.example')).toBe(true);
    await sites.forget('shop.example');
    T.markSiteConnected('https://shop.example', undefined, (async () => new Response('', { status: 404 })) as never);
    expect([T.siteGone('shop.example'), await connected('https://shop.example')]).toEqual([false, true]);
    await sites.forget('shop.example'); // and again after that
    expect(await connected('https://shop.example')).toBe(false);
  });

  test('an answer that was on its way when it was taken off brings nothing back', async () => {
    const stamp = sites.stamp('shop.example');
    await sites.forget('shop.example');
    await sites.allowed('shop.example', stamp);
    await sites.note('shop.example', 'me', stamp);
    expect(T.siteGone('shop.example')).toBe(true);
  });

  test('with no wallet page open: the next one that opens knows', async () => {
    grants = ['shop.example'];
    const open = [...heard];
    heard.clear();
    await sites.forget('shop.example');
    expect(T.siteConnected('shop.example')).toBe(true);
    T.takeSiteNews(disk.get(SITE_NEWS_KEY));
    expect(await connected('https://shop.example')).toBe(false);
    for (const f of open) heard.add(f);
  });

  test('a wallet that was reset counts from the start again', async () => {
    for (let i = 0; i < 3; i++) await sites.forget('other.example');
    disk.clear();
    await sites.forget('shop.example');
    expect(T.siteConnected('shop.example')).toBe(false);
  });
});

test('the wallet view: a bundled pack and a site’s own look come off, and stay off while its page goes on naming them', async () => {
  // Loaded anew: another test file may have loaded it before there was a window to listen on.
  const L = (await fresh('./siteLook.ts')) as unknown as typeof import('./siteLook');
  const { wearingConnectedSiteTheme, currentAccentId } = await import('./accent');
  const own = currentAccentId();
  grants = ['shop.example', 'shop.example:8443']; // a pack needs the same leave as a theme file
  await L.wearSiteTab({ theme: 'nautical', origin: 'https://shop.example:8443', path: '/' });
  expect([wearingConnectedSiteTheme(), currentAccentId()]).toEqual([true, 'nautical']);
  await sites.forget('shop.example');
  const M = await import('./connectSiteTheme');
  M.takeSiteNews(disk.get(SITE_NEWS_KEY));
  await settle();
  expect([wearingConnectedSiteTheme(), currentAccentId()]).toEqual([false, own]);
  await L.wearSiteTab({ theme: 'nautical', origin: 'https://shop.example', path: '/again' });
  expect(wearingConnectedSiteTheme()).toBe(false);
  await sites.allowed('shop.example');
  M.takeSiteNews(disk.get(SITE_NEWS_KEY));
  await settle();
  expect(currentAccentId()).toBe('nautical');
  await L.wearSiteTab({ theme: null, origin: null });
  expect(currentAccentId()).toBe(own);
});
