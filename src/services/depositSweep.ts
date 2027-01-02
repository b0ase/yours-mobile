/**
 * The deposit sweep, for plain payments only. @1sat/actions sweepDeposit spends every coin filed in the deposit basket
 * with no output of its own, so whatever such a coin carries besides money is lost. Which basket a coin is in is only
 * bookkeeping, and another copy of the wallet can have written it. So each coin's own transaction (found by hashing
 * its bytes) has the last word: only a plain payment (utils/plainPayment.ts) that isn't a Run NFT (sweep/runGuard.ts:
 * it looks the same, its transaction tells) is handed to the sweep. Anything else,
 * and a coin whose transaction can't be read, stays where it is. So does one this wallet's key doesn't open, or that the
 * library would skip: the sweep is one transaction, so a single such coin would keep every other payment waiting.
 *
 * Every sweep in the wallet goes through here (depositSweep.test.ts checks that nothing else imports sweepDeposit).
 */
import {
  Beef,
  Hash,
  Transaction,
  Utils,
  type ListOutputsArgs,
  type ListOutputsResult,
  type WalletInterface,
  type WalletProtocol,
} from '@bsv/sdk';
import { sweepDeposit } from '@1sat/actions';
import { DEPOSIT_BASKET, P1SAT_PROTOCOL, isDepositHeld } from '@1sat/types';
import { isPlainPayment } from '../utils/plainPayment';
import { isJigOutput } from '../sweep/runGuard';

type SweepContext = Parameters<typeof sweepDeposit.execute>[0];
export type SweepResult = Awaited<ReturnType<typeof sweepDeposit.execute>>;

type Listed = ListOutputsResult['outputs'][number];

/** Each listed output whose own transaction says it is a plain payment, with its script. */
function plainPaymentsOf(list: Pick<ListOutputsResult, 'outputs' | 'BEEF'>): Map<Listed, string> {
  const plain = new Map<Listed, string>();
  if (!list.outputs.length || !list.BEEF) return plain;
  const txs = new Map<string, Transaction>();
  for (const b of Beef.fromBinary(Array.from(list.BEEF)).txs) {
    const raw = b.rawTx ?? b.tx?.toBinary();
    if (!raw) continue;
    const tx = Transaction.fromBinary(Array.from(raw));
    txs.set(tx.id('hex'), tx);
  }
  for (const o of list.outputs) {
    const [txid, vout] = o.outpoint.split('.');
    const tx = txs.get(txid.toLowerCase());
    const out = tx?.outputs[Number(vout)];
    if (!tx || !out) continue;
    const script = out.lockingScript.toHex();
    if (out.satoshis !== o.satoshis || !isPlainPayment(script, out.satoshis)) continue;
    if (!isJigOutput(tx, Number(vout))) plain.set(o, script);
  }
  return plain;
}

/** Can the sweep sign for this coin now: its record names the key the script pays, and it isn't on hold? */
async function opens(wallet: Pick<WalletInterface, 'getPublicKey'>, o: Listed, script: string): Promise<boolean> {
  if (!o.customInstructions || isDepositHeld(o.tags, Date.now())) return false;
  try {
    const r = JSON.parse(o.customInstructions) as {
      keyID?: string;
      protocolID?: WalletProtocol;
      counterparty?: string;
    };
    if (!r.keyID) return false;
    const { publicKey } = await wallet.getPublicKey({
      protocolID: r.protocolID ?? P1SAT_PROTOCOL,
      keyID: r.keyID,
      counterparty: r.counterparty ?? 'self',
      forSelf: true,
    });
    return Utils.toHex(Hash.hash160(Utils.toArray(publicKey, 'hex'))) === script.slice(6, 46).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * One page with its transactions. The wallet answers a page with an error when any one transaction on it is missing, so
 * then the coins are read one by one and those that still can't be read come back without theirs.
 */
async function readPage(
  list: (args: ListOutputsArgs) => Promise<ListOutputsResult>,
  args: ListOutputsArgs,
): Promise<ListOutputsResult> {
  try {
    return await list(args);
  } catch (e) {
    const page = await list({ ...args, include: undefined });
    const beef = new Beef();
    let read = 0;
    for (let i = 0; i < page.outputs.length; i++) {
      const one = await list({ ...args, limit: 1, offset: (args.offset ?? 0) + i }).catch(() => undefined);
      if (!one?.BEEF) continue;
      beef.mergeBeef(Array.from(one.BEEF));
      read++;
    }
    console.warn(`[depositSweep] ${page.outputs.length - read} coin(s) have no transaction here:`, e);
    return { ...page, BEEF: beef.toBinary() };
  }
}

/** Move waiting plain payments from the deposit basket into the wallet's spendable money. */
export async function sweepPlainDeposits(ctx: SweepContext): Promise<SweepResult> {
  const wallet = ctx.wallet;
  const listOutputs = async (...[args, originator]: Parameters<WalletInterface['listOutputs']>) => {
    const list = (a: ListOutputsArgs) => wallet.listOutputs(a, ...(originator ? [originator] : []));
    if (args.basket !== DEPOSIT_BASKET) return list(args);
    const limit = args.limit ?? 50;
    const beef = new Beef();
    const outputs: Listed[] = [];
    let left = 0;
    // Past the coins left alone, so they never keep a payment behind them from being moved.
    for (let offset = 0; outputs.length < limit; ) {
      const page = await readPage(list, offset ? { ...args, offset } : args);
      const plain = plainPaymentsOf(page);
      const ready: Listed[] = [];
      for (const [o, script] of plain) if (await opens(wallet, o, script)) ready.push(o);
      left += page.outputs.length - ready.length;
      if (ready.length && page.BEEF) beef.mergeBeef(Array.from(page.BEEF));
      outputs.push(...ready.slice(0, limit - outputs.length));
      offset += page.outputs.length;
      if (page.outputs.length < limit || offset >= page.totalOutputs) break;
    }
    if (left) console.warn(`[depositSweep] left ${left} coin(s) that can't be moved as plain payments where they are`);
    return { totalOutputs: outputs.length, outputs, ...(outputs.length ? { BEEF: beef.toBinary() } : {}) };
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
