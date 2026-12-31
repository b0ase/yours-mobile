import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { executeTrackedAction, inscribe, mintCollection, mintCollectionItem, type OneSatContext } from '@1sat/actions';
import { buildInscriptionScript } from '@1sat/templates';
import { P2PKH, PrivateKey, Transaction, Utils, type WalletInterface } from '@bsv/sdk';
import type { PrivateItem } from '../mobile/private/privateMint';
import { teardownSim, World } from '../testing/twoDeviceSim/world';

/**
 * Private pictures in the wallet's real storage, on two devices: what goes on chain, what comes back after a restore,
 * and whether a public copy is ever missed. No network: the simulated chain answers.
 */
(globalThis as Record<string, unknown>).__MINT_FEE_ADDRESS__ = '';
(globalThis as Record<string, unknown>).__MARKET_BLOCKLIST_URL__ = '';
(globalThis as Record<string, unknown>).__MARKET_REPORT_URL__ = '';
const { mintPic } = await import('../mobile/bpics/mintPic');
const { mintMedia } = await import('../mobile/mint/mintMedia');
const P = await import('../mobile/private/privateMint');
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

  const known = async (d: { wallet: unknown }, sizes: number[], items: PrivateItem[]) => {
    const { of } = await P.readPublicCopies(d.wallet as never);
    return sizes.map((n) => of(items.find((i) => i.file.length === n + 4)!));
  };
  const publicMint = (f: number[], map?: Record<string, string>) =>
    inscribe.execute(ctx(w.A), { base64Content: Utils.toBase64(f), contentType: 'image/jpeg', map });

  test('a public copy is known: marked as a reveal, made by a public mint, and on another device', async () => {
    w = await World.open({ seed: 12 });
    try {
      await w.receive('A', 5_000_000);
      const sizes = [900, 1200, 1500];
      for (const n of sizes) await mint(bytes(n));
      const { items } = await P.listPrivateMedia(w.A.wallet as never);
      expect(await known(w.A, sizes, items)).toEqual([undefined, undefined, undefined]);

      const minted = (await publicMint(bytes(900))).txid!;
      const revealed = await P.revealInscription(ctx(w.A), items.find((i) => i.file.length === 1204)!);
      const { actions } = await (w.A.wallet as unknown as WalletInterface).listActions({
        labels: [P.REVEAL_LABEL],
        includeOutputs: true,
      });
      expect(actions.map((a) => a.txid)).toEqual([revealed]);
      expect(runs(rawOf(revealed), bytes(1200))).toBeGreaterThan(90);
      expect(await known(w.A, sizes, items)).toEqual([minted, revealed, undefined]);

      await w.sync('A');
      await w.sync('B');
      expect((await known(w.B, sizes, items))[1]).toBe(revealed);

      // Failed: no longer known, and not paid for again.
      await setStatus(revealed, 'failed');
      expect((await known(w.A, sizes, items))[1]).toBeUndefined();
      const plan = await P.planToReveal(w.A.wallet as never, items);
      expect([plan.items.map((i) => i.file.length), plan.already, plan.unsure]).toEqual([[1504], 1, 1]);
    } finally {
      await w.close();
    }
  }, 90_000);

  test('a public picture that failed for good stops nothing for the others', async () => {
    w = await World.open({ seed: 21 });
    try {
      await w.receive('A', 5_000_000);
      await mint(bytes(900));
      const { items } = await P.listPrivateMedia(w.A.wallet as never);
      for (const req of ['unmined', 'invalid', 'doubleSpend']) {
        const { txid } = await publicMint(bytes(5000));
        await setStatus(txid!, 'failed');
        const [q] = await w.A.s.findProvenTxReqs({ partial: { txid } });
        await w.A.s.updateProvenTxReq(q.provenTxReqId, { status: req } as never);
        expect([req, (await P.planToReveal(w.A.wallet as never, items)).items.length]).toEqual([req, 1]);
      }
    } finally {
      await w.close();
    }
  }, 90_000);

  test('a collection mint carries the hash of its file, so the same picture is known', async () => {
    w = await World.open({ seed: 23 });
    // 1Sat's collection mints need a published identity to sign with; this writes what they write, tags and all.
    const asLibrary = async (c: OneSatContext, m: { base64Content: string; contentType: string; name: string }) =>
      executeTrackedAction(c.wallet, {
        description: `Create collection item: ${m.name}`,
        outputs: [
          {
            lockingScript: buildInscriptionScript(
              new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
              new Uint8Array(Utils.toArray(m.base64Content, 'base64')),
              m.contentType,
              { app: 'bWallet', type: 'ord', name: m.name },
            ).toHex(),
            satoshis: 1,
            outputDescription: 'Collection item inscription',
            basket: '1sat',
            tags: [`type:${m.contentType}`, 'origin', 'subType:collectionItem'],
          },
        ],
        options: { acceptDelayedBroadcast: false, randomizeOutputs: false },
      });
    const spies = [mintCollection, mintCollectionItem].map((m) =>
      spyOn(m, 'execute').mockImplementation(asLibrary as never),
    );
    try {
      await w.receive('A', 5_000_000);
      await mint(bytes(900));
      const { items } = await P.listPrivateMedia(w.A.wallet as never);
      const r = await mintMedia(ctx(w.A), {
        base64Content: Utils.toBase64(bytes(900)),
        contentType: 'image/jpeg',
        title: 'One',
        description: '',
        collection: { kind: 'new', name: 'Garden' },
        feeSats: 0,
      });
      expect(await known(w.A, [900], items)).toEqual([r.txid]);
      const { outputs } = await (w.A.wallet as unknown as WalletInterface).listOutputs({
        basket: '1sat',
        includeTags: true,
      });
      expect(outputs.length).toBe(2); // the collection and the item
      expect(outputs.every((o) => o.tags?.includes(`sha256:${items[0].header.sha256}`))).toBe(true);
    } finally {
      spies.forEach((x) => x.mockRestore());
      await w.close();
    }
  }, 90_000);
});
