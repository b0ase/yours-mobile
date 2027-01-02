import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createElement as h, type ReactElement } from 'react';
import { ServiceContext } from '../../contexts/ServiceContext';
import { SnackbarContext } from '../../contexts/SnackbarContext';
import { ThemeContext } from '../../contexts/ColorThemeContext';
import { miniDom } from '../../testing/miniDom';
import { theme } from '../../theme';
import { paidParts } from '../account/paidParts';
import { payoutKeys, type PayoutSpec } from '../chat/bounties';
import { useRoomState } from '../chat/roomState';
import type { TokenRoomEntry } from '../chat/tokenRooms';
import { BansSheet, BountiesSheet, InviteSheet } from './RoomSheets';

/** The real sheets, pressed as a person would, while the page behind them goes to another room (a tapped notice). */
let dom: ReturnType<typeof miniDom>;
beforeAll(() => {
  dom = miniDom();
});
afterEach(() => dom.clear());
afterAll(() => dom.restore());

const ADDR = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const A = { ticker: 'AAA', name: 'Room A', created_by_handle: 'me' };
const B = { ticker: 'BBB', name: 'Room B', created_by_handle: 'me' };
const idOf = (t: string) => `${(t === 'AAA' ? 'a' : 'b').repeat(64)}_0`;
const entry = (t: string) =>
  ({
    key: `bsv21:${idOf(t)}`,
    holding: { kind: 'bsv21', id: idOf(t), symbol: t, dec: 0, amountRaw: '100' },
    gate: { key: `bsv21:${idOf(t)}`, symbol: t, dec: 0, minRaw: '1' },
    status: 'member',
    room: null,
    members: 2,
  }) as unknown as TokenRoomEntry;

let calls: string[];
let sends: { address?: string; satoshis?: number }[];
let answer: () => Promise<unknown>;
/** What the server says a payout is; `ticker` lets it name another room. */
let specTicker: (t: string) => string;
const spec = (t: string): PayoutSpec => ({
  ticker: specTicker(t),
  bountyNo: 7,
  claimant: 'dev',
  transfers: [{ type: 'bsv', sats: 500, address: ADDR }],
});
const client = {
  bounties: async () => ({
    bounties: [
      {
        bounty_no: 7,
        title: 'Fix it',
        status: 'merged',
        created_by: 'me',
        claimed_by: 'dev',
        payout_kind: 'bsv',
        reward_sats: 500,
      },
    ],
  }),
  bountyPayoutSpec: async (t: string) => ({ spec: spec(t) }),
  confirmBountyPayout: async (t: string, n: number) => void calls.push(`confirm ${t}#${n}`),
  bans: async () => [],
  ban: async (t: string, who: string) => void calls.push(`ban ${who} in ${t}`),
  roomInvites: async () => [],
  createRoomInvite: async (t: string) => (calls.push(`invite ${t}`), null),
  roomPage: async () => null,
} as never;
const wallet = {
  createAction: async (a: { outputs: { satoshis: number }[] }) => {
    sends.push(...a.outputs);
    return answer();
  },
};
const chromeStorageService = { getCurrentAccountObject: () => ({}) };
const inWallet = (child: ReactElement) =>
  h(
    ServiceContext.Provider,
    { value: { apiContext: { wallet, chain: 'main' }, chromeStorageService } as never },
    h(
      ThemeContext.Provider,
      { value: { theme } as never },
      h(
        SnackbarContext.Provider,
        { value: { message: null, snackBarType: null, addSnackbar: () => undefined, clearSnackbar: () => undefined } },
        child,
      ),
    ),
  );
beforeEach(() => {
  calls = [];
  sends = [];
  answer = async () => ({ txid: 'f'.repeat(64) });
  specTicker = (t) => t;
});

describe('which sheet is open over a room', () => {
  test('another room starts with none, from its first paint, and coming back brings none up', async () => {
    const seen: string[] = [];
    let open: (v: boolean) => void = () => undefined;
    const Page = ({ room }: { room: string }) => {
      const [on, set] = useRoomState(room, false);
      open = set;
      seen.push(`${room}:${on}`);
      return null;
    };
    const page = await dom.render(h(Page, { room: 'AAA' }));
    await dom.run(() => open(true));
    expect(seen.pop()).toBe('AAA:true');
    seen.length = 0;
    await page.update(h(Page, { room: 'BBB' }));
    await page.update(h(Page, { room: 'AAA' }));
    expect(seen.filter((x) => x.endsWith('true'))).toEqual([]);
  });
});

describe('a sheet opened in one room, when the page goes to another', () => {
  const bounties = (room: typeof A) =>
    inWallet(
      h(BountiesSheet, { client, room: room as never, entry: entry(room.ticker), me: 'me', onClose: () => undefined }),
    );

  test('a bounty is paid and recorded in the room it belongs to', async () => {
    await dom.render(bounties(A));
    await dom.settle();
    await dom.click('Pay');
    expect(dom.text()).toContain('Pay bounty #7');
    await dom.click('Pay');
    await dom.settle(20);
    expect(sends.map((s) => s.satoshis)).toEqual([500]);
    expect(calls).toEqual(['confirm AAA#7']);
    expect(paidParts('bounty', undefined).get(payoutKeys('AAA', spec('AAA'))[0])).toBe('f'.repeat(64));
  });

  test('a payout made ready in one room is never sent or recorded from another', async () => {
    const page = await dom.render(bounties(A));
    await dom.settle();
    await dom.click('Pay');
    expect(dom.text()).toContain('Pay bounty #7');
    await page.update(bounties(B));
    await dom.settle();
    // The sheet starts afresh in room B. Pressing Pay there makes room B's own payout ready; it sends nothing of A's.
    await dom.click('Pay');
    await dom.settle(20);
    expect({ sends, calls }).toEqual({ sends: [], calls: [] });
  });

  test('a payment already under way when the room changes is recorded in its own room', async () => {
    let done: (v: unknown) => void = () => undefined;
    answer = () => new Promise((r) => (done = r));
    const page = await dom.render(bounties(A));
    await dom.settle();
    await dom.click('Pay');
    await dom.click('Pay');
    await dom.settle(20);
    await page.update(bounties(B));
    done({ txid: 'f'.repeat(64) });
    await dom.settle(20);
    expect(calls).toEqual(['confirm AAA#7']);
    expect(paidParts('bounty', undefined).get(payoutKeys('BBB', spec('BBB'))[0])).toBeUndefined();
  });

  test('a payout the server made for another room is refused', async () => {
    specTicker = () => 'BBB';
    await dom.render(bounties(A));
    await dom.settle();
    await dom.click('Pay');
    expect(dom.text()).toContain('is not for this room');
    expect(dom.text()).not.toContain('Pay bounty #7');
    expect(sends).toEqual([]);
  });

  test('who to send the token to, and how much, do not carry over', async () => {
    const invite = (r: typeof A) =>
      inWallet(
        h(InviteSheet, {
          client,
          ticker: r.ticker,
          roomName: r.name,
          entry: entry(r.ticker),
          onClose: () => undefined,
        }),
      );
    const page = await dom.render(invite(A));
    await dom.type(/or address$/, ADDR);
    await dom.type('Amount', '42');
    expect([dom.valueOf(/or address$/), dom.valueOf('Amount')]).toEqual([ADDR, '42']);
    await page.update(invite(B));
    await dom.settle();
    expect(dom.text()).toContain('$BBB');
    expect([dom.valueOf(/or address$/), dom.valueOf('Amount')]).toEqual(['', '1']);
  });

  test('a name typed to ban in one room is not banned in another', async () => {
    const bans = (r: typeof A) => inWallet(h(BansSheet, { client, ticker: r.ticker, onClose: () => undefined }));
    const page = await dom.render(bans(A));
    await dom.type(/or address$/, '$mallory');
    await page.update(bans(B));
    await dom.settle();
    await dom.click('Ban').catch(() => undefined);
    expect(calls).toEqual([]);
    expect(dom.valueOf(/or address$/)).toBe('');
  });
});
