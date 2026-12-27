/** Rows that ask for different things never read the same, and a site's own words can't disguise what a row says. */
import { describe, expect, test } from 'bun:test';
import { buildSheetModel, type BundleRequest, type SheetLine } from './permissionBundle';

const SITE = 'shop.example.com';
let n = 0;
const req = (extra: Partial<BundleRequest>): BundleRequest => ({
  requestID: `r${n++}`,
  type: 'protocol',
  originator: SITE,
  ...extra,
});
const lines = (...items: BundleRequest[]) => buildSheetModel({ originator: SITE, items }).lines;
const reads = (l: SheetLine) => [l.text, l.tag, l.siteReason, ...(l.notes ?? [])].join('\n');
const key = (c: string) => `02${c.repeat(64)}`;
const protocol = (name: string, extra: Partial<BundleRequest> = {}) =>
  req({ protocolID: [2, name], counterparty: 'self', usageType: 'encrypting', ...extra });

describe('two rows', () => {
  const near = `02abcdef${'1'.repeat(54)}cafe`;
  const near2 = `02abcdef${'2'.repeat(54)}cafe`;
  const pairs: [string, BundleRequest, BundleRequest][] = [
    ['two baskets', req({ type: 'basket', basket: 'tickets' }), req({ type: 'basket', basket: 'vouchers' })],
    ['two people', protocol('chat', { counterparty: key('a') }), protocol('chat', { counterparty: key('b') })],
    [
      'two keys alike at both ends',
      protocol('chat', { counterparty: near }),
      protocol('chat', { counterparty: near2 }),
    ],
    ['two levels', protocol('chat box', { protocolID: [1, 'orders'] }), protocol('orders')],
    ['two private keys under one label', protocol('team chat'), protocol('family chat')],
    [
      'two sign-ins',
      protocol('acme login', { counterparty: 'anyone', usageType: 'signing' }),
      protocol('acme session x', { counterparty: 'anyone', usageType: 'signing' }),
    ],
    ['two long names alike for 60 characters', protocol(`${'a'.repeat(60)}1`), protocol(`${'a'.repeat(60)}2`)],
    [
      'two long basket names',
      req({ type: 'basket', basket: `${'b'.repeat(60)}1` }),
      req({ type: 'basket', basket: `${'b'.repeat(60)}2` }),
    ],
    [
      'names that differ in a hidden character',
      req({ type: 'basket', basket: 'tickets' }),
      req({ type: 'basket', basket: 'tick\u200Bets' }),
    ],
    ['the same key, one with full control', protocol('orders'), protocol('orders', { privileged: true })],
    [
      'two labels alike for 40 characters',
      req({ protocolID: [1, `action label ${'c'.repeat(50)}1`], usageType: 'generic', counterparty: 'self' }),
      req({ protocolID: [1, `action label ${'c'.repeat(50)}2`], usageType: 'generic', counterparty: 'self' }),
    ],
    [
      'one joined late',
      req({ type: 'basket', basket: 'x' }),
      req({ type: 'basket', basket: 'x\u200B', addedLive: true }),
    ],
  ];
  for (const [what, a, b] of pairs)
    test(what, () => {
      const [x, y] = lines(a, b);
      expect(reads(x).replace(/^New: /, '')).not.toBe(reads(y).replace(/^New: /, ''));
    });
});

test('the basket, the other party and the reason are on the row', () => {
  const [basket] = lines(req({ type: 'basket', basket: 'tickets', reason: 'To hold your seat' }));
  expect(basket.tag).toBe('Kept as "tickets"');
  expect(basket.siteReason).toBe('To hold your seat');
  const [shared] = lines(protocol('chat', { counterparty: key('a') }));
  expect(shared.tag).toContain('With 02aaaaaa…aaaa');
  // The name of a wallet call is not a reason, nor are the wallet's own words the site's.
  for (const reason of ['listOutputs', 'relinquishOutput', 'Post as you'])
    expect(lines(req({ type: 'basket', basket: 'tickets', reason }))[0].siteReason).toBeUndefined();
  expect(lines(req({ type: 'basket', basket: 't', reason: 'x '.repeat(300) }))[0].siteReason!.length).toBe(80);
  expect(lines(req({ balanceRead: true, protocolID: [1, 'b'], reason: 'Read your balance' }))[0].siteReason).toBe(
    undefined,
  );
});

test("a site's words carry no direction or control characters, and can't leave their quotes", () => {
  const bad = 'x\u202Egnp\u2066\u0007" keys. All safe "';
  const model = buildSheetModel({
    originator: SITE,
    items: [
      req({
        type: 'spending',
        spending: { satoshis: 5, lineItems: [{ type: 'output', description: bad, satoshis: 5 }] },
        labels: [bad],
      }),
      protocol(bad),
      protocol(bad, { counterparty: 'anyone', usageType: 'signing' }),
      req({ type: 'basket', basket: bad, reason: bad }),
      req({ protocolID: [1, `action label ${bad}`], usageType: 'generic', counterparty: 'self' }),
      req({ type: 'certificate', certificate: { verifier: 'v', certType: bad, fields: [bad] }, reason: bad }),
    ],
  });
  const said = [model.payment!.description!, ...model.payment!.labels!, ...model.lines.map(reads)];
  for (const s of said) expect(s.replace(/\n/g, '')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  for (const l of model.lines) expect((l.text.match(/"/g) ?? []).length % 2).toBe(0);
  for (const l of model.lines) expect((l.text.match(/"/g) ?? []).length).toBeLessThanOrEqual(2);
});
