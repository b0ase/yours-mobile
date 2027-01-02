import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { createElement as h } from 'react';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { ServiceContext } from '../../contexts/ServiceContext';
import { SnackbarContext } from '../../contexts/SnackbarContext';
import { miniDom } from '../../testing/miniDom';
import { DoorKeeper } from './DoorKeeper';
import { SpaceScreen } from './SpaceScreen';

/** A link opens another Space while one is on the screen: the real door and the real screen, over a made-up server. */
let dom: ReturnType<typeof miniDom>;
const realFetch = globalThis.fetch;
beforeAll(() => {
  dom = miniDom();
  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
});
afterEach(() => dom.clear());
afterAll(async () => {
  await dom.restore();
  globalThis.fetch = realFetch;
});
const gate = (t: string) => ({ key: `bsv21:${t.toLowerCase()[0].repeat(64)}_0`, symbol: t, dec: 0, minRaw: '1' });
const room = (t: string) => ({ id: t, ticker: t, name: t, metadata: { tokenGate: gate(t) } });
const wallet = new ProtoWallet(new PrivateKey(3));
const inWallet = (child: ReturnType<typeof h>) =>
  h(
    ServiceContext.Provider,
    {
      value: {
        apiContext: { wallet, services: {} },
        chromeStorageService: { getCurrentAccountObject: () => ({}) },
      } as never,
    },
    h(
      SnackbarContext.Provider,
      { value: { message: null, snackBarType: null, addSnackbar: () => undefined, clearSnackbar: () => undefined } },
      child,
    ),
  );

test('the door of one Space is never kept for another', async () => {
  const client = {
    rooms: async () => [room('AAA'), room('BBB')],
    // Hosting in AAA only.
    space: async (t: string) =>
      t === 'AAA'
        ? { space: { id: 's1', title: 'A', host_handle: 'me', status: 'live', started_at: new Date().toISOString() } }
        : {},
    spacePageLink: async () => null,
  } as never;
  const page = await dom.render(inWallet(h(DoorKeeper, { client, ticker: 'AAA', me: 'me' })));
  await dom.settle(200);
  expect(dom.text()).toMatch(/^Door/);
  await page.update(inWallet(h(DoorKeeper, { client, ticker: 'BBB', me: 'me' })));
  await dom.settle(200);
  expect(dom.text()).not.toMatch(/Door/);
});

test('another Space is another screen: one that broke doesn’t take the next with it', async () => {
  const client = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) }) as never;
  // A name that isn't one breaks the first screen as it is drawn.
  const screen = (ticker: string, me: unknown) =>
    inWallet(h(SpaceScreen, { client, ticker, roomName: ticker, me, onClose: () => undefined } as never));
  const quiet = console.error;
  console.error = () => undefined;
  const page = await dom.render(screen('AAA', null));
  await dom.settle(30);
  const first = dom.text();
  await page.update(screen('BBB', 'me'));
  await dom.settle(30);
  console.error = quiet;
  expect(first).toContain('Something went wrong');
  expect(dom.text()).not.toContain('Something went wrong');
});
