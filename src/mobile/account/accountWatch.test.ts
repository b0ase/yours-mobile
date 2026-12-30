import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createAccountWatch } from './accountWatch';

type On = (c: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void;
/** One storage, and the pages open over it. */
const wallet = (first?: string) => {
  let selected = first;
  const heard = new Set<On>();
  const write = (to: string | undefined) => {
    const was = selected;
    selected = to;
    for (const f of [...heard]) f({ selectedAccount: { newValue: to, oldValue: was } }, 'local');
  };
  const page = (locked = false) => {
    const w = createAccountWatch();
    const stop = w.watch({ addListener: (f) => heard.add(f), removeListener: (f) => heard.delete(f) });
    const service = w.knowOwnSwitches({
      update: async (o: { selectedAccount?: string; fail?: boolean }) => {
        await Promise.resolve();
        if (o.fail) throw new Error('storage');
        if (o.selectedAccount) write(o.selectedAccount);
      },
    });
    w.started(selected);
    w.setLocked(locked);
    return { ...w, stop, service };
  };
  return { page, write };
};

describe('the account switched in another page', () => {
  test('a tab and the side panel: the one that didn’t switch is covered, the one that did isn’t', async () => {
    const { page } = wallet('A');
    const [tab, panel] = [page(), page()];
    let told = 0;
    panel.subscribe(() => told++);
    await tab.service.update({ selectedAccount: 'B' });
    expect([tab.covered(), panel.covered(), told]).toEqual([undefined, 'B', 1]);
    const reloaded = page();
    expect(reloaded.covered()).toBeUndefined();
  });
  test('there and back: it stays covered, and says the account that is open now', async () => {
    const { page } = wallet('A');
    const [tab, panel] = [page(), page()];
    await tab.service.update({ selectedAccount: 'B' });
    await tab.service.update({ selectedAccount: 'A' });
    expect(panel.covered()).toBe('A');
    expect(panel.changes()).toBe(2);
    expect(tab.covered()).toBeUndefined();
  });
  test('this page’s own switch, new account or restore never covers it, and a switch that failed changes nothing', async () => {
    const { page, write } = wallet('A');
    const tab = page();
    await tab.service.update({ selectedAccount: 'B' });
    expect(tab.covered()).toBeUndefined();
    await tab.service.update({ selectedAccount: 'C', fail: true }).catch(() => undefined);
    expect(tab.covered()).toBeUndefined();
    write('C'); // now somebody else does it
    expect(tab.covered()).toBe('C');
  });
  test('first start: a page without a wallet takes the first account it hears of', () => {
    const { page, write } = wallet(undefined);
    const start = page();
    write('A');
    expect(start.covered()).toBeUndefined();
    write('B');
    expect(start.covered()).toBe('B');
  });
  test('locked: the lock screen is for whichever account is selected; locking a covered page takes the card away', () => {
    const { page, write } = wallet('A');
    const [locked, open] = [page(true), page()];
    write('B');
    expect([locked.covered(), open.covered()]).toEqual([undefined, 'B']);
    locked.setLocked(false);
    expect(locked.covered()).toBeUndefined();
    open.setLocked(true);
    expect(open.covered()).toBeUndefined();
    open.setLocked(false);
    write('B');
    expect(open.covered()).toBeUndefined();
    write('A');
    expect([locked.covered(), open.covered()]).toEqual(['A', 'A']);
  });
  test('other changes to storage, another area, or the whole wallet removed: no card', () => {
    const heard: On[] = [];
    const w = createAccountWatch();
    w.watch({ addListener: (f) => heard.push(f), removeListener: () => undefined });
    w.started('A');
    w.setLocked(false);
    heard[0]({ accounts: { newValue: {} } }, 'local');
    heard[0]({ selectedAccount: { newValue: 'B', oldValue: 'A' } }, 'session');
    heard[0]({ selectedAccount: { newValue: 'A', oldValue: 'A' } }, 'local');
    expect([w.covered(), w.changes()]).toEqual([undefined, 0]);
    heard[0]({ selectedAccount: { oldValue: 'A' } }, 'local');
    expect([w.covered(), w.changes()]).toEqual([undefined, 1]);
  });
  test('a switch heard before this page had read its account', () => {
    const heard: On[] = [];
    const w = createAccountWatch();
    w.watch({ addListener: (f) => heard.push(f), removeListener: () => undefined });
    heard[0]({ selectedAccount: { newValue: 'B', oldValue: 'A' } }, 'local');
    w.started('A');
    w.setLocked(false);
    heard[0]({ selectedAccount: { newValue: 'B', oldValue: 'A' } }, 'local');
    expect(w.covered()).toBeUndefined();
  });
});

describe('where it is used', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('only the extension has several pages over one wallet; approval windows don’t get the card', () => {
    expect(src('../../contexts/providers/ServiceProvider.tsx')).toContain(
      'if (IS_EXTENSION) watchAccount(chromeStorageService);',
    );
    expect(src('../../App.tsx')).toContain('{IS_EXTENSION && <AccountChangedCard />}');
    expect(src('../../prompt-tab.tsx')).not.toContain('AccountChangedCard');
    expect(src('../PanelPrompt.tsx')).toContain('[OVER_COVER]');
  });
  test('every switch in a page goes through its storage service’s update', () => {
    const s = src('../../services/ChromeStorage.service.ts');
    expect(s.match(/this\.update\(\{ selectedAccount: identityAddress \}\)/g)?.length).toBe(2);
  });
});
