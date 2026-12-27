import { describe, expect, test } from 'bun:test';
import { scanMissingCoins, type MissingCoin, type ScanReport } from './findMissingCoins';
import type { TxidRecoverReport } from './recoverByTxid';
import {
  emptyHealState,
  HEAL_FULL_GAP_MS,
  HEAL_GAP_MS,
  HEAL_MAX_LOOKUPS,
  healChanged,
  healDue,
  healLine,
  healSummary,
  matchScriptUtxo,
  parseWocScriptUnspent,
  runWalletHeal,
  type BrokenRow,
  type BrokenRows,
  type HealState,
  type WalletHealDeps,
} from './walletHeal';

const T1 = '11'.repeat(32);
const T2 = '22'.repeat(32);
const NOW = 1_900_000_000_000;
const quiet = () => undefined;

const emptyScan = (o: Partial<ScanReport> = {}): ScanReport => ({
  found: [],
  unconfirmed: [],
  spent: [],
  unclear: [],
  unreachable: [],
  incomplete: [],
  checked: 0,
  missing: [],
  ...o,
});
const rec = (txid: string, result: TxidRecoverReport['result'], restoredSats = 0): TxidRecoverReport => ({
  txid,
  result,
  outputs: [],
  restoredSats,
});
const coin = (txid: string, sats: number): MissingCoin => ({
  txid,
  sats,
  outputs: [{ vout: 1, satoshis: sats }],
  stores: ['this device'],
  inActive: true,
});

/** The lister's answer: these rows, and nothing else open. */
const broken = (rows: BrokenRow[]): BrokenRows => ({ rows, open: rows.map((r) => r.outputId) });

function deps(over: Partial<WalletHealDeps> = {}, state: HealState | null = null) {
  const box = { state, saved: [] as HealState[] };
  const d: WalletHealDeps = {
    now: () => NOW,
    load: async () => box.state,
    save: async (s) => void (box.saved.push(s), (box.state = s)),
    isLocal: () => true,
    records: async () => ({ txidFilled: 0, setAside: 0, aborted: 0, skipped: 0 }),
    coins: async () => null,
    scan: async () => emptyScan(),
    restore: { recoverTxid: async (t) => rec(t, 'not-found'), spendableSats: async () => 0, log: quiet },
    brokenRows: async () => broken([]),
    scriptUtxos: async () => [],
    log: quiet,
    ...over,
  };
  return { d, box };
}

describe('wallet heal: pacing', () => {
  test('due every 5 minutes, on unlock past 90 s, always on the button', () => {
    const s = { ...emptyHealState(), lastAt: NOW - 60_000 };
    expect(healDue(s, NOW)).toBe(false);
    expect(healDue(s, NOW + HEAL_GAP_MS)).toBe(true);
    expect(healDue(s, NOW, { unlock: true })).toBe(false);
    expect(healDue(s, NOW + 31_000, { unlock: true })).toBe(true);
    expect(healDue(s, NOW, { force: true })).toBe(true);
  });

  test('the chain-lookup steps run at most every 30 minutes on the timer', async () => {
    let scans = 0;
    const { d, box } = deps({ scan: async () => (scans++, emptyScan()) });
    await runWalletHeal(d, { unlock: true });
    expect(scans).toBe(1);
    const later = { ...d, now: () => NOW + HEAL_GAP_MS };
    expect((await runWalletHeal(later))?.full).toBe(false);
    expect(scans).toBe(1);
    const muchLater = { ...d, now: () => NOW + HEAL_FULL_GAP_MS };
    expect((await runWalletHeal(muchLater))?.full).toBe(true);
    expect(scans).toBe(2);
    expect(box.saved.length).toBe(3);
  });

  test('not due: nothing runs and nothing is saved', async () => {
    let ran = false;
    const { d, box } = deps(
      { records: async () => ((ran = true), { txidFilled: 0, setAside: 0, aborted: 0, skipped: 0 }) },
      {
        ...emptyHealState(),
        lastAt: NOW - 1000,
      },
    );
    expect(await runWalletHeal(d)).toBeNull();
    expect(ran).toBe(false);
    expect(box.saved).toEqual([]);
  });
});

describe('wallet heal: the four rules', () => {
  test('rule 1: a coin found mined + unspent is added back only through the derivation-proof recovery', async () => {
    const asked: string[] = [];
    let have = 0;
    const { d } = deps({
      scan: async () => emptyScan({ found: [coin(T1, 104_358)], checked: 1 }),
      restore: {
        recoverTxid: async (t) => (asked.push(t), (have = 104_358), rec(t, 'restored', 104_358)),
        spendableSats: async () => have,
        log: quiet,
      },
    });
    const r = await runWalletHeal(d, { force: true });
    expect(asked).toEqual([T1]);
    expect(r?.addedBack).toEqual({ count: 1, sats: 104_358 });
    expect(r?.unproven).toEqual([]);
    expect(healChanged(r!)).toBe(true);
  });

  test('rule 1: a coin the recovery calls not ours is never added and is the one thing reported', async () => {
    const { d } = deps({
      scan: async () => emptyScan({ found: [coin(T1, 5000)], checked: 1 }),
      restore: { recoverTxid: async (t) => rec(t, 'not-ours'), spendableSats: async () => 0, log: quiet },
    });
    const r = await runWalletHeal(d, { force: true });
    expect(r?.addedBack.count).toBe(0);
    expect(r?.unproven).toEqual([{ txid: T1, sats: 5000, why: 'not provably this wallet’s' }]);
    expect(healLine(r, NOW)?.alert).toMatch(/1 coin on chain \(5,000 sats\) couldn’t be proven yours/);
  });

  test('rule 1: UnFail is never used by the heal (only the derivation proof adds coins)', async () => {
    let unfail = false;
    const { d } = deps({
      scan: async () => emptyScan({ found: [coin(T1, 10)], checked: 1 }),
      restore: {
        recoverTxid: async (t) => rec(t, 'not-mined'),
        spendableSats: async () => 0,
        log: quiet,
        ...({ unfail: async () => ((unfail = true), 1) } as object),
      },
    });
    await runWalletHeal(d, { force: true });
    expect(unfail).toBe(false);
  });

  test('rule 2: what the coin check marked spent is reported', async () => {
    const { d } = deps({
      coins: async () => ({ markedSpent: { count: 2, sats: 8_600_000 }, restored: { count: 0, sats: 0 } }),
    });
    const r = await runWalletHeal(d, { force: true });
    expect(r?.markedSpent).toEqual({ count: 2, sats: 8_600_000 });
  });

  test('rule 3: never-signed payments released by the records step are counted', async () => {
    const { d } = deps({ records: async () => ({ txidFilled: 0, setAside: 0, aborted: 1, skipped: 0 }) });
    const r = await runWalletHeal(d, { force: true });
    expect(r?.released).toBe(1);
  });

  test('rule 4: a record with no txid anywhere is rebuilt from one exact on-chain match, then never asked again', async () => {
    const recovered: string[] = [];
    const { d, box } = deps({
      brokenRows: async () => broken([{ outputId: 9, vout: 1, satoshis: 104_358, lockingScript: '76a9' }]),
      scriptUtxos: async () => [
        { txid: T2, vout: 1, satoshis: 104_358 },
        { txid: T1, vout: 0, satoshis: 104_358 },
      ],
      restore: {
        recoverTxid: async (t) => (recovered.push(t), rec(t, 'restored', 104_358)),
        spendableSats: async () => 0,
        log: quiet,
      },
    });
    const r = await runWalletHeal(d, { force: true });
    expect(recovered).toEqual([T2]);
    expect(r?.rebuilt).toBe(1);
    expect(r?.addedBack.sats).toBe(104_358);
    await runWalletHeal({ ...d, now: () => NOW + 365 * 24 * 3600_000 }, { force: true });
    expect(recovered).toEqual([T2]);
    expect(box.state?.looked['row:9']).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('rule 4: no match, two matches, or no answer: nothing is recovered', async () => {
    expect(matchScriptUtxo({ vout: 1, satoshis: 5 }, [])).toBeUndefined();
    expect(
      matchScriptUtxo({ vout: 1, satoshis: 5 }, [
        { txid: T1, vout: 1, satoshis: 5 },
        { txid: T2, vout: 1, satoshis: 5 },
      ]),
    ).toBeUndefined();
    expect(matchScriptUtxo({ vout: 1, satoshis: 5 }, [{ txid: T1, vout: 1, satoshis: 6 }])).toBeUndefined();
    let asked = false;
    const { d } = deps({
      brokenRows: async () => broken([{ outputId: 9, vout: 1, satoshis: 5, lockingScript: '76a9' }]),
      scriptUtxos: async () => undefined,
      restore: { recoverTxid: async (t) => ((asked = true), rec(t, 'restored')), spendableSats: async () => 0 },
    });
    expect((await runWalletHeal(d, { force: true }))?.rebuilt).toBe(0);
    expect(asked).toBe(false);
  });

  test('lookups are capped per run', async () => {
    let looked = 0;
    const rows = Array.from({ length: 20 }, (_, i) => ({ outputId: i, vout: 0, satoshis: 1, lockingScript: 'aa' }));
    const { d } = deps({ brokenRows: async () => broken(rows), scriptUtxos: async () => (looked++, []) });
    await runWalletHeal(d, { force: true });
    expect(looked).toBe(HEAL_MAX_LOOKUPS);
  });

  test('a txid the chain never saw is skipped by the next scans', async () => {
    const skipped: boolean[] = [];
    const { d } = deps({
      scan: async (o) => (skipped.push(o.skipTxid(T1)), emptyScan({ missing: [T1], checked: 1 })),
    });
    await runWalletHeal(d, { force: true });
    await runWalletHeal({ ...d, now: () => NOW + 24 * 3600_000 }, { force: true });
    expect(skipped).toEqual([false, true]);
  });
});

describe('wallet heal: coins the chain gives no clear answer about', () => {
  /** A real scan over `n` hidden coins; the chain answers for none but `answers`. */
  const hidden = (n: number, answers: Set<string>, asked: string[]) => {
    const ids = Array.from({ length: n }, (_, i) => (i + 1).toString(16).padStart(64, '0'));
    const scan: WalletHealDeps['scan'] = (o) =>
      scanMissingCoins({
        ...o,
        stores: async () => [
          {
            name: 'this device',
            active: true,
            outputs: async () =>
              ids.map((txid, i) => ({
                txid,
                vout: 0,
                satoshis: 10,
                change: true,
                spendable: false,
                spentBy: null,
                createdAt: 1000 - i,
              })),
          },
        ],
        chain: async (t) => (asked.push(t), answers.has(t) ? 'mined' : 'unclear'),
        isUnspent: async () => true,
        log: quiet,
      });
    return { ids, scan };
  };

  test('every one gets its turn, and nothing says "Everything matches" meanwhile', async () => {
    const asked: string[] = [];
    const answers = new Set<string>();
    const { ids, scan } = hidden(20, answers, asked);
    answers.add(ids[19]); // the oldest, behind 19 the chain won't answer about
    let have = 0;
    const { d } = deps({
      scan,
      restore: {
        recoverTxid: async (t) => ((have = 10), rec(t, 'restored', 10)),
        spendableSats: async () => have,
        log: quiet,
      },
    });
    let added = 0;
    for (let run = 0; run < 3; run++) {
      const r = (await runWalletHeal({ ...d, now: () => NOW + run * HEAL_FULL_GAP_MS }, { force: true }))!;
      added += r.addedBack.count;
      const s = healSummary(r);
      expect(s.ok).toBe(false);
      expect(s.text).not.toContain('Everything matches');
      expect(s.text).toContain('may be missing from your balance');
      expect(healLine(r, NOW)?.text).toContain('still to check');
    }
    expect(new Set(asked).size).toBe(20);
    expect(added).toBe(1);
  });

  test('records with no txid are not crowded out by them, and rotate too', async () => {
    const { scan } = hidden(20, new Set(), []);
    const scripts: string[] = [];
    const rows = [1, 2, 3, 4].map((n) => ({ outputId: n, vout: 0, satoshis: 1, lockingScript: `0${n}` }));
    const { d } = deps({
      scan,
      brokenRows: async () => broken(rows),
      scriptUtxos: async (s) => (scripts.push(s), undefined),
    });
    for (let run = 0; run < 2; run++)
      await runWalletHeal({ ...d, now: () => NOW + run * HEAL_FULL_GAP_MS }, { force: true });
    expect(scripts).toEqual(['01', '02', '03', '04']);
  });

  test('found but not added back: still said on the next pass, though it is not looked up again', async () => {
    let scans = 0;
    const { d } = deps({
      scan: async () => emptyScan(scans++ ? {} : { found: [coin(T1, 10)], checked: 1 }),
      restore: { recoverTxid: async (t) => rec(t, 'error'), spendableSats: async () => 0, log: quiet },
    });
    expect((await runWalletHeal(d, { force: true }))?.unsettled).toBe(1);
    const next = await runWalletHeal({ ...d, now: () => NOW + HEAL_FULL_GAP_MS }, { force: true });
    expect(next?.unsettled).toBe(1);
    expect(healSummary(next!).text).not.toContain('Everything matches');
  });
});

describe('wallet heal: what isn’t settled is said until it is', () => {
  const at = (d: WalletHealDeps, ms: number) => ({ ...d, now: () => NOW + ms });
  const QUICK = HEAL_GAP_MS;

  /** Hidden coins of this device, the chain's word for each, and what recovery answers. */
  const world = (n: number) => {
    const ids = Array.from({ length: n }, (_, i) => (i + 1).toString(16).padStart(64, '0'));
    const hidden = new Set(ids);
    const chain = new Map<string, 'mined' | 'mempool' | 'missing' | 'unclear'>();
    const recovery = new Map<string, TxidRecoverReport>();
    const { d } = deps({
      scan: async (o) =>
        scanMissingCoins({
          ...o,
          stores: async () => [
            {
              name: 'this device',
              active: true,
              outputs: async () =>
                [...hidden].map((txid) => ({
                  txid,
                  vout: 0,
                  satoshis: 10,
                  change: true,
                  spendable: false,
                  spentBy: null,
                })),
            },
          ],
          chain: async (t) => chain.get(t) ?? 'mined',
          isUnspent: async () => true,
          log: quiet,
        }),
      restore: {
        recoverTxid: async (t) => recovery.get(t) ?? rec(t, 'error'),
        spendableSats: async (c) => (recovery.get(c.txid)?.result === 'restored' ? 10 : 0),
        log: quiet,
      },
    });
    return { ids, hidden, chain, recovery, d };
  };
  const says = (r: Awaited<ReturnType<typeof runWalletHeal>>) => healSummary(r!).text;

  for (const state of ['unclear', 'mempool'] as const)
    test(`${state}: said on the quick pass and through the wait, gone once added back`, async () => {
      const w = world(1);
      w.chain.set(w.ids[0], state);
      expect((await runWalletHeal(w.d, { force: true }))?.unsettled).toBe(1);
      const quick = await runWalletHeal(at(w.d, QUICK));
      expect(quick?.full).toBe(false);
      expect(quick?.unsettled).toBe(1);
      expect(says(quick)).not.toContain('Everything matches');
      expect((await runWalletHeal(at(w.d, HEAL_FULL_GAP_MS)))?.unsettled).toBe(1);

      w.chain.set(w.ids[0], 'mined');
      w.recovery.set(w.ids[0], rec(w.ids[0], 'restored', 10));
      const later = await runWalletHeal(at(w.d, 7 * 3600_000));
      expect(later?.addedBack.count).toBe(1);
      expect(later?.unsettled).toBeUndefined();
      expect((await runWalletHeal(at(w.d, 7 * 3600_000 + QUICK)))?.unsettled).toBeUndefined();
    });

  test('coins over the cap are still said on the quick pass', async () => {
    const w = world(20);
    for (const t of w.ids) w.recovery.set(t, rec(t, 'restored', 10));
    const first = await runWalletHeal(w.d, { force: true });
    expect(first?.unsettled).toBe(20 - HEAL_MAX_LOOKUPS);
    expect((await runWalletHeal(at(w.d, QUICK)))?.unsettled).toBe(20 - HEAL_MAX_LOOKUPS);
  });

  test('a coin that isn’t provably ours stays said as that, not as "We’ll keep trying"', async () => {
    const w = world(1);
    w.recovery.set(w.ids[0], rec(w.ids[0], 'not-ours'));
    const first = await runWalletHeal(w.d, { force: true });
    for (const ms of [QUICK, HEAL_FULL_GAP_MS, 5 * 3600_000]) {
      const r = await runWalletHeal(at(w.d, ms), { force: true });
      expect(r?.unproven).toEqual(first!.unproven);
      expect(r?.unproven).toHaveLength(1);
      expect(r?.unsettled).toBeUndefined();
      expect(says(r)).toContain('couldn’t be proven yours');
      expect(says(r)).not.toContain('keep trying');
      expect(says(r)).not.toContain('Everything matches');
    }
  });

  test('"couldn’t tell whether it is spent" is not "couldn’t be proven yours"', async () => {
    const w = world(1);
    w.recovery.set(w.ids[0], {
      ...rec(w.ids[0], 'not-ours'),
      outputs: [{ vout: 0, satoshis: 10, state: 'unknown-spend' }],
    });
    const r = await runWalletHeal(w.d, { force: true });
    expect(r?.unproven).toEqual([]);
    expect(r?.unsettled).toBe(1);
  });

  test('one settled some other way meanwhile is not said again', async () => {
    const w = world(1);
    expect((await runWalletHeal(w.d, { force: true }))?.unsettled).toBe(1); // recovery failed
    w.hidden.clear();
    const r = await runWalletHeal(at(w.d, HEAL_FULL_GAP_MS), { force: true });
    expect(r?.unsettled).toBeUndefined();
    expect(says(r)).toContain('Everything matches');
  });

  test('a coin the chain never saw, or shows spent, is settled', async () => {
    const w = world(1);
    w.chain.set(w.ids[0], 'missing');
    expect((await runWalletHeal(w.d, { force: true }))?.unsettled).toBeUndefined();
    const { d } = deps({ scan: async () => emptyScan({ spent: [`${T1}.0`], checked: 1, waiting: [] }) });
    expect((await runWalletHeal(d, { force: true }))?.unsettled).toBeUndefined();
  });

  test('records with no txid: the ones not looked up, unanswered or unmatched are said until settled', async () => {
    const rows = [1, 2].map((n) => ({ outputId: n, vout: 0, satoshis: 5, lockingScript: `0${n}` }));
    let list: BrokenRows = { rows, open: [1, 2, 3] };
    let answer: { txid: string; vout: number; satoshis: number }[] | undefined = undefined;
    const { d } = deps({
      brokenRows: async () => list,
      scriptUtxos: async (s) => (s === '01' ? answer : [{ txid: T1, vout: 0, satoshis: 6 }]),
    });
    expect((await runWalletHeal(d, { force: true }))?.unsettled).toBe(3);
    expect((await runWalletHeal(at(d, QUICK)))?.unsettled).toBe(3);
    answer = []; // nothing unspent at that script: no coin is missing
    expect((await runWalletHeal(at(d, HEAL_FULL_GAP_MS), { force: true }))?.unsettled).toBe(2);
    list = { rows: [], open: [] };
    expect((await runWalletHeal(at(d, 2 * HEAL_FULL_GAP_MS), { force: true }))?.unsettled).toBeUndefined();
  });

  test('a full pass that couldn’t read everything is said until the next one, and settles nothing', async () => {
    const w = world(1);
    w.chain.set(w.ids[0], 'unclear');
    await runWalletHeal(w.d, { force: true });
    const partly = {
      ...at(w.d, HEAL_FULL_GAP_MS),
      scan: async () => emptyScan({ waiting: [], incomplete: ['this device'] }),
    };
    expect((await runWalletHeal(partly, { force: true }))?.unsettled).toBe(1);
    const quick = await runWalletHeal(at(w.d, HEAL_FULL_GAP_MS + QUICK));
    expect(quick?.full).toBe(false);
    expect(says(quick)).toContain('Not checked in full');
  });
});

describe('wallet heal: still loading, failures, the line', () => {
  test('not on this device yet: starts the move, skips the record steps, still runs the coin check', async () => {
    let moved = 0;
    let records = 0;
    let coins = 0;
    const { d } = deps({
      isLocal: () => false,
      moveToDevice: () => (moved++, 'moving your wallet to this device'),
      records: async () => (records++, { txidFilled: 0, setAside: 0, aborted: 0, skipped: 0 }),
      coins: async () => (coins++, null),
    });
    const r = await runWalletHeal(d, { force: true });
    expect([moved, records, coins]).toEqual([1, 0, 1]);
    expect(r?.notChecked).toBe('moving your wallet to this device');
  });

  test('a failing step never stops the others', async () => {
    const { d } = deps({
      records: async () => {
        throw new Error('idb closed');
      },
      coins: async () => ({ markedSpent: { count: 1, sats: 3 }, restored: { count: 0, sats: 0 } }),
    });
    const r = await runWalletHeal(d, { force: true });
    expect(r?.markedSpent.count).toBe(1);
    expect(r?.notChecked).toContain('records: idb closed');
  });

  test('the quiet line', () => {
    const r = {
      checkedAt: NOW,
      full: true,
      addedBack: { count: 0, sats: 0 },
      markedSpent: { count: 0, sats: 0 },
      released: 0,
      rebuilt: 0,
      setAside: 0,
      unproven: [],
    };
    expect(healLine(r, NOW + 10_000)).toEqual({ text: 'Wallet checked · just now' });
    expect(healLine(r, NOW + 7 * 60_000)?.text).toBe('Wallet checked · 7 min ago');
    expect(healLine(null, NOW)).toBeNull();
  });

  test('parses WhatsOnChain script unspent answers', () => {
    expect(parseWocScriptUnspent({ result: [{ tx_hash: T1, tx_pos: 2, value: 7, height: 1 }] })).toEqual([
      { txid: T1, vout: 2, satoshis: 7 },
    ]);
    expect(parseWocScriptUnspent([{ tx_hash: T1, tx_pos: 0, value: 1 }])).toHaveLength(1);
    expect(parseWocScriptUnspent({ error: 'x' })).toBeUndefined();
    expect(parseWocScriptUnspent({ result: [{ tx_hash: T1 }] })).toBeUndefined();
  });
});

describe('wallet heal: the Check my wallet row', () => {
  const base = {
    checkedAt: NOW,
    full: true,
    addedBack: { count: 0, sats: 0 },
    markedSpent: { count: 0, sats: 0 },
    released: 0,
    rebuilt: 0,
    setAside: 0,
    unproven: [],
  };
  test('nothing to fix', () => {
    expect(healSummary(base)).toEqual({ ok: true, text: 'Everything matches the chain.' });
  });
  test('what it fixed, in plain words', () => {
    expect(
      healSummary({ ...base, addedBack: { count: 1, sats: 104_358 }, released: 1, markedSpent: { count: 2, sats: 9 } })
        .text,
    ).toBe(
      'Added back 1 coin (0.00104358 BSV), took off 2 coins the chain shows already spent, released the coins of 1 payment that was never sent.',
    );
  });
  test('unproven coins make the row need a look', () => {
    const r = healSummary({ ...base, unproven: [{ txid: T1, sats: 10, why: 'x' }] });
    expect(r.ok).toBe(false);
    expect(r.text).toContain('couldn’t be proven yours');
  });
});
