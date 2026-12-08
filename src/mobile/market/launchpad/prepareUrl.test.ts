import { expect, test } from 'bun:test';
import { PREPARE_URL } from './client';

// tokenblaster's /api/launch/trade refuses a prepare posted without ?step=prepare (its firewall rate-limits on the
// query). bWalletX left it off from 28 Oct to 8 Dec 2026, so every in-app curve quote failed.
test('the curve quote is posted with ?step=prepare', () => {
  expect(new URL(PREPARE_URL, 'https://www.tokenblaster.lol').searchParams.get('step')).toBe('prepare');
  expect(new URL(PREPARE_URL, 'https://www.tokenblaster.lol').pathname).toBe('/api/launch/trade');
});
