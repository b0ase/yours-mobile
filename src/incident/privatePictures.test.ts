import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { inscribe, type OneSatContext } from '@1sat/actions';
import { Script, Transaction, Utils, type WalletInterface } from '@bsv/sdk';
import { teardownSim, World } from '../testing/twoDeviceSim/world';

/**
 * Private pictures in the wallet's real storage, on two devices: what goes on chain, what comes back after a restore,
 * and whether a public copy is ever missed. No network: the simulated chain answers.
 */
(globalThis as Record<string, unknown>).__MINT_FEE_ADDRESS__ = '';
(globalThis as Record<string, unknown>).__MARKET_BLOCKLIST_URL__ = '';
(globalThis as Record<string, unknown>).__MARKET_REPORT_URL__ = '';
const { mintPic } = await import('../mobile/bpics/mintPic');
const P = await import('../mobile/private/privateMint');
const { mediaRevealInscriptionMap, mediaRevealOf } = await import('../mobile/private/records');
const { RepeatGuard } = await import('../services/repeatGuard');

const TITLE = 'Garden on Sunday';
const WORDS = 'By the back door';
let w: World;
const real = globalThis.fetch;
const { warn, log } = console;
beforeAll(() => {
  globalThis.fetch = ((u: string, i?: RequestInit) => w.chain.fetch(u, i)) as typeof fetch;
  console.warn = console.log = () => undefined;
});
afterAll(() => {
  globalThis.fetch = real;
  Object.assign(console, { warn, log });
  teardownSim();
});
const bytes = (n: number) => [
  ...[0xff, 0xd8, 0xff, 0xe0],
  ...Array.from({ length: n }, (_, i) => (i * i * 7 + i * 31 + (i >> 3)) & 255),
];
/** How many 12-byte runs of the file can be read in a transaction. */
const runs = (raw: string, f: number[]) => {
  let n = 0;
  for (let i = 0; i + 12 <= f.length; i += 12) if (raw.includes(Utils.toHex(f.slice(i, i + 12)))) n++;
  return n;
};
const rawOf = (txid: string) => Utils.toHex(w.chain.txs.get(txid)!.raw as number[]);
const ctx = (d: { wallet: unknown }) => ({ wallet: d.wallet }) as unknown as OneSatContext;
const mint = (f: number[], share = false) =>
  mintPic(
    ctx(w.A),
    { base64: Utils.toBase64(f), contentType: 'image/jpeg', title: TITLE, description: WORDS, share, feeSats: 0 },
    new RepeatGuard(),
  );
const setStatus = async (txid: string, status: string) => {
  const [t] = await w.A.s.findTransactions({ partial: { txid } });
  await w.A.s.updateTransaction(t.transactionId, { status } as never);
};

describe('a private picture in the real wallet', () => {
  for (const size of [3000, 700_000])
    test(`${size} bytes: nothing readable on chain, and whole again after a restore`, async () => {
      w = await World.open({ seed: 11 });
      try {
        await w.receive('A', 5_000_000);
        const f = bytes(size);
        const r = await mint(f);
        expect(r.sealed).toBe(true);
        const raw = rawOf(r.txid);
        expect(runs(raw, f)).toBe(0);
        for (const s of [TITLE, WORDS, 'image/jpeg', 'bWallet'])
          expect([s, raw.includes(Utils.toHex(Utils.toArray(s, 'utf8')))]).toEqual([s, false]);
        expect(raw.includes(w.identityKey)).toBe(false);

        await w.sync('A');
        await w.wipe('B');
        await w.sync('B');
        await w.admit(w.B);
        const wallet = w.B.wallet as unknown as WalletInterface;
        const back = await P.listPrivateMedia(wallet);
        expect(back.items.map((i) => i.header.name)).toEqual([TITLE]);
        expect(Utils.toHex([...back.items[0].file])).toBe(Utils.toHex(f));
        // From the seed and the transaction alone, too.
        const outputs = Transaction.fromHex(raw).outputs.map((o, outputIndex) => ({
          outputIndex,
          lockingScript: o.lockingScript.toHex(),
        }));
        expect((await P.readMediaAction(wallet, { txid: r.txid, outputs })).length).toBe(1);
      } finally {
        await w.close();
      }
    }, 90_000);

  test('its public copy is always seen: marked or from before the mark, failed, and on another device', async () => {
    w = await World.open({ seed: 12 });
    try {
      await w.receive('A', 5_000_000);
      const [old, marked, untouched] = [bytes(900), bytes(1200), bytes(1500)];
      for (const f of [old, marked, untouched]) await mint(f);
      const { items } = await P.listPrivateMedia(w.A.wallet as never);
      const at = (n: number) => items.find((i) => i.file.length === n + 4)!;
      const states = async (d: { wallet: unknown } = w.A) => {
        const revealed = await P.readReveals(d.wallet as never);
        return [900, 1200, 1500].map((n) => revealed(at(n).outpoint));
      };
      expect(await states()).toEqual([false, false, false]);

      // As it was done before: the copy went out, and the post that carried the mark never did.
      const before = await inscribe.execute(ctx(w.A), {
        base64Content: Utils.toBase64(old),
        contentType: 'image/jpeg',
        map: mediaRevealInscriptionMap(at(900).outpoint),
      });
      expect(before.error).toBeUndefined();
      expect(await states()).toEqual([true, false, false]);

      // As it is done now: the transaction with the mark is the one that went out, and output 0 is the copy.
      const now = await P.revealInscription(ctx(w.A), at(1200));
      const { actions } = await (w.A.wallet as unknown as WalletInterface).listActions({
        labels: [P.REVEAL_LABEL],
        includeOutputs: true,
      });
      expect(actions.map((a) => a.txid)).toEqual([now]);
      expect(actions[0].outputs?.find((o) => o.outputIndex === 0)?.tags).toContain(P.revealTag(at(1200).outpoint));
      const out = Transaction.fromHex(rawOf(now)).outputs[0].lockingScript;
      expect(mediaRevealOf(Script.fromHex(out.toHex()))).toBe(at(1200).outpoint);
      expect(await states()).toEqual([true, true, false]);

      await w.sync('A');
      await w.sync('B');
      expect(await states(w.B)).toEqual([true, true, false]);

      for (const txid of [before.txid!, now]) await setStatus(txid, 'sending');
      expect(await states()).toEqual([true, true, false]);
      for (const txid of [before.txid!, now]) await setStatus(txid, 'failed');
      expect(await states()).toEqual([null, null, false]);
      expect((await P.stillPrivate(w.A.wallet as never, items)).items.map((i) => i.file.length)).toEqual([1504]);
    } finally {
      await w.close();
    }
  }, 90_000);
});
