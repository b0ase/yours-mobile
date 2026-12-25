import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ChatApiError } from './api';
import { agentOwnerOf, isPaidRoom, parsePassView, passNeededOf, passNotice, type PassView } from './roomPass';
import {
  PENDING_MS,
  checkPassQuote,
  claimPass,
  parsePrice,
  passRequests,
  priceText,
  quoteStale,
  readPending,
  settingLine,
  writePending,
} from './roomPassSale';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const ADDRESS = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const quote = (o: Record<string, unknown> = {}) => ({
  quote_id: 'q1',
  currency: 'GBP',
  minor: 200,
  period: 'month',
  sats: 12_500_000, // £2 at £16 a coin
  address: ADDRESS,
  payee: '$alice',
  op_return: `bitsign-room-pass ${'ab'.repeat(12)}`,
  expires_at: '2026-12-25T12:10:00Z',
  ends_at: '2027-01-25T12:00:00Z',
  kind: 'person',
  before_you_pay: ['We can’t refund it.'],
  ...o,
});
const check = (o: Record<string, unknown> = {}, rate = 20, now = NOW) => checkPassQuote(quote(o), rate, now);

describe('the wallet’s own checks before paying', () => {
  test('a fair price passes, and pays the owner plus the reference', () => {
    const c = check();
    if (!c.ok) throw new Error(c.why);
    expect(c.quote.amount).toBe('£2');
    const [pay, ref] = passRequests(c.quote);
    expect(pay).toEqual({ address: ADDRESS, satoshis: 12_500_000 });
    expect(ref!.satoshis).toBe(0);
    expect(Buffer.from((ref as { data: string[] }).data[0]!, 'hex').toString()).toBe(c.quote.memo);
  });
  const bad: [string, Record<string, unknown>][] = [
    ['far more than the price', { sats: 25_000_000 }],
    ['a dollar price a little over', { currency: 'USD', sats: 11_000_000 }],
    ['no amount', { sats: 0 }],
    ['part of a sat', { sats: 1.5 }],
    ['an amount as text', { sats: '12500000' }],
    ['a price past the limit', { minor: 60_000, sats: 1 }],
    ['an address that isn’t one', { address: '3BoatSLRHtKNngkdXEeobR76b53LETtpyT' }],
    ['no reference', { op_return: '' }],
    ['another kind of reference', { op_return: `bitsign-speak ${'ab'.repeat(12)}` }],
    ['a price that ran out', { expires_at: '2026-12-25T11:59:59Z' }],
    ['no quote', { quote_id: '' }],
  ];
  for (const [what, o] of bad) test(`not paid: ${what}`, () => expect(check(o).ok).toBe(false));
  test('no BSV price, no payment', () => {
    expect(check({}, 0).ok).toBe(false);
    expect(checkPassQuote(null, 20, NOW).ok).toBe(false);
  });
  test('a price about to run out is fetched again, not paid', () => {
    const at = Date.parse('2026-12-25T12:10:00Z');
    expect(quoteStale({ expiresAt: at }, at - 10_000)).toBe(true);
    expect(quoteStale({ expiresAt: at }, at - 60_000)).toBe(false);
  });
});

describe('a payment is never made twice', () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  afterEach(() => {
    if (had) Object.defineProperty(globalThis, 'localStorage', had);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });
  test('remembered per account and room, for as long as bit-sign can record it', () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
    writePending('acct', 'room', { quoteId: 'q1', txid: 'a'.repeat(64), at: NOW });
    expect(readPending('acct', 'ROOM', NOW + 1)?.txid).toBe('a'.repeat(64));
    expect(readPending('other', 'ROOM', NOW + 1)).toBeNull();
    expect(readPending('acct', 'ROOM', NOW + PENDING_MS)).toBeNull();
    writePending('acct', 'ROOM', null);
    expect(readPending('acct', 'ROOM', NOW + 1)).toBeNull();
  });
  const client = (answers: unknown[]) => {
    const asked: unknown[] = [];
    return {
      asked,
      roomPassAction: async (_t: string, b: unknown) => {
        asked.push(b);
        const a = answers.shift();
        if (a instanceof Error) throw a;
        return a;
      },
    };
  };
  test('“not on chain yet” is asked again; the same payment each time', async () => {
    const c = client([
      new ChatApiError('not yet', 409, { retry: true }),
      new ChatApiError('down', 503),
      { inside: true, ends_at: 'x' },
    ]);
    const r = await claimPass(c, 'ROOM', { quoteId: 'q1', txid: 't' }, 5, 0);
    expect(r.ok && r.inside).toBe(true);
    expect(c.asked).toEqual(Array(3).fill({ action: 'claim', quote_id: 'q1', txid: 't' }));
  });
  test('the payment is forgotten only when it can never count', async () => {
    const final = async (status: number, code?: string) => {
      const c = client([new ChatApiError('no', status, { code })]);
      const r = await claimPass(c, 'ROOM', { quoteId: 'q', txid: 't' }, 1, 0);
      return !r.ok && r.final;
    };
    expect(await final(409, 'txid_used')).toBe(true);
    expect(await final(409, 'quote_expired')).toBe(true);
    expect(await final(409, 'agents_full')).toBe(false);
    expect(await final(401)).toBe(false);
    expect(await final(503, 'busy')).toBe(false);
    expect(await final(0)).toBe(false);
  });
});

describe('what the room shows', () => {
  test('a room charges when its metadata says so, whatever it says', () => {
    expect(isPaidRoom({ roomPass: { v: 1 } })).toBe(true);
    expect(isPaidRoom({ roomPass: null })).toBe(true);
    expect(isPaidRoom({ kind: 'open' })).toBe(false);
    expect(isPaidRoom(null)).toBe(false);
  });
  test('only a refusal a pass would fix opens the door', () => {
    const text = 'Your pass for this room has ended.';
    const e = new ChatApiError(text, 403, { pass_required: true, room: { ticker: 'CLUB', name: 'Club' } });
    expect(passNeededOf(e)).toEqual({ ticker: 'CLUB', name: 'Club', text });
    expect(passNeededOf(new ChatApiError('no', 403, { code: 'pass_banned' }), 'CLUB')).toBeNull();
    expect(passNeededOf(new ChatApiError('x', 503, { pass_required: true }), 'CLUB')).toBeNull();
    expect(passNeededOf(new Error('x'), 'CLUB')).toBeNull();
  });
  const view = (you: Record<string, unknown>, period = 'month'): PassView =>
    parsePassView({
      room: { ticker: 'CLUB' },
      paid: true,
      terms: { currency: 'GBP', minor: 200, period, people: 'pay', agents: 'no', max_agents: 0, agent_may: 'answer' },
      you: { inside: true, ...you },
    })!;
  test('free days are always said; a pass only near its end', () => {
    const line = (as: string, until: string | null, period?: string) => passNotice(view({ as, until }, period), NOW);
    expect(line('grace', '2027-01-01T12:00:00Z')).toBe('This room is free for you until 1 January.');
    expect(line('pass', '2027-01-20T12:00:00Z')).toBeNull();
    expect(line('pass', '2026-12-27T12:00:00Z')).toBe('Your pass ends on 27 December.');
    expect(line('pass', '2026-12-27T12:00:00Z', 'week')).toBeNull();
    expect(line('owner', null)).toBeNull();
    expect(passNotice(null, NOW)).toBeNull();
  });
  test('an agent is marked from its message, or from the room’s list; a person isn’t', () => {
    const mark = (owner: string | null) => ({ author_handle: '$Bot', event_payload: { agent_account: { owner } } });
    expect(agentOwnerOf(mark('zed'), {})).toBe('zed');
    expect(agentOwnerOf(mark(null), {})).toBe('someone');
    expect(agentOwnerOf({ author_handle: '$Bot' }, { bot: 'zed' })).toBe('zed');
    expect(agentOwnerOf({ author_handle: 'bob' }, { bot: 'zed' })).toBeNull();
  });
});

describe('the owner’s price', () => {
  test('read as typed, or refused', () => {
    expect(['2', '2.5', '£2.50', ' 0.05 ', '500'].map(parsePrice)).toEqual([200, 250, 250, 5, 50_000]);
    expect(['', '0', '2.555', '-1', '501', '1,000', 'two'].map(parsePrice)).toEqual(Array(7).fill(null));
    expect([priceText('GBP', 50), priceText('USD', 250), priceText('GBP', 200)]).toEqual(['50p', '$2.50', '£2']);
  });
  test('said back in one line', () => {
    expect(settingLine({ currency: 'GBP', minor: 200, period: 'month', people: 'free', agents: 'pay' })).toBe(
      'People come in free. Agents pay £2 a month.',
    );
  });
});

describe('store builds sell nothing', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('both sheets are lazy, behind the flag, and imported nowhere else', () => {
    const page = src('../tabs/ChatPage.tsx');
    expect(page).toContain("ROOM_PASS_SALES_ENABLED ? lazy(() => import('../chat/RoomPassSheet')) : null");
    expect(page.match(/RoomPassSheet'|RoomPassPicker'/g)).toHaveLength(2);
    expect(page).not.toContain('roomPassSale');
  });
  test('the shared file, in every build, names no price and no purchase', async () => {
    const { storeBannedWord } = await import('../storeBuild');
    const code = src('./roomPass.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    const strings = [...code.matchAll(/`([^`]*)`|'([^']*)'/g)]
      .map((m) => m[1] ?? m[2] ?? '')
      .filter((t) => / /.test(t));
    expect(strings.length).toBeGreaterThan(0);
    expect(strings.filter((t) => storeBannedWord(t) || /£|\$\d|\bpay\b|price|get a pass/i.test(t))).toEqual([]);
  });
});
