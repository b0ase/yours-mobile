// A name fee is judged at what it was worth when it was made: BSV's price can fall before the name is claimed.
import { describe, expect, test } from 'bun:test';
import { P2PKH, PrivateKey, Script, Transaction } from '@bsv/sdk';
import nameFee from '../lib/nameFee.js';

const ADDRESS = PrivateKey.fromRandom().toAddress();
const KEY = PrivateKey.fromRandom().toPublicKey().toString();
const DAY = 86_400_000;

/** $10 paid when BSV was at $50 (20,000,000 sats), claimed when it is at `now`. */
const setup = ({ now, mined = null, past = 0, sats = 20_000_000, kept = new Map() }) => {
  const tx = new Transaction();
  tx.addOutput({ lockingScript: new P2PKH().lock(ADDRESS), satoshis: sats });
  tx.addOutput({ lockingScript: Script.fromHex(nameFee.feeCommitHex(KEY, 'abcd')), satoshis: 1 });
  const txid = tx.id('hex');
  const asked = [];
  const price = { now };
  const c = {
    tx: async (id) => (id === txid ? tx : null),
    bsvUsd: async () => price.now,
    minedAt: async () => mined,
    bsvUsdAt: async (at) => (asked.push(at), past),
  };
  const seen = {
    get: async (id) => kept.get(id) ?? null,
    put: async (id, rate) => void (kept.has(id) || kept.set(id, rate)),
  };
  const check = (over = {}) =>
    nameFee.checkFeeTx({ txid, key: KEY, alias: 'abcd', usd: 10, address: ADDRESS, c, seen, ...over });
  return { check, price, kept, txid, asked };
};
const SHORT = { ok: false, error: 'That payment is less than the $10 name fee' };

describe('a fee after the price moved', () => {
  test('seen at the old price, claimed at a lower one: it still counts, at the price it was first seen at', async () => {
    const s = setup({ now: 50 });
    expect(await s.check()).toMatchObject({ ok: true, rate: 50 });
    s.price.now = 30;
    expect(await s.check()).toMatchObject({ ok: true, rate: 50 });
    expect(s.kept.get(s.txid)).toBe(50); // the first one stays
  });

  test('never seen before: the price when it was mined', async () => {
    const at = Date.UTC(2026, 11, 20);
    const s = setup({ now: 30, mined: at, past: 50 });
    expect(await s.check()).toMatchObject({ ok: true, rate: 50 });
    expect(s.asked).toEqual([at]);
    expect(await setup({ now: 30, mined: at, past: 50 }).check({ seen: undefined })).toMatchObject({ ok: true });
  });

  test('short then and short now is short; so is one nobody can say more about, or a price that makes no sense', async () => {
    const short = (o) => setup({ now: 30, ...o }).check();
    expect(await short({ mined: Date.now() - DAY, past: 32 })).toEqual(SHORT);
    expect(await short({})).toEqual(SHORT);
    expect(await short({ mined: Date.now() - DAY, past: 0 })).toEqual(SHORT);
    expect(await short({ mined: Date.now() - DAY, past: 5_000 })).toEqual(SHORT);
    expect(await short({ kept: { get: () => 1e9, has: () => true } })).toEqual(SHORT);
    const down = setup({ now: 30 });
    const broken = { get: () => Promise.reject(new Error('42P01')), put: () => Promise.reject(new Error('42P01')) };
    expect(await down.check({ seen: broken })).toEqual(SHORT);
  });

  test('a payment for another name or wallet is not noted at all', async () => {
    const s = setup({ now: 50 });
    expect((await s.check({ alias: 'wxyz' })).ok).toBe(false);
    expect(s.kept.size).toBe(0);
  });

  test('past prices: the one nearest the time asked for', async () => {
    const real = globalThis.fetch;
    const at = 1_790_000_000;
    globalThis.fetch = async (u) => {
      expect(String(u)).toContain(`/exchangerate/historical?from=${at - 21_600}&to=${at + 21_600}`);
      return Response.json([
        { rate: 41, time: at - 9_000 },
        { rate: 50, time: at + 60 },
        { rate: 0, time: at },
      ]);
    };
    try {
      expect(await nameFee.chain.bsvUsdAt(at * 1000)).toBe(50);
    } finally {
      globalThis.fetch = real;
    }
  });
});
