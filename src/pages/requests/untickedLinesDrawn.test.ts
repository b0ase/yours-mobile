/**
 * Owner rule, 19 Dec 2026: "A checkbox must never be hidden and unchecked." This draws the real sheet for each card
 * kind and reads where each line's tick box lands: a line that starts unticked comes first, above the buttons, and every line
 * is drawn exactly once. scripts/approval-cards-check.ts measures the same cards in a browser: all of it on screen.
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
      const buttons = html.indexOf('data-testid="approval-choices"');
      expect(top).toBeGreaterThan(-1);
      const at = (id: string) => html.indexOf(`data-line-id="${id}"`);
      for (const l of model.lines) {
        expect([l.requestID, count(html, l.requestID)]).toEqual([l.requestID, 1]);
        expect(at(l.requestID) > top && at(l.requestID) < buttons).toBe(true);
      }
      // Unticked first. The hero, tiles and long body are not drawn at all: nothing pushes a line down.
      const lastOff = Math.max(...unticked.map((l) => at(l.requestID)));
      for (const l of model.lines.filter((x) => x.checked)) expect(at(l.requestID)).toBeGreaterThan(lastOff);
      expect(html).not.toContain('data-testid="approval-lines"');
      // Nothing is measured here (no browser), so nothing counts as read: Allow is off, Not now is not.
      const main = html.slice(buttons).match(/<button[^>]*>/g)!;
      expect(main[0]).toContain('disabled=""');
      expect(main[1]).not.toContain('disabled=""');
    });
  }

  test('nothing unticked: no "Tick what you want" block', () => {
    expect(draw([name, items])).not.toContain('Tick what you want to allow');
  });

  // Reviewed 27 Dec 2026: what Allow grants, or pays, is on the card itself, never only in its Details.
  test('Remember and "Don\'t ask again" are drawn with their ticks, and a payment names every payee and amount', () => {
    const to = ['1Aaaa', '1Bbbb', '1Cccc'];
    const paying = { ...pay, recipients: to.map((t, i) => ({ to: t, satoshis: 1000 * (i + 1) })), recipientsHash: 'h' };
    const html = draw([paying, items, balance]);
    for (const id of ['remember', 'trust']) expect(html).toContain(`data-step-block="${id}"`);
    for (const t of to) expect(html).toContain(` to ${t}`);
    expect(html).not.toContain('addresses');
    // Nothing to remember on a payment alone, so nothing is said to be.
    expect(draw([paying])).not.toContain('data-step-block="remember"');
  });

  test("a certificate's own notes are on its row", () => {
    const cert = req('cert', {
      type: 'certificate',
      certificate: { verifier: 'v', certType: 't', fields: ['email'] },
      reason: 'x '.repeat(400),
    });
    const html = draw([cert]);
    expect(html).toContain('Certificate type: t');
    expect(html).toContain('The site also gets this certificate');
    expect(html).not.toContain('in Details');
  });

  test('the careful card draws its own ticks, once each, with no second block', () => {
    const second = req('second', { type: 'spending', spending: { satoshis: 900 } });
    const html = draw([pay, second, balance]);
    expect(html).toContain('data-approval-kind="careful"');
    expect(html).not.toContain('data-testid="choice-lines"');
    expect([count(html, 'second'), count(html, 'balance')]).toEqual([1, 1]);
  });

  // Two payments on one card: it is always plain which of them a payee belongs to.
  test("each payment's payees follow that payment's own heading or tick, the first payment first", () => {
    const second = req('pay2', {
      type: 'spending',
      spending: { satoshis: 500 },
      recipients: [
        { to: '1Dddd', satoshis: 300 },
        { to: '1Eeee', satoshis: 200 },
      ],
      recipientsHash: 'h2',
    });
    const first = {
      ...pay,
      recipients: [
        { to: '1Aaaa', satoshis: 4000 },
        { to: '1Bbbb', satoshis: 1000 },
      ],
      recipientsHash: 'h',
    };
    for (const requests of [
      [first, second],
      [first, name, second, balance],
    ]) {
      const html = draw(requests);
      const places = [
        'data-testid="step-payment"',
        'data-step-block="to:0:pay"',
        'data-step-block="to:1:pay"',
        'data-step-block="pay2"',
        'data-step-block="to:0:pay2"',
        'data-step-block="to:1:pay2"',
      ].map((t) => html.indexOf(t));
      expect(places).not.toContain(-1);
      expect(places).toEqual([...places].sort((a, b) => a - b));
      // Nothing between a payment and who it pays, not even the card's warning.
      const between = (a: number, b: number) => html.slice(places[a], places[b]).match(/data-step-block/g)?.length;
      expect([between(0, 1), between(1, 2), between(3, 4), between(4, 5)]).toEqual([undefined, 1, 1, 1]);
      expect(html.indexOf('data-testid="careful-warning"')).toBeLessThan(places[0]);
    }
  });
});
