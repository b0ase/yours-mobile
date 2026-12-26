/**
 * Showing a site one certificate: the certificate on the approval sheet, the one looked up and the one recorded are
 * the same.
 *
 * guardProveCertificate runs before the permission check. A site must name its certificate in full (type, serial number,
 * certifier and signature); the store skips an empty value when it looks one up, so a loose request could match a
 * certificate other than the one the sheet describes. The checked values, copied, are what every later step gets.
 *
 * emptyListMeansAny: the toolbox's proveCertificate looks its certificate up with `certifiers: []` and `types: []`,
 * meaning "any". The remote store reads an empty list that way; the device's IndexedDB store reads it as "none of
 * these", finds nothing and every proof fails with "args must be a unique certificate match" (found 26 Dec 2026 on a
 * wallet kept on the device). The empty lists are left out only for a lookup that already names one certificate; every
 * other listing is untouched.
 */
const MAX = 2048;
/** Exactly as given: a padded value is refused, never trimmed (as certificateCalls.ts). */
const exact = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX && v.trim() === v;

const NAMED_BY = ['type', 'serialNumber', 'certifier', 'signature'] as const;

export const PROVE_CERTIFICATE_INVALID =
  'To see a certificate, a site needs its type, serial number, certifier and signature.';

/** The call with its certificate checked and copied, or null when it doesn't name one certificate. Pure. */
export const provenCertificateArgs = (args: unknown): Record<string, unknown> | null => {
  const a = args as { certificate?: unknown; fieldsToReveal?: unknown } | null | undefined;
  const c = a?.certificate as Record<string, unknown> | null | undefined;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  const certificate = { ...c };
  if (!NAMED_BY.every((k) => exact(certificate[k]))) return null;
  // Optional, but as strict when given: the store would skip an empty one.
  for (const k of ['subject', 'revocationOutpoint'])
    if (certificate[k] !== undefined && !exact(certificate[k])) return null;
  return {
    ...a,
    certificate,
    ...(Array.isArray(a?.fieldsToReveal) ? { fieldsToReveal: [...(a.fieldsToReveal as unknown[])] } : {}),
  };
};

type Prove = (args: unknown, originator?: string) => Promise<unknown>;

/** Install outermost. The wallet's own calls are unchanged. */
export function guardProveCertificate<T extends object>(wallet: T, deps: { adminOriginator: string }): T {
  const w = wallet as { proveCertificate?: Prove };
  const original = w.proveCertificate;
  if (typeof original !== 'function') throw new Error('guardProveCertificate: the wallet has no proveCertificate');
  w.proveCertificate = async (args, originator) => {
    if (originator === deps.adminOriginator) return original.call(wallet, args, originator);
    const checked = provenCertificateArgs(args);
    if (!checked) throw Object.assign(new Error(PROVE_CERTIFICATE_INVALID), { code: 'ERR_INVALID_PARAMETER' });
    return original.call(wallet, checked, originator);
  };
  return wallet;
}

type Listing = { certifiers?: string[]; types?: string[]; partial?: Record<string, unknown> };

export function emptyListMeansAny<T extends object>(storage: T): T {
  const s = storage as { listCertificates?: (args: Listing, ...rest: unknown[]) => Promise<unknown> };
  const original = s.listCertificates;
  if (typeof original !== 'function') throw new Error('emptyListMeansAny: the storage has no listCertificates');
  s.listCertificates = (args, ...rest) => {
    const p = args?.partial;
    if (!p || !exact(p.type) || !exact(p.serialNumber) || !exact(p.certifier))
      return original.call(storage, args, ...rest);
    const next = { ...args };
    if (next.certifiers?.length === 0) delete next.certifiers;
    if (next.types?.length === 0) delete next.types;
    return original.call(storage, next, ...rest);
  };
  return storage;
}
