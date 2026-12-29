import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve } from 'path';
import { LOOK_ONLY, sheetOpen, typedSense } from './openSheets';

const SRC = resolve(import.meta.dir, '..');
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith('.tsx') && !/\.(test|fixture)\.tsx$/.test(f))
  .map((f) => ({ f: f.replace(/\\/g, '/'), src: readFileSync(join(SRC, f), 'utf8') }));

describe('every sheet in the wallet is one the page can see (openSheets.ts sheetOpen)', () => {
  /** What sheetOpen looks for, as it is written in our files. */
  const SEEN =
    /role="(alert)?dialog"|role=\{[^}]*dialog|aria-modal|["'` ]fixed inset-0|bw-between-bars|position: 'fixed'|data-holds-wallet|<(ApprovalCard|Sheet|FullSheet|SendConfirmation)\b|useKeepOpen\(/;
  /**
   * Named like a sheet, drawn by somebody else or inside another one that is seen. Say which. A new sheet belongs here
   * only when its cover is really made elsewhere.
   */
  const INSIDE: Record<string, string> = {
    QuoteSheet: 'calls/CallScreen.tsx, which holds for a call from the price on',
    useSellSheet: 'a hook: it draws sell/SellSheet.tsx',
    OfferSheet: 'draws NameOfferSheet (names/NameSheets.tsx)',
    showSheet: 'a function in chat/SealItNow.tsx, no component: it opens the seal card',
    GreenRoomSheet: 'the waiting room of a Space, in spaces/SpaceScreen.tsx',
    ProposalSheet: 'a line on the strategy page (agents/StrategySection.tsx), no cover',
  };
  const named = files.flatMap(({ f, src }) =>
    [
      ...src.matchAll(
        /(?:function|const) (\w+(?:Sheet|Dialog|Modal|Popup))\b(?=\s*(?:\(|=\s*(?:\(|memo|forwardRef|function)))/g,
      ),
    ].map((m) => ({ name: m[1], f, src })),
  );

  test('each component called …Sheet, …Dialog, …Modal or …Popup', () => {
    expect(named.length).toBeGreaterThan(100);
    const unseen = named
      .filter(({ name, src }) => !SEEN.test(src) && !(name in INSIDE))
      .map(({ name, f }) => `${name} (${f})`);
    expect(unseen).toEqual([]);
  });
  test('…and the list above has no name that is seen by itself, or gone', () => {
    for (const name of Object.keys(INSIDE)) {
      const all = named.filter((n) => n.name === name);
      expect([name, all.some((n) => !SEEN.test(n.src))]).toEqual([name, true]);
    }
  });
  test('the ones the review named', () => {
    for (const n of [
      'TradeView',
      'TipSheet',
      'CreatePotSheet',
      'NameSendSheet',
      'TokenLockSheet',
      'SweepMigration',
      'ExtHandoffSend',
    ]) {
      const at = files.find(({ f }) => f.endsWith(`/${n}.tsx`))!;
      expect([n, SEEN.test(at.src)]).toEqual([n, true]);
    }
  });
  test('views with nothing to lose: only these say so', () => {
    expect(
      files
        .filter(({ src }) => src.includes(LOOK_ONLY))
        .map(({ f }) => relative('.', f))
        .sort(),
    ).toEqual([
      'mobile/feed/ImageViewer.tsx',
      'mobile/media/library/NowPlaying.tsx',
      'mobile/nativeChat/NativeChatHost.tsx',
      'mobile/portfolio/PortfolioScreen.tsx',
      'mobile/tabs/TopNav.tsx',
      'mobile/wallet/HistoryScreen.tsx',
    ]);
  });
});

/** Just enough of a page: elements with a box, a style and a parent. */
type El = { marks?: string[]; look?: boolean; box?: [number, number]; css?: Record<string, string>; parent?: El };
const page = (els: El[]) => {
  const body = {};
  const made = new Map<El, unknown>();
  const make = (e: El): unknown => {
    if (made.has(e)) return made.get(e);
    const [width, height] = e.box ?? [400, 700];
    const el = {
      css: { position: 'static', visibility: 'visible', display: 'block', pointerEvents: 'auto', ...e.css },
      marks: e.marks ?? [],
      getBoundingClientRect: () => ({ width, height }),
      hasAttribute: () => !!e.look,
      parentElement: e.parent ? make(e.parent) : body,
    };
    made.set(e, el);
    return el;
  };
  const all = els.map(make) as { marks: string[] }[];
  const d = { body, querySelectorAll: () => all.filter((e) => e.marks.length), elementsFromPoint: () => all };
  const w = { innerWidth: 400, innerHeight: 700, getComputedStyle: (e: { css: unknown }) => e.css };
  return sheetOpen(d as unknown as Document, w as unknown as Window);
};

describe('sheetOpen', () => {
  const fixed = { position: 'fixed' };
  test('a dialog, a cover by its class, or anything fixed that lies over the page', () => {
    expect(page([{ marks: ['dialog'] }])).toBe(true);
    expect(page([{ css: fixed }])).toBe(true);
    expect(page([{ box: [100, 40], parent: { css: fixed } }])).toBe(true);
  });
  test('not the page itself, its bars, or what can’t be seen or touched', () => {
    expect(page([{}])).toBe(false);
    expect(page([{ css: fixed, box: [400, 60] }])).toBe(false);
    for (const css of [{ visibility: 'hidden' }, { display: 'none' }, { pointerEvents: 'none' }])
      expect(page([{ marks: ['dialog'], css }])).toBe(false);
    expect(page([{ marks: ['dialog'], box: [0, 0] }])).toBe(false);
  });
  test('a view with nothing to lose doesn’t count; a sheet over it, or in it, does', () => {
    const view: El = { marks: ['dialog'], look: true, css: fixed };
    expect(page([view])).toBe(false);
    expect(page([view, { marks: ['dialog'], parent: view }])).toBe(true);
    expect(page([view, { css: fixed, parent: view }])).toBe(true);
  });
});

describe('a half-filled field', () => {
  test('counts while it has something in it; a search doesn’t, nor what the page filled in', () => {
    let on: (e: unknown) => void = () => undefined;
    const t = typedSense({ addEventListener: (_: string, f: never) => void (on = f) } as never);
    const field = (o: object = {}) => ({ isConnected: true, value: 'x', type: 'text', getAttribute: () => null, ...o });
    const type = (el: object, isTrusted = true) => on({ isTrusted, target: el });
    expect(t.unsaved()).toBe(false);
    type(field(), false);
    type(field({ type: 'search' }));
    type(field({ placeholder: 'Search people' }));
    type(field({ type: 'checkbox' }));
    expect(t.unsaved()).toBe(false);
    const password = field({ type: 'password', value: 'half' });
    type(password);
    expect(t.unsaved()).toBe(true);
    password.value = '';
    expect(t.unsaved()).toBe(false);
    const gone = field();
    type(gone);
    gone.isConnected = false;
    expect(t.unsaved()).toBe(false);
    type(field({ value: undefined, textContent: 'a message' }));
    expect(t.unsaved()).toBe(true);
  });
});
