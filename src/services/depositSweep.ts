/**
 * The deposit sweep, for plain payments only. @1sat/actions sweepDeposit spends every coin filed in the deposit basket
 * with no output of its own, so whatever such a coin carries besides money is lost. Which basket a coin is in is only
 * bookkeeping, and another copy of the wallet can have written it. So each coin's own transaction (found by hashing
 * its bytes) has the last word: only a plain P2PKH on more than one satoshi is handed to the sweep. Anything else,
 * and a coin whose transaction can't be read, stays where it is.
 *
 * Every sweep in the wallet goes through here (depositSweep.test.ts checks that nothing else imports sweepDeposit).
 */
import { Beef, Transaction, type ListOutputsResult, type WalletInterface } from '@bsv/sdk';
import { sweepDeposit } from '@1sat/actions';
import { DEPOSIT_BASKET } from '@1sat/types';
import { isPlainPayment } from '../utils/plainPayment';

type SweepContext = Parameters<typeof sweepDeposit.execute>[0];
export type SweepResult = Awaited<ReturnType<typeof sweepDeposit.execute>>;

/** The listed outputs whose own transaction says they are plain payments. */
export function plainPaymentsOf(list: Pick<ListOutputsResult, 'outputs' | 'BEEF'>): ListOutputsResult['outputs'] {
  if (!list.outputs.length || !list.BEEF) return [];
  const beef = Beef.fromBinary(Array.from(list.BEEF));
  const txs = new Map<string, Transaction>();
  for (const b of beef.txs) {
    const raw = b.rawTx ?? b.tx?.toBinary();
    if (!raw) continue;
    const tx = Transaction.fromBinary(Array.from(raw));
    txs.set(tx.id('hex'), tx);
  }
  return list.outputs.filter((o) => {
    const [txid, vout] = o.outpoint.split('.');
    const out = txs.get(txid.toLowerCase())?.outputs[Number(vout)];
    return !!out && out.satoshis === o.satoshis && isPlainPayment(out.lockingScript.toHex(), out.satoshis);
  });
}

/** Move waiting plain payments from the deposit basket into the wallet's spendable money. */
export async function sweepPlainDeposits(ctx: SweepContext): Promise<SweepResult> {
  const wallet = ctx.wallet;
  const listOutputs = async (...[args, originator]: Parameters<WalletInterface['listOutputs']>) => {
    const read = (offset?: number) =>
      wallet.listOutputs(offset === undefined ? args : { ...args, offset }, ...(originator ? [originator] : []));
    const first = await read();
    if (args.basket !== DEPOSIT_BASKET) return first;
    const limit = args.limit ?? 50;
    const beef = new Beef();
    const outputs: ListOutputsResult['outputs'] = [];
    let left = 0;
    // Past the coins left alone, so they never keep a payment behind them from being moved.
    for (let page = first, offset = 0; ; page = await read(offset)) {
      const plain = plainPaymentsOf(page);
      left += page.outputs.length - plain.length;
      if (plain.length && page.BEEF) beef.mergeBeef(Array.from(page.BEEF));
      outputs.push(...plain.slice(0, limit - outputs.length));
      offset += page.outputs.length;
      if (outputs.length >= limit || page.outputs.length < limit || offset >= page.totalOutputs) break;
    }
    if (left) console.warn(`[depositSweep] left ${left} coin(s) that are not plain payments where they are`);
    return { ...first, totalOutputs: outputs.length, outputs, ...(outputs.length ? { BEEF: beef.toBinary() } : {}) };
  };
  const guarded = new Proxy(wallet, {
    get: (target, key) => {
      if (key === 'listOutputs') return listOutputs;
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return sweepDeposit.execute({ ...ctx, wallet: guarded }, {});
}
