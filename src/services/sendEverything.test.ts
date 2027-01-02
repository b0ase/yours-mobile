/**
 * Max ("send everything") with money that hasn't settled yet, on a real toolbox wallet with made-up coins. Right after
 * an ordinary payment the change is the wallet's only money and isn't mined: an ordinary amount was sent from it, but
 * Max failed ("The o.satoshis parameter must be a valid number of satoshis"), and with some settled coins beside it Max
 * quietly sent only those. The library tries settled coins first and moves on when they aren't enough, which
 * "everything" never says (patches/@bopen-io__wallet-toolbox-client, prepareFundingPlanWithLiquidityPolicy).
 */
import { expect, setDefaultTimeout, test } from 'bun:test';
import { createContext, sendAllBsv, sendBsv } from '@1sat/actions';
import { PrivateKey } from '@bsv/sdk';
import { storeWallet } from '../testing/storeWallet';
import { isInsufficientFunds } from './fundingPrep';

setDefaultTimeout(60_000);
const to = () => PrivateKey.fromRandom().toAddress();
const setUp = async () => {
  const w = await storeWallet();
  const ctx = createContext(w.wallet as never, { chain: 'main' } as never);
  const coins = async () =>
    (await w.wallet.listOutputs({ basket: 'default', limit: 1000 })).outputs.reduce((n, o) => n + o.satoshis, 0);
  const pay = (satoshis: number) => sendBsv.execute(ctx, { requests: [{ address: to(), satoshis }] } as never);
  const max = () => sendAllBsv.execute(ctx, { destination: to() });
  return { ...w, coins, pay, max };
};
const everything = async (w: Awaited<ReturnType<typeof setUp>>) => {
  const had = await w.coins();
  const r = await w.max();
  expect(r.error).toBeUndefined();
  const out = w.sent.at(-1)!.outputs;
  expect(out).toHaveLength(1);
  expect(out[0].satoshis!).toBeGreaterThan(had - 1000); // all but the network fee
  expect(out[0].satoshis!).toBeLessThan(had);
  expect(await w.coins()).toBe(0);
};

test('straight after an ordinary payment', async () => {
  const w = await setUp();
  await w.fund(50_000);
  expect((await w.pay(5000)).error).toBeUndefined();
  await everything(w);
});

test('with settled coins beside the change: all of it, not only the settled ones', async () => {
  const w = await setUp();
  await w.fund(50_000);
  await w.pay(5000);
  await w.fund(3000);
  await everything(w);
});

test('only settled coins, as before; with nothing to send it says so', async () => {
  const w = await setUp();
  for (const c of [900, 50_000, 40]) await w.fund(c);
  await everything(w);
  const r = await w.max();
  expect(isInsufficientFunds(new Error(r.error))).toBe(true);
});
