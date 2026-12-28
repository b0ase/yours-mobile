import { describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { INVESTOR_KEY_NOT_CHECKED, checkQuote, issueShareToken, offerProblem } from './actions';
import { parseTreasury, treasuryLock } from './scripts';
import type { PlacementQuote } from './api';
import type { Company, PlacementOffer } from './placement';

const KEYS = [1, 2, 3].map((n) => new PrivateKey(n).toPublicKey().toString());
const T = treasuryLock(2, KEYS).toHex();
const company = { name: 'Co', ticker: 'CO', treasury: { lockingScriptHex: T, m: 2, n: 3 } } as unknown as Company;
const offer = {
  id: 'o1',
  sats: 1000,
  shares: 10,
  pricePence: 1,
  gbpPerBsvPence: 1_000_000,
  status: 'accepted',
} as unknown as PlacementOffer;
const q = (p: Partial<PlacementQuote> = {}): PlacementQuote => ({
  quote_id: 'q',
  expires_at: '2999-01-01T00:00:00Z',
  outputs: [{ lockingScript: T, satoshis: 1000 }],
  memo: 'bitsign-bshares n',
  memo_script: '006a11' + 'aa'.repeat(17),
  ...p,
});

describe('bShares memo-bound payment (audit M5)', () => {
  test('a good quote passes', () => expect(checkQuote(company, offer, q())).toBeNull());
  test('wrong treasury script is refused', () =>
    expect(checkQuote(company, offer, q({ outputs: [{ lockingScript: '76a9', satoshis: 1000 }] }))).not.toBeNull());
  test('wrong amount is refused', () =>
    expect(checkQuote(company, offer, q({ outputs: [{ lockingScript: T, satoshis: 999 }] }))).not.toBeNull());
  test('extra outputs are refused', () =>
    expect(checkQuote(company, offer, q({ outputs: [q().outputs[0], q().outputs[0]] }))).not.toBeNull());
  test('a very large memo is refused', () =>
    expect(checkQuote(company, offer, q({ memo_script: '006a' + 'aa'.repeat(100_000) }))).toMatch(/too large/));
  test('a non-data memo is refused', () =>
    expect(checkQuote(company, offer, q({ memo_script: '76a914' }))).not.toBeNull());
});

describe('what an investor pays is checked before the quote', () => {
  const at = (treasury: object, over: object = {}) =>
    offerProblem({ ...company, treasury } as never, { ...offer, ...over } as never);

  test('the treasury is the multisig the page says, and the total is shares × price', () => {
    expect(offerProblem(company, offer)).toBeNull();
    expect(parseTreasury(T)).toEqual({ m: 2, pubKeys: KEYS });
  });

  test('one key where the page says two of three, a plain address, or anything after the keys: refused', () => {
    const one = treasuryLock(1, KEYS).toHex();
    expect(at({ lockingScriptHex: one, m: 2, n: 3 })).toMatch(/not the 2-of-3/);
    expect(at({ lockingScriptHex: treasuryLock(2, KEYS.slice(0, 2)).toHex(), m: 2, n: 3 })).toMatch(/not the 2-of-3/);
    for (const script of [`76a914${'11'.repeat(20)}88ac`, `${T}51`, '', 'zz'])
      expect(at({ lockingScriptHex: script, m: 2, n: 3 })).toMatch(/not the 2-of-3/);
    // The quote agreeing with it changes nothing: both come from the same server.
    const bad = { ...company, treasury: { lockingScriptHex: one, m: 2, n: 3 } } as never;
    expect(checkQuote(bad, offer, q({ outputs: [{ lockingScript: one, satoshis: 1000 }] }))).toMatch(/not the 2-of-3/);
  });

  test('a total that is not the price shown: refused', () => {
    expect(at(company.treasury!, { sats: 100_000 })).toMatch(/not the shares at the price/);
    expect(at(company.treasury!, { pricePence: undefined })).toMatch(/no price/);
  });

  test("a director's wallet locks shares only with its own key", async () => {
    const made: unknown[] = [];
    const ctx = {
      wallet: {
        getPublicKey: async () => ({ publicKey: KEYS[0] }),
        createAction: async (a: unknown) => void made.push(a),
      },
    } as never;
    const approved = { ...offer, status: 'approved', unlockHeight: 900_000, investorPubKey: KEYS[1] };
    const issue = (directorPubKey: string) =>
      issueShareToken(ctx, { ...approved, directorPubKey } as never, { shares: 10 } as never, KEYS[1]);
    await expect(issue(KEYS[2])).rejects.toThrow("isn't this wallet's");
    expect(made).toEqual([]);
  });

  test('shares are issued only to the investor key the director checked', async () => {
    const made: unknown[] = [];
    const ctx = {
      wallet: {
        getPublicKey: async () => ({ publicKey: KEYS[0] }),
        createAction: async (a: unknown) => {
          made.push(a);
          return { txid: 'ab'.repeat(32) };
        },
      },
    } as never;
    const o = {
      ...offer,
      status: 'approved',
      unlockHeight: 900_000,
      directorPubKey: KEYS[0],
      investorPubKey: KEYS[1],
    } as never;
    const cert = {
      p: '403',
      op: 'allot',
      ticker: 'CO',
      company: 'Co',
      shareClass: 'Ordinary',
      shares: 10,
      holder: 'them',
      offerId: 'o1',
      allottedAt: '2026-12-01',
      register: 'r',
    } as never;
    for (const seen of [null, KEYS[2]])
      await expect(issueShareToken(ctx, o, cert, seen)).rejects.toThrow(INVESTOR_KEY_NOT_CHECKED);
    expect(made).toEqual([]);
    expect((await issueShareToken(ctx, o, cert, KEYS[1])).outpoint).toBe(`${'ab'.repeat(32)}.0`);
  });
});
