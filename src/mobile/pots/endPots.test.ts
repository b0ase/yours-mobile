/** Removing the wallet while a payment is being made: the list of paid bills is not there again afterwards. */
import { expect, test } from 'bun:test';

test('it waits for the run, then deletes, and nothing opens the list again', async () => {
  // In a process of its own: after it, that page never pays again.
  const p = Bun.spawn(
    [
      process.execPath,
      '-e',
      `
      await import('fake-indexeddb/auto');
      const mem = new Map();
      globalThis.localStorage = {
        getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v),
        removeItem: (k) => void mem.delete(k), clear: () => mem.clear(),
      };
      globalThis.window = new EventTarget();
      globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
      const { makePot, addSubscription, getSub } = await import('./pots');
      const { payDue } = await import('./payDue');
      const { paidBills } = await import('./paidBills');
      const { wipeLocalWallet } = await import('../forgot/wipe');
      const { acceptedForTest } = await import('../../testing/removalAccepted');
      const now = Date.now();
      makePot('1Pot', 'Rent', undefined, now);
      const { id } = addSubscription({ potId: '1Pot', payee: { name: 'L', address: '1L' },
        amount: { value: 1, currency: 'USD' }, period: 'day', start: now - 1000, maxCount: null }, 50, now);
      const log = [];
      let sending;
      const reached = new Promise((r) => (sending = r));
      const run = payDue({ bsvUsd: 50, resolve: async () => '1L', sign: async () => ({ rawTx: 'r', txid: 't' }),
        broadcast: async () => { sending(); await Bun.sleep(100); log.push('sent'); }, spendingPaused: async () => false }, now);
      await reached;
      const cb = (_m, f) => (f?.(), undefined);
      await wipeLocalWallet({
        accepted: acceptedForTest(),
        chrome: { runtime: { sendMessage: cb }, storage: { local: { clear: async () => void log.push('clear') }, session: { clear: async () => {} } } },
        native: { biometricRemove: async () => void log.push('first removal'), secureKeys: async () => ({ keys: [] }), secureRemove: async () => {} },
        session: { setItem() {} }, closePairings() {}, closeWallet() {}, endCalls: async () => {}, wait: async () => {},
      });
      const [r] = await run;
      const refused = await paidBills().signed(id).then(() => false, () => true);
      await Bun.sleep(50);
      console.log(JSON.stringify({ log, ok: r.ok, refused, dbs: (await indexedDB.databases()).map((d) => d.name) }));
      process.exit(0);
      `,
    ],
    { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' },
  );
  const out = await new Response(p.stdout).text();
  const err = await new Response(p.stderr).text();
  expect([out.trim().split('\n').at(-1), err.slice(0, 600)]).toEqual([
    JSON.stringify({ log: ['sent', 'first removal', 'clear'], ok: true, refused: true, dbs: [] }),
    '',
  ]);
}, 30_000);
