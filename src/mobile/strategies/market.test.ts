import { afterEach, describe, expect, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import { ORDFS_CONTENT } from '../mint/inscriptionText';
import { buyStrategy, STRATEGIES_API, type Listing } from './market';
import { ENVELOPE_FORMAT, type Envelope } from './strategyNft';

const ORIGIN = `${'ab'.repeat(32)}_0`;
const AUTHOR = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const OTHER = '1CounterpartyXXXXXXXXXXXXXXXUWLpVr';
const env: Envelope = {
  format: ENVELOPE_FORMAT,
  name: 'Dip buyer',
  version: '1',
  description: 'Buys dips',
  spec: { trades: 'x', risk: 'low', spends: 'x', often: 'x', stops: 'x', needs: 'x' } as unknown as Envelope['spec'],
  author: { name: 'Ann', address: AUTHOR },
  sale: { priceUsd: 5, copies: 10, payTo: AUTHOR },
  keyHash: 'cd'.repeat(32),
  iv: 'aXY=',
  ciphertext: 'Y3Q=',
};
const shownOf = ({ iv: _iv, ciphertext: _c, ...shown }: Envelope): Listing => ({
  origin: ORIGIN,
  envelope: shown,
  sold: 0,
  createdAt: '',
});

describe('a strategy is paid for exactly as it was shown', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => void (globalThis.fetch = realFetch));

  /** What the buyer saw, what the catalogue says at paying time, and what is on chain (null: can't be read). */
  const buy = async (shown: Envelope, served: Envelope, chain: Envelope | null) => {
    globalThis.fetch = (async (u: string | URL) => {
      const url = String(u);
      if (url.startsWith(ORDFS_CONTENT))
        return chain ? new Response(JSON.stringify(chain)) : new Response('', { status: 502 });
      expect(url.startsWith(STRATEGIES_API)).toBe(true);
      return new Response(JSON.stringify({ strategy: { origin: ORIGIN, envelope: served, sold: 0 } }));
    }) as typeof fetch;
    let reached = false;
    const wallet = new Proxy(
      {},
      {
        get: () => async () => {
          reached = true;
          throw new Error('stop here');
        },
      },
    );
    const err = await buyStrategy({ wallet } as unknown as OneSatContext, shownOf(shown), 50).then(
      () => '',
      (e: Error) => e.message,
    );
    return { reached, err };
  };
  const paying = (over: Partial<Envelope['sale']>, author = AUTHOR): Envelope => ({
    ...env,
    author: { ...env.author, address: author },
    sale: { ...env.sale, ...over },
  });

  test('the same everywhere: the wallet is asked to pay', async () => {
    expect((await buy(env, env, env)).reached).toBe(true);
  });

  test.each([
    ['a dearer price', paying({ priceUsd: 500 })],
    ['another payee', paying({ payTo: OTHER }, OTHER)],
  ])('the catalogue answers %s after Buy: nothing is paid', async (_n, served) => {
    const r = await buy(env, served, served);
    expect(r.reached).toBe(false);
    expect(r.err).toContain('changed since you opened it');
  });

  test('a catalogue with its own payee from the start is caught by the chain', async () => {
    const theirs = paying({ payTo: OTHER }, OTHER);
    const r = await buy(theirs, theirs, env);
    expect(r).toEqual({ reached: false, err: expect.stringContaining('author put on chain') });
  });

  test('a payee who is not the author, or an original that cannot be read: nothing is paid', async () => {
    const odd = paying({ payTo: OTHER });
    expect((await buy(odd, odd, odd)).err).toContain('other than its author');
    const unread = await buy(env, env, null);
    expect(unread).toEqual({ reached: false, err: expect.stringContaining("Couldn't read") });
  });
});
