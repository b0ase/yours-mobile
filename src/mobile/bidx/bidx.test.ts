import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { KycSummary } from '../kyc/kyc';
import { BidxView, type BidxViewProps } from './BidxView';
import { addedText, addErrorText, BIDENTITYX_TRY_URL, bidxState, contentsOf } from './model';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const kyc = (o: Partial<KycSummary> = {}): KycSummary => ({
  verified: true,
  over18: 'true',
  country: 'NZ',
  level: 2,
  issuedAt: '2026-12-01T00:00:00Z',
  expiresAt: '2027-12-01T00:00:00Z',
  serialNumber: 's',
  certifier: 'c',
  ...o,
});
const old = kyc({ expiresAt: '2026-12-20T00:00:00Z' });
const base = { loading: false, failed: false, kyc: null, last: null, nowMs: NOW };

describe('state', () => {
  test('loading, none, unread, expired', () => {
    expect(bidxState({ ...base, loading: true }).kind).toBe('loading');
    expect(bidxState(base).kind).toBe('none');
    expect(bidxState({ ...base, failed: true }).kind).toBe('unread');
    expect(bidxState({ ...base, last: old })).toEqual({ kind: 'expired', kyc: old });
    // A card that ends while the screen is open.
    expect(bidxState({ ...base, kyc: old }).kind).toBe('expired');
    // A certificate that is no longer in the wallet is not "ended".
    expect(bidxState({ ...base, last: kyc() }).kind).toBe('none');
  });
  test('verified: over 18, under 18, age not recorded', () => {
    for (const [over18, age] of [
      ['true', 'over18'],
      ['false', 'under18'],
      ['unknown', 'unknown'],
    ] as const)
      expect(bidxState({ ...base, kyc: kyc({ over18 }) })).toMatchObject({ kind: 'verified', age });
    // The last card shows while the wallet opens; a finished read without it takes it away.
    expect(bidxState({ ...base, loading: true, last: kyc() }).kind).toBe('verified');
    expect(bidxState({ ...base, loading: true, last: old }).kind).toBe('loading');
    // A re-read keeps the card up.
    expect(bidxState({ ...base, loading: true, kyc: kyc() }).kind).toBe('verified');
  });
});

describe('words', () => {
  test('errors say what to do next', () => {
    expect(addErrorText(new Error('not_verified'))).toContain('isn’t finished yet');
    expect(addErrorText(new Error('Certificate is for a different identity key.'))).toContain('another account');
    expect(addErrorText(new TypeError('Failed to fetch'))).toContain('Check your connection');
    expect(addErrorText(new Error('anything'), false)).toContain('Check your connection');
    expect(addErrorText(new Error('Certificate signature does not verify.'))).toContain('didn’t pass our checks');
    expect(addErrorText(new Error('Wallet is locked'))).toContain('Wallet is locked');
  });
  test('adding one leads somewhere', () => {
    expect(addedText(kyc(), NOW).next).toBe('try');
    expect(addedText(kyc({ over18: 'false' }), NOW)).toMatchObject({ next: null });
    expect(addedText(old, NOW).next).toBe('check');
  });
  test('what is in it', () => {
    expect(contentsOf(kyc()).map((r) => r.label)).toEqual([
      'Over 18',
      'Country',
      'ID check level',
      'ID was checked',
      'When it was issued',
      'When it expires',
    ]);
    expect(contentsOf(kyc({ country: '' }))[1].value).toBe('Not recorded');
  });
});

const noop = () => undefined;
const view = (o: Partial<BidxViewProps>) =>
  renderToStaticMarkup(
    createElement(BidxView, {
      state: { kind: 'none' },
      online: true,
      busy: false,
      message: null,
      proofs: [],
      onCheck: noop,
      onAdd: noop,
      onTry: noop,
      onRetry: noop,
      onClear: noop,
      ...o,
    }),
  );
const verified = (over18: KycSummary['over18']) => bidxState({ ...base, kyc: kyc({ over18 }) });

describe('screen', () => {
  test('not verified: two ways on; offline turns both off and says why', () => {
    const h = view({});
    expect(h).toContain('Get your ID checked');
    expect(h).toContain('Add my certificate');
    expect(h).not.toContain('disabled=""');
    const off = view({ online: false });
    expect(off.match(/disabled=""/g)).toHaveLength(2);
    expect(off).toContain('You’re offline');
  });
  test('verified: name, birth date and address covered, the honest note, Try it', () => {
    const h = view({ state: verified('true') });
    expect(h.match(/Not in this certificate/g)).toHaveLength(3);
    expect(h).toContain('Try it');
    expect(h).toContain('adult sites don’t accept it yet');
    expect(h).toContain('same certificate number and wallet key');
    expect(h).toContain('Nobody yet');
  });
  test('under 18 and age not recorded: no Try it', () => {
    for (const a of ['false', 'unknown'] as const) {
      const h = view({ state: verified(a) });
      expect(h).not.toContain('Try it');
      expect(h).toContain('Get your ID checked again');
    }
  });
  test('expired, unread and loading', () => {
    expect(view({ state: { kind: 'expired', kyc: old } })).toContain('Your ID check has ended');
    expect(view({ state: { kind: 'unread' } })).toContain('Try again');
    expect(view({ state: { kind: 'loading' } })).not.toContain('Get your ID checked');
    expect(view({ state: { kind: 'loading' }, slow: true })).toContain('Try again');
  });
  test('the share list', () => {
    const h = view({
      state: verified('true'),
      proofs: [
        { at: NOW, site: 'shop.example', fields: ['Over 18', 'When it expires'] },
        { at: NOW - 1, site: 'club.example', fields: ['email'], other: true, linked: true },
      ],
    });
    expect(h).toContain('shop.example');
    expect(h).toContain('Over 18 and when it expires');
    expect(h).toContain('Another certificate: email · linked by QR code');
    expect(h).toContain('Clear');
    expect(h).toContain('Kept on this device only');
  });
});

test('wired: a lazy route, the ID check’s own code, the test page', () => {
  const read = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');
  expect(read('../tabs/MobileRoutes.tsx')).toContain('<Route path="bidx" element={<BidxPage />} />');
  expect(read('../tabs/MobileRoutes.tsx')).toContain("const BidxPage = lazy(() => import('../bidx/BidxPage'));");
  expect(read('../kyc/IdentityVerification.tsx')).toContain("navigate('/m/bidx')");
  const page = read('./BidxPage.tsx');
  for (const n of ['useKyc()', 'importKycCertificate(apiContext)', 'open(KYC_PAGE_URL)']) expect(page).toContain(n);
  expect(BIDENTITYX_TRY_URL).toBe('https://bidentityx.com/#try');
});
