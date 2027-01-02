import { afterEach, expect, test } from 'bun:test';
import { setChatAccount } from '../chat/chatAccount';
import { makeResilientTransport } from '../../utils/resilientChromeTransport';
import { holdForPayment, openAfterPaying, payingNow, PAYING_WAIT } from './payingNow';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const notices = () => {
  const log: string[] = [];
  return {
    log,
    tap: (what: string) =>
      openAfterPaying(
        what,
        () => log.push(`open ${what}`),
        (w) => log.push(w),
      ),
  };
};

afterEach(() => setChatAccount(null));

test('after the wait another account is open: it stays shut and says so', async () => {
  setChatAccount('acct-1');
  const n = notices();
  const done = holdForPayment();
  n.tap('a');
  setChatAccount('acct-2');
  done();
  await wait(600);
  expect(n.log).toEqual([PAYING_WAIT, 'That notice is for another of your accounts. Switch to it to open it.']);
});

test('nothing being paid: a notice opens at once', () => {
  const n = notices();
  n.tap('a');
  expect(n.log).toEqual(['open a']);
});

test('a payment under way: the notice waits, says so, and opens when it is done', async () => {
  const n = notices();
  const done = holdForPayment();
  n.tap('a');
  expect(n.log).toEqual([PAYING_WAIT]);
  done();
  await wait(600);
  expect(n.log).toEqual([PAYING_WAIT, 'open a']);
});

test('the same notice again opens it now, once', async () => {
  const n = notices();
  const done = holdForPayment();
  n.tap('a');
  n.tap('a');
  expect(n.log).toEqual([PAYING_WAIT, 'open a']);
  done();
  await wait(600);
  expect(n.log).toHaveLength(2);
});

test('another notice takes its place; the next part of a job keeps it waiting', async () => {
  const n = notices();
  const first = holdForPayment();
  n.tap('a');
  n.tap('b');
  first();
  const second = holdForPayment();
  await wait(600);
  expect(n.log).toEqual([PAYING_WAIT, PAYING_WAIT]);
  second();
  await wait(600);
  expect(n.log).toEqual([PAYING_WAIT, PAYING_WAIT, 'open b']);
});

test('the page’s own payments count, whether they work or fail; reading and signing in don’t', async () => {
  let answer: (r: unknown) => void = () => undefined;
  const rt = { id: 'x', sendMessage: (_m: unknown, cb: (r: unknown) => void) => void (answer = cb) };
  const send = makeResilientTransport(() => rt);
  for (const reply of [
    { success: true, data: {} },
    { success: false, error: 'no' },
  ]) {
    const p = send('createAction', {}).catch(() => undefined);
    expect(payingNow()).toBe(true);
    answer(reply);
    await p;
    expect(payingNow()).toBe(false);
  }
  const p = send('createSignature', {});
  expect(payingNow()).toBe(false);
  answer({ success: true });
  await p;
});
