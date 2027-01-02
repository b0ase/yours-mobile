/** An address that a name led to earlier, now typed by itself: it is the address that is paid, shown and remembered. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createElement as h } from 'react';
import { miniDom } from '../../../testing/miniDom';
import { ServiceContext } from '../../../contexts/ServiceContext';
import { theme } from '../../../theme';
import { loadRecents, notePending, pendingMeta, rememberSent } from './sendLogic';

const ADDR = '1BitcoinEaterAddressDontSendf59kuE';
const nothing = () => undefined;
let dom: ReturnType<typeof miniDom>;
beforeAll(() => void (dom = miniDom()));
afterAll(() => dom.restore());

test('typed after a name that led to it: no name is shown or kept for it', async () => {
  const { SendCard } = await import('./SendCard');
  notePending(ADDR, { input: '$sam', label: '$sam' });
  const typed: unknown[] = [];
  const row = { id: 'a', address: '', satSendAmount: null, usdSendAmount: null, amountType: 'bsv' as const };
  await dom.render(
    h(
      ServiceContext.Provider,
      { value: { chromeStorageService: { getCurrentAccountObject: () => ({}) } } as never },
      h(SendCard, {
        ...{ theme, rows: [row], balanceBsv: 1, rate: 20, sendAll: false, processing: false, account: 'acct' },
        ...{ onAdd: nothing, onRemove: nothing, onMax: nothing, onSubmit: nothing },
        onUpdate: (_id, field, v) => void (field === 'address' && typed.push(v)),
      }),
    ),
  );
  await dom.type('Recipient: $name, paymail or address', ADDR);
  expect(typed).toEqual([ADDR]);
  expect(pendingMeta(ADDR)).toBeUndefined();
  rememberSent('acct', [ADDR], 5);
  expect(loadRecents('acct')[0].input).toBe(ADDR);
});
