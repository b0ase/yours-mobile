/**
 * The deposit sweep moves plain payments only (services/depositSweep.ts), through the library's own sweepDeposit and a
 * real toolbox wallet on fake-indexeddb. The chain is a stand-in: nothing is sent anywhere.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LockingScript, P2PKH, type Script } from '@bsv/sdk';
import { BSV21 } from '@1sat/templates';
import { DEPOSIT_BASKET } from '@1sat/types';
import { createContext } from '@1sat/actions';
import { storeWallet } from '../testing/storeWallet';
import { sweepPlainDeposits } from './depositSweep';

async function setup() {
  const w = await storeWallet();
  const ctx = createContext(w.wallet as never, { chain: 'main', services: w.services } as never);
  return {
    wallet: w.wallet,
    put: (sats: number, scriptAt?: (address: string) => Script) => w.put(DEPOSIT_BASKET, sats, scriptAt),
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

  test('a full page of coins it leaves alone does not hide a payment behind them', async () => {
    const w = await setup();
    for (let i = 0; i < 51; i++) await w.put(1);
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
