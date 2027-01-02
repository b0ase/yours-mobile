/**
 * The deposit sweep moves plain payments only (services/depositSweep.ts), through the library's own sweepDeposit and a
 * real toolbox wallet on fake-indexeddb. The chain is a stand-in: nothing is sent anywhere.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LockingScript, P2PKH, PrivateKey, type Script } from '@bsv/sdk';
import { BSV21 } from '@1sat/templates';
import { DEPOSIT_BASKET } from '@1sat/types';
import { createContext } from '@1sat/actions';
import { runRecord, storeWallet } from '../testing/storeWallet';
import { sweepPlainDeposits } from './depositSweep';

async function setup() {
  const w = await storeWallet();
  const ctx = createContext(w.wallet as never, { chain: 'main', services: w.services } as never);
  return {
    wallet: w.wallet,
    put: (sats: number, scriptAt?: (address: string) => Script, ci?: Record<string, unknown>, copies?: number) =>
      w.put(DEPOSIT_BASKET, sats, scriptAt, { ci, copies }),
    /** `copies` equal coins after a Run record that counts `nfts` of them. */
    putRun: (sats: number, nfts: number, copies = 1) =>
      w.put(DEPOSIT_BASKET, sats, undefined, { copies, after: runRecord(nfts) }),
    /** The device no longer holds this coin's transaction. */
    loseTransaction: async (outpoint: string) => {
      const [txid] = outpoint.split('.');
      const [proven] = await w.store.findProvenTxs({ partial: { txid } });
      const [tx] = await w.store.findTransactions({ partial: { txid } });
      await w.store.updateTransaction(tx.transactionId, { provenTxId: undefined, rawTx: undefined } as never);
      const db = (w.store as unknown as { db: { delete(store: string, key: number): Promise<void> } }).db;
      await db.delete('proven_txs', proven.provenTxId);
    },
    inputs: () => w.sent.flatMap((tx) => tx.inputs.map((i) => `${i.sourceTXID}.${i.sourceOutputIndex}`)),
    left: async () =>
      (await w.wallet.listOutputs({ basket: DEPOSIT_BASKET, limit: 1000 })).outputs.map((o) => o.outpoint),
    sweep: () => sweepPlainDeposits(ctx),
  };
}

const token = (address: string) => {
  const own = new P2PKH().lock(address);
  const t = BSV21.transfer(`${'ab'.repeat(32)}_0`, 5n).lock();
  return LockingScript.fromHex(own.toHex() + t.toHex());
};

describe('sweepPlainDeposits', () => {
  test('a plain deposit is still moved into spendable money', async () => {
    const w = await setup();
    const coin = await w.put(50_000);
    expect(await w.sweep()).toMatchObject({ swept: 1 });
    expect(w.inputs()).toEqual([coin]);
    expect(await w.left()).toEqual([]);
    expect(await w.wallet.balance()).toBeGreaterThan(49_000);
  });

  test('a token and a one-satoshi coin in the deposit basket are left alone; the payments beside them are moved', async () => {
    const w = await setup();
    const tok = await w.put(1, token);
    const bigTok = await w.put(1_000, token);
    const nft = await w.put(1);
    const coin = await w.put(50_000);
    expect(await w.sweep()).toMatchObject({ swept: 1 });
    expect(w.inputs()).toEqual([coin]);
    expect((await w.left()).sort()).toEqual([tok, bigTok, nft].sort());
    expect(await w.sweep()).toEqual({ swept: 0 });
  });

  test('a Run NFT looks like a payment and is left alone, whatever its size; the payer’s change after it is money', async () => {
    const w = await setup();
    const small = await w.putRun(273, 1);
    const big = await w.putRun(20_000, 1, 2);
    const [txid] = big.split('.');
    const coin = await w.put(50_000);
    expect(await w.sweep()).toMatchObject({ swept: 2 });
    expect(w.inputs().sort()).toEqual([`${txid}.2`, coin].sort());
    expect((await w.left()).sort()).toEqual([small, big].sort());
  });

  test('a full page of coins it leaves alone does not hide a payment behind them', async () => {
    const w = await setup();
    for (let i = 0; i < 51; i++) await w.put(1);
    const coin = await w.put(50_000);
    expect(await w.sweep()).toMatchObject({ swept: 1 });
    expect(w.inputs()).toEqual([coin]);
  });

  test('a payment that carries data after it is money; an inscription in that data is not', async () => {
    const w = await setup();
    const withData = (data: string) => (a: string) => LockingScript.fromHex(new P2PKH().lock(a).toHex() + data);
    const tip = await w.put(50_000, withData('6a0568656c6c6f'));
    const marked = await w.put(50_000, withData('6a0063036f7264'));
    expect(await w.sweep()).toMatchObject({ swept: 1 });
    expect(w.inputs()).toEqual([tip]);
    expect(await w.left()).toEqual([marked]);
  });

  test('one coin that can’t be moved never keeps the payments beside it waiting', async () => {
    const w = await setup();
    const lost = await w.put(1_000);
    await w.loseTransaction(lost);
    const notOurs = await w.put(1_000, () => new P2PKH().lock(PrivateKey.fromRandom().toAddress()));
    const coin = await w.put(50_000);
    expect(await w.sweep()).toMatchObject({ swept: 1 });
    expect(w.inputs()).toEqual([coin]);
    expect((await w.left()).sort()).toEqual([lost, notOurs].sort());
  });

  test('a full page of coins without a key on record does not hide a payment behind them', async () => {
    const w = await setup();
    await w.put(100, undefined, { keyID: undefined }, 50); // one transaction: fifty of them were most of this test's time
    expect(await w.left()).toHaveLength(50);
    const coin = await w.put(50_000);
    expect(await w.sweep()).toMatchObject({ swept: 1 });
    expect(w.inputs()).toEqual([coin]);
  });

  test('nothing in the app calls the library sweep past this check', () => {
    const files = [...new Bun.Glob('src/**/*.{ts,tsx}').scanSync('.')].filter((f) => !/\.test\.tsx?$/.test(f));
    const callers = files.filter((f) =>
      /\bsweepDeposit\b(\s*\.execute|,?\s*\}? from|,\n)/.test(readFileSync(f, 'utf8')),
    );
    expect(callers).toEqual(['src/services/depositSweep.ts']);
  });
});
