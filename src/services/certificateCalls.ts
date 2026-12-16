/**
 * A site adding a certificate to the wallet or deleting one (BRC-100 acquireCertificate / relinquishCertificate):
 * one approval per call, naming the certificate (b-Aware 908, 15 Dec 2026).
 *
 * The toolbox's manager asks once for the protocol "certificate acquisition <type>" or "certificate relinquishment
 * <type>" and stores a grant bound to the TYPE only. After one Allow, the site could add or delete any later
 * certificate of that type, from any certifier and with any serial number, with no sheet. A deleted certificate can't
 * be brought back by the wallet, so the user must see which one goes.
 *
 * sharedKeySigning.ts asks under a "once:" request (no stored or grouped grant answers it, and answering stores
 * nothing), then makes the call on the base wallet. This file only reads the call into what the sheet shows.
 */

export const CERTIFICATE_METHODS = ['acquireCertificate', 'relinquishCertificate'] as const;
export type CertificateMethod = (typeof CERTIFICATE_METHODS)[number];

/** What the sheet says about one certificate call. Display only: the "once:" requestID decides. */
export interface CertificateCallInfo {
  call: 'acquire' | 'relinquish';
  /** The certificate type (base64), as the call gives it. */
  type: string;
  /** The certifier's public key (hex). */
  certifier: string;
  /** The serial number (base64). Always set for a delete; for an add, only a direct one carries it. */
  serialNumber?: string;
  /** An add: 'direct' (the site hands over a signed certificate) or 'issuance' (the wallet asks the certifier). */
  acquisitionProtocol?: string;
  /** An add: the field names it holds (names only, never values). */
  fields?: string[];
  /** An issuance: the host the wallet signs in to and sends the fields to (the site names it: certifierUrl). */
  certifierHost?: string;
}

export const CERTIFICATE_CALL_INVALID =
  'This certificate request is not one bWalletX can show you: it needs a certificate type, a certifier and, to delete one, a serial number.';

const MAX = 200;
/** At most this many field names, each at most FIELD_NAME_MAX long: a longer list is refused, never cut short. */
export const MAX_FIELDS = 20;
const FIELD_NAME_MAX = 64;
/**
 * A value exactly as the call gives it. Padded with spaces is refused rather than trimmed: the call goes on with the
 * site's own values, so what the sheet shows must be those values.
 */
const text = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX && v.trim() === v ? v : null;
/** The certifier's address for an issuance: https only, read to its host for the sheet. */
const httpsHost = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 2048) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && u.hostname ? u.host : null;
  } catch {
    return null;
  }
};

/** The call read into what the sheet shows, or null when it can't be shown (the guard refuses it). */
export const certificateCallInfoOf = (method: CertificateMethod, args: unknown): CertificateCallInfo | null => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const a = args as Record<string, unknown>;
  const type = text(a.type);
  const certifier = text(a.certifier);
  if (!type || !certifier) return null;
  if (method === 'relinquishCertificate') {
    const serialNumber = text(a.serialNumber);
    if (!serialNumber) return null;
    return { call: 'relinquish', type, certifier, serialNumber };
  }
  const serialNumber = text(a.serialNumber);
  const acquisitionProtocol = text(a.acquisitionProtocol);
  if (acquisitionProtocol !== 'direct' && acquisitionProtocol !== 'issuance') return null;
  // An issuance: the wallet signs in to the certifierUrl the site names and sends it the fields, so the sheet names
  // that host (a well-known certifier's key next to a site's own server would otherwise look legitimate).
  const certifierHost = acquisitionProtocol === 'issuance' ? httpsHost(a.certifierUrl) : null;
  if (acquisitionProtocol === 'issuance' && !certifierHost) return null;
  if (a.fields !== undefined && (!a.fields || typeof a.fields !== 'object' || Array.isArray(a.fields))) return null;
  const fields = a.fields ? Object.keys(a.fields as object) : [];
  // Every name the call stores is on the sheet: too many, or one too long, and the call is refused.
  if (fields.length > MAX_FIELDS || fields.some((k) => k.length === 0 || k.length > FIELD_NAME_MAX)) return null;
  return {
    call: 'acquire',
    type,
    certifier,
    ...(serialNumber ? { serialNumber } : {}),
    acquisitionProtocol,
    ...(fields.length ? { fields } : {}),
    ...(certifierHost ? { certifierHost } : {}),
  };
};

/** The toolbox's own protocol name for the call, so a request reads the same as the manager's. */
export const certificateProtocolID = (info: CertificateCallInfo): [number, string] => [
  1,
  `certificate ${info.call === 'acquire' ? 'acquisition' : 'relinquishment'} ${info.type}`,
];

/** The manager's own request for one of these (a protocol name it builds), read back. Display only. */
export const certificateCallFromProtocol = (protocolID: unknown): Pick<CertificateCallInfo, 'call' | 'type'> | null => {
  const name = Array.isArray(protocolID) ? protocolID[1] : undefined;
  if (typeof name !== 'string') return null;
  const m = /^certificate (acquisition|relinquishment) (.+)$/.exec(name);
  if (!m) return null;
  return { call: m[1] === 'acquisition' ? 'acquire' : 'relinquish', type: m[2] };
};

const short = (s: string, n = 12) => (s.length > n + 3 ? `${s.slice(0, n)}…` : s);

/** The line on the sheet. */
export const certificateLineText = (
  info: Pick<CertificateCallInfo, 'call' | 'type' | 'certifierHost'>,
  site: string,
): string =>
  info.call === 'relinquish'
    ? `Delete one certificate (type ${short(info.type)}) from your wallet for ${site}. It can't be undone`
    : info.certifierHost
      ? `Add one certificate (type ${short(info.type)}) to your wallet for ${site}, issued by ${info.certifierHost}`
      : `Add one certificate (type ${short(info.type)}) to your wallet for ${site}`;

/** The line's details: the whole type, certifier and serial number. */
export const certificateDetail = (info: CertificateCallInfo): string =>
  [
    `certificate type ${info.type}`,
    `certifier ${info.certifier}`,
    ...(info.serialNumber ? [`serial ${info.serialNumber}`] : []),
    ...(info.acquisitionProtocol ? [`by ${info.acquisitionProtocol}`] : []),
    ...(info.certifierHost ? [`your wallet signs in to ${info.certifierHost} and sends it the fields`] : []),
    ...(info.fields?.length ? [`fields: ${info.fields.join(', ')}`] : []),
  ].join(' · ');
