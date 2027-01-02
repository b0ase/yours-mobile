import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { OrdLockV2 } from '@1sat/templates';
import { BottomMenuContext } from '../../contexts/BottomMenuContext';
import { ThemeContext } from '../../contexts/ColorThemeContext';
import { ServiceContext } from '../../contexts/ServiceContext';
import { SnackbarContext } from '../../contexts/SnackbarContext';
import { miniDom } from '../../testing/miniDom';
import { theme } from '../../theme';
import { TradeView } from './TradeView';

/** The real page of two tokens, each with one listing, from a made-up index. */
const A = `${'a'.repeat(64)}_0`;
const B = `${'b'.repeat(64)}_0`;
const seller = new PrivateKey(77).toPublicKey().toAddress();
const script = Utils.toBase64(OrdLockV2.lock(seller, seller, 5_000).toBinary());
const realFetch = globalThis.fetch;
let dom: ReturnType<typeof miniDom>;
beforeAll(() => {
  dom = miniDom();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    const id = u.searchParams.get('id') ?? /bsv21\/([0-9a-f]{64}_0)/.exec(u.pathname)?.[1];
    if (u.pathname === '/api/bsv20/market')
      return Response.json([
        {
          outpoint: `${id === A ? '1'.repeat(64) : '2'.repeat(64)}_0`,
          amt: '100',
          price: id === A ? '5000' : '9000',
          owner: seller,
          id,
        },
      ]);
    if (u.pathname.endsWith('/outputs'))
      return Response.json((JSON.parse(String(init?.body)) as string[]).map((outpoint) => ({ outpoint })));
    if (u.pathname.startsWith('/api/txos/')) return Response.json({ script });
    if (/\/bsv21\/[0-9a-f]{64}_0$/.test(u.pathname))
      return Response.json({ id, token: { sym: id === A ? 'AAA' : 'BBB', dec: 0, amt: '1000' } });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
});
afterAll(async () => {
  await dom.restore();
  globalThis.fetch = realFetch;
});

test('a listing picked on one token’s page is not on another’s', async () => {
  const wallet = Object.assign(new ProtoWallet(new PrivateKey(5)), {
    listOutputs: async () => ({ totalOutputs: 0, outputs: [] }),
    listActions: async () => ({ totalActions: 0, actions: [] }),
  });
  const nothing = () => undefined;
  const page = (id: string) =>
    h(
      MemoryRouter,
      null,
      h(
        ServiceContext.Provider,
        {
          value: {
            apiContext: { wallet, services: {}, chain: 'main' },
            chromeStorageService: { getCurrentAccountObject: () => ({}), getCustomFeeRate: () => 100 },
          } as never,
        },
        h(
          ThemeContext.Provider,
          { value: { theme } as never },
          h(
            BottomMenuContext.Provider,
            { value: { selected: null, handleSelect: nothing } as never },
            h(
              SnackbarContext.Provider,
              { value: { message: null, snackBarType: null, addSnackbar: nothing, clearSnackbar: nothing } },
              h(TradeView, { id, rate: 20, fav: false, onFav: nothing, onBack: nothing, onPick: nothing }),
            ),
          ),
        ),
      ),
    );
  const at = await dom.render(page(A));
  await dom.settle(150);
  expect(dom.text()).toContain('$AAA');
  await dom.click('Buy');
  expect(dom.text()).toMatch(/Buy for/);
  await at.update(page(B));
  await dom.settle(150);
  expect(dom.text()).toContain('$BBB');
  expect(dom.text()).not.toMatch(/Buy for/);
});
