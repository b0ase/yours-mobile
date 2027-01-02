/** When another payment in a block proves that this one can never go (services/neverGoes.ts). Made-up payments. */
import { expect, test } from 'bun:test';
import { Script, Transaction } from '@bsv/sdk';
import { buriedLookup, neverGoes } from './neverGoes';
import type { Sighting } from './unsentGuard';

const tx = new Transaction();
for (const id of ['ab', 'cd'])
  tx.addInput({ sourceTXID: id.repeat(32), sourceOutputIndex: 1, unlockingScript: Script.fromHex('') } as never);
tx.addOutput({ satoshis: 1, lockingScript: Script.fromHex('51') });
const txid = tx.id('hex');
const rival = 'ef'.repeat(32);
type Spent = { state: string; by?: string; confirmed?: boolean };
const ask = (o: { said?: Sighting[]; spent?: Spent[]; raw?: number[]; deep?: boolean } = {}) => {
  const spent = o.spent ?? [{ state: 'unspent' }, { state: 'spent', by: rival, confirmed: true }];
  return neverGoes(txid, {
    raw: async () => ('raw' in o ? o.raw : tx.toBinary()),
    lookups: (o.said ?? ['missing', 'unclear']).map((s) => async () => s),
    buried: async (id) => id === rival && (o.deep ?? true),
    spent: async (op) => spent[op.startsWith('ab') ? 0 : 1],
  });
};

test('a coin of its own spent in a block by another, and nobody has it: yes', async () => {
  expect(await ask()).toBe(true);
});
test('anything less: no', async () => {
  expect(await ask({ said: ['unclear', 'missing'] })).toBe(false); // WhatsOnChain has to say it doesn't know it
  expect(await ask({ said: ['missing', 'seen'] })).toBe(false);
  expect(await ask({ deep: false })).toBe(false); // its block could still be undone
  expect(await ask({ raw: undefined })).toBe(false);
  expect(await ask({ raw: [1, 2, 3] })).toBe(false);
  const other = { state: 'spent', by: rival, confirmed: true };
  expect(await ask({ spent: [{ state: 'unclear' }, { ...other, confirmed: false }] })).toBe(false); // not in a block
  expect(await ask({ spent: [{ state: 'spent', by: txid }, other] })).toBe(false); // it spent one itself
  expect(await ask({ spent: [{ state: 'unspent' }, { state: 'unspent' }] })).toBe(false);
});

test('deep: its own block and six on top, by WhatsOnChain; no clear answer is no', async () => {
  const at = (confirmations: unknown, id = rival, status = 200) =>
    buriedLookup(async () => Response.json({ txid: id, confirmations }, { status }))(rival);
  expect([await at(7), await at(6), await at(undefined), await at(9, txid), await at(9, rival, 500)]).toEqual([
    true,
    false,
    false,
    false,
    false,
  ]);
  expect(await buriedLookup(async () => Promise.reject(new Error('offline')))(rival)).toBe(false);
});
