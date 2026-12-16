/**
 * Private offers on the phone (owner, 5 Dec 2026). THESE TESTS GUARD A MONEY PATH (money-paths.txt):
 *  - the seller half: one input, signed SINGLE|ANYONECANPAY|FORKID, nothing broadcast;
 *  - the buyer's checks (price, amount, token id, contract hash, expiry) run before the sheet and before any spend;
 *  - nothing is built or broadcast before the buyer's tap on the sheet;
 *  - Withdraw spends the held (reserved) outpoint back to this wallet, so the old seller half is dead.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import {
  Beef,
  LockingScript,
  P2PKH,
  PrivateKey,
  ProtoWallet,
  PublicKey,
  Spend,
  Transaction,
  TransactionSignature,
  UnlockingScript,
  Utils,
  type WalletProtocol,
} from '@bsv/sdk';
import { tokenAmountOf, tokenReceiveScript, verifyOffer, type SwapOffer, type SwapTerms } from './swap';
import type { SwapReservation, SwapSheet } from './swapActions';

// The operator pause reads STATUS_URL: answer "nothing paused" (no module mock, see swapSetAside.test.ts).
const { STATUS_URL, resetKillSwitchCache } = await import('../../config/killSwitch');
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  resetKillSwitchCache();
});
beforeEach(() => {
  globalThis.fetch = (async (u: string | URL | Request) => {
    if (String(u instanceof Request ? u.url : u) === STATUS_URL) return new Response(JSON.stringify({ paused: [] }));
    throw new Error('no network in tests');
  }) as typeof fetch;
  resetKillSwitchCache();
});

const {
  offerSwap,
  acceptSwap,
  withdrawSwap,
  withdrawFee,
  releaseSwap,
  releaseExpired,
  withdrawProof,
  _resetSetAsides,
  setAsideTiming,
  WITHDRAW_OFFER_LABEL,
  WITHDRAW_FEE_ROSE,
  WITHDRAW_FEE_UNCONFIRMED,
} = await import('./swapActions');
const { deriveFeeAddress } = await import('../../tokens/indexFund');
const { MAX_OVERLAY_FEE_PER_OUTPUT, OVERLAY_FEE_REFUSAL } = await import('../../wallet/send/tokenFee');
const {
  WITHDRAW_SIGN_PROTOCOL,
  WITHDRAW_SIGN_KEY_ID,
  PRIVATE_OFFER_WITHDRAW,
  confirmedWithdrawFee,
  withdrawProofMessage,
  withdrawRequest,
} = await import('../../../services/swapAction');
const { runSiteSwap } = await import('../../../services/swapSite');

const TOKEN = `${'cd'.repeat(32)}_0`;
const RATE = 50;
const NOW = 1_800_000_000_000;
const SIGHASH_SWAP =
  TransactionSignature.SIGHASH_SINGLE | TransactionSignature.SIGHASH_ANYONECANPAY | TransactionSignature.SIGHASH_FORKID;
const quote = { rate: RATE, source: 'test' };
const termsFor = (o: Partial<SwapTerms> = {}): SwapTerms => ({
  ref: 'deal-1',
  docHash: 'ab'.repeat(32),
  tokenId: TOKEN,
  amount: '100',
  priceSats: 1000,
  ...o,
});

/** Any call to these fails the test: the step under test must never build or broadcast a transaction. */
const noSpend = (log: string[]) => ({
  createAction: async () => {
    log.push('createAction');
    throw new Error('createAction must not be called');
  },
  signAction: async () => {
    log.push('signAction');
    throw new Error('signAction must not be called');
  },
  internalizeAction: async () => {
    log.push('internalizeAction');
    throw new Error('internalizeAction must not be called');
  },
});

// ─── Seller ───────────────────────────────────────────────────────────────────────────────────────────────────────

const sellerWallet = new ProtoWallet(PrivateKey.fromRandom());

/** The seller's wallet: a set-aside send (stubbed) gives an output of exactly the amount, at the set-aside key. */
const sellerCtx = (log: string[], relinquished: string[]) =>
  ({
    wallet: {
      ...noSpend(log),
      getPublicKey: (a: Parameters<ProtoWallet['getPublicKey']>[0]) => sellerWallet.getPublicKey(a),
      listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
      createSignature: async (a: Parameters<ProtoWallet['createSignature']>[0]) => {
        log.push('createSignature');
        return sellerWallet.createSignature(a);
      },
      relinquishOutput: async (a: { output: string }) => (relinquished.push(a.output), { relinquished: true }),
    },
    services: {
      bsv21: {
        getTokenDetails: async () => ({ status: { is_active: true, fee_per_output: 0 }, token: { sym: 'T', dec: 0 } }),
        getOutputStatus: async () => [],
      },
    },
  }) as unknown as OneSatContext;

const send = {
  execute: async (_ctx: unknown, input: { recipients: { destination: { lockingScript: string } }[] }) => {
    // The set-aside output pays the destination offerSwap asked for (its P2PKH, under the token envelope).
    const pkh = LockingScript.fromHex(input.recipients[0].destination.lockingScript).chunks[2].data!;
    const to = Utils.toBase58Check(pkh, [0]);
    const tx = new Transaction();
    tx.addOutput({ lockingScript: tokenReceiveScript(TOKEN, 900n, PrivateKey.fromRandom().toAddress()), satoshis: 1 });
    tx.addOutput({ lockingScript: tokenReceiveScript(TOKEN, 100n, to), satoshis: 1 });
    const beef = new Beef();
    beef.mergeTransaction(tx);
    return { txid: tx.id('hex'), tx: beef.toBinaryAtomic(tx.id('hex')) };
  },
} as never;

const memReservations = () => {
  const m = new Map<string, SwapReservation>();
  const ops: string[] = [];
  return {
    m,
    ops,
    store: {
      list: async () => [...m.values()],
      put: async (r: SwapReservation) => (ops.push(`put:${r.ref}`), void m.set(r.ref, r)),
      drop: async (ref: string) => (ops.push(`drop:${ref}`), void m.delete(ref)),
    },
  };
};

describe('seller: Send offer signs the seller half only', () => {
  beforeEach(() => {
    _resetSetAsides();
    setAsideTiming.pollMs = 1;
  });

  test('one input, signed SINGLE|ANYONECANPAY|FORKID; price at out 0, contract ref at out 1; nothing broadcast', async () => {
    const log: string[] = [];
    const relinquished: string[] = [];
    const res = memReservations();
    const sheets: SwapSheet[] = [];
    const offer = await offerSwap(sellerCtx(log, relinquished), {
      terms: termsFor(),
      quote,
      ask: async (s) => (sheets.push(s), true),
      reservations: res.store,
      now: () => NOW,
      send,
      counterparty: 'bob',
    });
    const partial = Transaction.fromHex(offer.partialTx);
    expect(partial.inputs.length).toBe(1);
    expect(partial.outputs.length).toBe(2);
    expect(partial.outputs[0].satoshis).toBe(1000);
    expect(partial.outputs[1].lockingScript.toHex()).toContain(Utils.toHex(Utils.toArray('bwx-swap', 'utf8')));
    const sig = partial.inputs[0].unlockingScript!.chunks[0].data!;
    expect(sig[sig.length - 1]).toBe(SIGHASH_SWAP);
    expect(SIGHASH_SWAP).toBe(0xc3);
    // The buyer's own verification accepts it (the signature unlocks the tokens).
    expect(() => verifyOffer(offer, termsFor(), RATE, NOW)).not.toThrow();
    // Nothing broadcast or built: signatures only.
    expect(log.every((c) => c === 'createSignature')).toBe(true);
    // The sheet named the buyer; the held output was recorded BEFORE it left the basket.
    expect(sheets[0]).toMatchObject({ side: 'offer', counterparty: 'bob' });
    expect(res.ops).toEqual(['put:deal-1']);
    expect(relinquished).toEqual([res.m.get('deal-1')!.outpoint]);
  });

  test('declined or unanswered: nothing signed, nothing held', async () => {
    for (const answer of [false, 'expired'] as const) {
      const log: string[] = [];
      const res = memReservations();
      await expect(
        offerSwap(sellerCtx(log, []), {
          terms: termsFor({ ref: `deal-${answer}` }),
          quote,
          ask: async () => answer,
          reservations: res.store,
          now: () => NOW,
          send,
        }),
      ).rejects.toThrow();
      expect(log).toEqual([]);
      expect(res.m.size).toBe(0);
    }
  });

  test('bChatX room terms name the buyer: the seller sheet shows them (runSiteSwap)', async () => {
    const sheets: SwapSheet[] = [];
    const r = await runSiteSwap(
      'bwxSwapOffer',
      'https://www.bchatx.com',
      { terms: { ...termsFor({ ref: 'deal-site' }), seller: 'alice', buyer: '$Bob' } },
      async () => ({
        ctx: sellerCtx([], []),
        quote: async () => quote,
        ask: async (s) => (sheets.push(s), false),
        store: { get: async () => undefined, put: async () => undefined, drop: async () => undefined },
      }),
    );
    expect(r).toMatchObject({ success: false, code: 'USER_REFUSED' });
    expect(sheets[0].counterparty).toBe('Bob');
  });
});

// ─── Buyer ────────────────────────────────────────────────────────────────────────────────────────────────────────

const PROTO: WalletProtocol = [1, 'swaptest'];
const heldWallet = new ProtoWallet(PrivateKey.fromRandom());
const buyerWallet = new ProtoWallet(PrivateKey.fromRandom());
const heldPub = async () =>
  (await heldWallet.getPublicKey({ protocolID: PROTO, keyID: 'k1', counterparty: 'self', forSelf: true })).publicKey;

/** A real seller half for `t`, signed by heldWallet. */
const makeOffer = async (t: SwapTerms) => {
  const { buildSellerPartial } = await import('./swap');
  const src = new Transaction();
  src.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 1000 });
  src.addOutput({
    lockingScript: tokenReceiveScript(TOKEN, BigInt(t.amount), PublicKey.fromString(await heldPub()).toAddress()),
    satoshis: 1,
  });
  const partial = await buildSellerPartial({
    sourceTx: src,
    vout: 1,
    terms: t,
    priceSats: t.priceSats!,
    payScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
    sign: async (sighash) => ({
      signature: (
        await heldWallet.createSignature({
          protocolID: PROTO,
          keyID: 'k1',
          counterparty: 'self',
          hashToDirectlySign: sighash,
        })
      ).signature,
      publicKey: await heldPub(),
    }),
  });
  const beef = new Beef();
  beef.mergeRawTx(src.toBinary());
  const offer: SwapOffer = {
    k: 'bwx-swap',
    v: 1,
    terms: t,
    priceSats: t.priceSats!,
    rate: RATE,
    rateSource: 'test',
    partialTx: partial.toHex(),
    tokenBeef: beef.toHex(),
  };
  return offer;
};

const buyerCtx = (log: string[], createAction?: (a: unknown) => Promise<unknown>) =>
  ({
    wallet: {
      ...noSpend(log),
      getPublicKey: (a: Parameters<ProtoWallet['getPublicKey']>[0]) => buyerWallet.getPublicKey(a),
      ...(createAction
        ? {
            createAction: async (a: unknown) => {
              log.push('createAction');
              return createAction(a);
            },
          }
        : {}),
    },
    services: {
      bsv21: {
        getTokenDetails: async () => ({ status: { is_active: true }, token: { sym: 'T', dec: 0 } }),
        getOutputStatus: async (_id: string, ops: string[]) => ops.map((outpoint) => ({ outpoint, state: 'valid' })),
      },
    },
  }) as unknown as OneSatContext;

const memStore = () => {
  const m = new Map<string, { ref: string; state: string }>();
  return {
    m,
    store: {
      get: async (ref: string) => m.get(ref) as never,
      put: async (r: { ref: string; state: string }) => void m.set(r.ref, r),
      drop: async (ref: string) => void m.delete(ref),
    },
  };
};

describe("buyer: the room's terms are checked before the sheet and before any spend", () => {
  const signed = termsFor({ ref: 'deal-b', expiresAt: NOW + 60_000 });
  const cases: [string, Partial<SwapTerms>][] = [
    ['price', { priceSats: 900 }],
    ['amount', { amount: '99' }],
    ['token id', { tokenId: `${'ef'.repeat(32)}_0` }],
    ['contract hash', { docHash: 'cd'.repeat(32) }],
  ];
  for (const [what, change] of cases)
    test(`a different ${what} than the seller signed is refused`, async () => {
      const log: string[] = [];
      const { m, store } = memStore();
      let asked = 0;
      await expect(
        acceptSwap(buyerCtx(log), {
          offer: await makeOffer(signed),
          terms: { ...signed, ...change },
          quote,
          ask: async () => (asked++, true),
          store,
          now: () => NOW,
        }),
      ).rejects.toThrow();
      expect(asked).toBe(0);
      expect(log).toEqual([]);
      expect(m.size).toBe(0);
    });

  test('an expired offer is refused', async () => {
    const log: string[] = [];
    const { m, store } = memStore();
    let asked = 0;
    await expect(
      acceptSwap(buyerCtx(log), {
        offer: await makeOffer(signed),
        terms: signed,
        quote,
        ask: async () => (asked++, true),
        store,
        now: () => NOW + 60_001,
      }),
    ).rejects.toThrow(/expired/i);
    expect(asked).toBe(0);
    expect(log).toEqual([]);
    expect(m.size).toBe(0);
  });

  test("nothing is built or broadcast before the buyer's tap; then ONE createAction, broadcast now", async () => {
    const log: string[] = [];
    const { m, store } = memStore();
    let tap!: (v: boolean) => void;
    let shown!: (s: SwapSheet) => void;
    const sheet = new Promise<SwapSheet>((r) => (shown = r));
    let args: { options?: { acceptDelayedBroadcast?: boolean }; inputs?: unknown[] } | undefined;
    const done = acceptSwap(
      buyerCtx(log, async (a) => ((args = a as typeof args), { txid: 'ef'.repeat(32) })),
      {
        offer: await makeOffer(signed),
        terms: signed,
        quote,
        ask: (s) => (shown(s), new Promise<boolean>((r) => (tap = r))),
        store,
        now: () => NOW,
        counterparty: 'alice',
      },
    );
    const s = await sheet;
    expect(s).toMatchObject({ side: 'accept', counterparty: 'alice', priceSats: 1000 });
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual([]);
    expect(m.size).toBe(0);
    tap(true);
    expect(await done).toEqual({ txid: 'ef'.repeat(32) });
    expect(log).toEqual(['createAction']);
    expect(args?.options?.acceptDelayedBroadcast).toBe(false);
    expect(args?.inputs?.length).toBe(1);
    expect(m.get('deal-b')?.state).toBe('sent');
  });

  test('declined at the sheet: nothing built, nothing recorded', async () => {
    const log: string[] = [];
    const { m, store } = memStore();
    await expect(
      acceptSwap(
        buyerCtx(log, async () => ({ txid: 'ef'.repeat(32) })),
        {
          offer: await makeOffer(signed),
          terms: signed,
          quote,
          ask: async () => false,
          store,
          now: () => NOW,
        },
      ),
    ).rejects.toThrow('you declined');
    expect(log).toEqual([]);
    expect(m.size).toBe(0);
  });
});

// ─── Withdraw ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A held (reserved) output of exactly 100 tokens, locked to heldWallet's PROTO/k1 key, as offerSwap records it. */
const heldReservation = async (ref = 'deal-w') => {
  const src = new Transaction();
  src.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 500 });
  src.addOutput({
    lockingScript: tokenReceiveScript(TOKEN, 100n, PublicKey.fromString(await heldPub()).toAddress()),
    satoshis: 1,
  });
  const beef = new Beef();
  beef.mergeTransaction(src);
  const r: SwapReservation = {
    ref,
    outpoint: `${src.id('hex')}.1`,
    tokenId: TOKEN,
    beef: Utils.toHex(beef.toBinaryAtomic(src.id('hex'))),
    ci: JSON.stringify({ protocolID: PROTO, keyID: 'k1', counterparty: 'self' }),
    expiresAt: NOW + 60_000,
    at: NOW,
  };
  return { r, src };
};

type CreateArgs = {
  inputBEEF: number[];
  inputs: { outpoint: string; unlockingScriptLength: number }[];
  outputs: { lockingScript: string; satoshis: number; basket?: string; customInstructions?: string }[];
  options: { signAndProcess?: boolean; randomizeOutputs?: boolean };
};

/**
 * A wallet that builds the withdraw like wallet-toolbox: the caller's input first, a funding coin second, the
 * caller's outputs then change; signAction checks the unlocking script really spends the held token output.
 */
const withdrawCtx = (o: {
  state?: string;
  log: string[];
  /** The indexer's fee fields for the token (none by default). */
  fee?: { fee_address?: string; fee_per_output?: number };
  signAction?: (a: { reference: string; spends: Record<number, { unlockingScript: string }> }) => Promise<unknown>;
}) => {
  const seen: { create?: CreateArgs; spends?: Record<number, { unlockingScript: string }>; submitted: number } = {
    submitted: 0,
  };
  let built: Transaction | undefined;
  const ctx = {
    wallet: {
      getPublicKey: (a: Parameters<ProtoWallet['getPublicKey']>[0]) => heldWallet.getPublicKey(a),
      createSignature: (a: Parameters<ProtoWallet['createSignature']>[0]) => heldWallet.createSignature(a),
      createAction: async (a: CreateArgs) => {
        o.log.push('createAction');
        seen.create = a;
        const src = Transaction.fromAtomicBEEF(a.inputBEEF);
        const [, vout] = a.inputs[0].outpoint.split('.');
        const fund = new Transaction();
        fund.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 5000 });
        const real = new Transaction();
        // Unsigned, as the toolbox hands it back: empty unlocking scripts until signAction.
        real.addInput({
          sourceTransaction: src,
          sourceOutputIndex: Number(vout),
          sequence: 0xffffffff,
          unlockingScript: new UnlockingScript(),
        });
        real.addInput({
          sourceTransaction: fund,
          sourceOutputIndex: 0,
          sequence: 0xffffffff,
          unlockingScript: new UnlockingScript(),
        });
        for (const out of a.outputs)
          real.addOutput({ lockingScript: LockingScript.fromHex(out.lockingScript), satoshis: out.satoshis });
        real.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 4000 });
        built = real;
        const beef = new Beef();
        beef.mergeTransaction(real);
        return { signableTransaction: { reference: 'wd-ref', tx: beef.toBinaryAtomic(real.id('hex')) } };
      },
      signAction:
        o.signAction ??
        (async (a: { reference: string; spends: Record<number, { unlockingScript: string }> }) => {
          o.log.push('signAction');
          seen.spends = a.spends;
          return { txid: 'aa'.repeat(32), tx: [1, 2, 3] };
        }),
      abortAction: async () => (o.log.push('abortAction'), { aborted: true }),
    },
    services: {
      bsv21: {
        getTokenDetails: async () => ({ status: { is_active: true, ...o.fee }, token: { sym: 'T', dec: 0 } }),
        getOutputStatus: async (_id: string, ops: string[]) =>
          ops.map((outpoint) => ({ outpoint, state: o.state ?? 'valid' })),
      },
      overlay: { submitBsv21: async () => void seen.submitted++ },
    },
  } as unknown as OneSatContext;
  return { ctx, seen, built: () => built! };
};

describe('Withdraw offer spends the held output back to this wallet', () => {
  test('the label says what it does', () => {
    expect(WITHDRAW_OFFER_LABEL).toBe("Withdraw offer (moves the tokens back to you so the old offer can't be used)");
  });

  test('spends exactly the reserved outpoint, all its tokens back to a key of ours, signed so it validates', async () => {
    const log: string[] = [];
    const { r, src } = await heldReservation();
    const res = memReservations();
    await res.store.put(r);
    const w = withdrawCtx({ log });
    const out = await withdrawSwap(w.ctx, res.store, r.ref, 0);
    expect(out).toMatchObject({ withdrawn: true, txid: 'aa'.repeat(32) });
    expect(log).toEqual(['createAction', 'signAction']);
    // The room notice is signed by this wallet's identity key (the contract's sellerKey), the way bit-sign checks it.
    const sellerKey = (await heldWallet.getPublicKey({ identityKey: true })).publicKey;
    expect(
      await bitsignVerifyWithdrawProof({
        sellerKey,
        ref: r.ref,
        txid: 'aa'.repeat(32),
        signature: (out as { signature?: string }).signature,
      }),
    ).toEqual({ ok: true });
    // The held outpoint is the (only) caller input, built but not signed or sent by createAction.
    expect(w.seen.create!.inputs).toEqual([
      expect.objectContaining({ outpoint: r.outpoint, unlockingScriptLength: 108 }),
    ]);
    expect(w.seen.create!.options).toMatchObject({ signAndProcess: false, randomizeOutputs: false });
    // Out 0: all 100 tokens, to this wallet's own withdraw key for the contract, in the token basket.
    const back = w.seen.create!.outputs[0];
    expect(tokenAmountOf(LockingScript.fromHex(back.lockingScript), 'x_0')).toMatchObject({
      id: TOKEN,
      amount: 100n,
    });
    expect(back.basket).toBe('bsv21');
    expect(JSON.parse(back.customInstructions!)).toMatchObject({ keyID: `${TOKEN}-withdraw-${r.ref}` });
    // The unlocking script really spends the held token output (input 0), SIGHASH_ALL|FORKID.
    const tx = w.built();
    const unlock = UnlockingScript.fromHex(w.seen.spends![0].unlockingScript);
    const sig = unlock.chunks[0].data!;
    expect(sig[sig.length - 1]).toBe(TransactionSignature.SIGHASH_ALL | TransactionSignature.SIGHASH_FORKID);
    const ok = new Spend({
      sourceTXID: src.id('hex'),
      sourceOutputIndex: 1,
      sourceSatoshis: 1,
      lockingScript: src.outputs[1].lockingScript,
      transactionVersion: tx.version,
      otherInputs: [tx.inputs[1]],
      outputs: tx.outputs,
      inputIndex: 0,
      unlockingScript: unlock,
      inputSequence: 0xffffffff,
      lockTime: tx.lockTime,
    }).validate();
    expect(ok).toBe(true);
    // Done: the reservation is gone and the tokens are told to the indexer.
    expect(res.m.size).toBe(0);
    expect(w.seen.submitted).toBe(1);
  });

  test('b-Aware 881: the indexer fee is shown before, paid at most as shown, and refused above the cap', async () => {
    const fee = { fee_address: deriveFeeAddress(TOKEN)!, fee_per_output: 1000 };
    // Control: the fee the confirm step reads is the one paid, to the token's own fee address.
    {
      const { r } = await heldReservation('deal-fee-ok');
      const res = memReservations();
      await res.store.put(r);
      const w = withdrawCtx({ log: [], fee });
      expect(await withdrawFee(w.ctx, res.store, r.ref)).toBe(1000);
      expect(await withdrawFee(w.ctx, res.store, 'not-held')).toBeNull();
      await withdrawSwap(w.ctx, res.store, r.ref, 1000);
      const paid = w.seen.create!.outputs.filter((o) => o.outputDescription === 'Overlay processing fee');
      expect(paid).toEqual([
        expect.objectContaining({ satoshis: 1000, lockingScript: new P2PKH().lock(fee.fee_address).toHex() }),
      ]);
    }
    // The fee went up after the person confirmed 500: refused before anything is built.
    {
      const { r } = await heldReservation('deal-fee-rose');
      const res = memReservations();
      await res.store.put(r);
      const log: string[] = [];
      await expect(withdrawSwap(withdrawCtx({ log, fee }).ctx, res.store, r.ref, 500)).rejects.toThrow(
        WITHDRAW_FEE_ROSE,
      );
      expect(log).toEqual([]);
      expect(res.m.size).toBe(1);
    }
    // Above the cap: refused whatever was confirmed (before, it was paid uncapped).
    {
      const { r } = await heldReservation('deal-fee-cap');
      const res = memReservations();
      await res.store.put(r);
      const log: string[] = [];
      const big = { ...fee, fee_per_output: MAX_OVERLAY_FEE_PER_OUTPUT + 1 };
      await expect(
        withdrawSwap(withdrawCtx({ log, fee: big }).ctx, res.store, r.ref, big.fee_per_output),
      ).rejects.toThrow(OVERLAY_FEE_REFUSAL);
      await expect(withdrawFee(withdrawCtx({ log, fee: big }).ctx, res.store, r.ref)).rejects.toThrow(
        OVERLAY_FEE_REFUSAL,
      );
      expect(log).toEqual([]);
    }
  });

  // b-Aware 15 Dec 2026: a fee the person was never shown is never paid.
  test('fee unknown: the banner sends no Withdraw, and the wallet refuses one without a confirmed fee', async () => {
    // The confirm step could not read the fee: no message at all (Withdraw is blocked behind Try again).
    expect(withdrawRequest('deal-x', null)).toBeNull();
    expect(withdrawRequest('deal-x', 0)).toEqual({ action: PRIVATE_OFFER_WITHDRAW, ref: 'deal-x', maxFeeSats: 0 });
    expect(withdrawRequest('deal-x', 1000)).toEqual({
      action: PRIVATE_OFFER_WITHDRAW,
      ref: 'deal-x',
      maxFeeSats: 1000,
    });
    // What the background accepts as the confirmed fee: whole sats ≥ 0 only; anything else is no fee confirmed.
    for (const v of [undefined, null, NaN, -1, 1.5, '1000', Infinity]) expect(confirmedWithdrawFee(v)).toBeNull();
    expect(confirmedWithdrawFee(0)).toBe(0);
    // The action itself: no usable cap is refused before anything is read or built.
    const fee = { fee_address: deriveFeeAddress(TOKEN)!, fee_per_output: 1000 };
    for (const bad of [NaN, -1, 0.5, undefined as unknown as number]) {
      const { r } = await heldReservation('deal-fee-unknown');
      const res = memReservations();
      await res.store.put(r);
      const log: string[] = [];
      await expect(withdrawSwap(withdrawCtx({ log, fee }).ctx, res.store, r.ref, bad)).rejects.toThrow(
        WITHDRAW_FEE_UNCONFIRMED,
      );
      expect(log).toEqual([]);
      expect(res.m.size).toBe(1);
    }
    // A cap of 0 pays no indexer fee: a token that charges one is refused, nothing built.
    {
      const { r } = await heldReservation('deal-fee-zero');
      const res = memReservations();
      await res.store.put(r);
      const log: string[] = [];
      await expect(withdrawSwap(withdrawCtx({ log, fee }).ctx, res.store, r.ref, 0)).rejects.toThrow(WITHDRAW_FEE_ROSE);
      expect(log).toEqual([]);
    }
  });

  test('the old seller half can no longer complete: its input is the outpoint the withdraw spent', async () => {
    const { r } = await heldReservation('deal-old');
    const res = memReservations();
    await res.store.put(r);
    const w = withdrawCtx({ log: [] });
    await withdrawSwap(w.ctx, res.store, r.ref, 0);
    const [txid, vout] = r.outpoint.split('.');
    const spent = w.built().inputs[0];
    expect(spent.sourceTransaction!.id('hex')).toBe(txid);
    expect(spent.sourceOutputIndex).toBe(Number(vout));
  });

  test('already taken by the buyer (spent): no transaction, the reservation just ends', async () => {
    const log: string[] = [];
    const { r } = await heldReservation();
    const res = memReservations();
    await res.store.put(r);
    expect(await withdrawSwap(withdrawCtx({ log, state: 'spent' }).ctx, res.store, r.ref, 0)).toEqual({
      withdrawn: false,
      alreadyCompleted: true,
    });
    expect(log).toEqual([]);
    expect(res.m.size).toBe(0);
  });

  test('indexer unsure (queued / unknown): refused, nothing built, reservation kept', async () => {
    for (const state of ['queued', 'unknown']) {
      const log: string[] = [];
      const { r } = await heldReservation();
      const res = memReservations();
      await res.store.put(r);
      await expect(withdrawSwap(withdrawCtx({ log, state }).ctx, res.store, r.ref, 0)).rejects.toThrow();
      expect(log).toEqual([]);
      expect(res.m.size).toBe(1);
    }
  });

  test('a sign step refused before broadcast: the action is aborted and the reservation kept for a retry', async () => {
    const log: string[] = [];
    const { r } = await heldReservation();
    const res = memReservations();
    await res.store.put(r);
    const w = withdrawCtx({
      log,
      signAction: async () => {
        log.push('signAction');
        throw Object.assign(new Error('invalid'), { code: 'WERR_INVALID_PARAMETER' });
      },
    });
    await expect(withdrawSwap(w.ctx, res.store, r.ref, 0)).rejects.toThrow('invalid');
    expect(log).toEqual(['createAction', 'signAction', 'abortAction']);
    expect(res.m.size).toBe(1);
  });

  test('a failure that may have broadcast is NOT aborted (its coins may be spent); reservation kept', async () => {
    const log: string[] = [];
    const { r } = await heldReservation();
    const res = memReservations();
    await res.store.put(r);
    const w = withdrawCtx({
      log,
      signAction: async () => {
        log.push('signAction');
        throw new Error('network timeout while broadcasting');
      },
    });
    await expect(withdrawSwap(w.ctx, res.store, r.ref, 0)).rejects.toThrow('broadcasting');
    expect(log).toEqual(['createAction', 'signAction']);
    expect(res.m.size).toBe(1);
  });

  test('a record whose tokens do not match its outpoint is refused before anything is built', async () => {
    const log: string[] = [];
    const { r } = await heldReservation();
    const res = memReservations();
    await res.store.put({ ...r, tokenId: `${'ef'.repeat(32)}_0` });
    await expect(withdrawSwap(withdrawCtx({ log }).ctx, res.store, r.ref, 0)).rejects.toThrow(/does not match/);
    expect(log).toEqual([]);
  });

  test('signing the room notice fails: the withdraw still stands, just without a notice', async () => {
    const { r } = await heldReservation('deal-nosig');
    const res = memReservations();
    await res.store.put(r);
    const w = withdrawCtx({ log: [] });
    const wallet = (w.ctx as unknown as { wallet: Record<string, unknown> }).wallet;
    const real = wallet.createSignature as (a: { protocolID: WalletProtocol }) => Promise<unknown>;
    wallet.createSignature = async (a: { protocolID: WalletProtocol }) => {
      if (a.protocolID[1] === WITHDRAW_SIGN_PROTOCOL[1]) throw new Error('locked');
      return real(a);
    };
    expect(await withdrawSwap(w.ctx, res.store, r.ref, 0)).toEqual({ withdrawn: true, txid: 'aa'.repeat(32) });
    expect(res.m.size).toBe(0);
  });

  test('an unknown ref withdraws nothing', async () => {
    const log: string[] = [];
    const res = memReservations();
    expect(await withdrawSwap(withdrawCtx({ log }).ctx, res.store, 'nope', 0)).toEqual({
      withdrawn: false,
      alreadyCompleted: false,
    });
    expect(log).toEqual([]);
  });
});

describe('b-Aware 933: a rejected, countered or expired offer is spent back, not just put back in the basket', () => {
  test('the room voids an offer: one spend of exactly the held outpoint, back to this wallet, then forgotten', async () => {
    const log: string[] = [];
    const { r } = await heldReservation('deal-933-reject');
    const res = memReservations();
    await res.store.put(r);
    const w = withdrawCtx({ log });
    expect(await releaseSwap(w.ctx, res.store, r.ref)).toBe(true);
    expect(log).toEqual(['createAction', 'signAction']);
    expect(w.seen.create!.inputs).toEqual([expect.objectContaining({ outpoint: r.outpoint })]);
    expect(w.seen.create!.outputs[0].basket).toBe('bsv21');
    expect(res.m.size).toBe(0);
  });

  test('through the bChatX release action too', async () => {
    const log: string[] = [];
    const { r } = await heldReservation('deal-933-site');
    const res = memReservations();
    await res.store.put(r);
    const w = withdrawCtx({ log });
    const out = await runSiteSwap(
      'bwxSwapRelease',
      'https://www.bchatx.com',
      { ref: r.ref },
      async () => ({ ctx: w.ctx, reservations: res.store }) as never,
    );
    expect(out).toEqual({ success: true, data: { released: true } });
    expect(log).toEqual(['createAction', 'signAction']);
    expect(res.m.size).toBe(0);
  });

  test('pays the indexer fee up to the cap, and nothing above it (the offer stays held)', async () => {
    const fee = { fee_address: deriveFeeAddress(TOKEN)!, fee_per_output: 1000 };
    {
      const { r } = await heldReservation('deal-933-fee');
      const res = memReservations();
      await res.store.put(r);
      const w = withdrawCtx({ log: [], fee });
      expect(await releaseSwap(w.ctx, res.store, r.ref)).toBe(true);
      const paid = w.seen.create!.outputs.filter((o) => o.satoshis === 1000);
      expect(paid).toHaveLength(1);
    }
    {
      const { r } = await heldReservation('deal-933-cap');
      const res = memReservations();
      await res.store.put(r);
      const log: string[] = [];
      const big = { ...fee, fee_per_output: MAX_OVERLAY_FEE_PER_OUTPUT + 1 };
      expect(await releaseSwap(withdrawCtx({ log, fee: big }).ctx, res.store, r.ref)).toBe(false);
      expect(log).toEqual([]);
      expect(res.m.size).toBe(1);
    }
  });

  test('the buyer already completed it: nothing is spent and the hold ends', async () => {
    const log: string[] = [];
    const { r } = await heldReservation('deal-933-done');
    const res = memReservations();
    await res.store.put(r);
    expect(await releaseSwap(withdrawCtx({ log, state: 'spent' }).ctx, res.store, r.ref)).toBe(true);
    expect(log).toEqual([]);
    expect(res.m.size).toBe(0);
  });

  test('a failed spend keeps the offer held for Withdraw or the expiry sweep, and does not throw', async () => {
    const log: string[] = [];
    const { r } = await heldReservation('deal-933-fail');
    const res = memReservations();
    await res.store.put(r);
    const w = withdrawCtx({
      log,
      signAction: async () => {
        log.push('signAction');
        throw new Error('network timeout while broadcasting');
      },
    });
    expect(await releaseSwap(w.ctx, res.store, r.ref)).toBe(false);
    expect(res.m.size).toBe(1);
  });

  test('expired offers are spent back; live ones are left alone', async () => {
    const log: string[] = [];
    const old = (await heldReservation('deal-933-old')).r;
    const live = (await heldReservation('deal-933-live')).r;
    const res = memReservations();
    await res.store.put({ ...old, expiresAt: NOW - 1 });
    await res.store.put(live);
    await releaseExpired(withdrawCtx({ log }).ctx, res.store, NOW);
    expect(log).toEqual(['createAction', 'signAction']);
    expect([...res.m.keys()]).toEqual(['deal-933-live']);
  });
});

/**
 * bit-sign #846 lib/offer-withdraw.ts verifyWithdrawProof, copied verbatim in behaviour (origin/cto/private-offer-paymail,
 * 5 Dec 2026): the wallet's notice must pass exactly these rules.
 */
async function bitsignVerifyWithdrawProof(i: {
  sellerKey: string;
  ref: string;
  txid: string;
  signature: unknown;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = String(i.sellerKey || '').toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(key)) return { ok: false, error: 'no seller key' };
  if (!/^[\w.:-]{1,100}$/.test(String(i.ref || ''))) return { ok: false, error: 'ref missing' };
  if (!/^[0-9a-f]{64}$/.test(String(i.txid || '').toLowerCase())) return { ok: false, error: 'txid' };
  const sig = typeof i.signature === 'string' ? i.signature.trim() : '';
  if (!/^[0-9a-f]{16,200}$/i.test(sig)) return { ok: false, error: 'not signed' };
  const bitsignMessage = ['bwx-offer', 'v1', 'withdrawn', `ref=${i.ref}`, `txid=${String(i.txid).toLowerCase()}`].join(
    '|',
  );
  try {
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(bitsignMessage, 'utf8'),
      signature: Utils.toArray(sig, 'hex'),
      protocolID: [2, 'bwx offer withdraw'],
      keyID: '1',
      counterparty: key,
    });
    return valid ? { ok: true } : { ok: false, error: 'not signed' };
  } catch {
    return { ok: false, error: 'not signed' };
  }
}

describe('the room notice matches bit-sign lib/offer-withdraw.ts', () => {
  const seller = new ProtoWallet(PrivateKey.fromHex('11'.repeat(32)));
  const proofCtx = { wallet: seller } as unknown as OneSatContext;
  const TX = 'AB'.repeat(32);

  test('the exact message string', () => {
    expect(WITHDRAW_SIGN_PROTOCOL).toEqual([2, 'bwx offer withdraw']);
    expect(WITHDRAW_SIGN_KEY_ID).toBe('1');
    expect(withdrawProofMessage('deal-1', TX)).toBe(`bwx-offer|v1|withdrawn|ref=deal-1|txid=${'ab'.repeat(32)}`);
  });

  test('a vector: DER hex by the identity key, verified with the contract sellerKey', async () => {
    const sellerKey = (await seller.getPublicKey({ identityKey: true })).publicKey;
    const signature = await withdrawProof(proofCtx, 'deal-1', TX.toLowerCase());
    expect(signature).toMatch(/^30[0-9a-f]+$/);
    expect(await bitsignVerifyWithdrawProof({ sellerKey, ref: 'deal-1', txid: TX, signature })).toEqual({ ok: true });
    // Bound to the ref, the txid and the key.
    expect((await bitsignVerifyWithdrawProof({ sellerKey, ref: 'deal-2', txid: TX, signature })).ok).toBe(false);
    expect((await bitsignVerifyWithdrawProof({ sellerKey, ref: 'deal-1', txid: 'cd'.repeat(32), signature })).ok).toBe(
      false,
    );
    const other = (await new ProtoWallet(PrivateKey.fromRandom()).getPublicKey({ identityKey: true })).publicKey;
    expect((await bitsignVerifyWithdrawProof({ sellerKey: other, ref: 'deal-1', txid: TX, signature })).ok).toBe(false);
  });
});
