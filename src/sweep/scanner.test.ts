import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OneSatServices } from '@1sat/client';
import type { IndexedOutput, TxoQueryOptions } from '@1sat/types';
import {
  bsv21Amount,
  bsv21SweepInputs,
  mergeTokenBalances,
  scanAddress,
  scanAddresses,
  unreadLine,
  type TokenBalance,
} from './scanner';

const ADDR = '1JAkpKrMKUWy7Fon8CjLd9Ue89EuGaFa1B';
const SCAMMERS = '1d468d38277e6a7a80cccdd8719b230b61a1370d3b61c2b2497fa06a7af7c479_0';
const TXID = '87b725a3d1ed19ad50271a8c15196867a37144f3239d90b1f505cd1f1d630a7b';

/** api.1sat.app/1sat/txo/search?key=own:…&tags=bsv21, 4 Dec 2026: the amount is in data.bsv21, there is no amt: event. */
const realOutput = (): IndexedOutput => ({
  outpoint: `${TXID}.0`,
  score: 976528.000000953,
  satoshis: 1,
  events: [`txid:${TXID}`, 'insc', 'type:application', 'type:application/bsv-20', `bsv21:${SCAMMERS}`, `own:${ADDR}`],
  data: { bsv21: { amt: '100000000', id: SCAMMERS, op: 'transfer' } },
});

const tokenOut = (outpoint: string, extra: Partial<IndexedOutput> = {}, tokenId = SCAMMERS): IndexedOutput => ({
  outpoint,
  score: 0,
  satoshis: 1,
  events: ['insc', 'type:application/bsv-20', `bsv21:${tokenId}`, `own:${ADDR}`],
  ...extra,
});

type Calls = { search: TxoQueryOptions[]; getBatch: string[][] };

const fakeServices = (
  outputs: IndexedOutput[],
  batch: (outpoints: string[]) => Promise<(IndexedOutput | null)[]> = async (ops) => ops.map(() => null),
) => {
  const calls: Calls = { search: [], getBatch: [] };
  const services = {
    owner: {
      getTxos: async function* () {
        yield { type: 'done', data: {} };
      },
    },
    txo: {
      search: async (_key: string, opts: TxoQueryOptions) => {
        calls.search.push(opts);
        return outputs;
      },
      getBatch: async (ops: string[]) => {
        calls.getBatch.push(ops);
        return batch(ops);
      },
    },
    bsv21: {
      lookupTokens: async (ids: string[]) =>
        ids.map((tokenId) => ({ tokenId, token: { sym: 'SCAMMERS', dec: '0' }, status: { is_active: true } })),
    },
    beef: { getRawTx: async () => [] },
  } as unknown as OneSatServices;
  return { services, calls };
};

describe('bsv21Amount', () => {
  test('reads data.bsv21.amt (the real response has no amt: event)', () => {
    expect(bsv21Amount(realOutput())).toBe(100000000n);
  });
  test('falls back to an amt: event', () => {
    expect(bsv21Amount(tokenOut('a.0', { events: [`bsv21:${SCAMMERS}`, 'amt:42'] }))).toBe(42n);
  });
  test('data wins over the event; missing, zero or malformed is undefined', () => {
    expect(bsv21Amount(tokenOut('a.0', { events: ['amt:1'], data: { bsv21: { amt: '7' } } }))).toBe(7n);
    expect(bsv21Amount(tokenOut('a.0'))).toBeUndefined();
    expect(bsv21Amount(tokenOut('a.0', { data: { bsv21: { amt: '0' } } }))).toBeUndefined();
    expect(bsv21Amount(tokenOut('a.0', { data: { bsv21: { amt: 'lots' } } }))).toBeUndefined();
    expect(bsv21Amount(tokenOut('a.0', { data: { bsv21: null } }))).toBeUndefined();
  });
});

describe('scanAddress BSV-21', () => {
  test('the real $SCAMMERS output: 100,000,000 found, swept, asks the search for bsv21 tag data', async () => {
    const { services, calls } = fakeServices([realOutput()]);
    const r = await scanAddress(services, ADDR);
    expect(calls.search[0].tags).toEqual(['bsv21']);
    expect(r.bsv21Tokens).toHaveLength(1);
    const t = r.bsv21Tokens[0];
    expect(t.tokenId).toBe(SCAMMERS);
    expect(t.symbol).toBe('SCAMMERS');
    expect(t.totalAmount).toBe(100000000n);
    expect(t.outputs.map((o) => o.outpoint)).toEqual([`${TXID}.0`]);
    expect(t.unknown).toEqual([]);
    expect(calls.getBatch).toEqual([]); // nothing missing, no extra lookups
    expect(r.funding).toEqual([]);
    expect(r.ordinals).toEqual([]);
  });

  test('falls back to an amt: event when the search returns no data', async () => {
    const { services } = fakeServices([tokenOut('e.0', { events: [`bsv21:${SCAMMERS}`, 'amt:500'] })]);
    const [t] = (await scanAddress(services, ADDR)).bsv21Tokens;
    expect(t.totalAmount).toBe(500n);
    expect(t.unknown).toEqual([]);
  });

  test('then to a per-outpoint lookup with bsv21 tag data', async () => {
    const { services, calls } = fakeServices([tokenOut('l.0'), realOutput()], async (ops) =>
      ops.map((op) => (op === 'l.0' ? { outpoint: op, score: 0, data: { bsv21: { amt: '25' } } } : null)),
    );
    const [t] = (await scanAddress(services, ADDR)).bsv21Tokens;
    expect(calls.getBatch).toEqual([['l.0']]);
    expect(t.totalAmount).toBe(100000025n);
    expect(t.amounts.get('l.0')).toBe(25n);
    expect(t.unknown).toEqual([]);
  });

  test('an amount nobody can read is kept as unknown, never dropped, never counted', async () => {
    const { services } = fakeServices([tokenOut('u.0'), realOutput()], async () => {
      throw new Error('indexer down');
    });
    const [t] = (await scanAddress(services, ADDR)).bsv21Tokens;
    expect(t.totalAmount).toBe(100000000n);
    expect(t.outputs.map((o) => o.outpoint)).toEqual([`${TXID}.0`]);
    expect(t.unknown.map((o) => o.outpoint)).toEqual(['u.0']);
  });

  test('a token with no readable amount at all still shows up', async () => {
    const { services } = fakeServices([tokenOut('u.0')]);
    const [t] = (await scanAddress(services, ADDR)).bsv21Tokens;
    expect(t.totalAmount).toBe(0n);
    expect(t.outputs).toEqual([]);
    expect(t.unknown.map((o) => o.outpoint)).toEqual(['u.0']);
  });

  test('several outputs of one token: the total adds up, each keeps its own amount', async () => {
    const { services } = fakeServices([
      tokenOut('a.0', { data: { bsv21: { amt: '10' } } }),
      tokenOut('b.1', { data: { bsv21: { amt: '20' } } }),
      tokenOut('c.0', { data: { bsv21: { amt: '3' } } }, 'other_0'),
    ]);
    const tokens = (await scanAddress(services, ADDR)).bsv21Tokens;
    const t = tokens.find((x) => x.tokenId === SCAMMERS)!;
    expect(t.totalAmount).toBe(30n);
    expect([...t.amounts]).toEqual([
      ['a.0', 10n],
      ['b.1', 20n],
    ]);
    expect(tokens.find((x) => x.tokenId === 'other_0')!.totalAmount).toBe(3n);
  });
});

describe('coins above 1 sat with something inscribed on them', () => {
  const coin = (outpoint: string, events: string[]): IndexedOutput => ({ outpoint, score: 0, satoshis: 5_000, events });
  test('are held back from the BSV sweep; plain coins are not', async () => {
    const plain = ['p2pkh:x', `own:${ADDR}`, `txid:${TXID}`]; // the events api.1sat.app gives a plain coin
    const { services } = fakeServices([
      coin('a.0', plain),
      coin('b.0', [...plain, 'origin:b.0']),
      coin('c.0', [...plain, 'insc', 'type:image', 'type:image/png']),
      coin('d.0', [...plain, 'type:image/png']),
    ]);
    const r = await scanAddress(services, ADDR);
    expect(r.funding.map((o) => o.outpoint)).toEqual(['a.0']);
    expect(r.inscribed.map((o) => o.outpoint)).toEqual(['b.0', 'c.0', 'd.0']);
    expect(r.totalBsv).toBe(5_000);
  });
});

const bal = (tokenId: string, amounts: Array<[string, bigint]>, unknown: string[] = []): TokenBalance => ({
  tokenId,
  decimals: 0,
  totalAmount: amounts.reduce((a, [, n]) => a + n, 0n),
  outputs: amounts.map(([outpoint]) => ({ outpoint, score: 0, satoshis: 1 })),
  amounts: new Map(amounts),
  unknown: unknown.map((outpoint) => ({ outpoint, score: 0, satoshis: 1 })),
  isActive: true,
});

describe('bsv21SweepInputs', () => {
  test('each input carries its own amount, so sweepBsv21 sums to the real total (not N x total)', () => {
    const t = bal(SCAMMERS, [
      ['a.0', 10n],
      ['b.1', 20n],
    ]);
    const inputs = bsv21SweepInputs(t, [
      { outpoint: 'a.0', satoshis: 1, lockingScript: '' },
      { outpoint: 'b.1', satoshis: 1, lockingScript: '' },
    ]);
    expect(inputs.map((i) => [i.outpoint, i.tokenId, i.amount])).toEqual([
      ['a.0', SCAMMERS, '10'],
      ['b.1', SCAMMERS, '20'],
    ]);
    expect(inputs.reduce((s, i) => s + BigInt(i.amount), 0n)).toBe(t.totalAmount);
  });
  test('matches either outpoint spelling; an input with no known amount is left out', () => {
    const t = bal(SCAMMERS, [['a.0', 10n]]);
    expect(bsv21SweepInputs(t, [{ outpoint: 'a_0' }, { outpoint: 'z.0' }])).toEqual([
      { outpoint: 'a_0', tokenId: SCAMMERS, amount: '10' },
    ]);
  });
});

describe('mergeTokenBalances', () => {
  test('joins by token id across addresses, keeping amounts and unknowns', () => {
    const m = mergeTokenBalances([bal('x', [['a.0', 1n]], ['u.0']), bal('y', [['b.0', 2n]]), bal('x', [['c.0', 4n]])]);
    expect(m.map((t) => [t.tokenId, t.totalAmount])).toEqual([
      ['x', 5n],
      ['y', 2n],
    ]);
    const x = m[0];
    expect(x.outputs.map((o) => o.outpoint)).toEqual(['a.0', 'c.0']);
    expect(x.amounts.get('c.0')).toBe(4n);
    expect(x.unknown.map((o) => o.outpoint)).toEqual(['u.0']);
  });
});

describe('an address the indexer has nothing for (every new wallet, 30 Dec 2026)', () => {
  const services = (last: 'done' | 'error' | 'dropped') =>
    ({
      ...fakeServices([]).services,
      owner: {
        getTxos: async function* () {
          yield { type: 'sync', data: { phase: 'fetch' } };
          if (last !== 'dropped') yield { type: last, data: {} };
        },
      },
      txo: { search: async () => null }, // api.1sat.app answers null, not []
    }) as unknown as OneSatServices;

  test('null is an empty address, not a failure', async () => {
    const r = await scanAddress(services('done'), ADDR);
    expect([r.funding, r.ordinals, r.opnsNames, r.bsv21Tokens, r.totalBsv]).toEqual([[], [], [], [], 0]);
  });
  for (const how of ['error', 'dropped'] as const)
    test(`but one it couldn’t read (${how}) is an error, never "nothing here"`, async () => {
      await expect(scanAddress(services(how), ADDR)).rejects.toThrow('couldn’t be read');
    });

  test('an empty list from a stream that never said it was done is no answer either', async () => {
    const s = { ...services('dropped'), txo: { search: async () => [] } } as unknown as OneSatServices;
    await expect(scanAddress(s, ADDR)).rejects.toThrow('couldn’t be read');
  });

  for (const how of ['error', 'dropped'] as const)
    test(`half-read (${how}): what was found is kept, and marked as not all of it`, async () => {
      const s = {
        ...services(how),
        txo: { search: async () => [{ outpoint: 'a.0', score: 0, satoshis: 9, events: [] }] },
      } as unknown as OneSatServices;
      const r = await scanAddress(s, ADDR);
      expect([r.totalBsv, r.incomplete]).toEqual([9, true]);
      expect((await scanAddresses(s, [ADDR])).incomplete).toBe(true);
    });

  test('read to the end: no mark, with coins or without', async () => {
    expect((await scanAddress(services('done'), ADDR)).incomplete).toBeUndefined();
    expect((await scanAddress(fakeServices([realOutput()]).services, ADDR)).incomplete).toBeUndefined();
  });

  test('a stream that drops part-way through several addresses fails the sweep, never a shorter "everything"', async () => {
    const asked: string[] = [];
    const s = {
      ...services('done'),
      owner: {
        getTxos: async function* (address: string) {
          asked.push(address);
          if (address !== 'second') yield { type: 'done', data: {} };
        },
      },
    } as unknown as OneSatServices;
    await expect(scanAddresses(s, ['first', 'second', 'third'])).rejects.toThrow('couldn’t be read');
    expect(asked).toEqual(['first', 'second']);
    expect((await scanAddresses(s, ['first', 'third'])).totalBsv).toBe(0);
  });

  test('the sweep screens name what they couldn’t fully read, and never record that nothing is left', () => {
    expect(unreadLine([{ label: 'Pay', address: ADDR }, { address: ADDR }])).toBe(
      'Couldn’t fully read: Pay (1JAkpK…aFa1B), 1JAkpK…aFa1B. There may be more there.'.replaceAll(
        'aFa1B',
        ADDR.slice(-4),
      ),
    );
    const read = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');
    const page = read('../pages/SweepMigration.tsx');
    expect(page).toContain("status: result.incomplete ? 'partial' : 'done'");
    expect(page).toContain("scanStatuses.filter((s) => s.status === 'error' || s.status === 'partial')");
    expect(page).toContain("{unread.length ? 'Couldn’t check everything' : 'All Clear'}");
    expect(page).toContain('legacyLeft: Math.max(0, found - swept) || (unread.length ? undefined : 0)');
    expect(page).toContain('legacyUnread: unread.length');
    const phrase = read('../mobile/sweep/HdSweepScreen.tsx');
    expect(phrase).toMatch(/scanAddress\(services, address\)\.catch\(/);
    expect(phrase).toContain('filter(({ r }) => !r || r.incomplete)');
    expect(phrase).toContain('{unreadLine(found.unread)}');
  });
});
