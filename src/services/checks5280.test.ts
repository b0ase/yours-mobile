/** Small checks added for 5.2.80. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PrivateKey } from '@bsv/sdk';
import { WalletBackupService } from '../backup/WalletBackupService';
import { isIncluded, withMain } from '../mobile/accountSync/engine';
import { emptyState } from '../mobile/accountSync/state';
import { resolvePaymail } from '../mobile/names/names';
import { encrypt } from '../utils/crypto';
import { FEE_PER_KB } from '../utils/constants';
import { MAX_FEE_PER_KB, safeFeeRate } from '../utils/feeRate';
import { AccountExistsError } from './accountErrors';
import { insufficientFundsMessage, isInsufficientFunds } from './fundingPrep';
import { sheetTamper } from './inPageTamper';
import { KeysService } from './Keys.service';
import { MESSAGE_BOX_ORIGINS, refuseStorageAuthFetchPayments } from './storagePaymentGuard';
import type { Account } from './types/chromeStorage.types';

const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');

test('Max with no spendable coin reads as "not enough", never as a raw parameter error', () => {
  const e = new Error('The o.satoshis parameter must be a valid number of satoshis');
  expect(isInsufficientFunds(e)).toBe(true);
  const text = insufficientFundsMessage(e, { spendable: 0, sweepable: 0, held: 0, unsweepable: 0, arriving: 5000 });
  expect(text).toContain('Insufficient funds');
  expect(text).not.toContain('o.satoshis');
});

test('importing a key whose account is already here never writes over it', async () => {
  const wif = () => PrivateKey.fromRandom().toWif();
  const wifs = { payPk: wif(), ordPk: wif(), identityPk: wif() };
  const identityAddress = PrivateKey.fromWif(wifs.identityPk).toPublicKey().toAddress();
  const writes: unknown[] = [];
  const keys = new KeysService({ getAllAccounts: () => [{ addresses: { identityAddress } }] } as never);
  Object.assign(keys, {
    getPassKeyAndSalt: async () => ({ passKey: 'a'.repeat(64), salt: 'b' }),
    storeEncryptedKeys: async (...a: unknown[]) => void writes.push(a),
  });
  await expect(keys.generateKeysFromWifAndStoreEncrypted('pw', wifs as never, false)).rejects.toBeInstanceOf(
    AccountExistsError,
  );
  expect(writes).toEqual([]);
});

describe('settings from a backup file', () => {
  const restored = async (settings: Record<string, unknown>, extra: object = {}) => {
    const [id, wallet, ord] = [PrivateKey.fromRandom(), PrivateKey.fromRandom(), PrivateKey.fromRandom()];
    const address = id.toPublicKey().toAddress();
    const encryptedKeys = await encrypt(
      JSON.stringify({ walletWif: wallet.toWif(), ordWif: ord.toWif(), identityWif: id.toWif() }),
      'c'.repeat(64),
    );
    const account = {
      name: 'A',
      addresses: { identityAddress: address },
      encryptedKeys,
      settings,
      ...extra,
    } as unknown as Account;
    return (await WalletBackupService.authenticateAccounts({ [address]: account }, 'c'.repeat(64)))[address];
  };

  test('the receive address, the fee, the scan and the sign-in sites are not taken as written', async () => {
    const a = await restored(
      {
        customFeeRate: 40_000_000,
        maxKeyIndex: 1e9,
        addressScanThrough: 1e9,
        twetch: { loginSites: ['x.example'], on: true },
        socialProfile: { displayName: 'A' },
      },
      { primaryAddress: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT' },
    );
    expect(a.primaryAddress).toBeUndefined();
    expect(a.settings as unknown).toEqual({
      customFeeRate: FEE_PER_KB,
      maxKeyIndex: 1000,
      twetch: { on: true },
      socialProfile: { displayName: 'A' },
    });
  });

  test('ordinary settings are kept', async () => {
    const a = await restored({ customFeeRate: 50, maxKeyIndex: 12, noApprovalLimit: 0 });
    expect(a.settings as unknown).toEqual({ customFeeRate: 50, maxKeyIndex: 12, noApprovalLimit: 0 });
  });

  test('a stored fee outside the range is never used', () => {
    for (const bad of [0, -1, NaN, Infinity, MAX_FEE_PER_KB + 1, '100', undefined, null])
      expect(safeFeeRate(bad)).toBe(FEE_PER_KB);
    expect(safeFeeRate(MAX_FEE_PER_KB)).toBe(MAX_FEE_PER_KB);
  });
});

test('a page that zooms the sheet away has tampered with it', () => {
  const el = (zoom: string) => ({ getPropertyValue: (p: string) => (p === 'zoom' ? zoom : '') });
  expect(sheetTamper([el('1'), el(''), el('normal')])).toBeNull();
  expect(sheetTamper([el('1'), el('0.05')])).toContain('zoom');
});

test('no payment to the message boxes is made because they ask for one', async () => {
  let paid = 0;
  const wallet = { createAction: async () => void paid++ };
  refuseStorageAuthFetchPayments(wallet, () => []);
  const pay = wallet.createAction as (a: unknown) => Promise<unknown>;
  for (const o of MESSAGE_BOX_ORIGINS)
    await expect(
      pay({ description: `Payment for request to ${o}/listMessages`, labels: ['brc105 x'] }),
    ).rejects.toThrow();
  expect(paid).toBe(0);
  await pay({ description: 'Payment for request to https://api.example/x', labels: ['brc105 x'] });
  expect(paid).toBe(1);
});

test('a different main account: accounts made under the last one are asked about again', () => {
  const s = { ...emptyState(), on: true, main: { address: 'old', key: 'k' }, made: { mine: true as const } };
  expect(isIncluded(s, 'mine')).toBe(true);
  const next = withMain(s, 'new');
  expect(isIncluded(next, 'mine')).toBe(false);
  expect(next.arrived?.mine).toBe('old');
  expect(isIncluded(withMain(s, 'old'), 'mine')).toBe(true);
});

test('a paymail server cannot send a lookup on to another address', async () => {
  const seen: [string, RequestInit | undefined][] = [];
  const f = async (u: string, init?: RequestInit) => {
    seen.push([u, init]);
    if (u.includes('.well-known'))
      return Response.json({ bsvalias: '1.0', capabilities: { pki: 'https://pay.example/id/{alias}@{domain.tld}' } });
    if (u.includes('/id/')) return Response.json({ pubkey: PrivateKey.fromRandom().toPublicKey().toString() });
    return new Response('{}', { status: 404 });
  };
  await resolvePaymail(f as never, 'a@pay.example').catch(() => undefined);
  const lookups = seen.filter(([u]) => u.includes('/id/'));
  expect(lookups.length).toBeGreaterThan(0);
  for (const [, init] of lookups) expect(init?.redirect).toBe('error');
});

test('changing account closes open permission sheets first, and leaves sites waiting for an unlock', () => {
  const sw = bg.slice(bg.indexOf('const switchAccount = async'), bg.indexOf('const createNewPopup'));
  expect(sw.indexOf("denyPermissionSheets('The account was changed')")).toBeGreaterThan(-1);
  expect(sw.indexOf('denyPermissionSheets(')).toBeLessThan(sw.indexOf("dropWalletContext('switchAccount')"));
  const deny = bg.slice(bg.indexOf('denyPermissionSheets = (reason)'), bg.indexOf('denyAllPendingPrompts = () => {'));
  for (const m of [
    'pendingPermissionRequests',
    'pendingGroupedPermissionRequests',
    'pendingCounterpartyPermissionRequests',
    'permissionBundler',
  ])
    expect(deny).toContain(`${m}.clear()`);
  expect(deny).not.toContain('pendingWalletWaiters');
});
