/**
 * b-Aware 878: every token buy screen shows the token's indexing (overlay) fee and passes the shown fee as
 * maxOverlayFee, so the wallet never pays more than the sheet said. Without it checkedPurchaseContext still caps the fee
 * at MAX_OVERLAY_FEE_PER_OUTPUT, but the buyer never saw it. A new buy screen that calls checkedPurchaseContext must
 * do the same, or this fails.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

const callers = walk(join(import.meta.dir, '..'))
  .filter((p) => /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p))
  .filter((p) => readFileSync(p, 'utf8').includes('checkedPurchaseContext('))
  .filter((p) => !p.endsWith(join('p2p', 'checkedPurchase.ts')));

describe('token buy screens show the overlay fee (b-Aware 878)', () => {
  test('the known buy screens are all found', () => {
    const names = callers.map((p) => p.split(/[\\/]/).pop());
    for (const n of ['TradeView.tsx', 'MarketPage.tsx', 'BappTicketButton.tsx', 'FundLike.tsx', 'PeopleMarket.tsx'])
      expect(names).toContain(n);
  });

  for (const p of callers) {
    const name = p.split(/[\\/]/).pop()!;
    const src = readFileSync(p, 'utf8');
    test(`${name} passes the shown fee to every checked purchase`, () => {
      const calls = src.split('checkedPurchaseContext(').slice(1);
      for (const call of calls) expect(call.slice(0, call.indexOf('});'))).toContain('maxOverlayFee');
    });
    if (name.endsWith('.tsx'))
      test(`${name} shows the overlay fee to the buyer`, () => {
        expect(src.toLowerCase()).toContain('overlay fee');
      });
  }
});
