import { describe, expect, test } from 'bun:test';
import { LockingScript, Transaction, UnlockingScript, Utils } from '@bsv/sdk';
import { ownSignedTx, sealTxSpends, type SealTxSpendsStorage } from './sealTxSpends';

/**
 * The background's evidence for a seal refused as a double spend (chat/nativeSeal.ts sealTxsDead): the seal's own signed
 * transaction from this user's store (the toolbox keeps it in proven_tx_reqs; the transactions row's rawTx is cleared)
 * and each input's spender on chain. Fail closed everywhere.
 */
const A = '11'.repeat(32);
const B = '22'.repeat(32);
const OTHER = '33'.repeat(32);
const tx = (() => {
  const t = new Transaction();
  t.addInput({ sourceTXID: A, sourceOutputIndex: 1, unlockingScript: new UnlockingScript(), sequence: 0xffffffff });
  t.addInput({ sourceTXID: B, sourceOutputIndex: 0, unlockingScript: new UnlockingScript(), sequence: 0xffffffff });
  t.addOutput({ satoshis: 0, lockingScript: LockingScript.fromHex('006a0101') });
  return { txid: t.id('hex'), raw: t.toBinary() };
})();

const storage = (o: {
  active?: boolean;
  mine?: { txid: string; rawTx?: number[] }[];
  reqs?: { txid: string; rawTx?: number[] }[];
  userId?: number;
}): SealTxSpendsStorage & { asked: unknown[] } => {
  const asked: unknown[] = [];
  return {
    asked,
    isActiveStorageProvider: () => o.active ?? true,
    getAuth: async () => ({ userId: 'userId' in o ? o.userId : 7 }),
    runAsStorageProvider: async (f) =>
      f({
        findTransactions: async (a) => {
          asked.push(a);
          return a.partial.userId === 7 ? (o.mine ?? []).filter((m) => m.txid === a.partial.txid) : [];
        },
        findProvenTxReqs: async (a) => (o.reqs ?? []).filter((r) => r.txid === a.partial.txid),
      }),
  };
};

describe('ownSignedTx', () => {
  test("from proven_tx_reqs when the transactions row's rawTx was cleared (a failed double spend)", async () => {
    const s = storage({ mine: [{ txid: tx.txid }], reqs: [{ txid: tx.txid, rawTx: tx.raw }] });
    expect(await ownSignedTx(s, tx.txid.toUpperCase())).toEqual(tx.raw);
    expect(s.asked).toEqual([{ partial: { userId: 7, txid: tx.txid } }]);
  });
  test("never another user's transaction, never bytes that don't hash to the txid", async () => {
    expect(await ownSignedTx(storage({ mine: [], reqs: [{ txid: tx.txid, rawTx: tx.raw }] }), tx.txid)).toBeNull();
    const wrong = storage({ mine: [{ txid: tx.txid }], reqs: [{ txid: tx.txid, rawTx: [1, 2, 3] }] });
    expect(await ownSignedTx(wrong, tx.txid)).toBeNull();
  });
  test('a remote store, no user or a bad txid: throws (the caller answers "can\'t tell")', async () => {
    await expect(ownSignedTx(storage({ active: false }), tx.txid)).rejects.toThrow();
    await expect(ownSignedTx(storage({ userId: undefined }), tx.txid)).rejects.toThrow();
    await expect(ownSignedTx(storage({}), 'nope')).rejects.toThrow();
  });
});

describe('sealTxSpends', () => {
  const held = storage({ mine: [{ txid: tx.txid }], reqs: [{ txid: tx.txid, rawTx: tx.raw }] });
  test('each input answered: a spender with mined or not, null while unspent', async () => {
    const r = await sealTxSpends(held, tx.txid, async (op) =>
      op === `${A}_1` ? { txid: OTHER.toUpperCase(), confirmed: true } : null,
    );
    expect(r).toEqual({
      rawTx: Utils.toHex(tx.raw),
      spenders: { [`${A}_1`]: { txid: OTHER, mined: true }, [`${B}_0`]: null },
    });
  });
  test('a lookup that throws or answers oddly is left out ("can\'t tell"), never guessed', async () => {
    const r = await sealTxSpends(held, tx.txid, async (op) => {
      if (op === `${A}_1`) throw new Error('woc 429');
      return { txid: 'zz', confirmed: true };
    });
    expect(r?.spenders).toEqual({});
  });
  test('the transaction not to be had → null, and nothing asked of the chain', async () => {
    let asked = 0;
    const ask = async () => (asked++, null);
    expect(await sealTxSpends(storage({ mine: [] }), tx.txid, ask)).toBeNull();
    expect(await sealTxSpends(storage({ active: false }), tx.txid, ask)).toBeNull();
    expect(asked).toBe(0);
  });
});
