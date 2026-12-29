import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { allowedPrompt, PAGE_GONE_SAID_MS, pageThere } from './pageThere';
import { AskingTabs, endsWithPage, type Asker } from './promptPlace';

describe('is the page that asked still there', () => {
  test('it answers: yes. It has gone: no. It is only busy: yes, after a moment', async () => {
    expect(await pageThere(async () => ({ there: true }))).toBe(true);
    expect(await pageThere(async () => undefined)).toBe(true);
    expect(await pageThere(() => Promise.reject(new Error('Could not establish connection')))).toBe(false);
    expect(await pageThere(() => new Promise(() => undefined), 5)).toBe(true);
  });
  test('only a yes is checked, on each kind of card', () => {
    const id = 'r1';
    for (const [m, kind] of [
      [{ action: 'PERMISSION_RESPONSE', requestID: id, granted: true }, 'permission'],
      [{ action: 'ONE_SAT_PERMISSION_RESPONSE', requestID: id, approved: true }, 'oneSatPermission'],
      [{ action: 'TWETCH_RESPONSE', requestID: id, allow: true }, 'twetch'],
      [{ action: 'PROVE_HOLDINGS_RESPONSE', requestID: id, allow: true }, 'proveHoldings'],
      [{ action: 'SWAP_RESPONSE', requestID: id, allow: true }, 'swap'],
      [{ action: 'MINT_PRIVATE_RESPONSE', requestID: id, allow: true }, 'mintPrivate'],
      [{ action: 'STREAM_GRANT_RESPONSE', requestID: id, capSatsPerHour: 5 }, 'streamGrant'],
      [{ action: 'BUNDLE_PERMISSION_RESPONSE', bundleID: id, decisions: { a: false, b: true } }, 'bundle'],
    ] as const) {
      expect(allowedPrompt(m)).toEqual({ kind, requestID: id });
      const no = { ...m, granted: false, approved: false, allow: false, capSatsPerHour: null, decisions: { a: false } };
      expect(allowedPrompt(no)).toBeUndefined();
    }
    for (const m of [null, {}, { action: 'toString', requestID: id }, { action: 'createAction', requestID: id }])
      expect(allowedPrompt(m)).toBeUndefined();
  });
  test('what that very page or frame asked ends; the newer page’s, and another frame’s, stay', () => {
    const from = (at: string, tabId = 1): Asker => ({ tabId, windowId: 1, at });
    const ends = (asker: Asker, placed?: 'sheet') =>
      endsWithPage(1, { left: false, at: 'old' }, { placed, lasting: true, askers: [asker] }, 1);
    expect(ends(from('old'))).toBe(true);
    expect(ends(from('new'))).toBe(false);
    expect(ends(from('new'), 'sheet')).toBe(false); // the sheet over the tab is the newer page's
    expect(ends(from('old', 2))).toBe(false);
    const t = new AskingTabs();
    const [old, now, request] = [{}, {}, {}];
    t.begin(old, 'x.com', from('old'));
    t.askersOf(request, 'x.com');
    t.begin(now, 'x.com', from('new'));
    t.forgetDocument('old');
    expect([t.isWaiting(old), t.isWaiting(now)]).toEqual([false, true]);
    expect(t.askersOf(request, 'x.com')).toEqual([]);
  });
});

describe('wiring', () => {
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
  test('checked before any card’s answer is acted on, and nothing is done when the page has gone', () => {
    const gate = bg.indexOf('const yes = isFromExtension && hasSidePanel() && !pageChecked.has(message)');
    expect(gate).toBeGreaterThan(0);
    for (const answer of ["=== 'TWETCH_RESPONSE'", "=== 'SWAP_RESPONSE'", "case 'BUNDLE_PERMISSION_RESPONSE'"])
      expect(gate).toBeLessThan(bg.indexOf(answer));
    const body = bg.slice(gate, bg.indexOf('return true;', gate));
    expect(body.indexOf('if (!gone.length) return void onRuntimeMessage')).toBeLessThan(body.indexOf('pageGone('));
    expect(body).toContain('success: false, error, code');
    const sheet = readFileSync(new URL('../pages/requests/BundleSheet.tsx', import.meta.url), 'utf8');
    const hold = Number(/ANSWER_ERROR_HOLD_MS = (\d+)/.exec(sheet)?.[1]);
    expect(PAGE_GONE_SAID_MS).toBeLessThan(hold);
  });
  test('a frame over the page with nothing to show is taken away', () => {
    expect(bg).toContain("else if (on === 'sheet' && !pendingPrompts().some((p) => mayShowOn('sheet', p))) {");
  });
  test('a frame that goes with something still waiting in it hands that to the window at once', () => {
    const at = bg.indexOf("const left = pendingPrompts().find((p) => placed.get(promptKey(p)) === 'sheet');");
    expect(at).toBeGreaterThan(0);
    expect(bg.slice(at, at + 220)).toContain('if (left) showPromptWindow(left.kind, left.requestID);');
  });
});
