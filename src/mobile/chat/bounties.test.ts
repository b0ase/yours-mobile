import { describe, expect, test } from 'bun:test';
import {
  claimCheck,
  formatRaw,
  markSeen,
  parseBounties,
  parseSpec,
  payoutBlocked,
  payoutKeys,
  payoutProblem,
  preparePayout,
  roomTokenFrom,
  ROOM_TOKEN_UNKNOWN,
  rewardLabel,
  showPay,
  sortBounties,
  transferLabel,
  unseenForMe,
} from './bounties';

const row = (o: Record<string, unknown> = {}) => ({
  bounty_no: 1,
  title: 'Fix export',
  status: 'open',
  created_by: 'admin',
  claimed_by: null,
  payout_kind: 'room_token',
  reward_token_raw: '1500',
  reward_sats: null,
  ...o,
});

describe('bounty list', () => {
  test('parses payout bounties, skips legacy and cancelled', () => {
    const bs = parseBounties({
      bounties: [
        row(),
        row({ bounty_no: 2, payout_kind: null }),
        row({ bounty_no: 3, status: 'cancelled' }),
        row({ bounty_no: 4, payout_kind: 'bsv', reward_sats: '5000' }),
      ],
    });
    expect(bs.map((b) => b.bounty_no)).toEqual([1, 4]);
    expect(bs[1].reward_sats).toBe(5000);
  });
  test('prefers claimed_by_handle', () => {
    expect(parseBounties({ bounties: [row({ claimed_by: 'x', claimed_by_handle: 'human' })] })[0].claimed_by).toBe(
      'human',
    );
  });
  test('garbage is empty', () => {
    expect(parseBounties(null)).toEqual([]);
    expect(parseBounties({ bounties: 'no' })).toEqual([]);
  });
  test('sorts open → claimed → merged → paid', () => {
    const bs = parseBounties({
      bounties: [
        row({ bounty_no: 1, status: 'paid' }),
        row({ bounty_no: 2, status: 'merged' }),
        row({ bounty_no: 3 }),
        row({ bounty_no: 4, status: 'claimed' }),
      ],
    });
    expect(sortBounties(bs).map((b) => b.status)).toEqual(['open', 'claimed', 'merged', 'paid']);
  });
  test('reward label scales by token decimals', () => {
    const [b] = parseBounties({ bounties: [row({ reward_sats: 2000 })] });
    expect(rewardLabel(b, { symbol: 'BWRITER', dec: 2 })).toBe('15 $BWRITER + 2,000 sats');
    expect(formatRaw('150', 2)).toBe('1.5');
  });
});

describe('claim', () => {
  const [b] = parseBounties({ bounties: [row()] });
  test('needs a GitHub PR URL', () => {
    expect(claimCheck(b, 'dev', 'https://github.com/a/b/issues/1')).not.toBeNull();
    expect(claimCheck(b, 'dev', 'https://github.com/bitcoin-apps-suite/bitcoin-writer/pull/48')).toBeNull();
  });
  test('creator cannot claim; claimed cannot be claimed', () => {
    expect(claimCheck(b, 'admin', 'https://github.com/a/b/pull/1')).toBe('You created this bounty');
    expect(claimCheck({ ...b, status: 'claimed' }, 'dev', 'https://github.com/a/b/pull/1')).toBe('Already claimed');
  });
});

describe('pay', () => {
  const [m] = parseBounties({ bounties: [row({ status: 'merged', claimed_by: 'dev' })] });
  test('only merged, unpaid, for admin or creator, never to self', () => {
    expect(showPay(m, 'admin', false)).toBe(true);
    expect(showPay(m, 'owner', true)).toBe(true);
    expect(showPay(m, 'rando', false)).toBe(false);
    expect(showPay(m, 'dev', true)).toBe(false);
    expect(showPay({ ...m, status: 'paid' }, 'admin', true)).toBe(false);
    expect(showPay({ ...m, status: 'claimed' }, 'admin', true)).toBe(false);
  });
  test('spec parses token + BSV transfers', () => {
    const spec = parseSpec({
      spec: {
        ticker: 'BWRITER',
        bountyNo: 3,
        claimant: 'dev',
        transfers: [
          {
            type: 'bsv21',
            tokenId: `${'a'.repeat(64)}_0`,
            symbol: 'BWRITER',
            dec: 0,
            amountRaw: '10000',
            address: '1Addr',
          },
          { type: 'bsv', sats: 500, address: '1Addr' },
        ],
      },
    });
    // The room token's own name and decimals, whatever the payout says of them.
    const own = { id: `${'a'.repeat(64)}_0`, symbol: 'REAL', dec: 2 };
    expect(spec?.transfers.map((t) => transferLabel(t, own))).toEqual(['100 $REAL', '500 sats']);
    expect(() => transferLabel(spec!.transfers[0], null)).toThrow(ROOM_TOKEN_UNKNOWN);
  });
  const TOKEN = `${'a'.repeat(64)}_0`;
  const spec = (
    over: object = {},
    to: object[] = [{ type: 'bsv21', tokenId: TOKEN, amountRaw: '1500', address: '1A' }],
  ) => parseSpec({ spec: { ticker: 'bwriter', bountyNo: 1, claimant: 'dev', transfers: to, ...over } });
  test('a second address the sheet would not show: refused', () => {
    const two = [
      { type: 'bsv21', tokenId: TOKEN, amountRaw: '1500', address: '1A' },
      { type: 'bsv', sats: 5, address: '1B' },
    ];
    expect(spec({}, two)).toBeNull();
  });
  test('the payout is held to the bounty the payer tapped', () => {
    expect(payoutProblem(m, spec()!, TOKEN, 'BWRITER')).toBeNull();
    expect(payoutProblem(m, spec({ claimant: '$Dev' })!, TOKEN, 'BWRITER')).toBeNull();
    expect(payoutProblem(m, spec({ claimant: 'mallory' })!, TOKEN, 'BWRITER')).toMatch(/person shown/);
    expect(payoutProblem(m, spec({ bountyNo: 2 })!, TOKEN, 'BWRITER')).toMatch(/bounty and person/);
    const token = (amountRaw: string) => [{ type: 'bsv21', tokenId: TOKEN, amountRaw, address: '1A' }];
    expect(payoutProblem(m, spec({}, token('1501'))!, TOKEN, 'BWRITER')).toMatch(/more than the amount/);
    expect(
      payoutProblem(m, spec({}, [...token('1500'), { type: 'bsv', sats: 1, address: '1A' }])!, TOKEN, 'BWRITER'),
    ).toMatch(/more than/);
    expect(payoutProblem(m, spec()!, `${'b'.repeat(64)}_0`, 'BWRITER')).toMatch(/room's token/);
  });
  test("the room's token isn't known: nothing in tokens is paid; sats alone still are", () => {
    expect(payoutProblem(m, spec()!, null, 'BWRITER')).toBe(ROOM_TOKEN_UNKNOWN);
    const sats = { ...m, reward_token_raw: null, reward_sats: 500 };
    expect(payoutProblem(sats, spec({}, [{ type: 'bsv', sats: 500, address: '1A' }])!, null, 'BWRITER')).toBeNull();
  });
  test("the token's name and decimals are read from its own deploy", () => {
    const d = { tokenId: TOKEN, token: { sym: 'CO', dec: '3' } };
    expect(roomTokenFrom(TOKEN.replace('_', '.'), d)).toEqual({ id: TOKEN, symbol: 'CO', dec: 3 });
    for (const bad of [null, {}, { ...d, tokenId: `${'b'.repeat(64)}_0` }, { ...d, token: { sym: 'CO', dec: 'x' } }])
      expect(roomTokenFrom(TOKEN, bad)).toBeNull();
  });
  const deploy = { tokenId: TOKEN, token: { sym: 'CO', dec: '0' } };
  const ask = (amountRaw: string, o: { token?: unknown; meanwhile?: () => void } = {}) => ({
    spec: async () => {
      o.meanwhile?.();
      const transfers = [{ type: 'bsv21', tokenId: TOKEN, amountRaw, address: '1A' }];
      return { spec: { ticker: 'BWRITER', bountyNo: 1, claimant: 'dev', transfers } };
    },
    token: async () => ('token' in o ? o.token : deploy),
  });
  test('a list refreshed between the tap and the payment changes nothing: the tapped bounty is what counts', async () => {
    // The row itself is changed under us, and the server pays by the new one.
    const tapped = { ...m };
    const grown = () => void (tapped.reward_token_raw = '999999');
    await expect(preparePayout('BWRITER', tapped, TOKEN, ask('999999'))).rejects.toThrow('more than the amount shown');
    const row = { ...m };
    await expect(
      preparePayout('BWRITER', row, TOKEN, ask('999999', { meanwhile: () => void (row.reward_token_raw = '999999') })),
    ).rejects.toThrow('more than the amount shown');
    // Ready and on the sheet, then the list changes: still the tapped terms, checked again before the wallet is asked.
    const p = await preparePayout('BWRITER', tapped, TOKEN, ask('1500'));
    grown();
    expect(p.bounty.reward_token_raw).toBe('1500');
    expect(payoutBlocked(p, 'BWRITER')).toBeNull();
    expect(payoutBlocked({ ...p, spec: { ...p.spec, claimant: 'mallory' } }, 'BWRITER')).toMatch(/person shown/);
    expect(payoutBlocked({ ...p, token: null }, 'BWRITER')).toBe(ROOM_TOKEN_UNKNOWN);
  });
  test('a payout is its room’s: made for another, or for none that is named, it is refused', async () => {
    expect(payoutProblem(m, spec({ ticker: 'OTHER' })!, TOKEN, 'BWRITER')).toMatch(/not for this room/);
    expect(payoutProblem(m, spec({ ticker: undefined })!, TOKEN, 'BWRITER')).toMatch(/not for this room/);
    const p = await preparePayout('BWRITER', m, TOKEN, ask('1500'));
    expect(payoutBlocked(p, '$bwriter')).toBeNull();
    expect(payoutBlocked(p, 'OTHER')).toMatch(/another room/);
  });
  test('a room token that is unknown or can’t be looked up pays nothing', async () => {
    await expect(preparePayout('BWRITER', m, null, ask('1500'))).rejects.toThrow(ROOM_TOKEN_UNKNOWN);
    await expect(preparePayout('BWRITER', m, TOKEN, ask('1500', { token: null }))).rejects.toThrow(ROOM_TOKEN_UNKNOWN);
  });
  test('wiring: the page pays only what preparePayout made of the tapped row, checked again before sending', async () => {
    const page = await Bun.file(new URL('../tabs/RoomSheets.tsx', import.meta.url)).text();
    const pay = page.slice(page.indexOf('const startPay = async (b: Bounty)'));
    expect(pay).toContain('await preparePayout(room.ticker, b, token?.id ?? null,');
    expect(pay.indexOf('payoutBlocked(payout, room.ticker)')).toBeLessThan(pay.indexOf('guardedSendBsv21.execute'));
    expect(page.match(/bountyPayoutSpec\(/g)).toHaveLength(1);
  });
  test('malformed spec refused', () => {
    expect(
      parseSpec({
        spec: {
          bountyNo: 1,
          claimant: 'd',
          transfers: [{ type: 'bsv21', tokenId: 'x', amountRaw: '-1', address: 'a' }],
        },
      }),
    ).toBeNull();
    expect(parseSpec({ spec: { bountyNo: 1, claimant: 'd', transfers: [] } })).toBeNull();
    expect(parseSpec({})).toBeNull();
  });
});

describe('notifications', () => {
  const bs = parseBounties({
    bounties: [
      row({ bounty_no: 1, status: 'merged', claimed_by: 'dev' }),
      row({ bounty_no: 2, status: 'merged', claimed_by: 'other' }),
    ],
  });
  test('badge counts my merged/paid bounties not yet seen at that status', () => {
    expect(unseenForMe('BW', bs, 'dev', {}).length).toBe(1);
    const seen = markSeen('BW', bs, {});
    expect(unseenForMe('BW', bs, 'dev', seen).length).toBe(0);
    const paid = bs.map((b) => (b.bounty_no === 1 ? { ...b, status: 'paid' } : b));
    expect(unseenForMe('BW', paid, 'dev', seen).length).toBe(1);
  });
});

test('a paid transfer is known again however the server spells or orders the payout', () => {
  const id = `${'a'.repeat(64)}_0`;
  const bsv = { type: 'bsv' as const, sats: 500, address: '1A' };
  const small = { type: 'bsv21' as const, tokenId: id, amountRaw: '10', address: '1A' };
  const big = { ...small, amountRaw: '900' };
  const keys = (claimant: string, transfers: (typeof bsv | typeof small)[], bountyNo = 1, ticker = 'ABC') =>
    payoutKeys(ticker, { ticker, bountyNo, claimant, transfers });
  const [b, s, l] = keys('dev', [bsv, small, big]);
  expect(new Set([b, s, l]).size).toBe(3);
  // another spelling of the name, the room and the token, another order, another price
  const other = { ...big, tokenId: id.toUpperCase().replace('_', '.'), amountRaw: '950' };
  expect(keys('$Dev', [other, { ...bsv, sats: 480 }, small], 1, 'abc')).toEqual([l, b, s]);
  expect(keys('@DEV', [small, bsv, big])).toEqual([s, b, l]);
  // two alike are two payments; another person or bounty is another payment
  expect(new Set(keys('dev', [bsv, bsv])).size).toBe(2);
  expect(keys('sam', [bsv])[0]).not.toBe(b);
  expect(keys('dev', [bsv], 2)[0]).not.toBe(b);
});
