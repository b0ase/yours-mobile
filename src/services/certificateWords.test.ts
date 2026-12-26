import { describe, expect, test } from 'bun:test';
import { KYC_CERT_TYPE } from '../mobile/kyc/certType';
import { certFieldList, certFieldName, certTypeName, CERTIFICATE_ALSO_SHARES } from './certificateWords';
import { buildSheetModel, type BundleRequest } from './permissionBundle';

describe('plain words for the ID certificate', () => {
  test('every known field, and the certificate itself', () => {
    expect(certTypeName(KYC_CERT_TYPE)).toBe('Your ID check (bChatX)');
    expect(certFieldList(KYC_CERT_TYPE, ['over18', 'expiresAt', 'country', 'level', 'issuedAt', 'verified'])).toBe(
      'Over 18, When it expires, Country, ID check level, When it was issued, ID was checked',
    );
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
    expect(l.text).toBe('See your ID check (bChatX): Over 18, When it expires');
    expect(l.detail).toBe('Your ID check (bChatX) · verifier v');
    expect(l.note).toBe(CERTIFICATE_ALSO_SHARES);
  });
  test('another certificate reads as before, with the same extra line', () => {
    const l = line(ask('t', ['email', 'over18']));
    expect(l.text).toBe('See your certificate details (email, over18)');
    expect(l.detail).toBe('certificate t · verifier v');
    expect(l.note).toBe(CERTIFICATE_ALSO_SHARES);
  });
  test('the words change nothing about what is risky or ticked', () => {
    for (const type of [KYC_CERT_TYPE, 't']) {
      expect(line(ask(type, ['over18']))).toMatchObject({ risky: false, checked: true });
      expect(line(ask(type, ['email']))).toMatchObject({ risky: true, checked: false });
    }
  });
});
