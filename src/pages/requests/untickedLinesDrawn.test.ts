/**
 * Owner rule, 19 Dec 2026: "A checkbox must never be hidden and unchecked." This draws the real sheet for each card
 * kind and reads where each line's tick box lands: a line that starts unticked is in the block under the title, above
 * the card's own body, and every line is drawn exactly once.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createElement as h, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { BottomMenuContext } from '../../contexts/BottomMenuContext';
import { ServiceContext } from '../../contexts/ServiceContext';
import { SnackbarContext } from '../../contexts/SnackbarContext';
import { approvalKindForSheet } from '../../services/approvalKind';
import { buildSheetModel, type BundleRequest } from '../../services/permissionBundle';
import { BundleSheet } from './BundleSheet';

const SITE = 'merchant.bvoucherx.com';
const req = (requestID: string, extra: Partial<BundleRequest>): BundleRequest => ({
  requestID,
  type: 'protocol',
  originator: SITE,
  ...extra,
});
const balance = req('balance', { type: 'basket', basket: 'balance', balanceRead: true });
const collectibles = req('collectibles', { type: 'basket', basket: 'collectibles', collectiblesRead: true });
const name = req('name', { protocolID: [1, 'identity key retrieval'], usageType: 'identityKey' });
const keys = req('keys', { protocolID: [2, 'acme notes'], counterparty: 'self', usageType: 'encrypting' });
const items = req('items', { type: 'basket', basket: 'vouchers' });
const pay = req('pay', { type: 'spending', spending: { satoshis: 5000 } });
const inside = req('inside', { type: 'basket', basket: 'inside', framePair: 'bvoucherx.com' });

const draw = (requests: BundleRequest[]) => {
  const noop = () => undefined;
  const wrap = (C: { Provider: unknown }, value: unknown, child: ReactNode) =>
    h(C.Provider as ComponentType<{ value: unknown; children?: ReactNode }>, { value }, child);
  const menu = { selected: null, query: '', handleSelect: noop, clearSelection: noop, showMenu: noop, hideMenu: noop };
  const service = { chromeStorageService: { getCurrentAccountObject: () => ({}) } };
  const sheet = h(BundleSheet, {
    request: { bundleID: 'b1', originator: SITE, items: requests },
    onResponse: noop,
  });
  return renderToStaticMarkup(
    h(
      MemoryRouter,
      null,
      wrap(ServiceContext, service, wrap(SnackbarContext, { addSnackbar: noop }, wrap(BottomMenuContext, menu, sheet))),
    ),
  );
};
const count = (html: string, id: string) => html.split(`data-line-id="${id}"`).length - 1;

const sheets: [string, BundleRequest[]][] = [
  ['connect, only an unticked line', [balance]],
  ['connect, ticked and unticked together', [name, items, balance, collectibles]],
  ['connect inside another site', [inside, balance]],
  ['private data with an unticked line', [keys, balance]],
  ['a payment with an unticked line', [pay, name, balance]],
];

// Drawing to a string logs React's "useLayoutEffect does nothing on the server" for the router: not a fault here.
let quiet: { mockRestore: () => void };
beforeAll(() => {
  quiet = spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => quiet.mockRestore());

describe('an unticked line is drawn once, under the title', () => {
  for (const [what, requests] of sheets) {
    test(what, () => {
      const model = buildSheetModel({ originator: SITE, items: requests });
      expect(approvalKindForSheet(model)).not.toBe('careful');
      const unticked = model.lines.filter((l) => !l.checked);
      expect(unticked.length).toBeGreaterThan(0);
      const html = draw(requests);
      const top = html.indexOf('data-testid="choice-lines"');
      const rest = html.indexOf('data-testid="approval-lines"');
      expect(top).toBeGreaterThan(-1);
      expect(rest).toBeGreaterThan(top);
      for (const l of model.lines) expect([l.requestID, count(html, l.requestID)]).toEqual([l.requestID, 1]);
      for (const l of model.lines) {
        const at = html.indexOf(`data-line-id="${l.requestID}"`);
        if (l.checked) expect(at).toBeGreaterThan(rest);
        else expect(at > top && at < rest).toBe(true);
      }
    });
  }

  test('nothing unticked: no "Tick what you want" block', () => {
    expect(draw([name, items])).not.toContain('data-testid="choice-lines"');
  });

  test('the careful card draws its own ticks, once each, with no second block', () => {
    const second = req('second', { type: 'spending', spending: { satoshis: 900 } });
    const html = draw([pay, second, balance]);
    expect(html).toContain('data-approval-kind="careful"');
    expect(html).not.toContain('data-testid="choice-lines"');
    expect([count(html, 'second'), count(html, 'balance')]).toEqual([1, 1]);
  });
});
