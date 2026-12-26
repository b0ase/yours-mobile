/**
 * Finding one certificate in this device's store.
 *
 * The toolbox's proveCertificate looks its certificate up with `certifiers: []` and `types: []`, meaning "any". The
 * remote store reads an empty list that way; the device's IndexedDB store reads it as "none of these", finds nothing
 * and every proof fails with "args must be a unique certificate match" (found 26 Dec 2026 on a wallet kept on the
 * device). An empty list is left out here, so both stores read it the same. A listing that names certifiers or types
 * is untouched, and proveCertificate still needs exactly one match on type, serial number, certifier and signature.
 */
type Listing = { certifiers?: string[]; types?: string[] };

export function emptyListMeansAny<T extends object>(storage: T): T {
  const s = storage as { listCertificates?: (args: Listing, ...rest: unknown[]) => Promise<unknown> };
  const original = s.listCertificates;
  if (typeof original !== 'function') throw new Error('emptyListMeansAny: the storage has no listCertificates');
  s.listCertificates = (args, ...rest) => {
    const next = { ...args };
    if (next.certifiers?.length === 0) delete next.certifiers;
    if (next.types?.length === 0) delete next.types;
    return original.call(storage, next, ...rest);
  };
  return storage;
}
