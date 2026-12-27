/** The left-unticked record at work: what a repeat request gets, what an answer adds, and how it is changed. */
import { describe, expect, test } from 'bun:test';
import { DISMISSED, LeftOut, NOTICE_GAP_MS, earlierAnswer, leftNotice, personRefused } from './leftOut';
import { TAP_WINDOW_MS, WAIT_AFTER_TAP_MS, WAIT_UNKNOWN_MS, leftKey } from './leftUnticked';
import type { BundleRequest } from './permissionBundle';
import { promptBusyError, promptExpiredError, promptNotShownError } from './promptWatchdog';
import {
  LEFT_UNTICKED_CODE,
  leftUntickedError,
  pairingEndedError,
  promptStaleError,
  withRefusalCode,
} from './refusalCodes';
import { SessionBasketDenials } from './sessionDenials';
import { userDeniedError } from './userDenied';

const SITE = 'shop.example.com';
const req = (requestID: string, extra: Partial<BundleRequest>): BundleRequest => ({
  requestID,
  type: 'protocol',
  originator: SITE,
  ...extra,
});
const chats = req('chats', { protocolID: [2, 'agent history'], counterparty: 'self', usageType: 'encrypting' });
const items = req('items', { type: 'basket', basket: 'tickets', usageType: 'listing' });
const key = leftKey(chats)!;

const setup = (account = 'me') => {
  let record: unknown;
  const o = { now: 1_000_000, account, notices: [] as [string, string][] };
  const left = new LeftOut({
    load: async () => record,
    save: async (all) => void (record = JSON.parse(JSON.stringify(all))),
    account: () => o.account,
    now: () => o.now,
    notify: (site, line) => o.notices.push([site, line]),
  });
  return { o, left };
};
const allowWithout = (left: LeftOut) => left.answered(SITE, { approved: true }, [chats], [items]);

describe('an answered card', () => {
  test('Allow keeps what was left unticked; the next page load is refused, a later tap asks', async () => {
    const { o, left } = setup();
    left.taps.note(SITE, true);
    expect(await left.status(SITE, key)).toBe('none');
    await allowWithout(left);
    left.taps.note(SITE, false);
    o.now += 60_000;
    expect(await left.status(SITE, key)).toBe('wait');
    left.taps.note(SITE, true);
    expect(await left.status(SITE, key)).toBe('ask');
    // What was allowed is not left out, and another account has its own record.
    expect(await left.status(SITE, leftKey(items))).toBe('none');
    o.account = 'someone else';
    expect(await left.status(SITE, key)).toBe('none');
  });

  test('allowed later: forgotten', async () => {
    const { left } = setup();
    await allowWithout(left);
    await left.answered(SITE, { approved: true }, [], [chats]);
    expect(await left.list()).toEqual([]);
  });

  test('an ordinary Not now, a blocked site and a card that changed under the tap keep nothing', async () => {
    const { left } = setup();
    await left.answered(SITE, {}, [chats], []);
    await left.answered(SITE, { approved: true, block: true }, [chats], []);
    await left.answered(SITE, { approved: true, stale: true }, [chats], []);
    expect(await left.list()).toEqual([]);
    await left.answered(SITE, { leftUnticked: true }, [chats], []);
    expect(await left.list()).toHaveLength(1);
  });
});

describe('a card that came back', () => {
  const cameBack = async (error: unknown, onScreen = true) => {
    const { o, left } = setup();
    await allowWithout(left);
    o.now += WAIT_AFTER_TAP_MS[0];
    const askedAt = o.now;
    o.now += 2_000;
    await left.cameBack(SITE, key, askedAt, error, onScreen);
    return (await left.list())[0].items[0].times;
  };
  test("the person's own No makes the wait longer: Not now, or closing the card", async () => {
    expect(await cameBack(userDeniedError())).toBe(2);
    expect(await cameBack(new Error(DISMISSED))).toBe(2);
  });
  test('left to expire, it starts the same wait over: one tap never brings card after card', async () => {
    for (const tapped of [true, undefined]) {
      const { o, left } = setup();
      await allowWithout(left);
      o.now += WAIT_UNKNOWN_MS[0];
      left.taps.note(SITE, tapped);
      let cards = 0;
      for (const end = o.now + WAIT_UNKNOWN_MS[0]; o.now < end; o.now += 1_000) {
        if (tapped) left.taps.note(SITE, o.now + WAIT_UNKNOWN_MS[0] === end);
        if ((await left.status(SITE, key)) !== 'ask') continue;
        cards++;
        const askedAt = o.now;
        const settled = left.taps.cardOpen(SITE);
        o.now += 60_000;
        settled();
        await left.cameBack(SITE, key, askedAt, promptExpiredError(), true);
      }
      expect(cards).toBe(1);
      expect((await left.list())[0].items[0].times).toBe(1);
      // A new tap still brings it.
      o.now += WAIT_AFTER_TAP_MS[0];
      left.taps.note(SITE, true);
      expect(await left.status(SITE, key)).toBe('ask');
    }
  });
  test('nothing else makes it longer', async () => {
    for (const e of [
      promptExpiredError(),
      promptNotShownError(),
      promptBusyError(),
      pairingEndedError(),
      promptStaleError(),
      new Error('The account was changed'),
      new Error('Too many permission requests'),
    ])
      expect(await cameBack(e)).toBe(1);
    // Waiting behind another card when the window was closed: never seen.
    expect(await cameBack(new Error(DISMISSED), false)).toBe(1);
    expect(personRefused(undefined, true)).toBe(false);
  });
});

test('two lines that read alike are told apart in the record, as on the card', async () => {
  const { left } = setup();
  const other = req('other', { type: 'basket', basket: 'receipts', usageType: 'listing' });
  await left.answered(SITE, { approved: true }, [items, other], []);
  const said = (await left.list())[0].items.map((e) => e.text);
  expect(said).toHaveLength(2);
  expect(said[0]).toContain('"tickets"');
  expect(said[1]).toContain('"receipts"');
});

describe('taps', () => {
  test('a call that says nothing is unknown, even from a site that said "no tap" before', async () => {
    const { o, left } = setup();
    await allowWithout(left);
    o.now += WAIT_UNKNOWN_MS[0];
    left.taps.note(SITE, false);
    expect(await left.status(SITE, key)).toBe('wait');
    left.taps.note(SITE, undefined);
    expect(await left.status(SITE, key)).toBe('ask');
  });

  test('time spent on our own card does not make the tap stale; time after it does', () => {
    const { o, left } = setup();
    left.taps.note(SITE, true);
    o.now += 1_000;
    const done = left.taps.cardOpen(SITE);
    const second = left.taps.cardOpen(SITE);
    o.now += 45_000;
    left.taps.note(SITE, false);
    expect(left.taps.recent(SITE)).toBe(true);
    done();
    done();
    o.now += 5_000;
    second();
    expect(left.taps.recent(SITE)).toBe(true);
    o.now += TAP_WINDOW_MS - 1_000;
    expect(left.taps.recent(SITE)).toBe(false);
  });

  test('a card nobody tapped for never counts as a tap', () => {
    const { o, left } = setup();
    left.taps.note(SITE, false);
    const done = left.taps.cardOpen(SITE);
    o.now += 5_000;
    done();
    expect(left.taps.recent(SITE)).toBe(false);
  });
});

describe('the notice', () => {
  test('one for each time a line was left out, however often the site asks', async () => {
    const { o, left } = setup();
    await allowWithout(left);
    for (let i = 0; i < 20; i++) {
      o.now += NOTICE_GAP_MS;
      await left.refusedQuietly(SITE, key);
    }
    expect(o.notices).toHaveLength(1);
    expect(o.notices[0][0]).toBe(SITE);
    await allowWithout(left);
    o.now += NOTICE_GAP_MS;
    await left.refusedQuietly(SITE, key);
    expect(o.notices).toHaveLength(2);
  });
  test('never two close together, whatever the sites; and none for what was never left out', async () => {
    const { o, left } = setup();
    await allowWithout(left);
    await left.answered('b.example', { approved: true }, [chats], []);
    await left.refusedQuietly(SITE, key);
    await left.refusedQuietly('b.example', key);
    await left.refusedQuietly('c.example', key);
    expect(o.notices).toHaveLength(1);
    o.now += NOTICE_GAP_MS;
    await left.refusedQuietly('b.example', key);
    expect(o.notices).toHaveLength(2);
  });
  test('it says where to change it, and so does the code the site gets', () => {
    expect(leftNotice(SITE, 'See your balance').message).toContain('Settings › Permissions › Left unticked');
    const reply = withRefusalCode({ success: false, error: leftUntickedError().message } as Record<string, unknown>);
    expect(reply.code).toBe(LEFT_UNTICKED_CODE);
    expect(String(reply.error)).toContain('Settings › Permissions › Left unticked');
  });
});

describe('changing it', () => {
  test('"Let it ask again" and Revoke all', async () => {
    const { left } = setup();
    await allowWithout(left);
    await left.answered(SITE, { approved: true }, [items], []);
    await left.letAskAgain(SITE, key);
    expect((await left.list())[0].items.map((e) => e.key)).toEqual([leftKey(items)!]);
    await left.forget(SITE, false);
    expect(await left.list()).toEqual([]);
  });

  test("it clears the session's No for the whole host, on any port, and for no other", async () => {
    const no = new SessionBasketDenials();
    for (const site of [SITE, `${SITE}:8443`, `https://${SITE}:9000`, 'other.example', `x.${SITE}`])
      await no.add(site, 'tickets');
    await no.forget(SITE);
    for (const site of [SITE, `${SITE}:8443`, `${SITE}:9000`]) expect(await no.has(site, 'tickets')).toBe(false);
    for (const site of ['other.example', `x.${SITE}`]) expect(await no.has(site, 'tickets')).toBe(true);
  });
});

test('an earlier answer is given again without a card', () => {
  const o = { blocked: false, left: 'none' as const, refusedBefore: false, identityDeclined: false };
  expect(earlierAnswer(o)).toBeNull();
  expect(earlierAnswer({ ...o, left: 'wait' })).toBe('left');
  expect(earlierAnswer({ ...o, left: 'ask', refusedBefore: true })).toBeNull();
  expect(earlierAnswer({ ...o, refusedBefore: true })).toBe('denied');
  expect(earlierAnswer({ ...o, identityDeclined: true })).toBe('denied');
  // A blocked site hears that it is blocked.
  expect(earlierAnswer({ ...o, blocked: true, left: 'wait', identityDeclined: true })).toBeNull();
});
