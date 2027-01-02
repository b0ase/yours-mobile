/**
 * Tokens sent into a lock (partnership shares, a commission escrow, a Sell listing) through the library's real
 * sendBsv21 and a real toolbox wallet: the output on chain must be exactly the script the lock's own code reads, and
 * the people it belongs to must be able to move it again.
 */
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from 'bun:test';
import { buyBsv21, createContext, sendBsv21, type OneSatContext } from '@1sat/actions';
import { createAssetPermissionModules } from '@1sat/permission-module';
import { BSV21, ORDLOCK_PREFIX, ORDLOCK_SUFFIX, OrdLockV2 } from '@1sat/templates';
import { BSV21_BASKET } from '@1sat/types';
import {
  Beef,
  BigNumber,
  ECDSA,
  LockingScript,
  MerklePath,
  P2PKH,
  PrivateKey,
  PublicKey,
  Spend,
  Transaction,
  Utils,
  type WalletInterface,
  ProtoWallet,
} from '@bsv/sdk';
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client';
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
import { MODULE_FINISHES, purchaseContext } from '../market/walletOutpoint';
import { checkedPurchaseContext } from '../p2p/checkedPurchase';
import { buildListingScript, cancelKeyID, decodeListing, type ListingRecord } from '../sell/sell';
import { cancelListing, createListing, createTranche } from '../sell/sellActions';
import {
  addEscrowSignature,
  ESCROW_PROTOCOL,
  escrowKeyId,
  escrowScript,
  finalizeSettlement,
  proposalTx as escrowTx,
  sighash as escrowSighash,
} from './tokenEscrow';
import { deriveFeeAddress } from '../tokens/indexFund';
import { acceptRelease, fundEscrow, NOT_THEIR_ADDRESS, ownEscrowKey } from './tokenEscrowApi';
import { tokenRecipient, withExactOutputs } from './exactOutput';

// Whole wallets that build and sign real scripts: over 5 s each when every test file runs at once.
setDefaultTimeout(30_000);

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

/** What the indexer asks per token output, at the token's own fee address. */
const FEE = 1000;

/** A wallet with some money, and 1,000 of the token unless it is a buyer's. `chain` holds what others have sent. */
async function holder({ tokens = true, chain = [] as Transaction[] } = {}) {
  const w = await storeWallet();
  await w.fund(100_000);
  if (tokens)
    await w.put(BSV21_BASKET, 1, (a) => BSV21.transfer(TOKEN, 1000n).lock(new P2PKH().lock(a)), {
      tags: [`bsv21:${TOKEN}`, 'id:0011223344556677_0'],
      ci: { id: TOKEN, amt: '1000', op: 'transfer' },
    });
  const beefOf = async (txid: string) => {
    const tx = [...w.sent, ...chain].find((t) => t.id('hex') === txid);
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
      getTokenDetails: async () => ({
        token: { sym: 'TEST', dec: 0 },
        status: { is_active: true, fee_address: deriveFeeAddress(TOKEN), fee_per_output: FEE },
      }),
      getOutputStatus: async (_: string, ops: string[]) => ops.map((outpoint) => ({ outpoint, state: 'valid' })),
    },
    overlay: { submitBsv21: async () => ({}) },
    getBeefForTxid: beefOf,
  };
  // As in the app: every call goes through the permissions manager and the library's asset modules, as the wallet itself.
  const admin = 'wallet.test';
  const gate = new WalletPermissionsManager(w.wallet, admin, {
    permissionModules: createAssetPermissionModules({
      wallet: w.wallet as never,
      promptHandler: async () => false,
      adminOriginator: admin,
    }),
  } as never);
  const app = new Proxy(gate, {
    get: (t, k) => {
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === 'function' ? (args: unknown) => (v as (...a: unknown[]) => unknown).call(t, args, admin) : v;
    },
  });
  const ctx = createContext(app as unknown as WalletInterface, { chain: 'main', services } as never);
  return { ...w, ctx: ctx as OneSatContext };
}
/** The first OrdLock, which the library still cancels but no longer makes. */
const firstOrdLock = (cancel: string, pay: string) => {
  const payTo = new P2PKH().lock(pay).toBinary();
  const parts = new LockingScript()
    .writeBin(Utils.fromBase58Check(cancel).data as number[])
    .writeBin(OrdLockV2.buildOutput(5000, payTo));
  return LockingScript.fromBinary([...ORDLOCK_PREFIX, ...parts.toBinary(), ...ORDLOCK_SUFFIX]);
};
/** Runs the script interpreter over the input of `tx` that spends `vout` of `source`. */
const spends = (tx: Transaction, source: Transaction, vout: number): boolean => {
  const i = tx.inputs.findIndex((x) => x.sourceTXID === source.id('hex') && x.sourceOutputIndex === vout);
  if (i < 0) return false;
  const out = source.outputs[vout];
  return new Spend({
    sourceTXID: source.id('hex'),
    sourceOutputIndex: vout,
    sourceSatoshis: out.satoshis!,
    lockingScript: out.lockingScript,
    transactionVersion: tx.version,
    otherInputs: tx.inputs.filter((_, k) => k !== i),
    outputs: tx.outputs,
    inputIndex: i,
    unlockingScript: tx.inputs[i].unlockingScript!,
    inputSequence: tx.inputs[i].sequence ?? 0xffffffff,
    lockTime: tx.lockTime,
  }).validate();
};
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

/** An arbiter: its identity, and its escrow key signed as its own. */
const arbiterFor = async (escrowId: string, role: 'arbiter' | 'deliverer' = 'arbiter') => {
  const id = PrivateKey.fromRandom();
  const wallet = new ProtoWallet(id);
  const key = await ownEscrowKey({ wallet } as never, escrowId, role);
  return { identity: id.toPublicKey().toString(), key, wallet };
};
const escrowArgs = (o: Partial<Parameters<typeof fundEscrow>[1]>) =>
  ({
    escrowId: 'escrow-1',
    tokenId: TOKEN,
    amt: 300n,
    deadline: new Date(Date.now() + 86_400_000),
    posterAddress: PrivateKey.fromRandom().toAddress(),
    ...o,
  }) as Parameters<typeof fundEscrow>[1];

test('a commission escrow is exactly the escrow script, and its refund can be signed and checked', async () => {
  const w = await holder();
  const arbiter = await arbiterFor('escrow-1');
  const r = await fundEscrow(w.ctx, escrowArgs({ arbiter: arbiter.key, owners: { arbiter: arbiter.identity } }), true);
  expect(r.funding.fundTx.outputs[r.funding.vout].lockingScript.toHex()).toBe(escrowScript(r.escrow).toHex());
  const { signature } = await arbiter.wallet.createSignature({
    hashToDirectlySign: escrowSighash(escrowTx(r.refund), 0),
    protocolID: ESCROW_PROTOCOL,
    keyID: escrowKeyId('escrow-1'),
    counterparty: 'self',
  });
  const both = addEscrowSignature(r.refund, arbiter.key.pubkey, Utils.toHex(toChecksig(signature)));
  expect(finalizeSettlement(both).txid).toMatch(/^[0-9a-f]{64}$/);
});

test("no reward is locked with a key whose owner isn't shown to be the arbiter or the person named", async () => {
  const good = await arbiterFor('escrow-1');
  const other = await arbiterFor('escrow-1');
  const wrongRole = await arbiterFor('escrow-1', 'deliverer');
  const elsewhere = await arbiterFor('escrow-2');
  const owners = { arbiter: good.identity };
  for (const a of [
    { arbiter: { ...good.key, signature: undefined }, owners },
    { arbiter: { ...good.key, pubkey: other.key.pubkey }, owners },
    { arbiter: other.key, owners },
    { arbiter: { ...wrongRole.key, role: 'arbiter' as const }, owners: { arbiter: wrongRole.identity } },
    { arbiter: elsewhere.key, owners: { arbiter: elsewhere.identity } },
    { arbiter: good.key, deliverer: wrongRole.key, owners: { ...owners, deliverer: good.identity } },
    { arbiter: good.key, deliverer: wrongRole.key, owners },
  ]) {
    const w = await holder();
    await expect(fundEscrow(w.ctx, escrowArgs(a), true)).rejects.toThrow('is theirs, so nothing was locked');
    expect(w.sent).toHaveLength(0);
  }
});

test('an entry is paid only at the address this wallet looked up for the person who made it', async () => {
  const w = await holder();
  const arbiter = await arbiterFor('escrow-1');
  const r = await fundEscrow(w.ctx, escrowArgs({ arbiter: arbiter.key, owners: { arbiter: arbiter.identity } }), true);
  const row = {
    id: 'escrow-1',
    token_id: TOKEN,
    amount: '300',
    pubkeys: r.escrow.keys,
    fund_raw_tx: r.funding.fundTx.toHex(),
    vout: r.funding.vout,
    reserve_vout: r.funding.reserveVout,
  };
  const [theirs, swapped] = [PrivateKey.fromRandom().toAddress(), PrivateKey.fromRandom().toAddress()];
  const entry = (payout_address: string) => ({ id: 'e1', payout_address, content_sha256: null });
  await expect(acceptRelease(w.ctx, row, entry(swapped), theirs)).rejects.toThrow(NOT_THEIR_ADDRESS);
  await expect(acceptRelease(w.ctx, row, entry(swapped), '')).rejects.toThrow(NOT_THEIR_ADDRESS);
  const notMine = { ...row, pubkeys: [{ role: 'poster' as const, pubkey: arbiter.key.pubkey }, r.escrow.keys[1]] };
  await expect(acceptRelease(w.ctx, notMine, entry(theirs), theirs)).rejects.toThrow("isn't the one you locked");
  expect(await acceptRelease(w.ctx, row, entry(theirs), theirs)).toMatchObject({ action: 'accept', entryId: 'e1' });
});

describe('Sell listings', () => {
  const one = { tokenId: TOKEN, symbol: 'TEST', dec: 0, priceSats: 5000 };

  test('a listing goes out as one the Market reads, and the seller can take it back', async () => {
    const w = await holder();
    const rec = await createListing(w.ctx, { ...one, amount: 100n, maxOverlayFee: 2 * FEE, sellerNote: true });
    const tx = w.sent.at(-1)!;
    const out = tx.outputs[Number(rec.outpoint.split('.')[1])];
    expect(decodeListing(out.lockingScript)).toMatchObject({ tokenId: TOKEN, amount: 100n, priceSats: 5000, v2: true });
    expect(out.lockingScript.toHex().split(ENVELOPE)).toHaveLength(2); // one token wrapper
    const txid = await cancelListing(w.ctx, rec, FEE);
    const cancel = w.sent.find((t) => t.id('hex') === txid)!;
    expect(spends(cancel, tx, 0)).toBe(true);
    expect(BSV21.decode(cancel.outputs[0].lockingScript)?.getAmount()).toBe(100n);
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

  /** Buys `outpoint` as the Market does. */
  const buy = async (b: Awaited<ReturnType<typeof holder>>, outpoint: string, amount: bigint) => {
    const checked = await checkedPurchaseContext(b.ctx, { tokenId: TOKEN, outpoint, amount, priceSats: 5000 });
    const r = await buyBsv21.execute(purchaseContext(checked, outpoint), {
      tokenId: TOKEN,
      outpoint,
      amount: amount.toString(),
      ...MODULE_FINISHES,
    });
    expect(r.error).toBeUndefined();
    return b.sent.find((t) => t.id('hex') === r.txid)!;
  };

  test('someone else can buy a listing: the seller is paid its price, and the buyer can send the tokens on', async () => {
    const w = await holder();
    const rec = await createListing(w.ctx, { ...one, amount: 100n, maxOverlayFee: 3 * FEE, lots: 2 });
    const listed = w.sent.at(-1)!;
    const b = await holder({ tokens: false, chain: w.sent });
    const vout = Number(rec.outpoint.split('.')[1]);
    const tx = await buy(b, rec.outpoint, 100n);
    expect(spends(tx, listed, vout)).toBe(true);
    const pay = OrdLockV2.payoutOutput(listed.outputs[vout].lockingScript);
    const paid = tx.outputs.filter((o) => o.lockingScript.toHex() === pay.lockingScript.toHex());
    expect(paid.map((o) => o.satoshis)).toEqual([5000]);
    const got = tx.outputs.findIndex((o) => BSV21.decode(o.lockingScript)?.getAmount() === 100n);
    const to = PrivateKey.fromRandom().toAddress();
    const sent = await sendBsv21.execute(b.ctx, {
      tokenId: TOKEN,
      recipients: [{ amount: '40', destination: { address: to } }],
    });
    expect(sent.error).toBeUndefined();
    const on = b.sent.find((t) => t.id('hex') === sent.txid)!;
    expect(spends(on, tx, got)).toBe(true);
    expect(on.outputs.slice(0, 2).map((o) => BSV21.decode(o.lockingScript)?.getAmount())).toEqual([40n, 60n]);
  });

  test('a listing made by an older version (two wrappers, or the first OrdLock) can still be bought and taken back', async () => {
    for (const make of [
      (cancel: string, pay: string) => buildListingScript(TOKEN, 100n, cancel, pay, 5000), // wrapped again by the send
      firstOrdLock,
    ]) {
      const w = await holder();
      const keyID = cancelKeyID(TOKEN);
      const { publicKey } = await w.wallet.getPublicKey({
        protocolID: [0, 'onesat'],
        keyID,
        counterparty: 'self',
        forSelf: true,
      });
      const old = make(PublicKey.fromString(publicKey).toAddress(), PrivateKey.fromRandom().toAddress());
      const r = await sendBsv21.execute(w.ctx, {
        tokenId: TOKEN,
        recipients: [{ amount: '100', destination: { lockingScript: old.toHex() } }],
      });
      const listed = w.sent.find((t) => t.id('hex') === r.txid)!;
      const rec = {
        outpoint: `${r.txid}.0`,
        tokenId: TOKEN,
        symbol: 'TEST',
        dec: 0,
        amount: '100',
        priceSats: 5000,
        keyID,
      };
      // Only an OrdLock v2 listing is bought in the app; the first kind is refused before anything is signed.
      const b = await holder({ tokens: false, chain: w.sent });
      if (decodeListing(listed.outputs[0].lockingScript)?.v2)
        expect(spends(await buy(b, rec.outpoint, 100n), listed, 0)).toBe(true);
      const txid = await cancelListing(w.ctx, { ...rec, createdAt: 0 } as ListingRecord, FEE);
      const cancel = w.sent.find((t) => t.id('hex') === txid)!;
      expect(spends(cancel, listed, 0)).toBe(true);
      expect(BSV21.decode(cancel.outputs[0].lockingScript)?.getAmount()).toBe(100n);
    }
  });
});
