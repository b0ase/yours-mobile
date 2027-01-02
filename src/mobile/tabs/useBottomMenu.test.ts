import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createElement as h } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { BottomMenuContext } from '../../contexts/BottomMenuContext';
import { miniDom } from '../../testing/miniDom';
import { asMenuItem, showTab, TAB_TAP, type MobileTab } from './tabs';
import { useBottomMenu } from './useBottomMenu';

/** The real hook in a real router: which address the app is at after a notice, a tap on the bar or a reload. */
let dom: ReturnType<typeof miniDom>;
beforeAll(() => {
  dom = miniDom();
});
afterEach(() => dom.clear());
afterAll(() => dom.restore());

let at = '';
const Page = () => {
  useBottomMenu();
  at = useLocation().pathname;
  return null;
};
const app = async (start: string, first: MobileTab) => {
  let selected = first;
  const el = () =>
    h(
      BottomMenuContext.Provider,
      { value: { selected: asMenuItem(selected), handleSelect: () => undefined } as never },
      h(MemoryRouter, { initialEntries: [start] }, h(Page)),
    );
  // Another mount first: the hook remembers the selection it last routed, across mounts.
  const page = await dom.render(el());
  return {
    select: async (tab: MobileTab) => {
      selected = tab;
      await page.update(el());
    },
  };
};

describe('a notice for the open room', () => {
  test('leaves it open when Chat wasn’t the last tab picked (a reload on the room’s address, a link from Wallet)', async () => {
    const a = await app('/m/chat/help', 'bsv');
    // Whatever the first paint does with the remembered tab, the room is on show when the notice is tapped.
    at = '';
    await dom.clear();
    const b = await app('/m/chat/help', 'bsv');
    expect(at).toBe('/m/chat/help');
    await b.select('chat');
    await dom.run(() => showTab('chat', () => undefined));
    expect(at).toBe('/m/chat/help');
    void a;
  });
  test('goes to Chat from any other screen', async () => {
    await app('/bsv-wallet', 'feed');
    await dom.clear();
    const b = await app('/m/notifications', 'feed');
    await b.select('chat');
    expect(at).toBe('/m/chat');
  });
  test('a tap on the bar still goes to the list', async () => {
    await app('/m/chat/help', 'chat');
    await dom.clear();
    await app('/m/chat/help', 'chat');
    await dom.run(() => window.dispatchEvent(new CustomEvent(TAB_TAP, { detail: 'chat' })));
    expect(at).toBe('/m/chat');
  });
});
