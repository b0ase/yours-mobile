import { describe, expect, test } from 'bun:test';
import { NETWORK_MAYBE_SENT_MESSAGE, classifySendError } from '../utils/sendErrors';
import { insufficientFundsMessage } from './fundingPrep';
import {
  COIN_HISTORY_MESSAGE,
  SITE_SHORT_MESSAGE,
  WALLET_INTERNAL_MESSAGE,
  siteActionError,
  siteFundsText,
} from './siteActionError';

const werr = (name: string, message: string) => Object.assign(new Error(message), { name, code: name });

describe('siteActionError', () => {
  test('bare WERR_INTERNAL: plain message, code kept', () => {
    const r = siteActionError(
      werr('WERR_INTERNAL', 'An internal error has occurred.'),
      'An internal error has occurred.',
    );
    expect(r).toEqual({ error: WALLET_INTERNAL_MESSAGE, code: 'WERR_INTERNAL' });
    expect(r.error).not.toMatch(/internal error has occurred/);
    expect(r.error).not.toMatch(/nothing was (sent|broadcast)/i); // it can come after the broadcast
  });
  test("a coin's parent could not be loaded: coin-history message", () => {
    const e = werr(
      'WERR_INVALID_PARAMETER',
      `The txid ${'cd'.repeat(32)} parameter must be valid transaction on chain main`,
    );
    expect(siteActionError(e, e.message)).toEqual({ error: COIN_HISTORY_MESSAGE, code: 'WERR_INVALID_PARAMETER' });
  });
  test('network trouble: says so, and never promises that nothing was sent', () => {
    const r = siteActionError(new Error('Failed to fetch'), 'Failed to fetch');
    expect(r.error).toBe(NETWORK_MAYBE_SENT_MESSAGE);
    expect(r.error).not.toMatch(/nothing was sent/i);
    expect(r.code).toBeUndefined();
  });
  test('specific messages are left alone', () => {
    const e = werr('WERR_BROADCAST_FAILED', 'refused');
    expect(siteActionError(e, 'The network refused this payment.')).toEqual({
      error: 'The network refused this payment.',
      code: 'WERR_BROADCAST_FAILED',
    });
  });
  test('too little money: the site is told that, never how much there is or how much is missing', () => {
    const raw =
      'Insufficient funds in the available inputs to cover the cost of the required outputs and the transaction fee (696 more satoshis are needed, for a total of 746)';
    const e = werr('WERR_INSUFFICIENT_FUNDS', raw);
    const own = insufficientFundsMessage(e, { spendable: 50, arriving: 7, sweepable: 3, held: 0, unsweepable: 2 });
    expect(own).toContain('50 sats'); // the wallet's own pages keep the figures
    for (const described of [own, raw, `Coins refreshed. ${own}`]) {
      const r = siteActionError(e, described);
      expect(r).toEqual({ error: SITE_SHORT_MESSAGE, code: 'WERR_INSUFFICIENT_FUNDS' });
      expect(siteActionError(new Error('wrapped'), described).error).toBe(SITE_SHORT_MESSAGE);
    }
    expect(SITE_SHORT_MESSAGE).toMatch(/^Insufficient funds/); // sites match on it
    expect(SITE_SHORT_MESSAGE).not.toMatch(/\d/);
    expect(classifySendError({ message: SITE_SHORT_MESSAGE, code: '' }).kind).toBe('insufficient-funds');
    expect(siteFundsText('Something else, 5 sats')).toBe('Something else, 5 sats');
  });
});
