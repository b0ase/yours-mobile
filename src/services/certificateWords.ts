/**
 * Plain words for a certificate request on the approval sheets and in bIDX's "Who you've shown it to". Display only:
 * what is asked for, approved and granted never changes here.
 *
 * Only the identity certificate this wallet imports (kyc/certType.ts) has words of its own. Every other type and every
 * field it doesn't know keep their real names, so nothing a site asks for is ever hidden. An unknown field on the known
 * certificate is quoted, so a field named "Over 18" can't pass for the real one.
 */
import { KYC_CERT_TYPE } from '../mobile/kyc/certType';

const KYC_FIELD_WORDS: Readonly<Record<string, string>> = {
  over18: 'Over 18',
  expiresAt: 'When it expires',
  country: 'Country',
  level: 'ID check level',
  issuedAt: 'When it was issued',
  verified: 'ID was checked',
};

export const isKnownCertType = (type: string | undefined | null): boolean => type === KYC_CERT_TYPE;

/** "Your ID check (bChatX)", or the type as the site gave it. */
export const certTypeName = (type: string | undefined | null): string =>
  isKnownCertType(type) ? 'Your ID check (bChatX)' : (type ?? '');

/** One field in plain words, or its real name. */
export const certFieldName = (type: string | undefined | null, field: string): string => {
  if (!isKnownCertType(type)) return field;
  return Object.hasOwn(KYC_FIELD_WORDS, field) ? KYC_FIELD_WORDS[field] : `"${field}"`;
};

export const certFieldList = (type: string | undefined | null, fields: readonly string[]): string =>
  fields.map((f) => certFieldName(type, f)).join(', ');

/** Every certificate a site is shown carries these too, whatever fields are ticked. */
export const CERTIFICATE_ALSO_SHARES = 'The site also gets this certificate’s number and your wallet’s public key.';
