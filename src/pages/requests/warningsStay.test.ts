/** A warning on an approval card is never replaced by another line: each card here has two things to say, and says both. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createElement as h, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { BottomMenuContext } from '../../contexts/BottomMenuContext';
import { ServiceContext } from '../../contexts/ServiceContext';
import { SnackbarContext } from '../../contexts/SnackbarContext';
import type { BundleRequest } from '../../services/permissionBundle';
import { BundleSheet } from './BundleSheet';

const SITE = 'shop.example.com';
const TOP = 'news.example.org';
const req = (requestID: string, extra: Partial<BundleRequest>): BundleRequest => ({
  requestID,
  type: 'protocol',
  originator: SITE,
  ...extra,
});
/** background.ts askFramePair and askReconnect, as they make them. */
const reconnect = req('reconnect-1', {
  protocolID: [1, 'identity key retrieval'],
  counterparty: 'self',
  reconnect: true,
  reason: 'Reconnect after disconnect',
});
const framed = {
  ...reconnect,
  requestID: 'reconnect-frame-1',
  framePair: TOP,
  reason: `Use your wallet inside ${TOP}`,
};

const pay = req('pay', {
  type: 'spending',
  spending: { satoshis: 5000 },
  recipients: [{ to: '1Aaaa', satoshis: 5000 }],
});
const full = req('full', { privileged: true, protocolID: [2, 'vault'], counterparty: 'self', usageType: 'signing' });
const post = req('post', { protocolID: [1, 'sigma'], counterparty: 'self', usageType: 'signing' });
const notes = req('notes', { protocolID: [2, 'shop notes'], counterparty: 'self', usageType: 'encrypting' });
const items = req('items', { type: 'basket', basket: 'tickets' });
const once = req('once:a', { protocolID: [1, 'bitcoin auth'], counterparty: 'anyone', usageType: 'signing' });

const account = { name: 'sam', settings: {}, pubKeys: { identityPubKey: `02${'ab'.repeat(32)}` } };
const draw = (requests: BundleRequest[]) => {
  const noop = () => undefined;
  const wrap = (C: { Provider: unknown }, value: unknown, child: ReactNode) =>
    h(C.Provider as ComponentType<{ value: unknown; children?: ReactNode }>, { value }, child);
  const menu = { selected: null, query: '', handleSelect: noop, clearSelection: noop, showMenu: noop, hideMenu: noop };
  const service = { chromeStorageService: { getCurrentAccountObject: () => ({ account }) } };
  const sheet = h(BundleSheet, { request: { bundleID: 'b', originator: SITE, items: requests }, onResponse: noop });
  return renderToStaticMarkup(
    h(
      MemoryRouter,
      null,
      wrap(ServiceContext, service, wrap(SnackbarContext, { addSnackbar: noop }, wrap(BottomMenuContext, menu, sheet))),
    ),
  );
};
const kindOf = (html: string) => /data-approval-kind="(\w+)"/.exec(html)?.[1];

let quiet: { mockRestore: () => void };
beforeAll(() => {
  quiet = spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => quiet.mockRestore());

describe('a site inside another site', () => {
  const warning = `${SITE} is shown inside ${TOP}. Only allow it if you opened it there yourself.`;

  test('its own card is a sign-in card: the warning and the account are both on it', () => {
    const html = draw([framed]);
    expect(kindOf(html)).toBe('signin');
    expect(html).toContain(warning);
    expect(html).toContain('data-testid="signin-as"');
    expect(html).toContain(`>${TOP}</span>?`);
    // Its answer is kept with the pair, not by "Remember this site".
    expect(html).not.toContain('data-step-block="remember"');
  });

  for (const [with_, extra] of [
    ['pay', pay],
    ['careful', full],
    ['post', post],
    ['private', notes],
    ['connect', items],
  ] as const)
    test(`with something else on the card (${with_}), the warning stays`, () => {
      expect(draw([framed, extra])).toContain(warning);
    });
});

describe('the words under the heading', () => {
  test('"You left this out before" is added to what the card warns about, never put in its place', () => {
    const careful = draw([{ ...full, leftBefore: true }]);
    expect(careful).toContain('You left this out before');
    expect(careful).toContain('Check this carefully');
  });

  test('a disconnected site says so on every kind of card', () => {
    expect(draw([reconnect])).toContain('You disconnected this site');
    expect(draw([reconnect, items])).toContain('You disconnected this site');
    const careful = draw([reconnect, full]);
    expect(careful).toContain('You disconnected this site');
    expect(careful).toContain('Check this carefully');
  });
});

test('a careful card gives every warning that applies, not only the one in its heading', () => {
  const html = draw([full, { ...once }]);
  expect(html).toContain('Could move your money');
  expect(html).toContain('Other sites could accept these as you');
  expect(html).toContain('Only allow apps you trust');
});
