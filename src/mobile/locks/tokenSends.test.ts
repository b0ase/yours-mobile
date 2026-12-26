/**
 * Tokens sent into a lock (partnership shares, a commission escrow, a Sell listing) through the library's real
 * sendBsv21 and a real toolbox wallet: the output on chain must be exactly the script the lock's own code reads, and
 * the people it belongs to must be able to move it again.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createContext, type OneSatContext } from '@1sat/actions';
import { BSV21 } from '@1sat/templates';
import { BSV21_BASKET } from '@1sat/types';
import {
  Beef,
  BigNumber,
  ECDSA,
  MerklePath,
  P2PKH,
  PrivateKey,
  Spend,
  Transaction,
  Utils,
  type WalletInterface,
} from '@bsv/sdk';
import { storeWallet } from '../../testing/storeWallet';
import { lockUp, partnerKey, proposeMove, signProposal } from '../placement/partnership/actions';
import {
  addSignatures,
  finalize,
  holdingsFromRecord,
  keysetFor,
  partnerLockScript,
  proposalTx,
  sighash,
  toChecksig,
} from '../placement/partnership/partnerLock';
import { resetKillSwitchCache } from '../config/killSwitch';
import { decodeListing } from '../sell/sell';
import { cancelListing, createListing, createTranche } from '../sell/sellActions';
import {
  addEscrowSignature,
  escrowScript,
  finalizeSettlement,
  proposalTx as escrowTx,
  sighash as escrowSighash,
} from './tokenEscrow';
import { fundEscrow } from './tokenEscrowApi';
import { tokenRecipient, withExactOutputs } from './exactOutput';

/** How an inscription starts: OP_FALSE OP_IF "ord". */
const ENVELOPE = '0063036f7264';
const TOKEN = `${'ab'.repeat(32)}_0`;
const realFetch = globalThis.fetch;
beforeEach(() => {
  resetKillSwitchCache();
  globalThis.fetch = (async () => new Response('{"paused":[]}')) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  resetKillSwitchCache();
});

/** A wallet holding 1,000 of the token and some money. */
async function holder() {
  const w = await storeWallet();
  await w.fund(100_000);
  await w.put(BSV21_BASKET, 1, (a) => BSV21.transfer(TOKEN, 1000n).lock(new P2PKH().lock(a)), {
    tags: [`bsv21:${TOKEN}`, 'id:0011223344556677_0'],
    ci: { id: TOKEN, amt: '1000', op: 'transfer' },
  });
  const beefOf = async (txid: string) => {
    const tx = w.sent.find((t) => t.id('hex') === txid);
    if (!tx) throw new Error('unknown transaction');
    const mined = Transaction.fromBinary(tx.toBinary()); // mined since
    mined.merklePath = new MerklePath(900_000, [[{ offset: 0, hash: txid, txid: true }]]);
    const beef = new Beef();
    beef.mergeTransaction(mined);
    return beef;
  };
  const services = {
    chaintracks: { currentHeight: async () => 971_005 },
    bsv21: {
      getTokenDetails: async () => ({ token: { sym: 'TEST', dec: 0 }, status: { is_active: true } }),
      getOutputStatus: async (_: string, ops: string[]) => ops.map((outpoint) => ({ outpoint, state: 'valid' })),
    },
    overlay: { submitBsv21: async () => ({}) },
    getBeefForTxid: beefOf,
  };
  const ctx = createContext(w.wallet as unknown as WalletInterface, { chain: 'main', services } as never);
  return { ...w, ctx: ctx as OneSatContext };
}
const moved = (w: { sent: Transaction[] }) => w.sent.length;

describe('partnership shares', () => {
  test('locked shares are exactly the partner lock, are found from the record, and the partners can move them', async () => {
    const w = await holder();
    const ben = PrivateKey.fromRandom();
    const me = await partnerKey(w.ctx, 'room-1');
    const keyset = keysetFor({ kind: 'majority', m: 2 }, [me, ben.toPublicKey().toString()]);
    const r = await lockUp(w.ctx, { tokenId: TOKEN, amt: 400n, keyset, myKey: me });
    const out = Transaction.fromHex(r.rawTx).outputs[Number(r.outpoint.split('.')[1])];
    expect(out.lockingScript.toHex()).toBe(
      partnerLockScript({ tokenId: TOKEN, amt: 400n, holder: me }, keyset).toHex(),
    );
    const { holdings, skipped } = holdingsFromRecord([{ ...r, holder: me }], me, TOKEN, keyset);
    expect(skipped).toBe(0);
    expect(holdings.map((h) => h.amt)).toEqual([400n]);
    // The move: my signature, then Ben's. finalize runs the script interpreter over every locked input.
    const p = await proposeMove(
      w.ctx,
      {
        partnershipId: 'room-1',
        agreementVersion: 1,
        proposalId: 'p1',
        kind: 'transfer',
        summary: 'Send 400 to Ben',
        inputs: holdings,
        outputs: [{ tokenId: TOKEN, amt: 400n, holder: ben.toPublicKey().toString() }],
        keyset,
      },
      keyset,
      { txKnown: async () => 'known', spent: async () => ({ state: 'unspent' }) as never },
    );
    const mine = await signProposal(w.ctx, p, keyset);
    const der = ECDSA.sign(new BigNumber(sighash(proposalTx(mine), 0)), ben, true).toDER() as number[];
    const both = addSignatures(mine, ben.toPublicKey().toString(), { 0: Utils.toHex(toChecksig(der)) });
    expect(finalize(both).txid).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a send that would not make exactly that output stops before anything is signed', async () => {
    const w = await holder();
    const script = BSV21.transfer(TOKEN, 5n).lock(new P2PKH().lock(PrivateKey.fromRandom().toAddress())).toHex();
    const checked = withExactOutputs(w.ctx.wallet, [{ lockingScript: script, satoshis: 1 }]);
    const args = (lockingScript: string) => ({
      description: 'Lock some tokens',
      options: { acceptDelayedBroadcast: false },
      outputs: [{ lockingScript, satoshis: 1, outputDescription: 'Locked' }],
    });
    await expect(checked.createAction(args(`${script}51`))).rejects.toThrow('Nothing was sent');
    expect(moved(w)).toBe(0);
    await checked.createAction(args(script));
    expect(moved(w)).toBe(1);
  });

  test('the recipient of a lock is its script without the token wrapper sendBsv21 adds', () => {
    const own = new P2PKH().lock(PrivateKey.fromRandom().toAddress());
    const full = BSV21.transfer(TOKEN, 5n).lock(own);
    expect(tokenRecipient(TOKEN, 5n, full)).toEqual({ amount: '5', destination: { lockingScript: own.toHex() } });
    expect(() => tokenRecipient(TOKEN, 6n, full)).toThrow();
    expect(() => tokenRecipient(TOKEN, 5n, own)).toThrow();
  });
});

test('a commission escrow is exactly the escrow script, and its refund can be signed and checked', async () => {
  const w = await holder();
  const arbiter = PrivateKey.fromRandom();
  const r = await fundEscrow(
    w.ctx,
    {
      escrowId: 'escrow-1',
      tokenId: TOKEN,
      amt: 300n,
      arbiterKey: arbiter.toPublicKey().toString(),
      deadline: new Date(Date.now() + 86_400_000),
      posterAddress: PrivateKey.fromRandom().toAddress(),
    },
    true,
  );
  expect(r.funding.fundTx.outputs[r.funding.vout].lockingScript.toHex()).toBe(escrowScript(r.escrow).toHex());
  const der = ECDSA.sign(new BigNumber(escrowSighash(escrowTx(r.refund), 0)), arbiter, true).toDER() as number[];
  const both = addEscrowSignature(r.refund, arbiter.toPublicKey().toString(), Utils.toHex(toChecksig(der)));
  expect(finalizeSettlement(both).txid).toMatch(/^[0-9a-f]{64}$/);
});

describe('Sell listings', () => {
  const one = { tokenId: TOKEN, symbol: 'TEST', dec: 0, priceSats: 5000 };

  test('a listing goes out as one the Market reads, and the seller can take it back', async () => {
    const w = await holder();
    const rec = await createListing(w.ctx, { ...one, amount: 100n, maxOverlayFee: 0 });
    const tx = w.sent.at(-1)!;
    const out = tx.outputs[Number(rec.outpoint.split('.')[1])];
    expect(decodeListing(out.lockingScript)).toMatchObject({ tokenId: TOKEN, amount: 100n, priceSats: 5000, v2: true });
    expect(out.lockingScript.toHex().split(ENVELOPE)).toHaveLength(2); // one token wrapper
    const txid = await cancelListing(w.ctx, rec, 0);
    const cancel = w.sent.find((t) => t.id('hex') === txid)!;
    const i = cancel.inputs.findIndex((x) => x.sourceTXID === tx.id('hex') && x.sourceOutputIndex === 0);
    expect(i).toBe(0);
    expect(
      new Spend({
        sourceTXID: tx.id('hex'),
        sourceOutputIndex: 0,
        sourceSatoshis: 1,
        lockingScript: out.lockingScript,
        transactionVersion: cancel.version,
        otherInputs: cancel.inputs.filter((_, k) => k !== i),
        outputs: cancel.outputs,
        inputIndex: i,
        unlockingScript: cancel.inputs[i].unlockingScript!,
        inputSequence: cancel.inputs[i].sequence ?? 0xffffffff,
        lockTime: cancel.lockTime,
      }).validate(),
    ).toBe(true);
  });

  test('listings in a batch are each exactly one listing', async () => {
    const w = await holder();
    const outs = await createTranche(w.ctx, { ...one, pack: 10n, count: 3 });
    expect(outs).toHaveLength(3);
    const tx = w.sent.at(-1)!;
    for (const o of outs) {
      const hex = tx.outputs[Number(o.split('_')[1])].lockingScript.toHex();
      expect(hex.split(ENVELOPE)).toHaveLength(2);
      expect(decodeListing(tx.outputs[Number(o.split('_')[1])].lockingScript)?.amount).toBe(10n);
    }
  });
});
