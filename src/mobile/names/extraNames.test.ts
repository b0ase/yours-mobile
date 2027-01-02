import { describe, expect, test } from 'bun:test';
import { LockingScript, P2PKH, PrivateKey, ProtoWallet, Transaction } from '@bsv/sdk';
import serverFee from '../../../site/lib/nameFee.js';
import {
  addExtraName,
  checkNamePayment,
  directFee,
  extraFeeLabel,
  handlePaymentOutputs,
  parsePaymentRequired,
} from './extraNames';
import { commitmentScript } from '../chat/roomSpend';
import { nameFeeFor, nameFeeLabel } from './paymail';
import { parseHandlesInfo } from '../chat/api';

const to = PrivateKey.fromRandom().toAddress();
const body = {
  code: 'payment_required',
  pay: {
    pence: 1,
    sats: 2500,
    to,
    commitment: { room: 'HANDLES', author: 'alice', body: 'handle:add:two', rule: 'handles-2026-10-15' },
  },
};

describe('extra names (bit-sign 402 flow)', () => {
  test('parses payment_required', () => {
    expect(parsePaymentRequired(body)?.sats).toBe(2500);
    expect(parsePaymentRequired({ code: 'taken' })).toBeNull();
    expect(parsePaymentRequired({ ...body, pay: { ...body.pay, sats: 0 } })).toBeNull();
  });
  test('pays the fee address and carries the room_pay commitment', () => {
    const pay = parsePaymentRequired(body)!;
    const [fee, rec] = handlePaymentOutputs(pay);
    expect(fee.satoshis).toBe(2500);
    expect(rec.satoshis).toBe(0);
    expect(rec.lockingScript).toBe(commitmentScript(pay.commitment).toHex());
  });
  test('parses /me/handles', () => {
    const h = parseHandlesInfo({
      handles: [{ handle: '$One', primary: true }, { handle: 'two' }],
      max: 5,
      next_fee: { pence: 1, sats: 2500, to },
    });
    expect(h.handles).toEqual([
      { handle: 'one', primary: true },
      { handle: 'two', primary: false },
    ]);
    expect(h.nextFee?.sats).toBe(2500);
    expect(parseHandlesInfo({ handles: [], next_fee: null }).nextFee).toBeNull();
  });
});

describe('b-Aware 25 Oct: the name fee paid is the one the user confirmed', () => {
  const pay = parsePaymentRequired(body)!;
  test('same amount and address as confirmed: allowed', () => {
    expect(() => checkNamePayment(pay, { sats: 2500, to })).not.toThrow();
  });
  test('no fee confirmed, a different address, or a higher amount: nothing is paid', () => {
    expect(() => checkNamePayment(pay, null)).toThrow(/Nothing was paid/);
    const other = PrivateKey.fromRandom().toAddress();
    expect(() => checkNamePayment(pay, { sats: 2500, to: other })).toThrow(/Nothing was paid/);
    expect(() => checkNamePayment({ ...pay, sats: 2501 }, { sats: 2500, to })).toThrow(/Nothing was paid/);
    expect(() => checkNamePayment({ ...pay, sats: 1_000_000 }, { sats: 1_000_000, to })).toThrow(/Nothing was paid/);
  });
});

describe('a priced extra name', () => {
  test('its fee is one the server accepts for this wallet and this name', async () => {
    const wallet = new ProtoWallet(PrivateKey.fromRandom());
    const { publicKey } = await wallet.getPublicKey({ identityKey: true });
    const made: { outputs: { lockingScript: string; satoshis: number }[] }[] = [];
    const ctx = {
      wallet: Object.assign(wallet, {
        listActions: async () => ({ totalActions: 0, actions: [] }),
        createAction: async (a: (typeof made)[number]) => {
          made.push(a);
          return { txid: 'ab'.repeat(32) };
        },
      }),
    } as never;
    const posts: unknown[] = [];
    const f = async (_u: string, i?: RequestInit) => {
      if (i?.method === 'POST') posts.push(JSON.parse(String(i.body)));
      return new Response(
        JSON.stringify(
          i?.method === 'POST' ? { paymail: 'abcd@x' } : { namePrices: { address: to, tiers: { '4': 10 } } },
        ),
      );
    };
    const fee = { pence: 0, sats: 20_000_000, to, usd: 10, direct: true };
    await addExtraName(ctx, f as never, 'abcd', fee, false).catch(() => undefined);
    expect(made).toHaveLength(1);
    const outs = made[0].outputs;
    expect(outs.map((o) => o.lockingScript)).toContain(serverFee.feeCommitHex(publicKey, 'abcd'));
    expect(outs.find((o) => o.lockingScript === new P2PKH().lock(to).toHex())?.satoshis).toBe(20_000_000);
    expect(posts).toHaveLength(1);

    const tx = new Transaction();
    for (const o of outs) tx.addOutput({ lockingScript: LockingScript.fromHex(o.lockingScript), satoshis: o.satoshis });
    const check = (alias: string) =>
      serverFee.checkFeeTx({
        txid: 'ab'.repeat(32),
        key: publicKey,
        alias,
        usd: 10,
        address: to,
        c: { bsvUsd: async () => 50, tx: async () => tx },
      } as never);
    expect(await check('abcd')).toMatchObject({ ok: true });
    expect(await check('wxyz')).toMatchObject({ ok: false });
  });
});

describe('the bit-sign fee record', () => {
  test('a very long one is refused', () => {
    const pay = parsePaymentRequired(body)!;
    const long = { ...pay, commitment: { ...pay.commitment, rule: 'x'.repeat(100_000) } };
    expect(() => checkNamePayment(long, { sats: 2500, to })).toThrow(/Nothing was paid/);
  });
});

describe('owner pricing 27 Oct: names priced by length, paid in BSV at the live rate', () => {
  const prices = { address: to, tiers: { '1': 1000, '2': 1000, '3': 100, '4': 10 } };
  test('5+ free, 4 = $10, 3 = $100, 1-2 = $1000; social free; no prices = free', () => {
    expect(nameFeeFor(prices, 'alice')).toBeNull();
    expect(nameFeeFor(prices, 'abcd')).toEqual({ address: to, usd: 10 });
    expect(nameFeeFor(prices, 'abc')?.usd).toBe(100);
    expect(nameFeeFor(prices, 'ab')?.usd).toBe(1000);
    expect(nameFeeFor(prices, 'me.x')).toBeNull();
    expect(nameFeeFor(null, 'ab')).toBeNull();
  });
  test('quotes at the rate and labels "$10 (≈ N sats)"', () => {
    const q = directFee({ address: to, usd: 10 }, 50)!;
    expect(q).toEqual({ pence: 0, sats: 20_000_000, to, usd: 10, direct: true });
    expect(extraFeeLabel(q)).toBe('$10 (≈ 20,000,000 sats)');
    expect(nameFeeLabel({ address: to, usd: 100 }, 50)).toBe('$100 (≈ 200,000,000 sats)');
    expect(nameFeeLabel({ address: to, usd: 10 }, 0)).toBe('$10');
  });
  test('no quote without a rate, without a fee, or above the $1000 ceiling', () => {
    expect(directFee({ address: to, usd: 10 }, 0)).toBeNull();
    expect(directFee(null, 50)).toBeNull();
    expect(directFee({ address: to, usd: 5000 }, 50)).toBeNull();
  });
  test('bit-sign fees keep their label', () => {
    expect(extraFeeLabel({ pence: 1, sats: 2500, to })).toBe('1p');
    expect(extraFeeLabel(null)).toBe('');
  });
});
