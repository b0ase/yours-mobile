/** A screen that pays without the approval sheet: one payment for one thing at a time, each with its own approval. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createElement as h } from 'react';
import { miniDom } from '../testing/miniDom';
import { approvalIdOf } from '../services/approvalIds';
import { usePayments } from './usePayments';

let dom: ReturnType<typeof miniDom>;
beforeAll(() => void (dom = miniDom()));
afterAll(() => dom.restore());

test('twice for the same thing pays once; two things, and the same thing again later, are paid', async () => {
  const ids: string[] = [];
  const createAction = async (a: object) => {
    const first = ids.push(approvalIdOf(a) ?? 'none') === 1;
    await new Promise((r) => setTimeout(r, 5));
    if (first) throw new Error('refused');
  };
  let pay!: (what: string) => Promise<unknown>;
  const Screen = () => {
    const payOnce = usePayments({ wallet: { createAction } });
    pay = (what) => payOnce(what, (ctx) => ctx.wallet.createAction({}));
    return h('p', null, 'x');
  };
  await dom.render(h(Screen));
  const r = await Promise.allSettled([pay('a'), pay('a'), pay('b')]);
  expect(r.map((x) => x.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
  await pay('a'); // refused, so tried again
  expect(ids).toHaveLength(3);
  expect(new Set(ids.map((i) => i.split('#')[0])).size).toBe(3);
  expect(ids.every((i) => i.endsWith('#1'))).toBe(true);
});
