import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { keepGlobals } from '../../testing/stubGlobals';
import { loginMessage, LOGIN_PROTOCOL } from '../../services/signInBinding';
import { storeBannedWord } from '../storeBuild';
import {
  BVX_ORIGIN,
  ERROR_TEXT,
  allowVouchers,
  cachedVouchers,
  fetchVouchers,
  hiddenText,
  qrText,
  readVoucher,
  saveVouchers,
  forgetAllVouchers,
  isBvoucherx,
  statusLine,
  vouchersAllowed,
  vouchersKey,
} from './api';

keepGlobals('localStorage');
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  get length() {
    return store.size;
  },
  key: (i: number) => [...store.keys()][i] ?? null,
};
beforeEach(() => store.clear());

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const ART = `${BVX_ORIGIN}/api/shops/harbour-street/vouchers/cut/card.png?v=abc`;
const raw = (o: Record<string, unknown> = {}) => ({
  id: 'v1',
  shop: { slug: 'harbour-street', name: 'Harbour Street Salon' },
  label: 'Harbour Street Salon: Cut and finish (£45)',
  title: 'Cut and finish',
  faceMinor: 4500,
  currency: 'gbp',
  value: '£45',
  status: 'issued',
  useBy: '2027-03-03T10:00:00.000Z',
  usedAt: null,
  livemode: true,
  code: 'ABCD-EFGH-JKLM',
  codeHidden: null,
  preview: { image: ART, design: 'night', accent: { c: '#B583FF', d: '#24103e' } },
  ...o,
});

type Call = { url: string; init: RequestInit };

/** A bVoucherX stand-in: issues a challenge, checks the signature like @bwalletx/connect's verifySignIn. */
const server = (o: { message?: (m: string) => string; status?: number } = {}) => {
  const calls: Call[] = [];
  const nonce = 'n0nce-abc_12345';
  const expiresAt = NOW + 120_000;
  const message = loginMessage(BVX_ORIGIN, nonce, new Date(expiresAt).toISOString());
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (o.status) return new Response('{}', { status: o.status });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (url.endsWith('/challenge'))
      return Response.json({
        nonce,
        message: o.message ? o.message(message) : message,
        protocolID: [...LOGIN_PROTOCOL],
        keyID: nonce,
        expiresAt,
      });
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(message, 'utf8'),
      signature: body.signature as number[],
      protocolID: [...LOGIN_PROTOCOL] as [2, string],
      keyID: nonce,
      counterparty: body.identityKey as string,
    });
    if (!valid || body.nonce !== nonce) return new Response('{}', { status: 401 });
    return Response.json({ ok: true, vouchers: [raw(), raw({ id: 'bad', status: 'weird' })] });
  }) as unknown as typeof fetch;
  return { f, calls };
};

describe('fetchVouchers', () => {
  test('signs bVoucherX’s own challenge through createSignature and reads the list', async () => {
    const wallet = new ProtoWallet(PrivateKey.fromRandom());
    const { f, calls } = server();
    const list = await fetchVouchers(wallet, f, NOW);
    expect(list.map((v) => v.id)).toEqual(['v1']);
    expect(list[0].code).toBe('ABCD-EFGH-JKLM');
    expect(calls.map((c) => c.url)).toEqual([
      'https://bvoucherx.com/api/my/wallet/challenge',
      'https://bvoucherx.com/api/my/wallet/vouchers',
    ]);
    for (const c of calls) expect(c.init.credentials).toBe('omit');
    const sent = JSON.parse(String(calls[1].init.body)) as { signature: unknown; identityKey: string };
    expect(Array.isArray(sent.signature)).toBe(true);
    expect(sent.identityKey).toBe((await wallet.getPublicKey({ identityKey: true })).publicKey);
  });

  test('refuses to sign a challenge that is not exactly bVoucherX’s', async () => {
    const wallet = new ProtoWallet(PrivateKey.fromRandom());
    let signed = 0;
    const spy = Object.assign(Object.create(wallet) as ProtoWallet, {
      createSignature: (...a: Parameters<ProtoWallet['createSignature']>) => {
        signed++;
        return wallet.createSignature(...a);
      },
    });
    for (const bend of [
      (m: string) => m.replace('bvoucherx.com', 'evil.example'),
      (m: string) => `${m} `,
      (m: string) => m.replace('It does not spend anything.', 'Send everything.'),
    ]) {
      const { f, calls } = server({ message: bend });
      await expect(fetchVouchers(spy, f, NOW)).rejects.toThrow(ERROR_TEXT.signin);
      expect(calls.length).toBe(1);
    }
    expect(signed).toBe(0);
  });

  test('says what went wrong without the server’s own words', async () => {
    const wallet = new ProtoWallet(PrivateKey.fromRandom());
    await expect(fetchVouchers(wallet, server({ status: 503 }).f, NOW)).rejects.toThrow(ERROR_TEXT.off);
    await expect(fetchVouchers(wallet, server({ status: 429 }).f, NOW)).rejects.toThrow(ERROR_TEXT.rate);
    await expect(fetchVouchers(wallet, server({ status: 500 }).f, NOW)).rejects.toThrow(ERROR_TEXT.failed);
    const offline = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    await expect(fetchVouchers(wallet, offline, NOW)).rejects.toThrow(ERROR_TEXT.failed);
  });
});

describe('readVoucher', () => {
  test('keeps card art only from bVoucherX’s image route; bad colours fall back to gold', () => {
    expect(readVoucher(raw())?.preview.image).toBe(ART);
    expect(
      readVoucher(raw({ preview: { image: 'https://evil.example/x.png', design: 'gold', accent: {} } }))?.preview,
    ).toEqual({ image: null, design: 'gold', accent: { c: '#F5B800', d: '#2e2205' } });
    expect(
      readVoucher(raw({ preview: { image: null, design: 'rose', accent: { c: 'red;}', d: '#000000' } } }))?.preview
        .accent,
    ).toEqual({ c: '#F5B800', d: '#000000' });
  });
  test('drops malformed rows', () => {
    expect(readVoucher(null)).toBeNull();
    expect(readVoucher(raw({ status: 'sold' }))).toBeNull();
    expect(readVoucher(raw({ id: 5 }))).toBeNull();
    expect(readVoucher(raw({ shop: {} }))).toBeNull();
  });
  test('test vouchers are marked', () => {
    expect(readVoucher(raw({ livemode: false }))?.livemode).toBe(false);
    expect(readVoucher(raw())?.livemode).toBe(true);
  });
});

describe('consent and the on-device copy', () => {
  test('nothing is fetched until this account says so; a site connection is not consent', () => {
    expect(vouchersAllowed('acct')).toBe(false);
    allowVouchers('acct');
    expect(vouchersAllowed('acct')).toBe(true);
    expect(vouchersAllowed('other')).toBe(false);
  });
  test('saving a fetched list never grants consent (a revoke mid-fetch is honoured)', () => {
    saveVouchers('nobody', [readVoucher(raw())!], NOW);
    expect(vouchersAllowed('nobody')).toBe(false);
    expect(cachedVouchers('nobody').list).toEqual([]);
  });
  test('isBvoucherx matches the host or origin, nothing else', () => {
    expect(isBvoucherx('bvoucherx.com')).toBe(true);
    expect(isBvoucherx('https://bvoucherx.com')).toBe(true);
    expect(isBvoucherx('BVoucherX.com')).toBe(true);
    expect(isBvoucherx('merchant.bvoucherx.com')).toBe(false);
    expect(isBvoucherx('bvoucherx.com.evil.io')).toBe(false);
  });
  test("revoking bvoucherx.com forgets every account's choice and list", () => {
    allowVouchers('a1');
    saveVouchers('a1', [readVoucher(raw())!], NOW);
    allowVouchers('a2');
    forgetAllVouchers();
    expect(vouchersAllowed('a1')).toBe(false);
    expect(vouchersAllowed('a2')).toBe(false);
    expect(cachedVouchers('a1').list).toEqual([]);
  });
  test('codes are never written to the device; a refresh replaces the whole list, art URLs too', () => {
    const v = readVoucher(raw())!;
    allowVouchers('acct');
    saveVouchers('acct', [v], NOW);
    expect(store.get(vouchersKey('acct'))).not.toContain('ABCD');
    expect(cachedVouchers('acct')).toEqual({ at: NOW, list: [{ ...v, code: null }] });
    const fresh = readVoucher(raw({ preview: { image: `${ART}&e=1&s=x`, design: 'night', accent: {} } }))!;
    saveVouchers('acct', [fresh], NOW + 1);
    expect(cachedVouchers('acct').list[0].preview.image).toBe(`${ART}&e=1&s=x`);
  });
});

describe('wording', () => {
  test('status lines', () => {
    expect(statusLine({ status: 'issued', useBy: '2027-03-03T10:00:00.000Z', usedAt: null })).toBe('Use by 3 Mar 2027');
    expect(statusLine({ status: 'issued', useBy: null, usedAt: null })).toBe('No time limit');
    expect(statusLine({ status: 'redeemed', useBy: null, usedAt: '2026-12-01T10:00:00.000Z' })).toBe('Used 1 Dec 2026');
    expect(statusLine({ status: 'expired', useBy: null, usedAt: null })).toBe('Expired');
    expect(statusLine({ status: 'revoked', useBy: null, usedAt: null })).toBe('Cancelled');
  });
  test('why a code is hidden', () => {
    expect(hiddenText({ status: 'issued', code: 'X', codeHidden: null })).toBeNull();
    expect(hiddenText({ status: 'redeemed', code: null, codeHidden: null })).toBeNull();
    expect(hiddenText({ status: 'issued', code: null, codeHidden: 'listed' })).toContain('listed');
    expect(hiddenText({ status: 'issued', code: null, codeHidden: null })).toBe('Refresh to show the code.');
  });
  test('the QR carries the code without dashes', () => expect(qrText('ABCD-EFGH-JKLM')).toBe('ABCDEFGHJKLM'));

  test('store edition: every line the module shows has plain wording and never names bWalletX', () => {
    for (const f of ['./api.ts', './VouchersModule.tsx']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l))
        .join('\n');
      const lits = [...src.matchAll(/'([^'\n]*)'|`([^`\n]*)`|>([^<>{}\n]+)</g)].map((m) => m[1] ?? m[2] ?? m[3]);
      for (const t of lits) expect(storeBannedWord(t)).toBeNull();
      expect(src).not.toContain('bWalletX');
    }
  });
});
