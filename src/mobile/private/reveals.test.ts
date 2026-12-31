import { describe, expect, spyOn, test } from 'bun:test';
import type { WalletInterface } from '@bsv/sdk';
import { readReveals, REVEAL_LABEL, revealTag } from './privateMint';

const id = (n: number) => `${n.toString(16).padStart(64, '0')}:0`;
type Rec = { status?: string; of: string };
/** The wallet's list as it answers: oldest first, `limit` at a time. `failAt`: the page that can't be read. */
const wallet = (recs: Rec[], failAt = Infinity) => {
  let page = 0;
  return {
    listActions: async (a: Parameters<WalletInterface['listActions']>[0]) => {
      if (page++ >= failAt) throw new Error('storage said no');
      expect(a.labels).toEqual([REVEAL_LABEL]);
      const from = a.offset ?? 0;
      return {
        totalActions: recs.length,
        actions: recs
          .slice(from, from + (a.limit ?? 10))
          .map((r) => ({ txid: 'x', status: r.status ?? 'completed', outputs: [{ tags: [revealTag(r.of)] }] })),
      };
    },
  } as unknown as Pick<WalletInterface, 'listActions'>;
};
const many = (n: number): Rec[] => Array.from({ length: n }, (_, i) => ({ of: id(i) }));

describe('which private items have been made public', () => {
  test('every record is read, however many there are', async () => {
    const at = await readReveals(wallet(many(1203)));
    expect([at(id(0)), at(id(499)), at(id(500)), at(id(1202)), at(id(1203))]).toEqual([true, true, true, true, false]);
    expect((await readReveals(wallet(many(500))))(id(499))).toBe(true);
    expect((await readReveals(wallet([])))(id(0))).toBe(false);
  });
  test('a lookup that fails says nothing is known, not that they are private', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    expect((await readReveals(wallet(many(3), 0)))(id(1))).toBeNull();
    // Part of it was read: what was found is public, the rest is not known.
    const at = await readReveals(wallet(many(900), 1));
    expect([at(id(10)), at(id(700))]).toEqual([true, null]);
    warn.mockRestore();
  });
  test('still going out counts as public; failed is not known; never sent changes nothing', async () => {
    const at = await readReveals(
      wallet([
        { of: id(1), status: 'sending' },
        { of: id(2), status: 'failed' },
        { of: id(3), status: 'nosend' },
        { of: id(4), status: 'failed' },
        { of: id(4) },
      ]),
    );
    expect([1, 2, 3, 4].map((n) => at(id(n)))).toEqual([true, null, false, true]);
  });
});
