/**
 * INCIDENT (owner's iPhone, 2 Dec 2026): "Not moved yet (device still holds less than the backup)" on every try, every
 * payment and room seal blocked. The move compared the payments the device LISTS (failed ones left out) with the
 * payments the backup lists, before it looked at a single coin. Now a payment counts as moved when the device holds it
 * in any state, the coins are checked one by one as before, and the reason says which count is short.
 * The real-store reproduction is in inboundSync.test.ts ("2 Dec 2026").
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  actionsOnDevice,
  activateFailure,
  shortfall,
  summarizeActive,
  switchChecked,
  switchToLocalVerified,
  type StoreSummary,
} from './restoreFromRemote';

/** The backup as the owner's phone saw it, in shape: more listed payments than the device lists. */
const remote: StoreSummary = { outputs: 3, spendableSats: 300, actions: 10, coins: ['a.0', 'b.0', 'c.0'] };

const run = (o: {
  local: StoreSummary;
  onDevice: string[];
  deviceActions?: () => Promise<number>;
  pendingActions?: number;
  backup?: StoreSummary;
}) => {
  let active: string | undefined = 'r';
  return switchToLocalVerified({
    remoteUrl: 'r',
    activeRemoteUrl: () => active,
    setActiveStorage: async (t) => {
      active = t === 'local' ? undefined : t;
    },
    summarize: async () => (active ? (o.backup ?? remote) : o.local),
    pullRemote: async () => undefined,
    deviceHolds: async (ops) => new Set(ops.filter((x) => o.onDevice.includes(x))),
    ...(o.deviceActions ? { deviceActions: o.deviceActions } : {}),
    admit: async () => ({ pendingActions: o.pendingActions ?? 0 }),
  });
};

describe('2 Dec 2026: the move to this device counts what the device holds, and says what is short', () => {
  test('payments failed on this device but listed by the backup: held in any state, every coin here → moved', async () => {
    // 7 listed + 3 failed on the device = the backup's 10; one coin held back by the inbound check.
    const local = { outputs: 2, spendableSats: 200, actions: 7, coins: ['a.0', 'b.0'] };
    const r = await run({ local, onDevice: ['a.0', 'b.0', 'c.0'], deviceActions: async () => 10 });
    expect(r.ok).toBe(true);
  });

  test('the incident without the device count: short for ever, and the reason names the payments', async () => {
    const local = { outputs: 3, spendableSats: 300, actions: 7, coins: ['a.0', 'b.0', 'c.0'] };
    const r = await run({ local, onDevice: ['a.0', 'b.0', 'c.0'] });
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.reason).toBe('device still holds less than the backup: 3 of 10 payments not on this device');
    expect(r.ok ? false : r.activeIsRemote).toBe(true);
  });

  test('payments all here but a coin never arrived: stays on the backup, and the reason names the coins', async () => {
    const local = { outputs: 2, spendableSats: 200, actions: 10, coins: ['a.0', 'b.0'] };
    const r = await run({ local, onDevice: ['a.0', 'b.0'], deviceActions: async () => 10 });
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.reason).toBe('device still holds less than the backup: 1 of 3 coins not on this device');
  });

  test('payments genuinely missing (not on the device in any state): stays on the backup', async () => {
    const local = { outputs: 3, spendableSats: 300, actions: 7, coins: ['a.0', 'b.0', 'c.0'] };
    const r = await run({ local, onDevice: ['a.0', 'b.0', 'c.0'], deviceActions: async () => 8 });
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.reason).toBe('device still holds less than the backup: 2 of 10 payments not on this device');
  });

  test("the device count can't be read: the listing and the chain-check count decide, as before", async () => {
    const local = { outputs: 3, spendableSats: 300, actions: 7, coins: ['a.0', 'b.0', 'c.0'] };
    const broken = async () => {
      throw new Error('store closed');
    };
    expect((await run({ local, onDevice: ['a.0', 'b.0', 'c.0'], deviceActions: broken })).ok).toBe(false);
    // Three still being asked of the chain (inboundSync.admitPending) count as present, as before.
    expect((await run({ local, onDevice: ['a.0', 'b.0', 'c.0'], deviceActions: broken, pendingActions: 3 })).ok).toBe(
      true,
    );
  });

  test('the reason, in words, for each count', () => {
    const big: StoreSummary = { outputs: 85, spendableSats: 1_662_524, actions: 1204, coins: ['x'] };
    const local = { outputs: 85, spendableSats: 1_662_524, actions: 1201 };
    expect(shortfall(local, big)).toBe(
      'device still holds less than the backup: 3 of 1,204 payments not on this device',
    );
    expect(shortfall({ ...local, actions: 1204 }, big, { missingCoins: 1 })).toBe(
      'device still holds less than the backup: 1 of 1 coins not on this device',
    );
    expect(shortfall(local, big, { missingCoins: 1 })).toBe(
      'device still holds less than the backup: 3 of 1,204 payments and 1 of 1 coins not on this device',
    );
    expect(shortfall({ ...local, actions: 1204, spendableSats: 1_600_000 }, big)).toBe(
      'device still holds less than the backup: 1,600,000 of 1,662,524 sats',
    );
    expect(shortfall({ ...local, actions: 1204, outputs: 80 }, big)).toBe(
      'device still holds less than the backup: 80 of 85 coins',
    );
  });

  test("actionsOnDevice counts the account's transactions in every state, through the device's store", async () => {
    const seen: unknown[] = [];
    const count = actionsOnDevice({
      getAuth: async () => ({ userId: 7 }),
      runAsStorageProvider: async (fn) =>
        fn({
          countTransactions: async (a: unknown) => {
            seen.push(a);
            return 12;
          },
        } as never),
    });
    expect(await count()).toBe(12);
    expect(seen).toEqual([{ partial: { userId: 7 } }]); // no status filter: failed ones count
  });

  test('wired: the background passes the device count to the move', () => {
    const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
    expect(bg).toMatch(/deviceActions: actionsOnDevice\(ctx\.storage as never\)/);
  });
});

describe('F-502: a backup that answers but refuses is not "unreachable"', () => {
  const refuse = (e: unknown) =>
    switchToLocalVerified({
      remoteUrl: 'r',
      activeRemoteUrl: () => undefined,
      setActiveStorage: async () => {
        throw e;
      },
      summarize: async () => remote,
      pullRemote: async () => undefined,
      deviceHolds: async () => new Set(),
      admit: async () => ({ pendingActions: 0 }),
    });

  test('duplicate rows on the backup: the reason says it refused, and nothing on the device changed', async () => {
    const r = await refuse(new Error('WERR_BAD_REQUEST: Result must be unique.'));
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.reason).toBe(
      "the backup refused this device's records (it holds duplicate records for this account): Error: WERR_BAD_REQUEST: Result must be unique.",
    );
    expect(r.ok ? true : r.activeIsRemote).toBe(false);
  });

  test('a network failure still reads unreachable', async () => {
    const r = await refuse(new TypeError('Failed to fetch'));
    expect(r.ok ? '' : r.reason).toBe('backup unreachable: TypeError: Failed to fetch');
  });

  test('both toolbox wordings count as a duplicate', () => {
    expect(activateFailure('WERR_BAD_REQUEST: Result must exist and be unique.')).toStartWith('the backup refused');
    expect(activateFailure('WERR_BAD_REQUEST: Result must be unique.')).toStartWith('the backup refused');
  });
});

/**
 * INCIDENT (owner's iPhone, 13 Dec 2026): "1 of 162 coins not on this device" on every try for days. The backup listed
 * a spendable coin as "null.2" (its row had lost its txid); the device held it under its real txid (bac9324d…:2),
 * filled in by nullTxidRepair. A coin with no txid can never be matched, so it must not be in the list checked.
 */
describe('summarizeActive: only coins with a txid are checked on the device', () => {
  const T = 'b'.repeat(64);
  const wallet = {
    listOutputs: async () => ({
      totalOutputs: 3,
      outputs: [
        { satoshis: 100, spendable: true, outpoint: `${T}.0` },
        { satoshis: 104_358, spendable: true, outpoint: 'null.2' },
        { satoshis: 5, spendable: true, outpoint: `${T}_1` },
      ],
    }),
    listActions: async () => ({ totalActions: 4 }),
  };

  test('the txid-less coin is left out; the counts are unchanged', async () => {
    const s = await summarizeActive(wallet as never);
    expect(s.coins).toEqual([`${T}.0`, `${T}.1`]);
    expect(s.outputs).toBe(3);
    expect(s.spendableSats).toBe(104_463);
    expect(s.actions).toBe(4);
  });

  test('the move then completes when the device holds every coin that has a txid', async () => {
    const remoteS = await summarizeActive(wallet as never);
    const localS: StoreSummary = { outputs: 3, spendableSats: 105, actions: 4, coins: [] };
    let active: string | undefined = 'n';
    const r = await switchToLocalVerified({
      remoteUrl: 'n',
      activeRemoteUrl: () => active,
      setActiveStorage: async (t) => {
        active = t === 'local' ? undefined : t;
      },
      summarize: async () => (active ? remoteS : localS),
      pullRemote: async () => undefined,
      // The device holds both txid coins (and the third under its real txid, which the backup cannot name).
      deviceHolds: async (ops) => new Set(ops),
    });
    expect(r.ok).toBe(true);
  });
});

describe('a move is complete only when each coin is there, not when the totals match', () => {
  test('same totals, different coins: stays on the backup and says how many are missing', async () => {
    const local = { outputs: 3, spendableSats: 300, actions: 10, coins: ['a.0', 'b.0', 'x.0'] };
    const r = await run({ local, onDevice: ['a.0', 'b.0', 'x.0'] });
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.reason).toBe('device still holds less than the backup: 1 of 3 coins not on this device');
  });

  test('a coin that is here but not spendable is counted out loud', async () => {
    const local = { outputs: 3, spendableSats: 300, actions: 10, coins: ['a.0', 'b.0', 'x.0'] };
    const r = await run({ local, onDevice: ['a.0', 'b.0', 'c.0', 'x.0'] });
    expect(r.ok && r.held).toBe(1);
    const all = await run({ local: remote, onDevice: [] });
    expect(all.ok && all.held).toBeUndefined();
  });
});

describe('a switch made by hand is checked too', () => {
  const go = async (after: () => StoreSummary) => {
    const set: string[] = [];
    let at = 'local';
    const done = switchChecked({
      target: 'https://other',
      previous: 'local',
      setActiveStorage: async (t) => {
        set.push(t);
        at = t;
      },
      summarize: async () => (at === 'local' ? remote : after()),
    });
    return {
      set,
      error: await done.then(
        () => '',
        (e: Error) => e.message,
      ),
    };
  };

  test('everything there: switched', async () => {
    expect(await go(() => ({ ...remote, actions: 12 }))).toEqual({ set: ['https://other'], error: '' });
  });

  test('coins, records or the answer missing: switched back, with the reason', async () => {
    const short = await go(() => ({ ...remote, coins: ['a.0', 'b.0'] }));
    expect(short.set).toEqual(['https://other', 'local']);
    expect(short.error).toContain('1 of 3 coins missing');
    expect((await go(() => ({ ...remote, actions: 9 }))).set).toEqual(['https://other', 'local']);
    const down = await go(() => {
      throw new Error('down');
    });
    expect(down.set).toEqual(['https://other', 'local']);
    expect(down.error).toContain("couldn't be read");
  });
});

describe('tokens, NFTs, names and locks are looked for one by one', () => {
  const t = (c: string) => `${c.repeat(64)}.0`;
  const withAssets = (assets: string[]) => ({ ...remote, assets });
  test('the listing reads each of their baskets, every page', async () => {
    const rows: Record<string, string[]> = { '1sat': [t('a'), t('b'), t('c')], bsv21: [t('d'), 'null.1'], lock: [] };
    const s = await summarizeActive(
      {
        listOutputs: async ({ basket, limit, offset }) => ({
          totalOutputs: (rows[basket] ?? []).length,
          outputs: (rows[basket] ?? [])
            .slice(offset, offset + limit)
            .map((outpoint) => ({ satoshis: 1, spendable: true, outpoint })),
        }),
        listActions: async () => ({ totalActions: 0 }),
      },
      { pageSize: 2 },
    );
    expect(s.assets?.sort()).toEqual([t('a'), t('b'), t('c'), t('d')]);
    expect(s.spendableSats).toBe(0);
  });
  test('one that never arrived keeps the backup active and is named; one held on the device in any state is fine', async () => {
    const full = withAssets([t('a'), t('b')]);
    const short = await run({ local: withAssets([t('a')]), onDevice: [], backup: full });
    expect(short.ok ? '' : short.reason).toContain('1 of 2 tokens, NFTs and names not on this device');
    expect((await run({ local: withAssets([t('a')]), onDevice: [t('b')], backup: full })).ok).toBe(true);
  });
  test('a switch by hand needs them too', async () => {
    let at = 'local';
    const go = switchChecked({
      target: 'https://other',
      previous: 'local',
      setActiveStorage: async (x) => void (at = x),
      summarize: async () => withAssets(at === 'local' ? [t('a'), t('b')] : [t('a')]),
    });
    await expect(go).rejects.toThrow('1 of 2 tokens, NFTs and names missing');
    expect(at).toBe('local');
  });
});
