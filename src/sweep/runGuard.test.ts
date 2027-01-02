import { describe, expect, test } from 'bun:test';
import { P2PKH, PrivateKey, Script, Transaction, Utils } from '@bsv/sdk';
import type { OneSatServices } from '@1sat/client';
import type { IndexedOutput } from '@1sat/types';
import { isJigOutput, isRunJig, isRunTx, RUN_JIG_SATS } from './runGuard';
import { scanAddress } from './scanner';

const addr = new PrivateKey(3).toPublicKey().toAddress();
/** A source tx: a Run payload in vout0 (RelayX shape) or a plain payment. */
const sourceTx = (run: boolean, n: number) => {
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: n.toString(16).padStart(64, '0'),
    sourceOutputIndex: 0,
    unlockingScript: new Script(),
    sequence: 0xffffffff,
  });
  if (run)
    tx.addOutput({
      lockingScript: new Script()
        .writeOpCode(0)
        .writeOpCode(0x6a)
        .writeBin(Utils.toArray('run', 'utf8'))
        .writeBin([5])
        .writeBin(Utils.toArray('relayx.io', 'utf8')),
      satoshis: 0,
    });
  tx.addOutput({ lockingScript: new P2PKH().lock(addr), satoshis: 546 });
  return tx;
};

const txs = new Map<string, Transaction>();
const out = (sats: number, run: boolean | 'unreadable', n: number, events: string[] = []): IndexedOutput => {
  const tx = sourceTx(run === true, n);
  const id = tx.id('hex');
  if (run !== 'unreadable') txs.set(id, tx);
  return { outpoint: `${id}_${run === true ? 1 : 0}`, satoshis: sats, events } as unknown as IndexedOutput;
};

// A restored RelayX owner address: jigs at 273, 546 and 1 sat; plain coins of the same sizes; one unreadable source.
const RELAYX = [
  out(273, true, 1),
  out(546, true, 2),
  out(1, true, 3),
  out(546, false, 4),
  out(1, false, 5),
  out(5000, false, 6),
  out(546, 'unreadable', 7),
  out(900, false, 8, ['type:run']),
];

const services = {
  owner: {
    async *getTxos() {
      yield { type: 'done' };
    },
  },
  txo: { search: async () => RELAYX },
  beef: {
    getRawTx: async (txid: string) => {
      const tx = txs.get(txid);
      if (!tx) throw new Error('not found');
      return tx.toBinary();
    },
  },
} as unknown as OneSatServices;

describe('Run NFT guard (RelayX collections)', () => {
  test('cheap rule: 273 sats or a Run tag', () => {
    expect(RUN_JIG_SATS).toBe(273);
    expect(isRunJig({ satoshis: 273 })).toBe(true);
    expect(isRunJig({ satoshis: 900, events: ['type:run'] })).toBe(true);
    expect(isRunJig({ satoshis: 5000 })).toBe(false);
    expect(isRunJig({ satoshis: 900, events: ['type:runner-up'] })).toBe(false);
  });

  test('isRunTx spots the RelayX payload', () => {
    expect(isRunTx(sourceTx(true, 9).toBinary())).toBe(true);
    expect(isRunTx(sourceTx(false, 9).toBinary())).toBe(false);
  });

  test('no jig (1, 273 or 546 sats) or unreadable dust reaches funding or ordinals', async () => {
    const a = await scanAddress(services, '1B6Pjhoi1uD8dqDjczSaGXs4hBSQGQjh2');
    expect(a.runJigs.map((o) => o.satoshis).sort((x, y) => x - y)).toEqual([1, 273, 546, 546, 900]);
    expect(a.funding.map((o) => o.satoshis).sort((x, y) => x - y)).toEqual([546, 5000]);
    expect(a.totalBsv).toBe(5546);
    expect(a.ordinals.length).toBe(1);
  });
});

describe('isJigOutput', () => {
  const run = (json: unknown, ...sats: number[]) => {
    const tx = new Transaction();
    tx.addOutput({
      lockingScript: new Script()
        .writeOpCode(0)
        .writeOpCode(0x6a)
        .writeBin(Utils.toArray('run', 'utf8'))
        .writeBin([5])
        .writeBin([])
        .writeBin(Utils.toArray(typeof json === 'string' ? json : JSON.stringify(json), 'utf8')),
      satoshis: 0,
    });
    for (const s of sats) tx.addOutput({ lockingScript: new P2PKH().lock(addr), satoshis: s });
    return tx;
  };
  test('the NFTs the record counts, of any size; the payer’s change after them is money', () => {
    const tx = run({ in: 0, ref: [], out: ['a', 'b'], del: [], cre: [addr], exec: [] }, 273, 5_000, 90_000);
    expect([1, 2, 3].map((v) => isJigOutput(tx, v))).toEqual([true, true, false]);
  });
  const data = (...parts: string[]) => {
    const s = new Script().writeOpCode(0).writeOpCode(0x6a);
    for (const p of parts) s.writeBin(Utils.toArray(p, 'utf8'));
    return { lockingScript: s, satoshis: 0 };
  };
  const pay = (satoshis: number) => ({ lockingScript: new P2PKH().lock(addr), satoshis });
  const record = { in: 0, ref: [], out: ['a'], del: [], cre: [addr], exec: [] };
  test('another data output after the record: every output is kept back', () => {
    for (const marker of [data('note'), { lockingScript: new Script().writeOpCode(0x6a), satoshis: 0 }]) {
      const tx = run(record, 5_000);
      tx.addOutput(marker);
      tx.addOutput(pay(90_000));
      expect([1, 3].map((v) => isJigOutput(tx, v))).toEqual([true, true]);
      const first = run(record);
      first.addOutput(marker);
      first.addOutput(pay(5_000));
      first.addOutput(pay(90_000));
      expect([2, 3].map((v) => isJigOutput(first, v))).toEqual([true, true]);
    }
  });
  test('any layout but the plain one: every output is kept back', () => {
    const two = run(record, 5_000);
    two.addOutput(run(record).outputs[0]);
    two.addOutput(pay(90_000));
    const odd = run(record, 5_000, 90_000);
    odd.addOutput({ lockingScript: new Script().writeOpCode(0x51), satoshis: 7_000 });
    const short = run({ ...record, out: ['a', 'b', 'c'] }, 5_000, 90_000);
    const none = run({ ...record, out: [] }, 5_000, 90_000);
    for (const tx of [two, odd, short, none])
      tx.outputs.forEach((o, v) => o.satoshis && expect(isJigOutput(tx, v)).toBe(true));
  });
  test('kept back when the record can’t be read, or the size is an NFT’s', () => {
    expect(isJigOutput(run('not json', 90_000), 1)).toBe(true);
    expect(isJigOutput(run({ in: 0, out: [] }, 546), 1)).toBe(true);
  });
  test('a plain payment is money, whatever its size', () => {
    expect([1, 273, 546, 90_000].map((s) => isJigOutput(sourceTxOf(s), 0))).toEqual([false, false, false, false]);
  });
});
const sourceTxOf = (sats: number) => {
  const tx = new Transaction();
  tx.addOutput({ lockingScript: new P2PKH().lock(addr), satoshis: sats });
  return tx;
};
