import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KYC_CERT_TYPE } from '../kyc/certType';
import { pairedOrigin } from '../../services/originKey';
import {
  addProof,
  forgetProofs,
  loadProofs,
  MAX_PROOFS,
  PROOF_LOG_KEY,
  proofEntry,
  recordProof,
  recordProofs,
  type ProofEntry,
} from './proofLog';

const g = globalThis as { chrome?: unknown };
const before = g.chrome;
let store: Record<string, unknown> = {};
beforeEach(() => {
  store = { accounts: { A: {}, B: {} } };
  g.chrome = {
    storage: {
      local: {
        get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
        set: async (v: Record<string, unknown>) => void Object.assign(store, structuredClone(v)),
      },
    },
  };
});
afterEach(() => {
  g.chrome = before;
});

const entry = (at: number): ProofEntry => proofEntry('shop.example', KYC_CERT_TYPE, ['over18'], at);

describe('what is kept', () => {
  test('host, plain names and time; never a value', () => {
    expect(proofEntry('https://shop.example/age?x=1', KYC_CERT_TYPE, ['over18', 'expiresAt'], 5)).toEqual({
      at: 5,
      site: 'shop.example',
      fields: ['Over 18', 'When it expires'],
    });
    expect(proofEntry('shop.example:8443', 'other', ['email'], 5)).toEqual({
      at: 5,
      site: 'shop.example:8443',
      fields: ['email'],
      other: true,
    });
  });
  test('a site linked by QR code shows the host it claimed, marked', () => {
    const paired = pairedOrigin('https://shop.example', 'A'.repeat(22));
    expect(proofEntry(paired, KYC_CERT_TYPE, ['over18'], 1)).toMatchObject({ site: 'shop.example', linked: true });
  });
  test('newest first, 200 per account', () => {
    let log = {};
    for (let i = 0; i < MAX_PROOFS + 5; i++) log = addProof(log, 'A', entry(i));
    const list = (log as Record<string, ProofEntry[]>).A;
    expect(list).toHaveLength(MAX_PROOFS);
    expect(list[0].at).toBe(MAX_PROOFS + 4);
    expect(addProof(log, 'B', entry(1))).toMatchObject({ A: { length: MAX_PROOFS }, B: { length: 1 } });
  });
});

describe('per account, on this device', () => {
  test('one account never sees another’s; clearing one leaves the other', async () => {
    await Promise.all([recordProof('A', entry(1)), recordProof('A', entry(2)), recordProof('B', entry(3))]);
    expect((await loadProofs('A')).map((e) => e.at)).toEqual([2, 1]);
    await forgetProofs('A');
    expect(await loadProofs('A')).toEqual([]);
    expect((await loadProofs('B')).map((e) => e.at)).toEqual([3]);
  });
  test('an account no longer on the device gets no new record', async () => {
    await recordProof('GONE', entry(1));
    expect(store[PROOF_LOG_KEY]).toBeUndefined();
  });
  test('removing an account clears its list (the one place every removal goes through)', () => {
    const s = readFileSync(join(import.meta.dir, '../accountSync/engine.ts'), 'utf8');
    const body = s.slice(s.indexOf('export const removeAccountHere'));
    expect(body.slice(0, body.indexOf('\n};'))).toContain('forgetProofs(id)');
    // The whole wallet's removal clears chrome.storage.local, where the list lives.
    expect(readFileSync(join(import.meta.dir, '../forgot/wipe.ts'), 'utf8')).toContain('chrome.storage.local.clear()');
  });
});

describe('recordProofs: the wallet every site call goes through', () => {
  const make = (prove: () => Promise<unknown>) => {
    const kept: [string, ProofEntry][] = [];
    const wallet = { proveCertificate: prove as (a: unknown, o?: string) => Promise<unknown> };
    recordProofs(wallet, {
      adminOriginator: 'admin',
      account: 'A',
      now: () => 7,
      record: async (a, e) => void kept.push([a, e]),
    });
    return { wallet, kept };
  };
  const args = { certificate: { type: KYC_CERT_TYPE }, fieldsToReveal: ['over18'], verifier: 'v' };
  const result = { keyringForVerifier: { over18: 'c2VjcmV0' } };

  test('a site’s successful proof is recorded, and its answer is unchanged', async () => {
    const { wallet, kept } = make(async () => result);
    expect(await wallet.proveCertificate(args, 'shop.example')).toBe(result);
    expect(kept).toEqual([['A', { at: 7, site: 'shop.example', fields: ['Over 18'] }]]);
    expect(JSON.stringify(kept)).not.toContain('c2VjcmV0');
  });
  test('refused or failed: passed on, not recorded', async () => {
    const { wallet, kept } = make(async () => {
      throw new Error('Permission denied.');
    });
    await expect(wallet.proveCertificate(args, 'shop.example')).rejects.toThrow('Permission denied.');
    expect(kept).toEqual([]);
  });
  test('the wallet’s own calls are not recorded', async () => {
    const { wallet, kept } = make(async () => result);
    await wallet.proveCertificate(args, 'admin');
    await wallet.proveCertificate(args);
    expect(kept).toEqual([]);
  });
  test('a record that can’t be saved never fails the proof', async () => {
    const wallet = { proveCertificate: async (_a: unknown, _o?: string) => result as unknown };
    recordProofs(wallet, { adminOriginator: 'admin', account: 'A', record: () => Promise.reject(new Error('full')) });
    expect(await wallet.proveCertificate(args, 'shop.example')).toBe(result);
  });
  test('initWallet installs it on the wallet, for the account it opened', () => {
    const s = readFileSync(join(import.meta.dir, '../../initWallet.ts'), 'utf8');
    expect(s).toContain(
      'recordProofs(siteWallet, { adminOriginator: ADMIN_ORIGINATOR, account: keys.identityAddress });',
    );
    expect(() => recordProofs({}, { adminOriginator: 'a', account: 'A' })).toThrow('no proveCertificate');
  });
});
