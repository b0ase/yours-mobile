import { afterAll, beforeEach, expect, test } from 'bun:test';
import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk';
import { stubGlobals } from '../../testing/stubGlobals';
import { runRecord } from '../../testing/storeWallet';

const mem = new Map<string, string>();
stubGlobals({
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
  fetch: async () => new Response(JSON.stringify({ paused: [] })),
});
const { resetKillSwitchCache } = await import('../config/killSwitch');
const { encrypt } = await import('../../utils/crypto');
const { makePot } = await import('./pots');
const { potBalanceSats, signFromPot, setPotServices } = await import('./potSend');

beforeEach(() => {
  mem.clear();
  resetKillSwitchCache();
});
afterAll(() => {
  setPotServices(null);
  resetKillSwitchCache();
});

const pk = PrivateKey.fromRandom();
const TO = PrivateKey.fromRandom().toAddress();
const PASS = '11'.repeat(32);
const payTo = (...sats: number[]) =>
  sats.map((satoshis) => ({ lockingScript: new P2PKH().lock(pk.toAddress()), satoshis }));

/** A pot holding every output of `txs` that pays it; the indexer can't give the transactions in `lost`. */
const pot = async (txs: Transaction[], lost: Transaction[] = []) => {
  makePot('1Pot', 'Rent', undefined, Date.now());
  const all = [...txs, ...lost];
  setPotServices({
    owner: { getTxos: async function* () {} },
    txo: {
      search: async () =>
        all.flatMap((t) =>
          t.outputs.flatMap((o, i) => (o.satoshis ? [{ outpoint: `${t.id('hex')}_${i}`, satoshis: o.satoshis }] : [])),
        ),
    },
    beef: { getRawTx: async (id: string) => txs.find((t) => t.id('hex') === id)?.toBinary() ?? [] },
  });
  const account = {
    addresses: { identityAddress: '1Pot', bsvAddress: pk.toAddress() },
    encryptedKeys: await encrypt(JSON.stringify({ walletWif: pk.toWif() }), PASS),
  };
  return { getAllAccounts: () => [account], getPassKey: async () => PASS, getCustomFeeRate: () => 100 } as never;
};
const txOf = (...outputs: { lockingScript: ReturnType<typeof runRecord>; satoshis: number }[]) => {
  const t = new Transaction();
  outputs.forEach((o) => t.addOutput(o));
  return t;
};

test('a pot pays with its money and never with a Run NFT it holds, whatever the NFT’s size', async () => {
  const run = txOf({ lockingScript: runRecord(2), satoshis: 0 }, ...payTo(90_000, 273, 20_000));
  const store = await pot([run], [txOf(...payTo(546))]);
  const { rawTx } = await signFromPot(store, '1Pot', [{ address: TO, sats: 5_000 }]);
  const tx = Transaction.fromHex(rawTx);
  // Only the payer's change, after the two NFTs the record counts.
  expect(tx.inputs.map((i) => `${i.sourceTXID}.${i.sourceOutputIndex}`)).toEqual([`${run.id('hex')}.3`]);
  expect(signFromPot(store, '1Pot', [{ address: TO, sats: 50_000 }])).rejects.toThrow('Not enough in the pot');
});

test('small ordinary coins are still a pot’s money; an NFT-sized coin nobody can read isn’t', async () => {
  const small = txOf(...payTo(546, 4_000));
  expect(await potBalanceSats(await pot([small], [txOf(...payTo(273))]), '1Pot')).toBe(4_546);
});
