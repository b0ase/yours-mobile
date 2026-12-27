// The wallet check's own reads of this device's records: every hidden record with no txid is listed, and each gets its
// turn. In-memory rows; nothing is signed or sent.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { KeyDeriver, PrivateKey, Utils } from '@bsv/sdk';
import { brc29Script } from './recoverByTxid';
import { MAX_ROWS, findBrokenRows, makeHealDeps } from './walletHealWiring';
import type { ScanDeps } from './findMissingCoins';

const kd = new KeyDeriver(PrivateKey.fromRandom());
type Row = Record<string, unknown> & { outputId: number; transactionId: number };
type Tx = { transactionId: number; status: string; txid?: string };
const row = (outputId: number, over: Partial<Row> = {}): Row => ({
  outputId,
  transactionId: 1,
  vout: 0,
  satoshis: 10,
  change: true,
  basketId: 1,
  spentBy: undefined,
  lockingScript: [0x51],
  ...over,
});
const store = (rows: Row[], txs: Tx[] = [{ transactionId: 1, status: 'completed' }]) =>
  ({
    findOutputs: async (a: { partial: Record<string, unknown>; paged?: { limit: number; offset: number } }) => {
      const hit = rows.filter((r) => a.partial.outputId === undefined || r.outputId === a.partial.outputId);
      return a.paged ? hit.slice(a.paged.offset, a.paged.offset + a.paged.limit) : hit;
    },
    findTransactions: async (a: { partial: Record<string, unknown> }) =>
      txs.filter((t) => a.partial.status === undefined || t.status === a.partial.status),
  }) as never;
const all = { skip: () => false, lastAsked: () => 0 };
const ids = (r: { rows: { outputId: number }[] }) => r.rows.map((x) => x.outputId);

describe('records with no txid', () => {
  test('money set aside from a backup page is looked for like any other; spent, dated and plain rows are not', async () => {
    const pair = { derivationPrefix: 'YQ==', derivationSuffix: 'Yg==' };
    const r = await findBrokenRows(
      store([
        row(1),
        row(2, { change: false, basketId: undefined, ...pair }),
        row(3, { change: false }),
        row(4, { spentBy: 9 }),
        row(5, { txid: '11'.repeat(32) }),
      ]),
      1,
      kd,
      all,
    );
    expect(ids(r)).toEqual([1, 2]);
    expect(r.open).toEqual([1, 2]);
  });

  test('ones after hundreds that never went out, or were asked before, get their turn; the rest are counted', async () => {
    const never = Array.from({ length: 1500 }, (_, i) => row(i + 1, { transactionId: 2 }));
    const real = Array.from({ length: 600 }, (_, i) => row(2000 + i));
    const sp = store(
      [...never, ...real],
      [
        { transactionId: 1, status: 'completed' },
        { transactionId: 2, status: 'failed' },
      ],
    );
    const asked = new Map<number, number>();
    const seen = new Set<number>();
    for (let pass = 1; pass <= 12; pass++) {
      const r = await findBrokenRows(sp, 1, kd, { skip: () => false, lastAsked: (id) => asked.get(id) ?? 0 });
      expect(r.open).toHaveLength(600);
      expect(r.rows).toHaveLength(MAX_ROWS);
      for (const id of ids(r)) {
        seen.add(id);
        asked.set(id, pass);
      }
    }
    expect(seen.size).toBe(600);
  });

  test('a record with no script gets it from its own pair; one that can never be looked up is left out', async () => {
    const pair = { derivationPrefix: 'YQ==', derivationSuffix: 'Yg==' };
    const r = await findBrokenRows(
      store([
        row(1, { lockingScript: undefined }),
        row(2, { lockingScript: undefined, ...pair }),
        // A pair with no key in it: nothing to look up either.
        row(3, { lockingScript: undefined, ...pair, senderIdentityKey: 'not a key' }),
      ]),
      1,
      kd,
      all,
    );
    expect(r.rows).toEqual([{ outputId: 2, vout: 0, satoshis: 10, lockingScript: brc29Script(kd, pair) }]);
    expect(r.open).toEqual([2]);
    expect(Utils.toArray(r.rows[0].lockingScript, 'hex')).toHaveLength(25);
  });

  test('looked at lately: not handed over again, still open', async () => {
    const r = await findBrokenRows(store([row(1), row(2)]), 1, kd, { ...all, skip: (id) => id === 1 });
    expect(ids(r)).toEqual([2]);
    expect(r.open).toEqual([1, 2]);
  });
});

test('the search for hidden coins is told what was asked before, and reads this device only', async () => {
  const [A, B] = ['aa'.repeat(32), 'bb'.repeat(32)];
  const asked: string[] = [];
  let backupRead = false;
  const out = (txid: string) => ({ txid, vout: 0, satoshis: 1, change: true, spendable: false });
  const scan: ScanDeps = {
    stores: async () => [
      { name: 'this device', active: true, outputs: async () => [out(A), out(B)] },
      { name: 'backup', active: false, outputs: async () => ((backupRead = true), []) },
    ],
    chain: async (t) => (asked.push(t), 'unclear'),
    isUnspent: async () => undefined,
    log: () => undefined,
  };
  const deps = makeHealDeps({
    storage: { isActiveStorageProvider: () => true } as never,
    keyDeriver: kd,
    missing: { scan, restore: {} as never },
    recoverTxid: async () => ({}) as never,
    chain: 'main',
  });
  const r = await deps.scan({ skipTxid: () => false, lastAsked: (t) => (t === A ? 5 : 0), maxTxids: 1 });
  expect(asked).toEqual([B]);
  expect(r.waiting).toEqual([A]);
  expect(backupRead).toBe(false);
  // The wallet uses exactly this wiring.
  expect(readFileSync('src/initWallet.ts', 'utf8')).toMatch(/healDeps: \(\) =>\s+makeHealDeps\(/);
});
