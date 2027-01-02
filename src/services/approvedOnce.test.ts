/** One approval pays once: repeats, a background that stops in between, refusals, and two real payments that look alike. */
import { describe, expect, test } from 'bun:test';
import {
  ALREADY_APPROVED,
  answerOf,
  ApprovedOnce,
  isApprovalId,
  KEEP_MS,
  KEEP_WHOLE,
  limitReached,
  MAY_HAVE_GONE_OUT,
  MOST,
  NOT_NOTED,
  whatItPays,
  type NoteStore,
} from './approvedOnce';

const wait = (ms = 2) => new Promise((r) => setTimeout(r, ms));
const disk = () => {
  let notes: Record<string, never> = {};
  const s = {
    broken: false,
    /** Room for this many characters. */
    room: Infinity,
    unreadable: false,
    read: async () => {
      await wait(1);
      if (s.unreadable) throw new Error('can’t be read');
      return structuredClone(notes);
    },
    write: async (n: never) => {
      await wait(1);
      if (s.failing(++s.writes)) throw new Error('disk full');
      if (s.broken || JSON.stringify(n).length > s.room) throw new Error('disk full');
      notes = structuredClone(n);
    },
    /** Which write fails, counted from now; the others work. */
    failing: (_n: number) => false,
    writes: 0,
    all: () => notes as Record<string, { at: number; what?: string; end?: string; txid?: string }>,
    fill: (n: object) => void (notes = n as never),
  };
  return s as typeof s & NoteStore;
};
const W = whatItPays({ action: 'createAction', params: { description: 'Send', outputs: [{ satoshis: 500 }] } });
const A = 'aaaaaaaa-0000-4000-8000-000000000001#1';
const B = 'bbbbbbbb-0000-4000-8000-000000000002#1';
const paid = (txid: string) => ({ success: true, data: { txid, tx: [1, 2, 3] } });
const payer = (answer: () => unknown = () => paid('t1')) => {
  const p = { times: 0, noted: undefined as unknown };
  return Object.assign(p, {
    pay: async () => {
      p.times++;
      await wait(5);
      return answer() as never;
    },
  });
};

describe('asked again with the same approval', () => {
  test('at the same moment: one payment, and both get its answer', async () => {
    const [once, p] = [new ApprovedOnce(disk()), payer()];
    const r = await Promise.all([once.run(A, W, p.pay), once.run(A, W, p.pay), once.run(A, W, p.pay)]);
    expect(p.times).toBe(1);
    expect(r.map((x) => (x.data as { txid: string }).txid)).toEqual(['t1', 't1', 't1']);
  });
  test('later, and after the background was restarted: the first answer again, nothing paid', async () => {
    const [store, p] = [disk(), payer()];
    await new ApprovedOnce(store).run(A, W, p.pay);
    for (const once of [new ApprovedOnce(store), new ApprovedOnce(store)])
      expect(await once.run(A, W, p.pay)).toEqual({ success: true, data: { txid: 't1' } });
    expect(p.times).toBe(1);
  });
  test('it ended before anything was sent: it may be tried again', async () => {
    const store = disk();
    let refused = true;
    const p = payer(() => (refused ? { success: false, error: 'not enough', notSent: true } : paid('t2')));
    expect((await new ApprovedOnce(store).run(A, W, p.pay)).success).toBe(false);
    refused = false;
    expect((await new ApprovedOnce(store).run(A, W, p.pay)).success).toBe(true);
    expect(p.times).toBe(2);
  });
  test('it failed and nobody knows whether it went out: never paid again', async () => {
    const store = disk();
    const p = payer(() => ({ success: false, error: 'timed out' }));
    await new ApprovedOnce(store).run(A, W, p.pay);
    expect(await new ApprovedOnce(store).run(A, W, p.pay)).toEqual({
      success: false,
      error: MAY_HAVE_GONE_OUT,
      code: ALREADY_APPROVED,
    });
    expect(p.times).toBe(1);
  });
  test('the background stops in the middle: a repeat is told to check History', async () => {
    const store = disk();
    void new ApprovedOnce(store).run(A, W, () => new Promise(() => undefined));
    await wait(20);
    const p = payer();
    const r = await new ApprovedOnce(store).run(A, W, p.pay);
    expect(r).toEqual({ success: false, error: MAY_HAVE_GONE_OUT, code: ALREADY_APPROVED });
    expect(r).not.toHaveProperty('notSent');
    expect(p.times).toBe(0);
  });
});

describe('the same approval and step, but asking for something else', () => {
  const other = whatItPays({ action: 'createAction', params: { description: 'Send', outputs: [{ satoshis: 700 }] } });
  test('it is neither paid nor told it was paid, at once or later', async () => {
    const store = disk();
    const [once, p] = [new ApprovedOnce(store), payer()];
    const [a, b] = await Promise.all([once.run(A, W, p.pay), once.run(A, other, p.pay)]);
    const c = await new ApprovedOnce(store).run(A, other, p.pay);
    expect([a.success, b.code, c.code]).toEqual([true, ALREADY_APPROVED, ALREADY_APPROVED]);
    expect(p.times).toBe(1);
  });
  test('change and addresses made afresh are still the same payment; the account and the action are not', () => {
    const m = (x: object, script = 'a') =>
      whatItPays({
        action: 'createAction',
        params: { outputs: [{ satoshis: 5, lockingScript: script } as never] },
        ...x,
      });
    expect(m({}, 'a')).toBe(m({}, 'b'));
    expect(m({ account: '1a' })).not.toBe(m({ account: '1b' }));
    expect(m({ action: 'signAction' })).not.toBe(m({}));
  });
});

test('only built, not signed: no money moved, so it may be built again', async () => {
  const store = disk();
  const p = payer(() => ({ success: true, data: { signableTransaction: { reference: 'r', tx: [1] } } }));
  await new ApprovedOnce(store).run(A, W, p.pay);
  expect(store.all()).toEqual({});
  await new ApprovedOnce(store).run(A, W, p.pay);
  expect(p.times).toBe(2);
});

test('a handler that ends without an answer, or throws, is not known to have sent nothing', async () => {
  expect(await answerOf(async (r) => r({ success: true, data: 1 }))).toEqual({ success: true, data: 1 });
  for (const h of [async () => undefined, async () => Promise.reject(new Error('x'))]) {
    const a = await answerOf(h);
    expect([a.success, a.notSent]).toEqual([false, undefined]);
  }
});

test('written down before anything is paid, and nothing is paid when it can’t be', async () => {
  const store = disk();
  let seen: unknown = 'nothing';
  await new ApprovedOnce(store).run(A, W, async () => ((seen = Object.values(store.all())), paid('t1')));
  expect(seen).toEqual([{ at: expect.any(Number), what: expect.any(String) }]);
  store.broken = true;
  const p = payer();
  expect(await new ApprovedOnce(store).run(B, W, p.pay)).toEqual({ success: false, error: NOT_NOTED, notSent: true });
  expect(p.times).toBe(0);
});

test('two approvals of the same sum to the same person both go out, also at once', async () => {
  const store = disk();
  const [once, p] = [new ApprovedOnce(store), payer()];
  await Promise.all([once.run(A, W, p.pay), once.run(B, W, p.pay)]);
  expect(p.times).toBe(2);
  expect(Object.values(store.all()).map((n) => n.end)).toEqual(['paid', 'paid']); // neither overwrote the other
});

/** `n` finished payments of today, as they are kept; `id(i)` is the approval of one. */
const id = (i: number) => `dddddddd-0000-4000-8000-${String(i).padStart(12, '0')}#1`;
const busyDay = async (n: number) => {
  const store = disk();
  let now = 1_000_000;
  const at = () => now;
  const txid = (i: number) => String(i).padStart(64, '0');
  for (let i = 0; i < n; i++) {
    now++;
    await new ApprovedOnce(store, at).run(id(i), W, async () => paid(txid(i)));
  }
  return { store, at, txid, pass: (ms: number) => void (now += ms) };
};

test('however many there are, none of today is ever paid again; the newest still give their answer', async () => {
  const d = await busyDay(KEEP_WHOLE + 20);
  expect(Object.keys(d.store.all())).toHaveLength(KEEP_WHOLE + 20);
  const p = payer();
  const again = (i: number) => new ApprovedOnce(d.store, d.at).run(id(i), W, p.pay);
  expect((await again(0)).code).toBe(ALREADY_APPROVED); // made small
  expect((await again(KEEP_WHOLE + 19)).data).toEqual({ txid: d.txid(KEEP_WHOLE + 19) });
  expect(p.times).toBe(0);
  d.pass(KEEP_MS + 1);
  await new ApprovedOnce(d.store, d.at).run(B, W, async () => paid('x'));
  expect(Object.values(d.store.all()).map((n) => n.txid)).toEqual(['x']); // a day later they are gone
}, 30_000);

test('the most there can be in a day is small, and past it a new payment is refused, not an old one forgotten', async () => {
  const store = disk();
  const many = Object.fromEntries(
    Array.from({ length: MOST }, (_, i) => [i.toString(16).padStart(32, '0'), { at: 5 }]),
  );
  expect(JSON.stringify(many).length).toBeLessThan(1_200_000);
  store.fill(many);
  const p = payer();
  const r = await new ApprovedOnce(store, () => 6).run(A, W, p.pay);
  expect(r).toEqual({ success: false, error: limitReached(5 + KEEP_MS), notSent: true });
  expect(r.error).toMatch(/reached its limit of 20,000.*nothing was sent.*pay again from \w+/);
  expect(r.error).not.toMatch(/in a moment/);
  expect(p.times).toBe(0);
  expect(Object.keys(store.all())).toHaveLength(MOST);
});

test('only an id made for an approval counts', () => {
  expect(isApprovalId(`${crypto.randomUUID()}#12`)).toBe(true);
  for (const x of [undefined, '', 'x', crypto.randomUUID(), `${crypto.randomUUID()}#`, `__proto__#1`, 7])
    expect(isApprovalId(x)).toBe(false);
});

test('the notes can’t be read: it says it can’t confirm, never that nothing was sent, and pays nothing', async () => {
  const store = disk();
  const p = payer();
  await new ApprovedOnce(store).run(A, W, p.pay);
  store.unreadable = true;
  for (const id of [A, B]) {
    const r = await new ApprovedOnce(store).run(id, W, p.pay);
    expect(r).toEqual({ success: false, error: MAY_HAVE_GONE_OUT, code: ALREADY_APPROVED });
    expect(r).not.toHaveProperty('notSent');
  }
  expect(p.times).toBe(1);
  store.unreadable = false;
  expect((await new ApprovedOnce(store).run(A, W, p.pay)).data).toEqual({ txid: 't1' });
});

describe('no room left', () => {
  test('only the write after the payment fails: a repeat is told to check History, and nothing is paid twice', async () => {
    for (const others of [0, 30]) {
      const { store, at } = await busyDay(others);
      const from = store.writes;
      store.failing = (n) => n > from + 1; // the note before the payment is written; every later write fails
      const p = payer();
      expect((await new ApprovedOnce(store, at).run(A, W, p.pay)).success).toBe(true);
      expect((await new ApprovedOnce(store, at).run(A, W, p.pay)).code).toBe(ALREADY_APPROVED);
      store.failing = () => false; // and when there is room again
      expect((await new ApprovedOnce(store, at).run(A, W, p.pay)).code).toBe(ALREADY_APPROVED);
      expect(p.times).toBe(1);
      expect(Object.keys(store.all())).toHaveLength(others + 1);
    }
  });
  test('it fills up while the payment is made: the paid note doesn’t fit, and nothing is given up to fit it', async () => {
    const { store, at } = await busyDay(30);
    const p = payer();
    const pay = async () => {
      const r = await p.pay();
      store.room = JSON.stringify(store.all()).length; // what is there fits, and not a character more
      return r;
    };
    const was = Object.keys(store.all());
    expect((await new ApprovedOnce(store, at).run(A, W, pay)).success).toBe(true);
    expect((await new ApprovedOnce(store, at).run(A, W, pay)).code).toBe(ALREADY_APPROVED);
    for (const i of [0, 29]) await new ApprovedOnce(store, at).run(id(i), W, pay);
    expect(p.times).toBe(1);
    expect(Object.keys(store.all())).toEqual(expect.arrayContaining(was));
  });
  test('full, with many finished ones: a new payment is made once the notes are smaller, and no old one is paid again', async () => {
    const { store, at } = await busyDay(40);
    store.room = JSON.stringify(store.all()).length; // not one more fits
    const p = payer();
    expect((await new ApprovedOnce(store, at).run(B, W, p.pay)).success).toBe(true);
    expect(p.times).toBe(1);
    expect(Object.keys(store.all())).toHaveLength(41);
    for (let i = 0; i < 40; i++)
      expect((await new ApprovedOnce(store, at).run(id(i), W, p.pay)).code).toBe(ALREADY_APPROVED);
    await new ApprovedOnce(store, at).run(B, W, p.pay);
    expect(p.times).toBe(1);
  });
  test('and only when that isn’t enough is it refused, with nothing sent', async () => {
    const { store, at } = await busyDay(5);
    const was = structuredClone(store.all());
    store.room = 10;
    const p = payer();
    expect(await new ApprovedOnce(store, at).run(A, W, p.pay)).toEqual({
      success: false,
      error: NOT_NOTED,
      notSent: true,
    });
    expect(p.times).toBe(0);
    expect(store.all()).toEqual(was);
  });
});

test('what is kept tells nothing of the payment: no words, sums, ids or signatures, only the transaction’s id', async () => {
  const store = disk();
  const what = whatItPays({
    action: 'createAction',
    account: '1Account',
    params: { description: 'Rent for Sam', outputs: [{ satoshis: 123456 }] },
  });
  const answer = { success: true, data: { txid: 'ab12', tx: [1], sendWithResults: [{ txid: 'x' }], note: 'Sam' } };
  await new ApprovedOnce(store).run(A, what, async () => answer);
  await new ApprovedOnce(store).run(B, what, async () => ({ success: false, error: 'Sam' }));
  const text = JSON.stringify(store.all());
  for (const s of ['Rent', 'Sam', '123456', '1Account', 'createAction', A.slice(0, 20), B.slice(0, 20)])
    expect(text).not.toContain(s);
  expect(text).toContain('ab12');
  // Nor are two payments of the same thing seen to be the same.
  expect(new Set(Object.values(store.all()).map((n) => (n as { what?: string }).what)).size).toBe(2);
  expect(await new ApprovedOnce(store).run(A, what, async () => answer)).toEqual({
    success: true,
    data: { txid: 'ab12' },
  });
});

test('a signature is not kept: the same bytes are signed again, other bytes are refused', async () => {
  const store = disk();
  const sign = (data: number[]) => whatItPays({ action: 'createSignature', params: { data } });
  const p = payer(() => ({ success: true, data: { signature: [48, 1] } }));
  await new ApprovedOnce(store).run(A, sign([1]), p.pay);
  expect(JSON.stringify(store.all())).not.toContain('[48');
  expect((await new ApprovedOnce(store).run(A, sign([1]), p.pay)).success).toBe(true);
  expect((await new ApprovedOnce(store).run(A, sign([2]), p.pay)).code).toBe(ALREADY_APPROVED);
  expect(p.times).toBe(2);
});

test('a payment said to have gone out, with no transaction named, is not given again', async () => {
  const store = disk();
  const p = payer(() => ({ success: true, data: {} }));
  await new ApprovedOnce(store).run(A, W, p.pay);
  expect((await new ApprovedOnce(store).run(A, W, p.pay)).code).toBe(ALREADY_APPROVED);
  expect(p.times).toBe(1);
});

test('at start-up the notes past their day go, and the others stay', async () => {
  const store = disk();
  let now = 1;
  await new ApprovedOnce(store, () => now).run(A, W, async () => paid('old'));
  now += KEEP_MS - 10;
  await new ApprovedOnce(store, () => now).run(B, W, async () => paid('new'));
  now += 20;
  await new ApprovedOnce(store, () => now).tidy();
  expect(Object.values(store.all()).map((n) => (n as { txid?: string }).txid)).toEqual(['new']);
  store.broken = true;
  await new ApprovedOnce(store, () => now + KEEP_MS).tidy(); // can't be written: no harm
});
