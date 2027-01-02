/** An earlier Store payment that was never finished is not paid by a tap on a lower price. */
import { expect, test } from 'bun:test';
import { P2PKH, PrivateKey, Script, Transaction, Utils } from '@bsv/sdk';
import { payBuyQuote } from './api';
import { memoryOutbox } from './storePay';

const script = new P2PKH().lock(PrivateKey.fromRandom().toPublicKey().toAddress());
const signedFor = (sats: number, quoteId: string) => {
  const from = new Transaction();
  from.addOutput({ lockingScript: script, satoshis: 1_000_000 });
  const tx = new Transaction();
  tx.addInput({ sourceTransaction: from, sourceOutputIndex: 0, unlockingScript: new Script() });
  tx.addOutput({ lockingScript: script, satoshis: sats });
  const memo = new Script().writeOpCode(0).writeOpCode(0x6a);
  for (const p of ['bwx-theme-buy', quoteId]) memo.writeBin(Utils.toArray(p, 'utf8'));
  tx.addOutput({ lockingScript: memo, satoshis: 0 });
  tx.addOutput({ lockingScript: script, satoshis: 999 }); // change
  return tx;
};

test('the older, dearer one is left alone and the tap says why; nothing is signed or sent', async () => {
  const old = 'a'.repeat(32);
  const tx = signedFor(5_000, old);
  const outbox = memoryOutbox();
  const e = { kind: 'buy' as const, quoteId: old, key: 'npg', state: 'signed' as const, at: Date.now() };
  // A BEEF needs a proof for the parent; the outputs are what is read here.
  const beefHex = Utils.toHex(tx.toAtomicBEEF(true));
  outbox.put({ ...e, txid: tx.id('hex'), beefHex });
  let touched = 0;
  const wallet = new Proxy({}, { get: () => async () => (touched++, {}) });
  const q = {
    pack: 'npg',
    quote_id: 'b'.repeat(32),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    outputs: [{ script: script.toHex(), satoshis: 4_000 }],
    memo_hex: '006a',
  };
  const deps = { outbox, backup: async () => ({ ok: true as const }) };
  const fetchNothing = (async () => {
    throw new Error('offline');
  }) as never;
  await expect(payBuyQuote({ wallet } as never, fetchNothing, q as never, { deps })).rejects.toThrow(
    'An earlier payment for this, at a higher price',
  );
  expect(touched).toBe(0);
  expect(outbox.all()).toHaveLength(1);
});
