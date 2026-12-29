import { personRefused } from './leftOut';
import { PAGE_GONE_CODE, pageGoneError } from './promptWatchdog';
import { siteFailure } from './siteError';
import { hasLastingAnswer } from './permissionBundle';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  allAskers,
  AskingTabs,
  endsWithPage,
  mayShow,
  pageOrigin,
  panelFor,
  promptKey,
  surfaceOf,
  type Asker,
  type Surface,
} from './promptPlace';
import { couldAsk } from './lineCalls';
import { PermissionBundler } from './permissionBundle';

const TAB: Asker = { tabId: 1, windowId: 10, app: false };
const APP: Asker = { tabId: 2, windowId: 20, app: true };
const bg = readFileSync(resolve(__dirname, '..', 'background.ts'), 'utf8');

describe('who asked', () => {
  test('one site in a tab and as an app: each request keeps the tab whose call was waiting', () => {
    const t = new AskingTabs();
    const a = {};
    const r1 = { requestID: 'connect' };
    t.begin(a, 'x.com', TAB);
    expect(t.askersOf(r1, 'x.com')).toEqual([TAB]);
    t.end(a);
    t.begin({}, 'x.com', APP);
    // The same question later, so with the same ID: this time the app asks it.
    expect(t.askersOf({ requestID: 'connect' }, 'x.com')).toEqual([APP]);
    expect(t.askersOf(r1, 'x.com')).toEqual([TAB]); // not the last caller
    t.join(r1, APP);
    t.join(r1, APP);
    expect(t.askersOf(r1, 'x.com')).toEqual([TAB, APP]);
  });
  test('both waiting: both, so it goes to the wallet’s own window', () => {
    const t = new AskingTabs();
    t.begin({}, 'x.com', TAB);
    t.begin({}, 'x.com', APP);
    t.begin({}, 'other.com', { tabId: 3, windowId: 30 });
    expect(t.askersOf({}, 'x.com')).toEqual([TAB, APP]);
    expect(panelFor([TAB, APP], [10, 20], 10)).toBeUndefined();
  });
  test('its call already answered: the site’s last tab, unless that tab closed; nobody for the wallet’s own pages', () => {
    const t = new AskingTabs();
    const a = {};
    t.begin(a, 'x.com', APP);
    t.end(a);
    expect(t.askersOf({}, 'x.com')).toEqual([APP]);
    t.forgetTab(APP.tabId);
    expect(t.askersOf({}, 'x.com')).toEqual([]);
    expect(t.askersOf({}, undefined)).toEqual([]);
  });
  test('names are compared the wallet’s way, and one call is one call however often it comes back', () => {
    const t = new AskingTabs((s) => s.toLowerCase());
    const a = {};
    t.begin(a, 'X.com', TAB);
    t.begin(a, 'X.com', TAB);
    expect(t.waiting('x.com')).toEqual([TAB]);
    t.end(a);
    expect(t.waiting()).toEqual([]);
  });
  test('a surface waits only for calls from its own window or page', () => {
    const t = new AskingTabs();
    t.begin({}, 'x.com', TAB);
    expect(t.busy('panel 10', undefined)).toBe(true);
    expect(t.busy('panel 20', undefined)).toBe(false);
    expect(t.busy('sheet', 1)).toBe(true);
    expect(t.busy('sheet', 2)).toBe(false);
  });
  test('the tabs of a sheet with several requests, once each', () => {
    expect(allAskers([[TAB], [TAB, APP], []])).toEqual([TAB, APP]);
  });
});

describe('the page that asked is still there', () => {
  const at = (page?: string): Asker => ({ tabId: 1, windowId: 10, page });
  test('another site in the same tab: not there, and nothing is remembered from before', () => {
    const t = new AskingTabs();
    const r = {};
    t.begin({}, 'x.com', at('https://x.com'));
    const [asker] = t.askersOf(r, 'x.com');
    expect(t.stillThere(asker)).toBe(true);
    t.navigated(1, 'https://x.com'); // a reload, or its own next page
    expect(t.stillThere(asker)).toBe(true);
    t.navigated(1, 'https://evil.example');
    expect(t.stillThere(asker)).toBe(false);
    expect(t.waiting()).toEqual([]);
    expect(t.askersOf({}, 'x.com')).toEqual([]);
    t.begin({}, 'evil.example', at('https://evil.example')); // the new site's own calls don't bring the old one back
    expect(t.stillThere(asker)).toBe(false);
  });
  test('a page nobody can name is never "still there"', () => {
    const t = new AskingTabs();
    t.begin({}, 'x.com', at(undefined));
    expect(t.stillThere(at(undefined))).toBe(false);
    t.begin({}, 'x.com', at('https://x.com'));
    t.navigated(1, '');
    expect(t.stillThere(at('https://x.com'))).toBe(false);
    for (const u of [undefined, '', 'about:blank', 'data:text/html,x', 'nonsense']) expect(pageOrigin(u)).toBe('');
    expect(pageOrigin('https://x.com/a?b#c')).toBe('https://x.com');
  });
});

describe('which panel', () => {
  test('only the one in the window that asked', () => {
    expect(panelFor([TAB], [10, 20], undefined)).toBe('panel 10');
    expect(panelFor([TAB], [20], 20)).toBeUndefined();
    expect(panelFor([APP], [10], 10)).toBeUndefined();
    expect(panelFor([TAB, { tabId: 9, windowId: 10 }], [10], undefined)).toBe('panel 10');
  });
  test('nobody known: the panel in the window in use, or the only one', () => {
    expect(panelFor([], [10, 20], 20)).toBe('panel 20');
    expect(panelFor([], [10], undefined)).toBe('panel 10');
    expect(panelFor([], [10], 20)).toBeUndefined();
    expect(panelFor([], [10, 20], undefined)).toBeUndefined();
    expect(panelFor([], [], undefined)).toBeUndefined();
  });
});

describe('one prompt, one place', () => {
  const live =
    (...on: Surface[]) =>
    (s: Surface) =>
      s === 'window' || on.includes(s);
  const nowhere = () => undefined;
  test('a panel never takes what is over a page or in the window, and the window takes what has no place', () => {
    expect(mayShow('panel 10', 'sheet', live('sheet', 'panel 10'), nowhere)).toBe(false);
    expect(mayShow('panel 10', 'window', live('panel 10'), () => 'panel 10')).toBe(false);
    expect(mayShow('panel 10', undefined, live('panel 10'), nowhere)).toBe(false);
    expect(mayShow('panel 10', undefined, live('panel 10'), () => 'panel 10')).toBe(true);
    expect(mayShow('window', undefined, live(), nowhere)).toBe(true);
    expect(mayShow('window', 'panel 10', live('panel 10'), nowhere)).toBe(false);
  });
  test('a surface that is gone keeps nothing: the window takes it', () => {
    expect(mayShow('window', 'sheet', live(), nowhere)).toBe(true);
    expect(mayShow('window', 'panel 10', live(), nowhere)).toBe(true);
  });
  test('the page says which surface it is; anything else is the window', () => {
    expect(surfaceOf('sheet')).toBe('sheet');
    expect(surfaceOf('panel 12')).toBe('panel 12');
    for (const x of [undefined, null, 'panel', 'panel x', 'sheet ', 3]) expect(surfaceOf(x)).toBe('window');
    expect(promptKey({ kind: 'bundle', requestID: 'a' })).not.toBe(promptKey({ kind: 'permission', requestID: 'a' }));
  });
});

test('a request that waits behind the site’s open sheet is told about (it may come from another window)', () => {
  const told: string[] = [];
  const b = new PermissionBundler({
    setTimer: () => 0,
    clearTimer: () => undefined,
    onReady: () => undefined,
    onQueue: (open: { id: string }, r: { requestID: string }) => told.push(`${open.id} ${r.requestID}`),
  } as never);
  const ask = (requestID: string) => b.add({ requestID, originator: 'x.com', type: 'protocol' } as never);
  const open = ask('a')!;
  b.flush(open.id);
  b.freeze(open.id);
  ask('b');
  expect(told).toEqual([`${open.id} b`]);
});

describe('background wiring', () => {
  test('only a page with no tab is a side panel (not the wallet’s own window)', () => {
    expect(bg).toContain('const isPanel = !port.sender?.tab && hasSidePanel();');
  });
  test('✕ refuses what its sheet shows, not everything', () => {
    const at = bg.indexOf("case 'DISMISS_PROMPT_PANEL': {");
    const body = bg.slice(at, bg.indexOf("case 'CLOSE_PROMPT_WINDOW': {", at));
    expect(body).toContain('denyPrompts(');
    expect(body).not.toContain('denyAllPendingPrompts');
  });
  test('the phone and web wallet: no side panel, so every prompt and the unlock go the way they did', () => {
    const show = bg.slice(bg.indexOf('  showPromptUi = (kind, requestID, call) => {'));
    expect(
      show.indexOf("if (!hasSidePanel() || kind === 'unlock') return showPromptWindow(kind, requestID);"),
    ).toBeLessThan(show.indexOf('const panel = panelFor('));
    const unlock = bg.slice(bg.indexOf('  showUnlockUi = (more = false) => {'));
    expect(unlock.indexOf('if (hasSidePanel()) {')).toBeLessThan(unlock.indexOf('if (activePopupPorts.size > 0) {'));
  });
  test('one rule decides whether a prompt may be a sheet over a page, wherever a sheet is chosen', () => {
    const rule = bg.slice(bg.indexOf('const sheetTab = ('), bg.indexOf('const mayShowOn = '));
    // The site as the tab choice reads it: a 1Sat prompt keeps it one level down. No site named: no sheet.
    expect(rule).toContain('promptRequest(kind, requestID)?.originator');
    expect(rule).toContain('!site) return undefined;');
    expect(rule).toContain('framedByStranger(site');
    expect(rule).toContain('inPageTamperedTabs.has(');
    expect(rule).toContain('stillThere(');
    for (const check of ['framedByStranger(', 'inPageTamperedTabs.has(']) expect(bg.split(check)).toHaveLength(2);
    // Every "put it on the sheet" follows the rule.
    for (const [i, part] of bg.split("placed.set(promptKey({ kind, requestID }), 'sheet');").slice(0, -1).entries())
      expect([i, part.slice(-1200).includes('sheetTab(kind, requestID)')]).toEqual([i, true]);
    const payload = bg.slice(
      bg.indexOf('const getPendingPromptPayload = '),
      bg.indexOf('const getPendingPromptPayloadRaw'),
    );
    expect(payload).toContain('topsFor(promptRequest(kind, requestID)?.originator');
  });
  test('the content script shows a sheet only on the site that asked', () => {
    const cs = readFileSync(resolve(__dirname, '..', 'content.ts'), 'utf8');
    expect(cs).toContain('if (msg.page !== location.origin) return false;');
  });
  test('read-only calls (bwxGetMail, bwxBalance…) are calls too: their tab is remembered', () => {
    expect(bg).toContain("message.action !== 'bwxSessionSpend'");
  });
});

describe('what was asked ends with its page', () => {
  const on = (tabId: number, windowId = 10): Asker => ({ tabId, windowId, page: 'https://x.com' });
  const ends = (left: boolean, p: Partial<Parameters<typeof endsWithPage>[2]>, sheet: number | undefined = undefined) =>
    endsWithPage(1, { left }, { placed: undefined, lasting: false, askers: [on(1)], ...p }, sheet);
  test('the sheet over it, whoever may show it by now, also when the same site only loads again', () => {
    expect(ends(true, { placed: 'sheet' }, 1)).toBe(true);
    expect(ends(false, { placed: 'sheet' }, 1)).toBe(true);
    expect(ends(true, { placed: 'sheet', askers: [on(2)] }, 2)).toBe(false); // the sheet is over another page
  });
  test('one that only it asked for, wherever it is shown; not when it only loads again', () => {
    expect(ends(true, {})).toBe(true);
    expect(ends(true, { placed: 'window' })).toBe(true);
    expect(ends(true, { placed: 'panel 10' })).toBe(true);
    expect(ends(false, {})).toBe(false);
  });
  test('never another page’s, a shared one, or one nobody is known for', () => {
    expect(ends(true, { askers: [on(2)] })).toBe(false);
    expect(ends(true, { askers: [on(1), on(2)] })).toBe(false);
    expect(ends(true, { askers: [] })).toBe(false);
  });
  test('two asked, and both go one after the other: with the last one it ends', () => {
    const t = new AskingTabs();
    const [a, b, shared] = [{}, {}, {}];
    t.begin(a, 'x.com', on(1));
    t.begin(b, 'x.com', on(2));
    expect(t.askersOf(shared, 'x.com')).toEqual([on(1), on(2)]);
    t.forgetTab(1);
    expect(t.askersOf(shared, 'x.com')).toEqual([on(2)]);
    const ends = endsWithPage(
      2,
      { left: true },
      { placed: 'window', lasting: false, askers: t.askersOf(shared, 'x.com') },
      undefined,
    );
    expect(ends).toBe(true);
    // The tab goes on with another page: what that one asks is its own.
    const next = {};
    t.begin({}, 'x.com', { ...on(1), doc: 'new' });
    t.end(b);
    expect(t.askersOf(next, 'x.com')).toEqual([{ ...on(1), doc: 'new' }]);
    t.forgetOlder(1, 'newer');
    expect(t.askersOf(next, 'x.com')).toEqual([]);
  });
  test('its newer page asks: what the older one asked ends, what the newer one or a frame asks stays', () => {
    const doc = (d?: string): Asker => ({ ...on(1), doc: d });
    const now = (asker: Asker, lasting: boolean) =>
      endsWithPage(1, { left: false, now: 'new' }, { placed: 'window', lasting, askers: [asker] }, undefined);
    for (const lasting of [true, false]) {
      expect(now(doc('old'), lasting)).toBe(true);
      expect(now(doc('new'), lasting)).toBe(false);
      expect(now(doc(), lasting)).toBe(false);
      expect(now({ ...doc('old'), tabId: 2 }, lasting)).toBe(false);
    }
    const t = new AskingTabs();
    const [old, frame] = [{}, {}];
    t.begin(old, 'x.com', doc('old'));
    t.begin(frame, 'x.com', doc());
    expect(t.loadedAgain(1, 'old')).toBe(false);
    expect(t.loadedAgain(1, 'new')).toBe(true);
    t.forgetOlder(1, 'new');
    expect([t.isWaiting(old), t.isWaiting(frame)]).toEqual([false, true]);
  });
  test('a call still running when its page went: its later prompt has nobody, until it ends or the site asks again', () => {
    const t = new AskingTabs();
    const call = {};
    t.begin(call, 'x.com', on(1));
    expect(t.askedByGonePage('x.com')).toBe(false);
    expect(t.leaves(1, 'https://x.com')).toBe(false);
    expect(t.leaves(1, 'https://y.com')).toBe(true);
    expect(t.leaves(1, undefined)).toBe(true);
    expect(t.leaves(7, 'https://y.com')).toBe(false);
    t.forgetTab(1);
    expect(t.askersOf({}, 'x.com')).toEqual([]);
    expect(t.askedByGonePage('x.com')).toBe(true);
    expect(t.askedByGonePage('y.com')).toBe(false);
    expect(t.askedByGonePage(undefined)).toBe(false);
    const other = {};
    t.begin(other, 'x.com', on(2));
    expect(t.askedByGonePage('x.com')).toBe(false);
    t.end(other);
    t.end(call);
    expect(t.askedByGonePage('x.com')).toBe(false);
  });
  test('something that lasts ends with its page, wherever it is shown and whoever else may have asked it', () => {
    for (const p of [
      { placed: 'window' as const },
      { placed: 'panel 10' as const },
      { askers: [on(1), on(2)] },
      { placed: 'window' as const, askers: [on(1), on(2)] },
    ])
      expect(ends(true, { ...p, lasting: true })).toBe(true);
    expect(ends(true, { askers: [on(2)], lasting: true })).toBe(false);
    expect(ends(true, { askers: [], lasting: true })).toBe(false);
    expect(ends(false, { lasting: true })).toBe(false); // only loaded again, and its sheet is not over that page
  });
  test('what lasts: a payment, a signature, a seal, a proof, a contact to save; not a plain question', () => {
    const r = (more: object) => ({ requestID: 'x', type: 'protocol', originator: 'x.com', ...more }) as never;
    for (const more of [
      { type: 'spending' },
      { seal: {} },
      { contactSave: {} },
      { collectibleProof: true },
      { linkage: {} },
    ])
      expect([more, hasLastingAnswer(r(more))]).toEqual([more, true]);
    for (const more of [{}, { balanceRead: true }, { mailRead: true }, { reconnect: true }, { type: 'basket' }])
      expect([more, hasLastingAnswer(r(more))]).toEqual([more, false]);
  });
  test('a payment was asked by a call that pays: a small question from another tab has no part in it', () => {
    const t = new AskingTabs();
    t.begin({ action: 'getPublicKey' }, 'x.com', on(1));
    t.begin({ action: 'getPublicKey' }, 'x.com', on(2));
    t.begin({ action: 'createAction' }, 'x.com', on(1));
    expect(t.askersOf({}, 'x.com', couldAsk({ type: 'spending' }))).toEqual([on(1)]);
    expect(t.askersOf({}, 'x.com')).toHaveLength(2);
    // Nobody who could: as before, everybody who waits.
    expect(t.askersOf({}, 'x.com', () => false)).toHaveLength(2);
  });
  test('each line of a sheet goes with the call that asked just that', () => {
    const t = new AskingTabs();
    const enc = (name: string, counterparty?: string) => ({
      action: 'encrypt',
      params: { protocolID: [2, name], counterparty },
    });
    t.begin(enc('Shared line'), 'x.com', on(1));
    t.begin(enc('only first'), 'x.com', on(1));
    t.begin(enc('shared line'), 'x.com', on(2));
    t.begin({ action: 'bwxBalanceSummary' }, 'x.com', on(1));
    t.begin({ action: 'bwxGetMail' }, 'x.com', on(2));
    t.begin({ action: 'createAction', params: { outputs: [{ basket: 'cards' }] } }, 'x.com', on(2));
    const who = (line: object) => t.askersOf({}, 'x.com', couldAsk(line)).map((a) => a.tabId);
    const protocol = (name: string, more = {}) => ({ type: 'protocol', protocolID: [2, name], ...more });
    expect(who(protocol('shared line'))).toEqual([1, 2]);
    expect(who(protocol('only first', { counterparty: 'self' }))).toEqual([1]);
    expect(who(protocol('balance', { balanceRead: true }))).toEqual([1]);
    expect(who(protocol('mail', { mailRead: true }))).toEqual([2]);
    expect(who({ type: 'basket', basket: 'cards' })).toEqual([2]);
    // None fits: it may be any of them.
    expect(who(protocol('something else'))).toEqual([1, 2]);
    expect(couldAsk(protocol('p', { counterparty: '02a' }))(enc('p', '02b'))).toBe(false);
  });
  test('a swap, a mint, an envelope… knows the very call that made it, with one in each tab', () => {
    const t = new AskingTabs();
    const [a, b] = [{ action: 'bwxSwapAccept' }, { action: 'bwxSwapAccept' }];
    t.begin(a, 'x.com', on(1));
    t.begin(b, 'x.com', on(2));
    const [ra, rb] = [{}, {}];
    t.askedBy(ra, a);
    t.askedBy(rb, b);
    expect(t.askersOf(ra, 'x.com')).toEqual([on(1)]);
    expect(t.askersOf(rb, 'x.com')).toEqual([on(2)]);
    for (const kind of ['mintPrivate', 'themeOffer', 'proveHoldings', 'swap', 'twetch', 'streamGrant'])
      expect(bg.split(`showPromptUi('${kind}', requestID, call);`).length).toBeGreaterThan(1);
  });
  test('one sheet for two tabs only when both ask the same: a seal or a payment with the same details', () => {
    const t = new AskingTabs();
    const pay = (satoshis: number) => ({ action: 'createAction', params: { outputs: [{ satoshis }] } });
    const [mine, same, other] = [pay(5), pay(5), pay(6)];
    t.begin(mine, 'x.com', on(1));
    t.begin(same, 'x.com', on(2));
    t.begin(other, 'x.com', on(3));
    expect(t.sameQuestion(same, [on(1)], true)).toBe(true);
    expect(t.sameQuestion(other, [on(1)], true)).toBe(false);
    expect(t.sameQuestion(other, [on(1)], false)).toBe(true);
    const small = { action: 'getPublicKey', params: {} };
    t.begin(small, 'x.com', on(2));
    expect(t.sameQuestion(small, [on(1)], false)).toBe(false);
    expect(t.sameQuestion(small, [on(2)], false)).toBe(false); // itself
  });
  test('the page loaded again: what the old one asked has nobody left, what the new one asks stays', () => {
    const t = new AskingTabs();
    const [old, frame, fresh] = [{}, {}, {}];
    t.begin(old, 'x.com', { ...on(1), doc: 'old' });
    t.begin(frame, 'x.com', on(1));
    t.begin(fresh, 'x.com', { ...on(1), doc: 'new' });
    t.forgetPage(1, 'old');
    expect([old, frame, fresh].map((c) => t.isWaiting(c))).toEqual([false, false, true]);
  });
  test('nothing is handed to another tab; a call whose own page is still there is asked again from the start', () => {
    const gone = bg.slice(bg.indexOf('  pageGone = (tabId, left, now, at) => {'), bg.indexOf('// HANDLE WINDOW CLOSE'));
    expect(gone).not.toMatch(/showPromptUi|askingTabs\.(join|askedBy)/);
    expect(gone.indexOf('askingTabs.forgetTab(tabId)')).toBeLessThan(gone.indexOf('endPrompts(mine)'));
    const answer = bg.slice(bg.indexOf('const sendResponse: CallbackResponse = (response) => {'));
    expect(answer.indexOf('askAgain(message)')).toBeGreaterThan(0);
    expect(answer.indexOf('askAgain(message)')).toBeLessThan(answer.indexOf('askingTabs.end(message)'));
    expect(bg).toContain("if (!call || typeof call !== 'object' || !askingTabs.isWaiting(call)) return false;");
  });
  test('a page that has gone is its own reason, never the person’s No, so nothing remembers it as one', () => {
    const e = pageGoneError();
    expect(e.code).toBe(PAGE_GONE_CODE);
    expect(personRefused(e, true)).toBe(false);
    expect(siteFailure('getPublicKey', e)).toMatchObject({ code: PAGE_GONE_CODE, class: 'unavailable', retry: 'safe' });
    expect(siteFailure('getPublicKey', new Error(e.message))).toMatchObject({ code: PAGE_GONE_CODE });
    const gone = bg.slice(bg.indexOf('  pageGone = (tabId, left, now, at) => {'), bg.indexOf('// HANDLE WINDOW CLOSE'));
    expect(gone).toContain('endPrompts(');
    expect(gone).not.toContain('denyPrompts(');
    const end = bg.slice(bg.indexOf('  const endPrompts = ('), bg.indexOf('  denyAllPendingPrompts = () => {'));
    expect(end).toContain('failUnshownPrompt(p, pageGoneError())');
    // The balance, collectibles, mail and proof cards: a reason with a code of its own is passed on, not stored.
    const ask = bg.slice(bg.indexOf('const askSiteReadLine = async ('), bg.indexOf('const askBalanceRead = '));
    expect(ask).toContain("if (!e || personRefused(e, onScreen) || typeof e.code !== 'string') return resolve(false);");
  });
  test('background.ts looks before it forgets, for a closed tab and for one that moves on', () => {
    const at = (s: string) => bg.indexOf(s);
    expect(at('pageGone(tabId, true);')).toBeGreaterThan(0);
    expect(at('pageGone(tabId, true);')).toBeLessThan(at('askingTabs.forgetTab(tabId);'));
    expect(at('if (left) pageGone(tabId, true);')).toBeGreaterThan(0);
    expect(at('if (left) pageGone(tabId, true);')).toBeLessThan(at('askingTabs.navigated(tabId, page);'));
  });
});
