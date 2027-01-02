/** Max belongs to one recipient: what switches it off, and when a payment counts as everything. */
import { describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { addRecipient, editRecipient, newRecipient, pressMax, sendsEverything, type Recipient } from './recipients';

const ALL = 50_000_000;
const addr = (n: number) => new PrivateKey(n).toAddress();
const A = addr(11);
const B = addr(12);
const maxed = (to = A) => pressMax([newRecipient(to)], ALL);
const is = (rows: Recipient[]) => sendsEverything(rows, ALL);

describe('Max', () => {
  test('for the person already chosen', () => {
    const rows = maxed();
    expect(is(rows)).toBe('yes');
    expect(rows[0].satSendAmount).toBe(ALL);
  });

  test('pressed first, then the first person is chosen (a name passes through an empty box)', () => {
    let rows = maxed('');
    for (const v of ['$sam', '', A]) rows = editRecipient(rows, rows[0].id, 'address', v);
    expect(is(rows)).toBe('yes');
    rows = editRecipient(rows, rows[0].id, 'address', B);
    expect(is(rows)).toBe('no');
  });

  test('the same address again changes nothing; any other value switches it off and empties the amount', () => {
    const rows = maxed();
    expect(is(editRecipient(rows, rows[0].id, 'address', A))).toBe('yes');
    for (const v of [B, '', '$sam', 'sam@bwalletx.com', A.slice(0, -1)]) {
      const r = editRecipient(rows, rows[0].id, 'address', v);
      expect(is(r)).toBe('no');
      expect(r[0]).toMatchObject({ address: v, satSendAmount: null, usdSendAmount: null });
      // and coming back does not bring it back
      expect(is(editRecipient(r, r[0].id, 'address', A))).toBe('no');
    }
  });

  test('any edit of the amount or the unit switches it off, even to the same number', () => {
    const rows = maxed();
    const id = rows[0].id;
    expect(is(editRecipient(rows, id, 'satSendAmount', 1000))).toBe('no');
    expect(is(editRecipient(rows, id, 'satSendAmount', ALL))).toBe('no');
    expect(is(editRecipient(rows, id, 'usdSendAmount', 5))).toBe('no');
    expect(is(editRecipient(rows, id, 'amountType', 'bsv'))).toBe('no');
    expect(editRecipient(rows, id, 'usdSendAmount', 5)[0].satSendAmount).toBeNull();
    expect(is(editRecipient(rows, id, 'error', 'x'))).toBe('yes');
  });

  test('a form filled again starts without it', () => {
    expect(is([newRecipient(B, 1000)])).toBe('no');
    expect(is([newRecipient(B, ALL)])).toBe('no');
    expect(is([newRecipient(B)])).toBe('no');
  });

  test('two people: never, and the full amount does not stay with the first', () => {
    const rows = addRecipient(maxed());
    expect(is(rows)).toBe('no');
    expect(rows[0]).toMatchObject({ address: A, satSendAmount: null });
    expect(pressMax(rows, ALL)).toBe(rows);
    expect(is(rows.slice(0, 1))).toBe('no');
    expect(is([maxed()[0], maxed(B)[0]])).toBe('no');
  });

  test('the balance moved since: not everything any more, and the person is asked to press it again', () => {
    expect(sendsEverything(maxed(), ALL + 1)).toBe('changed');
  });
});

test('whatever is done to the form, everything is only for the person Max was pressed for', () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 400; run++) {
    let rows: Recipient[] = [newRecipient()];
    let pressedFor: string | undefined; // '' = pressed with nobody chosen
    for (let i = 0; i < 12; i++) {
      const r = rows[rnd(rows.length)];
      const what = rnd(7);
      if (what === 0) {
        const one = rows.length === 1;
        rows = pressMax(rows, ALL);
        if (one) pressedFor = rows[0].address;
      } else if (what === 1) {
        rows = [newRecipient(addr(20 + rnd(4)), rnd(2) ? 1000 : undefined)];
        pressedFor = undefined;
      } else if (what === 2) {
        rows = addRecipient(rows);
        pressedFor = undefined;
      } else if (what === 3) {
        rows = editRecipient(rows, r.id, 'satSendAmount', 1 + rnd(5));
        pressedFor = undefined;
      } else if (what === 4 && rows.length > 1) rows = rows.filter((x) => x.id !== r.id);
      else {
        const v = addr(20 + rnd(4));
        rows = editRecipient(rows, r.id, 'address', v);
        if (pressedFor === '') pressedFor = v;
        else if (pressedFor !== v) pressedFor = undefined;
      }
      expect(is(rows) === 'yes').toBe(pressedFor !== undefined && rows.length === 1);
      if (pressedFor === undefined) for (const x of rows) expect(x.satSendAmount).not.toBe(ALL);
    }
  }
});
