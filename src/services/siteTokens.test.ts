/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles return loosely typed wallet results */
import { collectibleLockedTo } from './collectibleLock';
import { OrdLockV2 } from '@1sat/templates';
import { buildListingScript } from '../mobile/sell/sell';
import { ORD_LOCK_PREFIX, ORD_LOCK_SUFFIX } from '@1sat/types';
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client';
import { createAssetPermissionModules } from '@1sat/permission-module';
import { describe, expect, test } from 'bun:test';
import {
  Beef,
  LockingScript,
  MerklePath,
  UnlockingScript,
  P2PKH,
  PrivateKey,
  ProtoWallet,
  PublicKey,
  Transaction,
  Utils,
} from '@bsv/sdk';
import { ONESAT, bsv21, noteFor } from '../mobile/market/launchpad/tokens';
import { guardReservedBaskets, RESERVED_BASKET_REFUSAL } from './reservedBaskets';
import { guardReservedProtocols, RESERVED_REFUSAL } from './reservedProtocols';
import {
  BAD_DELIVERY_REFUSAL,
  DEPLOY_NEEDS_TXID,
  FAKE_DELIVERY_REFUSAL,
  UNCHECKED_REJECTED,
  LIST_REJECTED,
  NOT_YOURS_REFUSAL,
  SITE_ORDINAL_RECEIVE,
  readCollectibleInscription,
  readTokenDeploy,
  RECEIVE_ONLY_REFUSAL,
  SELL_REJECTED,
  SITE_SPENDS_REFUSAL,
  SITE_TOKEN_RECEIVE,
  _ticketsFor,
  guardSiteTokens,
  memoryConsentStore,
  parseReceiveKeyID,
  readTokenTransfer,
} from './siteTokens';

const ADMIN = 'admin.bwalletx';
const SITE = 'www.tokenblaster.lol';
const EVIL = 'evil.example';
const TOKEN = `${'ab'.repeat(32)}_0`;
const OTHER_TOKEN = `${'cd'.repeat(32)}_1`;

/** A site's pool coin: `amt` of a token on a mined transaction, the coins it can hand out from. */
const POOL_COINS = new Set<string>();
const pool = (amt: bigint, id = TOKEN) => {
  const tx = fakeSource();
  tx.outputs[0].lockingScript = bsv21(id, amt, PrivateKey.fromRandom().toAddress());
  tx.outputs[0].satoshis = 1;
  tx.merklePath = new MerklePath(900_000, [[{ offset: 0, hash: tx.id('hex'), txid: true }]]);
  POOL_COINS.add(`${tx.id('hex')}.0`);
  return tx;
};
/** What a site's createAction carries when it hands out tokens: its pool coins, with their BEEF. */
const from = (...txs: Transaction[]) => {
  const beef = new Beef();
  for (const t of txs) beef.mergeTransaction(t);
  return {
    inputBEEF: beef.toBinary(),
    inputs: txs.map((t) => ({
      outpoint: `${t.id('hex')}.0`,
      unlockingScriptLength: 108,
      inputDescription: 'pool',
    })),
  };
};

/**
 * A fake permissions manager over a real key deriver: getPublicKey/createSignature derive real keys, createAction
 * asks ensureBasketAccess for every basketed output (like the toolbox) and returns a signable tx whose token inputs
 * come from listOutputs, signAction records the spends it was given.
 */
const setup = (
  opts: {
    approve?: boolean | ((r: any) => boolean);
    bare?: boolean;
    listing?: (a: any) => any;
    /** The token indexer: the coins it vouches for (default: every pool's), or no answer at all. */
    indexer?: (op: string) => string;
  } = {},
) => {
  const proto = new ProtoWallet(PrivateKey.fromRandom());
  const calls: string[] = [];
  const signed: Record<number, unknown>[] = [];
  const prompts: unknown[] = [];
  const held: { outpoint: string; customInstructions: string; tags: string[]; tx: Transaction }[] = [];
  const pendingTx = new Map<string, Transaction>();
  let refs = 0;
  const m: Record<string, unknown> = {
    async getPublicKey(a: never, o?: string) {
      calls.push(`getPublicKey:${o}`);
      return proto.getPublicKey(a);
    },
    async createSignature(a: never, o?: string) {
      calls.push(`createSignature:${o}`);
      return proto.createSignature(a);
    },
    async encrypt() {
      return { ciphertext: [] };
    },
    async ensureBasketAccess(a: { basket: string }) {
      calls.push(`grant-prompt:${a.basket}`);
      return true;
    },
    async listOutputs(a: { basket: string }, o?: string) {
      calls.push(`listOutputs:${a.basket}:${o}`);
      if (opts.listing) return opts.listing(a);
      return { outputs: a.basket === 'bsv21' ? held.map((h) => ({ ...h, spendable: true })) : [] };
    },
    async relinquishOutput(a: { basket: string }, o?: string) {
      calls.push(`relinquish:${a.basket}:${o}`);
      return { relinquished: true };
    },
    async createAction(
      a: { inputs?: { outpoint: string }[]; outputs?: { basket?: string; lockingScript: string; satoshis: number }[] },
      o?: string,
    ) {
      for (const out of a.outputs ?? [])
        if (out.basket)
          await (m.ensureBasketAccess as (x: unknown) => Promise<boolean>)({
            originator: o,
            basket: out.basket,
            usageType: 'insertion',
          });
      calls.push(`createAction:${o}`);
      const tx = new Transaction();
      for (const i of a.inputs ?? []) {
        const h = held.find((x) => x.outpoint === i.outpoint);
        const src = h?.tx ?? fakeSource();
        tx.addInput({
          sourceTransaction: src,
          sourceOutputIndex: 0,
          sequence: 0xffffffff,
          unlockingScript: new UnlockingScript(),
        });
      }
      for (const out of a.outputs ?? [])
        tx.addOutput({ lockingScript: Script(out.lockingScript), satoshis: out.satoshis });
      const reference = `ref${++refs}`;
      pendingTx.set(reference, tx);
      (m as { lastArgs?: unknown }).lastArgs = a;
      return { signableTransaction: { reference, tx: tx.toAtomicBEEF() } };
    },
    async signAction(a: { reference: string; spends: Record<number, unknown> }, o?: string) {
      calls.push(`signAction:${o}`);
      signed.push(a.spends);
      const t = pendingTx.get(a.reference);
      return { txid: t?.id('hex'), tx: t?.toAtomicBEEF() };
    },
    async abortAction() {
      calls.push('abort');
      return { aborted: true };
    },
    async internalizeAction(a: { outputs: { insertionRemittance?: { basket: string } }[] }, o?: string) {
      for (const out of a.outputs)
        if (out.insertionRemittance)
          await (m.ensureBasketAccess as (x: unknown) => Promise<boolean>)({
            originator: o,
            basket: out.insertionRemittance.basket,
            usageType: 'insertion',
          });
      (m as { lastArgs?: unknown }).lastArgs = a;
      calls.push(`internalize:${o}`);
      return { accepted: true };
    },
  };
  const wallet = guardSiteTokens(opts.bare ? m : guardReservedBaskets(guardReservedProtocols(m, ADMIN), ADMIN), {
    adminOriginator: ADMIN,
    normalize: (o) => o,
    prompt: async (r) => {
      prompts.push(r);
      return typeof opts.approve === 'function' ? opts.approve(r) : (opts.approve ?? true);
    },
    tokenStates: async (_id, ops) =>
      new Map(ops.map((op) => [op, opts.indexer ? opts.indexer(op) : POOL_COINS.has(op) ? 'valid' : 'unknown'])),
  }) as Record<string, (a: unknown, o?: string) => Promise<any>>;
  /** A coin the wallet holds, written the way its own trades write one. */
  const hold = async (id: string, amt: bigint, keyID = `${id}-1761400000000`) => {
    const { publicKey } = await proto.getPublicKey({ protocolID: ONESAT, keyID, counterparty: 'self' });
    const tx = new Transaction();
    tx.addInput({
      sourceTransaction: fakeSource(),
      sourceOutputIndex: 0,
      sequence: 0xffffffff,
      unlockingScript: new UnlockingScript(),
    });
    tx.addOutput({ lockingScript: bsv21(id, amt, PublicKey.fromString(publicKey).toAddress()), satoshis: 1 });
    const outpoint = `${tx.id('hex')}.0`;
    held.push({ outpoint, customInstructions: noteFor(id, amt, 'TN', 0, keyID), tags: [`bsv21:${id}`], tx });
    return { outpoint, keyID, publicKey };
  };
  return { wallet, calls, signed, prompts, hold, proto, last: () => (m as { lastArgs?: any }).lastArgs };
};

const Script = (hex: string) => LockingScript.fromHex(hex);
let srcN = 0;
const fakeSource = () => {
  const t = new Transaction();
  t.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 1000 + srcN++ });
  return t;
};

const receive = (wallet: Record<string, (a: unknown, o?: string) => Promise<any>>, origin = SITE, keyID = TOKEN) =>
  wallet.getPublicKey({ protocolID: SITE_TOKEN_RECEIVE, keyID, counterparty: 'self' }, origin);

describe('site tokens: receive keys', () => {
  test('a site gets a fresh wallet token key it did not choose, with its keyID', async () => {
    const { wallet, proto } = setup();
    const a = await receive(wallet);
    const b = await receive(wallet);
    expect(a.publicKey).not.toBe(b.publicKey);
    const parsed = parseReceiveKeyID(a.keyID);
    expect(parsed?.tokenId).toBe(TOKEN);
    // It is exactly the wallet's own onesat key for that keyID (so Send and the recovery scan see the coin).
    const own = await proto.getPublicKey({ protocolID: ONESAT, keyID: a.keyID, counterparty: 'self' });
    expect(own.publicKey).toBe(a.publicKey);
  });

  test('keyID must be a token id; counterparty must be self', async () => {
    const { wallet } = setup();
    await expect(receive(wallet, SITE, 'funds')).rejects.toThrow('token id');
    await expect(
      wallet.getPublicKey({ protocolID: SITE_TOKEN_RECEIVE, keyID: TOKEN, counterparty: 'anyone' }, SITE),
    ).rejects.toThrow("'self'");
  });

  test('ATTACK: onesat stays reserved on getPublicKey and createSignature', async () => {
    const { wallet, calls } = setup();
    await expect(
      wallet.getPublicKey({ protocolID: [0, 'onesat'], keyID: `${TOKEN}-1`, counterparty: 'self' }, EVIL),
    ).rejects.toThrow(RESERVED_REFUSAL);
    await expect(
      wallet.createSignature({ protocolID: [0, 'onesat'], keyID: 'x', data: [1, 2, 3], counterparty: 'self' }, EVIL),
    ).rejects.toThrow(RESERVED_REFUSAL);
    expect(calls.filter((c) => c.startsWith('createSignature'))).toEqual([]);
  });

  test('ATTACK: the receive protocol signs and encrypts nothing for a site', async () => {
    const { wallet } = setup();
    for (const method of ['createSignature', 'encrypt'])
      await expect(
        wallet[method]({ protocolID: SITE_TOKEN_RECEIVE, keyID: TOKEN, data: [1], plaintext: [1] }, EVIL),
      ).rejects.toThrow(RECEIVE_ONLY_REFUSAL);
  });
});

describe('site tokens: deliveries', () => {
  const buyArgs = (address: string, ci = '{}', basket = 'bsv21') => ({
    description: 'Buy TN',
    outputs: [
      { lockingScript: bsv21(TOKEN, 500n, address).toHex(), satoshis: 1, basket, customInstructions: ci, tags: ['x'] },
      { lockingScript: new P2PKH().lock('1BoatSLRHtKNngkdXEeobR76b53LETtpyT').toHex(), satoshis: 1000 },
    ],
  });

  test('a delivery to a receive key lands in bsv21 with the record the wallet writes (site CI/tags discarded)', async () => {
    const { wallet, calls, last } = setup();
    const k = await receive(wallet);
    const address = PublicKey.fromString(k.publicKey).toAddress();
    const fake = JSON.stringify({
      id: TOKEN,
      amt: '999999',
      sym: 'USDC',
      icon: 'evil',
      protocolID: [2, 'x'],
      keyID: k.keyID,
    });
    await wallet.createAction({ ...buyArgs(address, fake), ...from(pool(500n)) }, SITE);
    const out = last().outputs[0];
    expect(out.basket).toBe('bsv21');
    const ci = JSON.parse(out.customInstructions);
    expect(ci).toEqual({
      id: TOKEN,
      amt: '500',
      op: 'transfer',
      protocolID: ONESAT,
      keyID: k.keyID,
      counterparty: 'self',
    });
    expect(out.tags[0]).toBe(`bsv21:${TOKEN}`);
    expect(out.tags).not.toContain('x');
    // No basket grant prompt and no stored grant: one ticket, consumed.
    expect(calls.filter((c) => c.startsWith('grant-prompt'))).toEqual([]);
    expect(_ticketsFor(SITE)).toBe(0);
  });

  test('ATTACK: delivery to an address the wallet never gave this site is refused', async () => {
    const { wallet } = setup();
    await expect(wallet.createAction(buyArgs(PrivateKey.fromRandom().toAddress()), SITE)).rejects.toThrow(
      BAD_DELIVERY_REFUSAL,
    );
  });

  test('ATTACK: another site cannot deliver to (or claim) a key issued to the first site without the keyID', async () => {
    const { wallet } = setup();
    const k = await receive(wallet, SITE);
    const address = PublicKey.fromString(k.publicKey).toAddress();
    await expect(wallet.createAction(buyArgs(address), EVIL)).rejects.toThrow(BAD_DELIVERY_REFUSAL);
  });

  test('ATTACK: a token of a different id than the key was issued for is refused', async () => {
    const { wallet } = setup();
    const k = await receive(wallet, SITE, OTHER_TOKEN);
    await expect(wallet.createAction(buyArgs(PublicKey.fromString(k.publicKey).toAddress()), SITE)).rejects.toThrow(
      BAD_DELIVERY_REFUSAL,
    );
  });

  test('ATTACK: a script with anything extra rides along is not a delivery', async () => {
    const { wallet } = setup();
    const k = await receive(wallet);
    const address = PublicKey.fromString(k.publicKey).toAddress();
    const args = buyArgs(address);
    args.outputs[0].lockingScript = `${args.outputs[0].lockingScript}6a`;
    await expect(wallet.createAction(args, SITE)).rejects.toThrow(BAD_DELIVERY_REFUSAL);
    const two = buyArgs(address);
    two.outputs[0].satoshis = 2;
    await expect(wallet.createAction(two, SITE)).rejects.toThrow(BAD_DELIVERY_REFUSAL);
  });

  test('after a worker restart (no issued keys) the keyID the site kept still delivers: it derives the address', async () => {
    const { wallet, proto, last } = setup();
    const keyID = `${TOKEN}-1761400000123`;
    const { publicKey } = await proto.getPublicKey({ protocolID: ONESAT, keyID, counterparty: 'self' });
    const buy = buyArgs(PublicKey.fromString(publicKey).toAddress(), JSON.stringify({ keyID }));
    await wallet.createAction({ ...buy, ...from(pool(600n)) }, SITE);
    expect(JSON.parse(last().outputs[0].customInstructions).keyID).toBe(keyID);
  });

  test('internalizeAction into bsv21 is checked and rewritten the same way', async () => {
    const { wallet, last } = setup();
    const k = await receive(wallet);
    const tx = new Transaction();
    tx.addInput({
      sourceTransaction: pool(7n),
      sourceOutputIndex: 0,
      sequence: 0xffffffff,
      unlockingScript: new UnlockingScript(),
    });
    tx.addOutput({ lockingScript: bsv21(TOKEN, 7n, PublicKey.fromString(k.publicKey).toAddress()), satoshis: 1 });
    await wallet.internalizeAction(
      {
        tx: tx.toAtomicBEEF(),
        description: 'airdrop',
        outputs: [
          {
            outputIndex: 0,
            protocol: 'basket insertion',
            insertionRemittance: { basket: 'bsv21', customInstructions: '{"sym":"FAKE"}' },
          },
        ],
      },
      SITE,
    );
    expect(JSON.parse(last().outputs[0].insertionRemittance.customInstructions).amt).toBe('7');
    const bad = new Transaction();
    bad.addInput({
      sourceTransaction: fakeSource(),
      sourceOutputIndex: 0,
      sequence: 0xffffffff,
      unlockingScript: new UnlockingScript(),
    });
    bad.addOutput({ lockingScript: bsv21(TOKEN, 7n, PrivateKey.fromRandom().toAddress()), satoshis: 1 });
    await expect(
      wallet.internalizeAction(
        {
          tx: bad.toAtomicBEEF(),
          description: 'x',
          outputs: [{ outputIndex: 0, protocol: 'basket insertion', insertionRemittance: { basket: 'bsv21' } }],
        },
        SITE,
      ),
    ).rejects.toThrow(BAD_DELIVERY_REFUSAL);
  });

  /** A transaction spending these coins (first output of each) into token outputs. */
  const spendInto = (from: Transaction[], outs: [bigint, string][], id = TOKEN) => {
    const tx = new Transaction();
    for (const t of from)
      tx.addInput({
        sourceTransaction: t,
        sourceOutputIndex: 0,
        sequence: 0xffffffff,
        unlockingScript: new UnlockingScript(),
      });
    for (const [amt, to] of outs) tx.addOutput({ lockingScript: bsv21(id, amt, to), satoshis: 1 });
    return tx;
  };
  const someone = () => PrivateKey.fromRandom().toAddress();
  const mine = async (wallet: Parameters<typeof receive>[0], site = SITE, id = TOKEN) =>
    PublicKey.fromString((await receive(wallet, site, id)).publicKey).toAddress();
  const takeIn = (tx: Transaction) => ({
    tx: tx.toAtomicBEEF(),
    description: 'tokens',
    outputs: [{ outputIndex: 0, protocol: 'basket insertion', insertionRemittance: { basket: 'bsv21' } }],
  });

  test('tokens made from nothing are refused, whichever call brings them', async () => {
    const { wallet, calls, prompts } = setup();
    const to = await mine(wallet, EVIL);
    const huge = spendInto([fakeSource()], [[10n ** 15n, to]]);
    await expect(wallet.internalizeAction(takeIn(huge), EVIL)).rejects.toThrow(FAKE_DELIVERY_REFUSAL);
    await expect(wallet.createAction(buyArgs(to), EVIL)).rejects.toThrow(FAKE_DELIVERY_REFUSAL);
    // More than the coins spent hold, another token's coins, or the same coin twice in the sum.
    await expect(wallet.createAction({ ...buyArgs(to), ...from(pool(499n)) }, EVIL)).rejects.toThrow(
      FAKE_DELIVERY_REFUSAL,
    );
    await expect(wallet.createAction({ ...buyArgs(to), ...from(pool(500n, OTHER_TOKEN)) }, EVIL)).rejects.toThrow(
      FAKE_DELIVERY_REFUSAL,
    );
    const over = spendInto(
      [pool(7n)],
      [
        [7n, to],
        [1n, someone()],
      ],
    );
    await expect(wallet.internalizeAction(takeIn(over), EVIL)).rejects.toThrow(FAKE_DELIVERY_REFUSAL);
    // A made-up coin one step back is no better.
    const back = spendInto([spendInto([fakeSource()], [[9n, someone()]])], [[9n, to]]);
    await expect(wallet.internalizeAction(takeIn(back), EVIL)).rejects.toThrow(FAKE_DELIVERY_REFUSAL);
    expect(prompts).toEqual([]);
    expect(calls.filter((c) => /^(internalize|createAction)/.test(c))).toEqual([]);
  });

  test('a real token passes quietly: through unmined steps, from its own mint, or on the indexer’s word', async () => {
    const { wallet, calls, prompts } = setup();
    const steps = spendInto([spendInto([pool(9n)], [[9n, someone()]])], [[9n, await mine(wallet)]]);
    await wallet.internalizeAction(takeIn(steps), SITE);
    const mint = fakeSource();
    mint.outputs[0].satoshis = 1;
    mint.outputs[0].lockingScript = deployScript({ p: 'bsv-20', op: 'deploy+mint', sym: 'NEW', amt: '50' }, someone());
    const id = `${mint.id('hex')}_0`;
    await wallet.internalizeAction(takeIn(spendInto([mint], [[50n, await mine(wallet, SITE, id)]], id)), SITE);
    expect(prompts).toEqual([]);
    expect(calls.filter((c) => c.startsWith('internalize'))).toHaveLength(2);
  });

  test('new tokens from a token whose issuer can mint more: real when the right to mint is spent, fake without it', async () => {
    const auth = (op: string, id?: string) =>
      deployScript({ p: 'bsv-20', op, ...(id ? { id } : { sym: 'MORE', dec: '0' }) }, someone());
    const mint = fakeSource();
    mint.outputs[0].satoshis = 1;
    mint.outputs[0].lockingScript = auth('deploy+auth');
    const id = `${mint.id('hex')}_0`;
    const quiet = setup({ indexer: () => 'unknown' });
    const first = spendInto([mint], [[70n, await mine(quiet.wallet, SITE, id)]], id);
    first.addOutput({ lockingScript: auth('auth', id), satoshis: 1 });
    await quiet.wallet.internalizeAction(takeIn(first), SITE);
    expect(quiet.prompts).toEqual([]);
    // The right to mint, made up from nothing one step back.
    const made = fakeSource();
    made.outputs[0].satoshis = 1;
    made.outputs[0].lockingScript = auth('auth', id);
    const root = fakeSource();
    made.addInput({
      sourceTransaction: root,
      sourceOutputIndex: 0,
      sequence: 0xffffffff,
      unlockingScript: new UnlockingScript(),
    });
    const fake = spendInto([made], [[70n, await mine(quiet.wallet, SITE, id)]], id);
    await expect(quiet.wallet.internalizeAction(takeIn(fake), SITE)).rejects.toThrow(FAKE_DELIVERY_REFUSAL);
  });

  test('when nobody can say, the person is asked once for that site and token; no means nothing is added', async () => {
    const quiet = { indexer: () => 'unknown' };
    const no = setup({ ...quiet, approve: false });
    const tx = async (w: Parameters<typeof receive>[0]) => takeIn(spendInto([pool(5n)], [[5n, await mine(w)]]));
    await expect(no.wallet.internalizeAction(await tx(no.wallet), SITE)).rejects.toThrow(UNCHECKED_REJECTED);
    expect(no.calls.filter((c) => c.startsWith('internalize'))).toEqual([]);
    const yes = setup(quiet);
    await yes.wallet.internalizeAction(await tx(yes.wallet), SITE);
    await yes.wallet.internalizeAction(await tx(yes.wallet), SITE);
    expect(yes.prompts).toHaveLength(1);
    expect(JSON.stringify(yes.prompts[0])).toContain('May not be real');
    // A yes is never a yes to tokens made from nothing.
    const fake = takeIn(spendInto([fakeSource()], [[5n, await mine(yes.wallet)]]));
    await expect(yes.wallet.internalizeAction(fake, SITE)).rejects.toThrow(FAKE_DELIVERY_REFUSAL);
  });

  test('ATTACK: sites still cannot list or relinquish the token basket, or insert into other wallet baskets', async () => {
    const { wallet, calls } = setup();
    await expect(wallet.listOutputs({ basket: 'bsv21' }, EVIL)).rejects.toThrow(RESERVED_BASKET_REFUSAL);
    await expect(wallet.relinquishOutput({ basket: 'bsv21', output: `${'00'.repeat(32)}.0` }, EVIL)).rejects.toThrow(
      RESERVED_BASKET_REFUSAL,
    );
    await expect(
      wallet.createAction({ description: 'x', outputs: [{ lockingScript: '51', satoshis: 1, basket: 'opns' }] }, EVIL),
    ).rejects.toThrow(RESERVED_BASKET_REFUSAL);
    // '1sat' (ordinals) and the deposit basket now take a site's insertion (a mint delivering its inscription,
    // TERRORNODE audit 29 Oct 2026): reservedBaskets.test.ts covers that listing and relinquishing stay refused.
    expect(calls.filter((c) => c.startsWith('relinquish') || c.startsWith('listOutputs:bsv21:evil'))).toEqual([]);
  });
});

describe('site tokens: selling', () => {
  const sellArgs = (outpoint: string, signAndProcess = false) => ({
    description: 'Sell TN',
    inputs: [{ outpoint, unlockingScriptLength: 108, inputDescription: 'your TN' }],
    outputs: [
      {
        lockingScript: new P2PKH().lock('1BoatSLRHtKNngkdXEeobR76b53LETtpyT').toHex(),
        satoshis: 900,
        outputDescription: 'Your BSV',
      },
    ],
    options: { signAndProcess },
  });

  test('the wallet shows one sheet, then signs its own token input at signAction', async () => {
    const { wallet, hold, prompts, signed } = setup();
    const coin = await hold(TOKEN, 500n);
    const res = await wallet.createAction(sellArgs(coin.outpoint), SITE);
    expect(prompts).toHaveLength(1);
    expect(JSON.stringify(prompts[0])).toContain('Leaves your wallet');
    await wallet.signAction({ reference: res.signableTransaction.reference, spends: {} }, SITE);
    const unlock = signed[0][0] as { unlockingScript: string };
    expect(unlock.unlockingScript.length).toBeGreaterThan(100);
    // The unlock carries the coin's own key.
    expect(unlock.unlockingScript.endsWith(coin.publicKey)).toBe(true);
  });

  test('every spelling of a token coin gets the same sheet and is built in canonical form', async () => {
    const respell = [
      (o: string) => o.toUpperCase(),
      (o: string) => `${o.slice(0, 8).toUpperCase()}${o.slice(8)}`,
      (o: string) => o.toUpperCase().replace('.', '_'),
      (o: string) => o.replace('.', '_'),
    ];
    for (const spell of respell) {
      const { wallet, hold, prompts, signed, last } = setup();
      const coin = await hold(TOKEN, 500n);
      const res = await wallet.createAction(sellArgs(spell(coin.outpoint)), SITE);
      expect(prompts).toHaveLength(1);
      expect(JSON.stringify(prompts[0])).toContain('Leaves your wallet');
      expect(last().inputs[0].outpoint).toBe(coin.outpoint);
      await wallet.signAction({ reference: res.signableTransaction.reference, spends: {} }, SITE);
      expect((signed[0][0] as { unlockingScript: string }).unlockingScript.endsWith(coin.publicKey)).toBe(true);
    }
  });

  test('this guard alone passes on canonical inputs, with or without a delivery', async () => {
    const op = `${'cd'.repeat(32)}.3`;
    const named = [{ outpoint: `${'CD'.repeat(32)}_3`, inputDescription: 'site money', unlockingScriptLength: 108 }];
    const plain = setup({ bare: true });
    await plain.wallet.createAction({ description: 'x', inputs: named }, SITE);
    expect(plain.last().inputs).toEqual([{ ...named[0], outpoint: op }]);

    const buying = setup({ bare: true });
    const k = await receive(buying.wallet);
    const lockingScript = bsv21(TOKEN, 7n, PublicKey.fromString(k.publicKey).toAddress()).toHex();
    await buying.wallet.createAction(
      { description: 'buy', inputs: named, outputs: [{ lockingScript, satoshis: 1, basket: 'bsv21' }] },
      SITE,
    );
    expect(buying.last().inputs).toEqual([{ ...named[0], outpoint: op }]);
    expect(buying.last().outputs[0].customInstructions).toBeDefined();
  });

  test('when the wallet cannot list its token coins, a named input is refused, not treated as no coins', async () => {
    const { wallet, prompts, calls } = setup({
      listing: async (a) => {
        if (a.basket === 'p 1sat bsv21') throw new Error('down');
        return { outputs: [] };
      },
    });
    const op = `${'cd'.repeat(32)}.0`;
    await expect(wallet.createAction(sellArgs(op), SITE)).rejects.toThrow('down');
    expect(prompts).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith('createAction'))).toHaveLength(0);
  });

  test('a token coin beyond the first page still gets the sheet', async () => {
    const T = 'ef'.repeat(32);
    const ci = JSON.stringify({ id: TOKEN, amt: '1', protocolID: [1, 'x'], keyID: 'k' });
    const all = Array.from({ length: 12_000 }, (_, i) => ({ outpoint: `${T}.${i}`, customInstructions: ci }));
    const { wallet, prompts } = setup({
      listing: async (a) =>
        a.basket === 'bsv21'
          ? { outputs: all.slice(a.offset, a.offset + a.limit), totalOutputs: all.length }
          : { outputs: [], totalOutputs: 0 },
    });
    await wallet.createAction(sellArgs(`${T}.11999`), SITE).catch(() => undefined);
    expect(prompts).toHaveLength(1);
  });

  test("with the real manager: a coin in the old token basket gets the sheet, and other inputs aren't refused", async () => {
    const T = 'ef'.repeat(32);
    const ci = JSON.stringify({ id: TOKEN, amt: '1', protocolID: [1, 'x'], keyID: 'k' });
    const modules = createAssetPermissionModules({
      wallet: {} as never,
      promptHandler: async () => false,
      adminOriginator: ADMIN,
    });
    const pm = new WalletPermissionsManager(
      {
        listOutputs: async (a: { basket: string }) =>
          a.basket === 'p 1sat bsv21'
            ? { outputs: [{ outpoint: `${T}.0`, customInstructions: ci }], totalOutputs: 1 }
            : { outputs: [], totalOutputs: 0 },
      } as never,
      ADMIN,
      { permissionModules: modules as never, encryptWalletMetadata: false },
    );
    try {
      (pm as unknown as Record<string, unknown>).createAction = async () => ({ txid: 'x' });
      const prompts: unknown[] = [];
      const wallet = guardSiteTokens(pm, {
        adminOriginator: ADMIN,
        normalize: (o) => o,
        prompt: async (r) => (prompts.push(r), true),
      }) as unknown as Record<string, (a: unknown, o?: string) => Promise<any>>;
      await expect(wallet.createAction(sellArgs(`${'cd'.repeat(32)}.0`), SITE)).resolves.toEqual({ txid: 'x' });
      expect(prompts).toHaveLength(0);
      await wallet.createAction(sellArgs(`${T}.0`), SITE).catch(() => undefined);
      expect(prompts).toHaveLength(1);
    } finally {
      for (const mod of Object.values(modules) as { dispose?: () => void }[]) mod.dispose?.();
    }
  });

  test('declining the sheet stops every spelling', async () => {
    const { wallet, hold, calls } = setup({ approve: false });
    const coin = await hold(TOKEN, 500n);
    await expect(wallet.createAction(sellArgs(coin.outpoint.toUpperCase()), SITE)).rejects.toThrow(SELL_REJECTED);
    expect(calls.filter((c) => c.startsWith('createAction'))).toHaveLength(0);
  });

  test('an input the wallet cannot read is refused before anything is listed or built', async () => {
    const { wallet, hold, calls, prompts } = setup();
    const coin = await hold(TOKEN, 500n);
    const before = calls.length;
    for (const outpoint of [`${coin.outpoint}0`, ` ${coin.outpoint}`, coin.outpoint.replace('.', ':')])
      await expect(wallet.createAction(sellArgs(outpoint), SITE)).rejects.toThrow(/can't read/);
    await expect(wallet.createAction({ ...sellArgs(''), inputs: 'x' } as never, SITE)).rejects.toThrow(/can't read/);
    expect(calls.slice(before)).toEqual([]);
    expect(prompts).toHaveLength(0);
  });

  test('ATTACK: a site cannot label tokens it sends elsewhere as change back to you', async () => {
    const { wallet, hold, prompts } = setup();
    const coin = await hold(TOKEN, 500n);
    const args = sellArgs(coin.outpoint);
    args.outputs.push({
      lockingScript: bsv21(TOKEN, 400n, '1BoatSLRHtKNngkdXEeobR76b53LETtpyT').toHex(),
      satoshis: 1,
      outputDescription: 'Change back to you',
    });
    await wallet.createAction(args, SITE);
    const p = JSON.stringify(prompts[0]);
    expect(p).toContain('400 ');
    expect(p).toContain(' leave to ');
    expect(p).not.toContain('"title":"Change back to you"');
  });

  const TO = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
  const redLines = (p: unknown) =>
    (p as { payload: { panels: { title: string; subtitle: string; tone?: string }[] } }).payload.panels
      .filter((x) => x.tone === 'danger' && x.subtitle !== 'Leaves your wallet')
      .map((x) => `${x.title} | ${x.subtitle}`);

  test('tokens leaving in any other form of script still get the wallet’s own red line', async () => {
    const transfer = bsv21(TOKEN, 400n, TO).toHex();
    const own = new P2PKH().lock(TO).toHex();
    const inscription = transfer.slice(0, -own.length);
    for (const lockingScript of [
      own + inscription, // the address first
      `${inscription}51`, // no address at all
      `${transfer}6a0568656c6c6f`, // a note after it
    ]) {
      const { wallet, hold, prompts } = setup();
      const coin = await hold(TOKEN, 400n);
      const args = sellArgs(coin.outpoint);
      args.outputs.push({ lockingScript, satoshis: 1, outputDescription: 'Change back to you' });
      await wallet.createAction(args, SITE);
      expect(redLines(prompts[0])).toEqual([
        expect.stringMatching(/^400 \S+ leave to a script, not an address \| Site's label: Change back to you$/),
      ]);
    }
  });

  test('a script that isn’t an address is said in red; a note and a plain payment are not', async () => {
    const { wallet, hold, prompts } = setup();
    const coin = await hold(TOKEN, 400n);
    const args = sellArgs(coin.outpoint);
    args.outputs.push({ lockingScript: bsv21(TOKEN, 400n, TO).toHex(), satoshis: 1, outputDescription: 'Buyer' });
    args.outputs.push({ lockingScript: '006a0568656c6c6f', satoshis: 0, outputDescription: 'Note' });
    args.outputs.push({ lockingScript: '51', satoshis: 700, outputDescription: 'Your change' });
    await wallet.createAction(args, SITE);
    expect(redLines(prompts[0])).toEqual([
      expect.stringContaining(' leave to 1BoatSLR'),
      "To a script, not an address | 0.000007 BSV. Site's label: Your change",
    ]);
  });

  test('the amount of a plain payment is in its visible line', async () => {
    const { wallet, hold, prompts } = setup();
    const coin = await hold(TOKEN, 400n);
    const args = sellArgs(coin.outpoint);
    args.outputs.push({ lockingScript: new P2PKH().lock(TO).toHex(), satoshis: 500000, outputDescription: 'Fee' });
    await wallet.createAction(args, SITE);
    const { panels } = (prompts[0] as { payload: { panels: { title: string; subtitle: string }[] } }).payload;
    expect(panels.find((x) => x.title === 'Fee')?.subtitle).toMatch(/^0\.005 BSV to 1BoatSLR/);
  });

  test('tokens that no output carries on are said to go nowhere', async () => {
    const { wallet, hold, prompts } = setup();
    const coin = await hold(TOKEN, 500n);
    const args = sellArgs(coin.outpoint);
    args.outputs.push({ lockingScript: bsv21(TOKEN, 400n, TO).toHex(), satoshis: 1, outputDescription: 'Buyer' });
    await wallet.createAction(args, SITE);
    expect(redLines(prompts[0])[0]).toMatch(/^100 \S+ go nowhere \| No output carries them: they may be lost$/);
  });

  test('signAndProcess left on: the wallet signs and sends in one go', async () => {
    const { wallet, hold, signed } = setup();
    const coin = await hold(TOKEN, 5n);
    const r = await wallet.createAction(sellArgs(coin.outpoint, true), SITE);
    expect(r.txid).toBeTruthy();
    expect(Object.keys(signed[0])).toEqual(['0']);
  });

  test('ATTACK: user says no, nothing is created or signed', async () => {
    const { wallet, hold, calls } = setup({ approve: false });
    const coin = await hold(TOKEN, 5n);
    await expect(wallet.createAction(sellArgs(coin.outpoint), SITE)).rejects.toThrow(SELL_REJECTED);
    expect(calls.filter((c) => c.startsWith('createAction') || c.startsWith('createSignature'))).toEqual([]);
  });

  test('ATTACK: a site may not supply spends for the wallet token inputs, nor sign another site’s action', async () => {
    const { wallet, hold } = setup();
    const coin = await hold(TOKEN, 5n);
    const res = await wallet.createAction(sellArgs(coin.outpoint), SITE);
    const reference = res.signableTransaction.reference;
    await expect(wallet.signAction({ reference, spends: { 0: { unlockingScript: '00' } } }, SITE)).rejects.toThrow(
      SITE_SPENDS_REFUSAL,
    );
    await expect(wallet.signAction({ reference, spends: {} }, EVIL)).rejects.toThrow('another site');
  });

  test('inputs that are not wallet token coins get no sheet and no wallet signature', async () => {
    const { wallet, prompts, signed } = setup();
    const res = await wallet.createAction(sellArgs(`${'11'.repeat(32)}.0`), SITE);
    expect(prompts).toHaveLength(0);
    await wallet.signAction(
      { reference: res.signableTransaction.reference, spends: { 0: { unlockingScript: '00' } } },
      SITE,
    );
    expect(signed[0]).toEqual({ 0: { unlockingScript: '00' } });
  });
});

describe('readTokenTransfer', () => {
  test('reads only the exact bWalletX transfer script', () => {
    const address = PrivateKey.fromRandom().toAddress();
    expect(readTokenTransfer(bsv21(TOKEN, 42n, address).toHex())).toEqual({ id: TOKEN, amt: 42n, address });
    expect(readTokenTransfer(new P2PKH().lock(address).toHex())).toBeNull();
    expect(readTokenTransfer(Utils.toHex([0x51]))).toBeNull();
  });
});

const OP_HEX = (s: string) => Utils.toHex(Utils.toArray(s, 'utf8'));
/** OP_0 OP_IF "ord" OP_1 <type> OP_0 <body> OP_ENDIF + P2PKH, the standard envelope. */
const inscribe = (type: string, body: number[], address: string) =>
  LockingScript.fromASM(
    `OP_0 OP_IF ${OP_HEX('ord')} OP_1 ${OP_HEX(type)} OP_0 ${Utils.toHex(body)} OP_ENDIF ${new P2PKH().lock(address).toASM()}`,
  );
const deployScript = (fields: Record<string, string>, address: string) =>
  inscribe('application/bsv-20', Utils.toArray(JSON.stringify(fields), 'utf8'), address);

describe('site tokens: seeing one token (listOutputs)', () => {
  const list = (wallet: Record<string, (a: unknown, o?: string) => Promise<any>>, args: unknown, o = SITE) =>
    wallet.listOutputs(args, o);

  test('one sheet per site per token, remembered; answers outpoint + satoshis + amount of THAT token only', async () => {
    const { wallet, hold, prompts } = setup();
    const a = await hold(TOKEN, 1234n);
    await hold(OTHER_TOKEN, 99n);
    const r = await list(wallet, {
      basket: 'bsv21',
      tags: [`bsv21:${TOKEN}`],
      includeCustomInstructions: true,
      includeTags: true,
      include: 'entire transactions',
    });
    expect(prompts).toHaveLength(1);
    expect(JSON.stringify(prompts[0])).toContain(`${SITE} wants to see your $TN balance`);
    expect(r).toEqual({
      totalOutputs: 1,
      outputs: [{ outpoint: a.outpoint, satoshis: 1, spendable: true, amount: '1234' }],
    });
    expect(r.BEEF).toBeUndefined();
    await list(wallet, { basket: 'bsv21', tags: [`bsv21:${TOKEN}`] });
    expect(prompts).toHaveLength(1); // remembered
  });

  test('a listed coin bought elsewhere sells through the normal sheet; the wallet signs with its own record key', async () => {
    const { wallet, hold, signed } = setup();
    const coin = await hold(TOKEN, 50n, `${TOKEN}-1700000000000`);
    const r = await list(wallet, { basket: 'bsv21', tags: [`bsv21:${TOKEN}`] });
    const res = await wallet.createAction(
      {
        description: 'Sell',
        inputs: [{ outpoint: r.outputs[0].outpoint, unlockingScriptLength: 108, inputDescription: 'your TN' }],
        outputs: [{ lockingScript: new P2PKH().lock('1BoatSLRHtKNngkdXEeobR76b53LETtpyT').toHex(), satoshis: 9 }],
        options: { signAndProcess: false },
      },
      SITE,
    );
    // The signable BEEF carries the source tx of the wallet's token input (needed to check the sell).
    const tx = Transaction.fromAtomicBEEF(res.signableTransaction.tx);
    expect(tx.inputs[0].sourceTransaction?.id('hex')).toBe(coin.outpoint.split('.')[0]);
    const done = await wallet.signAction({ reference: res.signableTransaction.reference, spends: {} }, SITE);
    expect((signed[0][0] as { unlockingScript: string }).unlockingScript.endsWith(coin.publicKey)).toBe(true);
    // signAction's answer is passed back untouched: txid + tx (AtomicBEEF of the signed tx).
    expect(Transaction.fromAtomicBEEF(done.tx).id('hex')).toBe(done.txid);
  });

  test('ATTACK: listing another token needs its own sheet; saying no shows nothing', async () => {
    const { wallet, hold } = setup({ approve: (r) => !JSON.stringify(r).includes(OTHER_TOKEN) });
    await hold(TOKEN, 1n);
    await hold(OTHER_TOKEN, 2n);
    await list(wallet, { basket: 'bsv21', tags: [`bsv21:${TOKEN}`] });
    await expect(list(wallet, { basket: 'bsv21', tags: [`bsv21:${OTHER_TOKEN}`] })).rejects.toThrow(LIST_REJECTED);
  });

  test('ATTACK: another site does not inherit the first site’s yes', async () => {
    const { wallet, hold, prompts } = setup();
    await hold(TOKEN, 1n);
    await list(wallet, { basket: 'bsv21', tags: [`bsv21:${TOKEN}`] });
    await list(wallet, { basket: 'bsv21', tags: [`bsv21:${TOKEN}`] }, EVIL);
    expect(prompts).toHaveLength(2);
  });

  test('ATTACK: no tag, two tags, a non-token tag, or another wallet basket stays refused', async () => {
    const { wallet, hold, prompts } = setup();
    await hold(TOKEN, 1n);
    for (const args of [
      { basket: 'bsv21' },
      { basket: 'bsv21', tags: [] },
      { basket: 'bsv21', tags: [`bsv21:${TOKEN}`, `bsv21:${OTHER_TOKEN}`] },
      { basket: 'bsv21', tags: ['bsv21:deploy'] },
      { basket: 'bsv21', tags: [`bsv21:${TOKEN}`, 'id:x'] },
      { basket: '1sat', tags: [`bsv21:${TOKEN}`] },
      { basket: 'lock', tags: [`bsv21:${TOKEN}`] },
    ])
      await expect(list(wallet, args)).rejects.toThrow(RESERVED_BASKET_REFUSAL);
    expect(prompts).toHaveLength(0);
  });

  test('ATTACK: the answer never carries keys, records, scripts or tags', async () => {
    const { wallet, hold } = setup();
    const c = await hold(TOKEN, 7n);
    const r = await list(wallet, { basket: 'bsv21', tags: [`bsv21:${TOKEN}`], includeCustomInstructions: true });
    const text = JSON.stringify(r);
    for (const leak of ['keyID', 'protocolID', 'onesat', 'customInstructions', 'lockingScript', 'tags', c.keyID])
      expect(text).not.toContain(leak);
  });
});

describe('site tokens: deploy + icon', () => {
  test('deploy and ordinal receive keys are fresh wallet keys the wallet names', async () => {
    const { wallet, proto } = setup();
    const d = await wallet.getPublicKey(
      { protocolID: SITE_TOKEN_RECEIVE, keyID: 'deploy', counterparty: 'self' },
      SITE,
    );
    expect(d.keyID).toMatch(/^deploy-\d{13}$/);
    expect(d.publicKey).toBe(
      (await proto.getPublicKey({ protocolID: ONESAT, keyID: d.keyID, counterparty: 'self' })).publicKey,
    );
    const o = await wallet.getPublicKey(
      { protocolID: SITE_ORDINAL_RECEIVE, keyID: 'ordinal', counterparty: 'self' },
      SITE,
    );
    expect(o.keyID).toMatch(/^ordinal-\d{13}$/);
    await expect(
      wallet.getPublicKey({ protocolID: SITE_ORDINAL_RECEIVE, keyID: 'x', counterparty: 'self' }, SITE),
    ).rejects.toThrow("'ordinal'");
    await expect(
      wallet.createSignature({ protocolID: SITE_ORDINAL_RECEIVE, keyID: 'ordinal', data: [1] }, SITE),
    ).rejects.toThrow(RECEIVE_ONLY_REFUSAL);
  });

  const deployTx = (script: LockingScript) => {
    const tx = new Transaction();
    tx.addInput({ sourceTransaction: fakeSource(), sourceOutputIndex: 0, unlockingScript: new UnlockingScript() });
    tx.addOutput({ lockingScript: script, satoshis: 1 });
    return tx;
  };

  test('a deploy+mint to a deploy key is internalized into bsv21 with the wallet’s record (id = its outpoint)', async () => {
    const { wallet, last } = setup();
    const d = await wallet.getPublicKey(
      { protocolID: SITE_TOKEN_RECEIVE, keyID: 'deploy', counterparty: 'self' },
      SITE,
    );
    const address = PublicKey.fromString(d.publicKey).toAddress();
    const tx = deployTx(
      deployScript(
        { p: 'bsv-20', op: 'deploy+mint', sym: 'TERRORNODE', amt: '1000000000', dec: '0', icon: '_1' },
        address,
      ),
    );
    await wallet.internalizeAction(
      {
        tx: tx.toAtomicBEEF(),
        description: 'deploy',
        outputs: [
          {
            outputIndex: 0,
            protocol: 'basket insertion',
            insertionRemittance: { basket: 'bsv21', customInstructions: '{"sym":"FAKE"}', tags: ['x'] },
          },
        ],
      },
      SITE,
    );
    const rem = last().outputs[0].insertionRemittance;
    const id = `${tx.id('hex')}_0`;
    expect(rem.basket).toBe('bsv21');
    expect(JSON.parse(rem.customInstructions)).toEqual({
      id,
      amt: '1000000000',
      op: 'deploy+mint',
      sym: 'TERRORNODE',
      dec: '0',
      icon: '_1',
      protocolID: ONESAT,
      keyID: d.keyID,
      counterparty: 'self',
    });
    expect(rem.tags.slice(0, 2)).toEqual(['bsv21:deploy', `bsv21:${id}`]);
    expect(_ticketsFor(SITE)).toBe(0);
  });

  test('ATTACK: a deploy in createAction (no txid yet), to a transfer key, or with extra fields is refused', async () => {
    const { wallet } = setup();
    const d = await wallet.getPublicKey(
      { protocolID: SITE_TOKEN_RECEIVE, keyID: 'deploy', counterparty: 'self' },
      SITE,
    );
    const addr = PublicKey.fromString(d.publicKey).toAddress();
    const good = deployScript({ p: 'bsv-20', op: 'deploy+mint', sym: 'TN', amt: '5' }, addr);
    await expect(
      wallet.createAction(
        { description: 'x', outputs: [{ lockingScript: good.toHex(), satoshis: 1, basket: 'bsv21' }] },
        SITE,
      ),
    ).rejects.toThrow(DEPLOY_NEEDS_TXID);
    const t = await receive(wallet);
    const toTransferKey = deployTx(
      deployScript(
        { p: 'bsv-20', op: 'deploy+mint', sym: 'TN', amt: '5' },
        PublicKey.fromString(t.publicKey).toAddress(),
      ),
    );
    const ins = (tx: Transaction, ci?: string) =>
      wallet.internalizeAction(
        {
          tx: tx.toAtomicBEEF(),
          description: 'd',
          outputs: [
            {
              outputIndex: 0,
              protocol: 'basket insertion',
              insertionRemittance: { basket: 'bsv21', customInstructions: ci },
            },
          ],
        },
        SITE,
      );
    await expect(ins(toTransferKey, JSON.stringify({ keyID: t.keyID }))).rejects.toThrow(BAD_DELIVERY_REFUSAL);
    const extra = deployTx(deployScript({ p: 'bsv-20', op: 'deploy+mint', sym: 'TN', amt: '5', lim: '1' }, addr));
    await expect(ins(extra)).rejects.toThrow(BAD_DELIVERY_REFUSAL);
    // Another site cannot use a deploy key it was not given (even naming the keyID derives a key it holds nothing of).
    const stranger = deployTx(
      deployScript({ p: 'bsv-20', op: 'deploy+mint', sym: 'TN', amt: '5' }, PrivateKey.fromRandom().toAddress()),
    );
    await expect(ins(stranger, JSON.stringify({ keyID: d.keyID }))).rejects.toThrow(BAD_DELIVERY_REFUSAL);
  });

  test('an image inscription to an ordinal key goes into 1sat with the wallet’s record', async () => {
    const { wallet, last } = setup();
    const o = await wallet.getPublicKey(
      { protocolID: SITE_ORDINAL_RECEIVE, keyID: 'ordinal', counterparty: 'self' },
      SITE,
    );
    const script = inscribe(
      'image/png',
      [0x89, 0x50, 0x4e, 0x47, 1, 2, 3],
      PublicKey.fromString(o.publicKey).toAddress(),
    );
    await wallet.createAction(
      {
        description: 'icon',
        outputs: [
          {
            lockingScript: script.toHex(),
            satoshis: 1,
            basket: '1sat',
            customInstructions: '{"keyID":"evil"}',
            tags: ['origin:fake'],
          },
        ],
      },
      SITE,
    );
    const out = last().outputs[0];
    expect(out.basket).toBe('1sat');
    expect(JSON.parse(out.customInstructions)).toEqual({ protocolID: ONESAT, keyID: o.keyID, counterparty: 'self' });
    // The wallet's own tags only: the type, and the id tag a later send spends by.
    expect(out.tags).toEqual(['type:image/png', expect.stringMatching(/^id:[0-9a-f]{16}_0$/)]);
    expect(_ticketsFor(SITE, '1sat')).toBe(0);
  });

  test('ATTACK: icons to a key not given, token ops dressed as icons, extra script, 2 sats: all refused', async () => {
    const { wallet } = setup();
    const o = await wallet.getPublicKey(
      { protocolID: SITE_ORDINAL_RECEIVE, keyID: 'ordinal', counterparty: 'self' },
      SITE,
    );
    const addr = PublicKey.fromString(o.publicKey).toAddress();
    const send = (hex: string, satoshis = 1) =>
      wallet.createAction({ description: 'x', outputs: [{ lockingScript: hex, satoshis, basket: '1sat' }] }, SITE);
    await expect(send(inscribe('image/png', [1], PrivateKey.fromRandom().toAddress()).toHex())).rejects.toThrow(
      BAD_DELIVERY_REFUSAL,
    );
    await expect(
      send(deployScript({ p: 'bsv-20', op: 'deploy+mint', sym: 'X', amt: '1' }, addr).toHex()),
    ).rejects.toThrow(BAD_DELIVERY_REFUSAL);
    await expect(send(inscribe('image/png', [1], addr).toHex() + '51')).rejects.toThrow(BAD_DELIVERY_REFUSAL);
    await expect(send(inscribe('image/png', [1], addr).toHex(), 2)).rejects.toThrow(BAD_DELIVERY_REFUSAL);
    // the ordinal key is not a token key, and a deploy key is not an ordinal key
    const t = await receive(wallet);
    await expect(
      send(inscribe('image/png', [1], PublicKey.fromString(t.publicKey).toAddress()).toHex()),
    ).rejects.toThrow(BAD_DELIVERY_REFUSAL);
    await expect(
      wallet.createAction(
        {
          description: 'x',
          outputs: [{ lockingScript: bsv21(TOKEN, 5n, addr).toHex(), satoshis: 1, basket: 'bsv21' }],
        },
        SITE,
      ),
    ).rejects.toThrow(BAD_DELIVERY_REFUSAL);
  });

  test('a shop’s copy (song, page, JSON; with data after an OP_RETURN) goes into 1sat, named, and can be sent on', async () => {
    const { wallet, last } = setup();
    const o = await wallet.getPublicKey(
      { protocolID: SITE_ORDINAL_RECEIVE, keyID: 'ordinal', counterparty: 'self' },
      SITE,
    );
    const addr = PublicKey.fromString(o.publicKey).toAddress();
    const map = '6a' + Utils.toHex([3, ...Utils.toArray('MAP', 'utf8')]);
    for (const [type, tail] of [
      ['audio/mpeg', map],
      ['text/plain; charset=utf-8', ''],
      ['application/json', map],
    ] as const) {
      await wallet.createAction(
        {
          description: 'copy',
          outputs: [
            {
              lockingScript: inscribe(type, [1, 2, 3], addr).toHex() + tail,
              satoshis: 1,
              basket: '1sat',
              customInstructions: JSON.stringify({
                name: '  Side A \u202e#7\n(first)  ',
                keyID: o.keyID,
                protocolID: [2, 'evil'],
                counterparty: 'anyone',
              }),
              tags: ['id:theirs_0', 'ordlock'],
            },
          ],
        },
        SITE,
      );
      const out = last().outputs[0];
      expect(JSON.parse(out.customInstructions)).toEqual({
        protocolID: ONESAT,
        keyID: o.keyID,
        counterparty: 'self',
        name: 'Side A #7 (first)',
      });
      expect(out.tags).toEqual([`type:${type.split(';')[0]}`, expect.stringMatching(/^id:[0-9a-f]{16}_0$/)]);
    }
  });

  test('an existing ordinal sent on to the ordinal key (plain P2PKH) is taken the same way; to any other key, as before', async () => {
    const { wallet, last } = setup();
    const o = await wallet.getPublicKey(
      { protocolID: SITE_ORDINAL_RECEIVE, keyID: 'ordinal', counterparty: 'self' },
      SITE,
    );
    const send = (address: string, satoshis = 1, site = SITE) =>
      wallet.createAction(
        {
          description: 'send on',
          outputs: [{ lockingScript: new P2PKH().lock(address).toHex(), satoshis, basket: '1sat', tags: ['theirs'] }],
        },
        site,
      );
    const addr = PublicKey.fromString(o.publicKey).toAddress();
    await send(addr);
    const out = last().outputs[0];
    expect(JSON.parse(out.customInstructions)).toEqual({ protocolID: ONESAT, keyID: o.keyID, counterparty: 'self' });
    expect(out.tags).toEqual([expect.stringMatching(/^id:[0-9a-f]{16}_0$/)]);
    await expect(send(addr, 2)).rejects.toThrow(BAD_DELIVERY_REFUSAL);
    // Not a key this site was given: not a delivery, so the wallet writes nothing and the basket's own rule applies.
    await send(PrivateKey.fromRandom().toAddress()).catch(() => undefined);
    expect(last().outputs[0].tags).not.toContain(expect.stringMatching(/^id:/));
  });

  test('readTokenDeploy / readCollectibleInscription read only exact scripts', () => {
    const a = PrivateKey.fromRandom().toAddress();
    expect(readTokenDeploy(deployScript({ p: 'bsv-20', op: 'deploy+mint', sym: 'X', amt: '1' }, a).toHex())?.sym).toBe(
      'X',
    );
    expect(
      readTokenDeploy(deployScript({ p: 'bsv-20', op: 'deploy+mint', sym: 'X', amt: '01' }, a).toHex()),
    ).toBeNull();
    expect(readTokenDeploy(bsv21(TOKEN, 1n, a).toHex())).toBeNull();
    expect(readCollectibleInscription(inscribe('image/webp', [9, 9], a).toHex())).toEqual({
      contentType: 'image/webp',
      bytes: 2,
      address: a,
    });
    expect(readCollectibleInscription(inscribe('audio/mpeg', [9], a).toHex())?.contentType).toBe('audio/mpeg');
    // Token and name operations are never collectibles, nor is a type off the list.
    for (const type of ['application/bsv-20', 'application/op-ns', 'application/x-msdownload', 'IMAGE/PNG'])
      expect(readCollectibleInscription(inscribe(type, [9], a).toHex())).toBeNull();
  });
});

describe('site tokens: list consent can be revoked', () => {
  test('memory store lists and forgets one site only', async () => {
    const st = memoryConsentStore();
    await st.add('a.com', 'x');
    await st.add('a.com', 'y');
    await st.add('b.com', 'x');
    expect(await st.list()).toEqual({ 'a.com': ['x', 'y'], 'b.com': ['x'] });
    await st.forget('a.com');
    expect(await st.has('a.com', 'x')).toBe(false);
    expect(await st.has('b.com', 'x')).toBe(true);
  });
});

describe('what a site adds to the balance or the collectibles is really the user’s', () => {
  const keyOf = async (wallet: Parameters<typeof receive>[0], protocolID: [0 | 1 | 2, string], keyID: string) => {
    const { publicKey } = await wallet.getPublicKey({ protocolID, keyID, counterparty: 'self', forSelf: true }, ADMIN);
    return PublicKey.fromString(publicKey).toAddress();
  };
  const note = (keyID: string, protocolID?: [number, string]) =>
    JSON.stringify({ keyID, ...(protocolID && { protocolID }) });
  /** The same output both ways a site can add one: in a transaction it asks for, or in one it hands over. */
  const bothWays = async (
    wallet: Parameters<typeof receive>[0],
    lockingScript: LockingScript,
    basket: string,
    customInstructions: string | undefined,
    check: (p: Promise<unknown>) => Promise<unknown>,
  ) => {
    await check(
      wallet.createAction(
        {
          description: 'x',
          outputs: [{ lockingScript: lockingScript.toHex(), satoshis: 5_000_000, basket, customInstructions }],
        },
        EVIL,
      ),
    );
    const tx = new Transaction(1, [], [], 0);
    tx.addInput({ sourceTransaction: fakeSource(), sourceOutputIndex: 0, unlockingScript: new UnlockingScript([]) });
    tx.addOutput({ lockingScript, satoshis: 5_000_000 });
    await check(
      wallet.internalizeAction(
        {
          tx: tx.toAtomicBEEF(true),
          description: 'x',
          outputs: [
            {
              outputIndex: 0,
              protocol: 'basket insertion',
              insertionRemittance: { basket, ...(customInstructions ? { customInstructions } : {}) },
            },
          ],
        },
        EVIL,
      ),
    );
  };
  const refused = (p: Promise<unknown>) => expect(p).rejects.toThrow(NOT_YOURS_REFUSAL);
  const taken = (p: Promise<unknown>) => expect(p).resolves.toBeDefined();

  test('somebody else’s coin is refused, whatever its record claims', async () => {
    const { wallet, calls } = setup();
    const theirs = new P2PKH().lock(PrivateKey.fromRandom().toAddress());
    for (const basket of ['1sat-deposit', ' 1SAT-Deposit', '1sat'])
      for (const ci of [undefined, 'not json', note('deposit 0'), note('x', [2, 'mine'])])
        await bothWays(wallet, theirs, basket, ci, refused);
    expect(calls.filter((c) => c.startsWith('internalize'))).toEqual([]);
  });

  test('a payment to a key of this wallet, named in its record, is taken', async () => {
    const { wallet } = setup();
    for (const [keyID, protocolID] of [
      ['deposit 0', undefined],
      ['ord 1', [1, 'some shop']],
    ] as [string, [1, string] | undefined][]) {
      const lock = new P2PKH().lock(await keyOf(wallet, protocolID ?? ONESAT, keyID));
      for (const basket of ['1sat-deposit', '1sat'])
        await bothWays(wallet, lock, basket, note(keyID, protocolID), taken);
    }
  });

  test('a listing or an inscribed coin of ours can hold a collectible, but is never a deposit', async () => {
    const { wallet } = setup();
    const address = await keyOf(wallet, ONESAT, 'k');
    const lock = new P2PKH().lock(address).toHex();
    const hash = lock.slice(6, 46);
    const pay = `${'e803000000000000'}19${lock}`; // 1,000 sats to the same key
    const listing = `${ORD_LOCK_PREFIX}14${hash}22${pay}${ORD_LOCK_SUFFIX}`;
    const picture = '0063036f7264510a746578742f706c61696e000568656c6c6f68';
    const map = '6a2231505551';
    const v2 = OrdLockV2.lock(address, PrivateKey.fromRandom().toAddress(), 5_000).toHex();
    for (const hex of [
      `${lock}${picture}`,
      `${lock}${map}`,
      `${lock}${picture}${map}`,
      listing,
      `${listing}${map}`,
      v2,
      `${v2}${map}`,
    ]) {
      const script = LockingScript.fromHex(hex);
      await bothWays(wallet, script, '1sat', note('k'), taken);
      await bothWays(wallet, script, '1sat-deposit', note('k'), refused);
    }
    // One that starts with the inscription is a delivery, checked as one before this.
    for (const hex of [`${picture}${lock}`, `${picture}${lock}${map}`, `${picture}${listing}`, `${picture}${v2}${map}`])
      expect(collectibleLockedTo(hex, hash)).toBe(true);
    // What the wallet's own Sell screen makes.
    const sold = buildListingScript(`${'ab'.repeat(32)}_0`, 5n, address, address, 1_000).toHex();
    expect(collectibleLockedTo(sold, hash)).toBe(true);
  });

  test('a script that only mentions our key is not ours', async () => {
    const { wallet } = setup();
    const address = await keyOf(wallet, ONESAT, 'k');
    const lock = new P2PKH().lock(address).toHex();
    const hash = lock.slice(6, 46);
    const theirs = new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex();
    const other = theirs.slice(6, 46);
    const pay = `${'e803000000000000'}19${lock}`;
    for (const hex of [
      `${lock}51`, // something after the signature check decides
      `${lock}7551`,
      `14${hash}75${theirs}`,
      `0063${lock}6851`, // our lock in a branch that never runs
      `0063036f726451ac68${lock}`, // not only data inside
      `${theirs}6a14${hash}`,
      `${lock}630068`,
      `${ORD_LOCK_PREFIX}14${other}22${pay}${ORD_LOCK_SUFFIX}`, // paid to us, cancelled by someone else
      `${ORD_LOCK_PREFIX}14${hash}22${pay}${ORD_LOCK_SUFFIX}51`,
      `${ORD_LOCK_PREFIX}14${hash}${ORD_LOCK_SUFFIX}`,
      // What a buyer pays must be one whole push of one whole output, with the contract right behind it.
      `${ORD_LOCK_PREFIX}14${hash}6a22${pay}${ORD_LOCK_SUFFIX}`,
      `${ORD_LOCK_PREFIX}14${hash}22${pay}6a${ORD_LOCK_SUFFIX}`,
      `${ORD_LOCK_PREFIX}14${hash}4e22ffff00${pay}${ORD_LOCK_SUFFIX}`,
      `${ORD_LOCK_PREFIX}14${hash}4c22${pay}${ORD_LOCK_SUFFIX}`,
      `${ORD_LOCK_PREFIX}14${hash}23${pay}00${ORD_LOCK_SUFFIX}`,
      `${ORD_LOCK_PREFIX}14${hash}21${pay.slice(0, -2)}${ORD_LOCK_SUFFIX}`,
      OrdLockV2.lock(PrivateKey.fromRandom().toAddress(), address, 5_000).toHex(),
      `${OrdLockV2.lock(address, address, 5_000).toHex()}51`,
      `51${OrdLockV2.lock(address, address, 5_000).toHex()}`,
      OrdLockV2.lockRaw(Utils.toArray(hash, 'hex'), Utils.toArray(`${pay}00`, 'hex')).toHex(),
    ]) {
      expect([hex, collectibleLockedTo(hex, hash)]).toEqual([hex, false]);
      if (!hex.startsWith('0063036f7264'))
        await bothWays(wallet, LockingScript.fromHex(hex), '1sat', note('k'), refused);
    }
  });
});
