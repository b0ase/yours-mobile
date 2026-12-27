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

/**
 * Plain names as one phrase: "Over 18, country and when it expires". The first keeps its capital; "ID check level" and
 * a quoted name are left as they are.
 */
export const joinFieldNames = (names: readonly string[]): string => {
  const words = names.map((n, i) => (i > 0 && /^[A-Z][a-z]/.test(n) ? n[0].toLowerCase() + n.slice(1) : n));
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
};

/** The fields as a phrase for the known certificate; a plain list of real names for any other. */
export const certFieldList = (type: string | undefined | null, fields: readonly string[]): string =>
  isKnownCertType(type) ? joinFieldNames(fields.map((f) => certFieldName(type, f))) : fields.join(', ');

/** What the toolbox puts as the reason when a site gave none. */
const NO_REASON = 'proveCertificate';
/** The reason a site gave in its own words, or null. Shown in plain view, quoted: never only under Details. */
export const siteReason = (reason: string | undefined | null): string | null => {
  if (!reason || !reason.trim() || reason === NO_REASON) return null;
  const said = reason.replace(/\s+/g, ' ').trim();
  return said.length > SITE_REASON_MAX ? `${said.slice(0, SITE_REASON_MAX - 1)}…` : said;
};
/** A site's reason is its own words, as long as it likes: more than this would push the wallet's words off the card. */
export const SITE_REASON_MAX = 160;

/** Every certificate a site is shown carries these too, whatever fields are ticked. */
export const CERTIFICATE_ALSO_SHARES = 'The site also gets this certificate’s number and your wallet’s public key.';
