import { describe, expect, test } from 'bun:test';
import { KYC_CERT_TYPE } from '../mobile/kyc/certType';
import {
  certFieldList,
  certFieldName,
  certTypeName,
  joinFieldNames,
  siteReason,
  CERTIFICATE_ALSO_SHARES,
} from './certificateWords';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LineDetails } from '../pages/requests/BundleSheet';
import { buildSheetModel, type BundleRequest } from './permissionBundle';

describe('plain words for the ID certificate', () => {
  test('every known field, and the certificate itself', () => {
    expect(certTypeName(KYC_CERT_TYPE)).toBe('Your ID check (bChatX)');
    expect(certFieldList(KYC_CERT_TYPE, ['over18', 'expiresAt', 'country', 'level', 'issuedAt', 'verified'])).toBe(
      'Over 18, when it expires, country, ID check level, when it was issued and ID was checked',
    );
  });
  test('joined as a phrase', () => {
    expect(joinFieldNames(['Over 18', 'When it expires'])).toBe('Over 18 and when it expires');
    expect(joinFieldNames(['Over 18', 'Country', 'ID check level'])).toBe('Over 18, country and ID check level');
    expect(joinFieldNames(['When it expires', '"Odd Name"'])).toBe('When it expires and "Odd Name"');
    expect(joinFieldNames(['Country'])).toBe('Country');
    expect(joinFieldNames([])).toBe('');
  });
  test('unknown types and fields keep their real names', () => {
    expect(certTypeName('dHlwZQ==')).toBe('dHlwZQ==');
    expect(certFieldList('dHlwZQ==', ['over18', 'email'])).toBe('over18, email');
    expect(certFieldName(KYC_CERT_TYPE, 'passportNumber')).toBe('"passportNumber"');
    // A field can't pass for a known one, and an object's own members are not words.
    expect(certFieldName(KYC_CERT_TYPE, 'Over 18')).toBe('"Over 18"');
    expect(certFieldName(KYC_CERT_TYPE, 'constructor')).toBe('"constructor"');
  });
});

describe('the approval sheet', () => {
  const ask = (certType: string, fields: string[]): BundleRequest => ({
    requestID: 'r1',
    type: 'certificate',
    originator: 'shop.example',
    certificate: { verifier: 'v', certType, fields },
  });
  const line = (r: BundleRequest) => buildSheetModel({ originator: 'shop.example', items: [r] }).lines[0];

  test('the ID check: plain words, no base64, and what else the site gets', () => {
    const l = line(ask(KYC_CERT_TYPE, ['over18', 'expiresAt']));
    expect(l.text).toBe('See your ID check (bChatX): Over 18 and when it expires');
    expect(l.detail).toBe('Your ID check (bChatX) · verifier v');
    expect(l.notes).toEqual([CERTIFICATE_ALSO_SHARES]);
    expect(l.detailClosed).toBe(true);
    expect(l.siteReason).toBeUndefined();
  });
  test('a site’s own reason is in plain view, never only under Details', () => {
    const own = line({ ...ask(KYC_CERT_TYPE, ['over18']), reason: 'To buy a drink' });
    expect(own.siteReason).toBe('To buy a drink');
    expect(own.detail).toContain('reason: To buy a drink');
    const none = line({ ...ask(KYC_CERT_TYPE, ['over18']), reason: 'proveCertificate' });
    expect(none.siteReason).toBeUndefined();
    expect(none.detail).toContain('reason: proveCertificate');
    expect(siteReason('  ')).toBeNull();
  });
  test('Details is closed, and holds everything the grey line had', () => {
    const h = renderToStaticMarkup(createElement(LineDetails, { detail: 'verifier v · reason: x' }));
    expect(h).toContain('<details');
    expect(h).not.toContain('open=""');
    expect(h).toContain('verifier v · reason: x');
  });
  test('another certificate reads as before, with the same extra line', () => {
    const l = line(ask('t', ['email', 'over18']));
    expect(l.text).toBe('See your certificate details (email, over18)');
    expect(l.detail).toBe('certificate t · verifier v');
    // A type we have no words for stays in plain view.
    expect(l.notes).toEqual(['Certificate type: t', CERTIFICATE_ALSO_SHARES]);
  });
  test('the words change nothing about what is risky or ticked', () => {
    for (const type of [KYC_CERT_TYPE, 't']) {
      expect(line(ask(type, ['over18']))).toMatchObject({ risky: false, checked: true });
      expect(line(ask(type, ['email']))).toMatchObject({ risky: true, checked: false });
    }
  });
});
