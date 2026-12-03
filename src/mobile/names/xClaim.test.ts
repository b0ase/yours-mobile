import { describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import {
  claimAliasFromPath,
  claimRoute,
  claimView,
  newNonce,
  parseXClaimReturn,
  startXClaim,
  takeXClaimResult,
  X_CLAIM_CLIENT,
  xClaimStartUrl,
} from './xClaim';
import { toPublic, toRouter } from '../url/publicUrl';
// The server's side: the start URL must pass its checks, and the fragment is what it sends back.
const xFront = require('../../../site/lib/xFront.js');
const { CLIENTS } = require('../../../site/lib/authClients.js');

const priv = PrivateKey.fromRandom();
const KEY = { priv, publicKey: priv.toPublicKey().toString() };
const fragment = (nonce: string) =>
  xFront.encodeAttestation(
    xFront.signAttestation(KEY, {
      identityKey: '02' + 'ab'.repeat(32),
      x: { id: '1015117066947452928', username: 'FThooligan' },
      aud: X_CLAIM_CLIENT,
      nonce,
      issuedAt: new Date().toISOString(),
    }),
  );
const memory = () => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};

describe('claim links', () => {
  test('/claim/<alias> ↔ /m/claim/<alias>; bad aliases are not claim links', () => {
    expect(toRouter('/claim/hooligan', '')).toBe('/m/claim/hooligan');
    expect(toPublic('/m/claim/hooligan', '')).toBe('/claim/hooligan');
    expect(claimRoute('hooligan')).toBe('/m/claim/hooligan');
    expect(claimAliasFromPath('/claim/Hooligan')).toBe('hooligan');
    expect(claimAliasFromPath('/m/claim/hooligan/')).toBe('hooligan');
    expect(claimAliasFromPath('/claim/a.x')).toBe(null);
    expect(claimAliasFromPath('/claim/-bad')).toBe(null);
    expect(claimAliasFromPath('/names')).toBe(null);
  });

  test('Continue with X starts with the bwalletx client and returns to the claim page; the server accepts it', () => {
    const nonce = newNonce();
    expect(nonce).toMatch(/^[0-9a-f]{36}$/);
    const u = new URL(xClaimStartUrl('hooligan', 'https://web.bwalletx.com', nonce));
    expect(u.origin + u.pathname).toBe('https://auth.bwalletx.com/x');
    expect(u.searchParams.get('client')).toBe('bwalletx');
    expect(u.searchParams.get('return')).toBe('https://web.bwalletx.com/claim/hooligan');
    expect(u.searchParams.get('nonce')).toBe(nonce);
    expect(xFront.validReturn(u.searchParams.get('return'), 'bwalletx', CLIENTS)).toBeTruthy();
    // Never to a site that isn't the wallet.
    expect(xFront.validReturn('https://evil.test/claim/hooligan', 'bwalletx', CLIENTS)).toBeFalsy();
  });

  test('startXClaim keeps the nonce for this tab and goes to X', () => {
    const s = memory();
    let went = '';
    // Never a fake global `location`: other files (url/resume.test.ts) read window.location in a serial run.
    startXClaim('hooligan', s, (u) => (went = u), 'https://web.bwalletx.com');
    const kept = JSON.parse(s.m.get('bwx:xclaim-nonce')!);
    expect(kept.alias).toBe('hooligan');
    expect(new URL(went).searchParams.get('nonce')).toBe(kept.nonce);
  });
});

describe('back from X', () => {
  const started = { alias: 'hooligan', nonce: 'n0nce-123456' };
  test('takes the attestation for the claim it was started for, with this tab’s nonce', () => {
    const r = parseXClaimReturn('/claim/hooligan', `#bwx_x=${fragment(started.nonce)}`, started);
    expect(r && 'attestation' in r && r.xUsername).toBe('FThooligan');
  });
  test('refuses another page’s or another tab’s sign-in; says why X failed', () => {
    const other = parseXClaimReturn('/claim/hooligan', `#bwx_x=${fragment('other-nonce-1')}`, started);
    expect(other && 'error' in other).toBe(true);
    const noStart = parseXClaimReturn('/claim/hooligan', `#bwx_x=${fragment(started.nonce)}`, null);
    expect(noStart && 'error' in noStart).toBe(true);
    const elsewhere = parseXClaimReturn('/claim/kurt', `#bwx_x=${fragment(started.nonce)}`, started);
    expect(elsewhere && 'error' in elsewhere).toBe(true);
    const off = parseXClaimReturn('/claim/hooligan', '#bwx_x_error=unavailable', started);
    expect(off && 'error' in off && off.error).toContain('Link your accounts');
    expect(parseXClaimReturn('/claim/hooligan', '#bwx_x=%%%', started)).toMatchObject({ alias: 'hooligan' });
    expect(parseXClaimReturn('/names', `#bwx_x=${fragment(started.nonce)}`, started)).toBe(null);
  });
  test('the kept result is read once, only for its own alias', () => {
    const s = memory();
    s.setItem('bwx:xclaim-result', JSON.stringify({ alias: 'hooligan', attestation: 'abc', xUsername: 'x' }));
    expect(takeXClaimResult('kurt', s)).toBe(null);
    expect(takeXClaimResult('hooligan', s)).toMatchObject({ attestation: 'abc' });
    expect(takeXClaimResult('hooligan', s)).toBe(null);
  });
});

describe('claimView', () => {
  test('which screen', () => {
    expect(
      claimView({ alias: 'h', status: 'held', xHandle: 'fthooligan' }, { status: 'held-x', available: false }),
    ).toEqual({ kind: 'sign-in', xHandle: 'fthooligan' });
    expect(
      claimView({ alias: 'h', status: 'held', xHandle: 'fthooligan' }, { status: 'free', available: true }),
    ).toEqual({
      kind: 'ready',
      xHandle: 'fthooligan',
    });
    expect(claimView({ alias: 'h', status: 'claimed' }, { status: 'taken', available: false }).kind).toBe('taken');
    expect(claimView({ alias: 'h', status: 'claimed' }, { status: 'mine', available: true }).kind).toBe('mine');
    expect(claimView({ alias: 'h', status: 'none' }, null).kind).toBe('not-reserved');
    expect(claimView(null, null).kind).toBe('not-reserved');
  });
});
