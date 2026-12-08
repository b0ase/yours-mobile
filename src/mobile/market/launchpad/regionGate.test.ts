import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import { keepGlobals } from '../../../testing/stubGlobals';
import {
  NOT_IN_UK_LABEL,
  RegionBlockedError,
  __setRegionStatusForTests,
  assertExchangeAllowed,
  getRegionStatus,
  retryRegionCheck,
} from '../../region/region';
import { cancelTrade, executeTrade, prepareTrade, type PreparedTrade, type Wallet } from './client';
import { deployLaunch, payLaunchDeposit, type LaunchTickets } from '../../exchange/launch/launchNet';
import { defaultLaunchOptions, emptyLaunchForm } from '../../exchange/launch/launch';

/**
 * BlastPad curve buy / sell and coin launches in bWalletX (owner, 8 Dec 2026): refused for the UK and an unknown
 * region (fail closed), allowed after a positive "not UK" answer. A trade or launch already under way still finishes.
 */

keepGlobals('fetch', 'localStorage');
afterAll(() => __setRegionStatusForTests('checking'));

const TOKEN = `${'ab'.repeat(32)}_0`;
const ADDR = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const posts: { url: string; body: unknown }[] = [];
let geo: unknown = {};

/** The geo endpoint answers `geo`; BlastPad requests are recorded and answered with an empty object. */
const fakeFetch = (async (url: string, init?: RequestInit) => {
  if (String(url).includes('/api/geo')) return { ok: true, json: async () => geo } as Response;
  posts.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
  return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
}) as unknown as typeof fetch;

/** Sets the app-wide region the way the app does: a real lookup against the (fake) geo endpoint. */
const answer = async (body: unknown) => {
  geo = body;
  globalThis.fetch = fakeFetch;
  return retryRegionCheck();
};

const REACHED_WALLET = 'reached the wallet';
const wallet = (): Wallet =>
  ({
    client: {
      getPublicKey: async () => {
        throw new Error(REACHED_WALLET);
      },
    },
    address: ADDR,
    publicKey: '',
  }) as unknown as Wallet;

const deploys: string[] = [];
const tickets = {
  deployBsv21: async () => {
    deploys.push('deploy');
    throw new Error('deployed');
  },
  chatClient: async () => null,
  openRoom: async () => null,
} as unknown as LaunchTickets;
const form = { ...emptyLaunchForm(), name: 'Geo Test', ticker: 'GEOTEST', supply: '1000000' };
const launch = () =>
  deployLaunch({} as OneSatContext, form, defaultLaunchOptions(), { icon: null, depositSats: 1 }, tickets);

beforeEach(() => {
  posts.length = 0;
  deploys.length = 0;
});

describe('BlastPad region gate', () => {
  test('GB: curve buy, sell and launch are refused before any wallet call, server request or deploy', async () => {
    expect(await answer({ country: 'GB' })).toBe('uk');
    await expect(prepareTrade(wallet(), { id: TOKEN, sym: 'GEO' }, 'buy', 100_000n, 0n, 300)).rejects.toThrow(
      RegionBlockedError,
    );
    await expect(prepareTrade(wallet(), { id: TOKEN, sym: 'GEO' }, 'sell', 10n, 0n, 300)).rejects.toThrow(
      NOT_IN_UK_LABEL,
    );
    await expect(launch()).rejects.toThrow(RegionBlockedError);
    expect(posts).toEqual([]);
    expect(deploys).toEqual([]);
  });

  test('missing country (and a failed lookup) count as UK', async () => {
    expect(await answer({})).toBe('unknown');
    await expect(prepareTrade(wallet(), { id: TOKEN, sym: 'GEO' }, 'buy', 100_000n, 0n, 300)).rejects.toThrow(
      RegionBlockedError,
    );
    await expect(launch()).rejects.toThrow(RegionBlockedError);
    expect(await answer(null)).toBe('unknown');
    expect(() => assertExchangeAllowed()).toThrow(RegionBlockedError);
    // Still checking is not an answer either.
    expect(() => assertExchangeAllowed('checking')).toThrow(RegionBlockedError);
    expect(posts).toEqual([]);
    expect(deploys).toEqual([]);
  });

  test('US: the trade goes on to the wallet and the launch goes on to the deploy', async () => {
    expect(await answer({ country: 'US' })).toBe('allowed');
    await expect(prepareTrade(wallet(), { id: TOKEN, sym: 'GEO' }, 'buy', 100_000n, 0n, 300)).rejects.toThrow(
      REACHED_WALLET,
    );
    await expect(launch()).rejects.toThrow('deployed');
    expect(deploys).toEqual(['deploy']);
  });

  test('in flight from GB: a prepared trade can still be cancelled or finished, and a launch deposit still pays', async () => {
    __setRegionStatusForTests('allowed');
    globalThis.fetch = fakeFetch;
    const prepared = {
      w: wallet(),
      coin: { id: TOKEN, sym: 'GEO' },
      side: 'buy',
      amount: 100_000n,
      plan: { lease: 'lease-1', expires: Date.now() - 60_000 },
      checked: {},
      minSats: 0n,
      buyKey: null,
      sellCoins: [],
    } as unknown as PreparedTrade;
    expect(await answer({ country: 'GB' })).toBe('uk');
    expect(getRegionStatus()).toBe('uk');

    await cancelTrade(prepared);
    expect(posts).toEqual([
      { url: 'https://www.tokenblaster.lol/api/launch/trade', body: { step: 'cancel', lease: 'lease-1' } },
    ]);
    // executeTrade is not gated: this stale plan fails on its expiry (not the region) and releases the pool.
    posts.length = 0;
    await expect(executeTrade(prepared)).rejects.toThrow('This quote expired');
    expect(posts.map((p) => (p.body as { step: string }).step)).toEqual(['cancel']);

    // The deposit after a deploy is not gated: one already paid for this coin is reported back, not refused.
    const g = globalThis as { localStorage?: unknown };
    g.localStorage = {
      getItem: (k: string) =>
        k.startsWith('bwallet.indexFund.') ? JSON.stringify({ txid: 'f'.repeat(64), sats: 7, at: 1 }) : null,
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(await payLaunchDeposit({} as OneSatContext, TOKEN, 'GEO', 10_010_000)).toEqual({
      txid: 'f'.repeat(64),
      sats: 7,
    });
  });
});
