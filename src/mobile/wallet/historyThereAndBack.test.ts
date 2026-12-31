import { afterAll, expect, test } from 'bun:test';
import { AccountSwitched, forSameAccount } from './accountHistory';
import { loadHistoryRows } from './historyLoad';
import { __setWocPaceForTests } from './txHistoryFetch';
import type { HistoryRow } from './txHistory';

/**
 * The review of 30 Dec 2026: this page still says A, the wallet was switched to B in another page, the load starts, and
 * the wallet is back on A before it ends. A's rows then held a payment of B's, and were kept and exported.
 */
const aTx = 'a'.repeat(64);
const bTx = 'b'.repeat(64);
const tx = (id: string, addr: string, v: number) => ({
  txid: id,
  time: 1700000000,
  blocktime: 1700000000,
  blockheight: 800000,
  confirmations: 9,
  vin: [{ txid: 'f'.repeat(64), vout: 0 }],
  vout: [{ n: 0, value: v, scriptPubKey: { hex: `76a914${'00'.repeat(20)}88ac`, addresses: [addr] } }],
});
const g = globalThis as unknown as { chrome: unknown; fetch: unknown };
const was = { chrome: g.chrome, fetch: g.fetch };
g.chrome = {
  storage: {
    local: {
      get: (_: unknown, cb?: (v: object) => void) => (cb ? cb({}) : Promise.resolve({})),
      set: async () => undefined,
    },
  },
  runtime: {},
};
g.fetch = async (u: string, i: { body: string }) => {
  const j = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
  if (/confirmed\/history/.test(u))
    return j({ result: !/unconfirmed/.test(u) && /\/addrA\//.test(u) ? [{ tx_hash: aTx }] : [] });
  if (/\/txs$/.test(u))
    return j(
      (JSON.parse(i.body) as { txids: string[] }).txids
        .map((t) => (t === aTx ? tx(aTx, 'addrA', 0.001) : t === bTx ? tx(bTx, 'someone-else', 0.5) : null))
        .filter(Boolean),
    );
  return j([]);
};
// The fake service answers at once: no need to wait out the free API's pace between requests.
__setWocPaceForTests(0);
afterAll(() => {
  __setWocPaceForTests();
  g.chrome = was.chrome;
  g.fetch = was.fetch;
});

const run = (openAtStart: string, back: (set: (a: string) => void) => void) => {
  let open = openAtStart;
  let logs = 0;
  back((a) => {
    open = a;
  });
  const wallet = {
    listActions: async () => {
      logs++;
      const actions = [
        { txid: bTx, description: 'B private rent', labels: [], satoshis: -50000100, status: 'completed' },
      ];
      return open === 'addrB' ? { totalActions: 1, actions } : { totalActions: 0, actions: [] };
    },
  };
  const rows = forSameAccount(
    {
      store: {
        getAndSetStorage: async () => undefined,
        getCurrentAccountObject: () => ({ account: { addresses: { identityAddress: 'addrA' } } }),
      },
      addresses: ['addrA'],
      openAccount: async () => open,
      changes: () => 0, // the events alone would catch it too: here only the wallet's own answer can
    },
    (sameAccount) =>
      loadHistoryRows({
        addresses: ['addrA'],
        apiContext: { wallet, chain: 'main' } as never,
        onProgress: () => undefined,
        sameAccount,
      }),
  ).catch((e: unknown) => e);
  return rows.then((r) => ({ r: r as HistoryRow[] | AccountSwitched, logs }));
};

test('the wallet is on B when the load starts and back on A before it ends: nothing is used', async () => {
  const { r, logs } = await run('addrB', (set) => setTimeout(() => set('addrA'), 300));
  expect(r).toBeInstanceOf(AccountSwitched);
  expect(logs).toBe(0); // B's log isn't even read
}, 60_000);

test('switched while the log is being read', async () => {
  let n = 0;
  const { r } = await run('addrA', (set) => {
    const t = setInterval(() => {
      set(++n > 1 ? 'addrA' : 'addrB');
      if (n > 1) clearInterval(t);
    }, 0);
  });
  // Either it was caught, or the whole log was read from A: never B's payment.
  if (!(r instanceof AccountSwitched)) expect(r.map((x) => x.txid)).toEqual([aTx]);
}, 60_000);

test('nothing switched: A’s own rows', async () => {
  const { r } = await run('addrA', () => undefined);
  expect((r as HistoryRow[]).map((x) => x.txid)).toEqual([aTx]);
}, 60_000);
