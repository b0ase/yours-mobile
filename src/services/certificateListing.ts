/**
 * What a site gets when it lists certificates: which ones there are, never the means to open them.
 *
 * The wallet's own listing carries, beside each encrypted field, the key material that opens it for the person the
 * certificate is about. A site that had it, and a yes to decrypt, could read every field, past the sheet that lets the
 * person choose which to show (proveCertificate). So a site's list leaves it out; everything else stays, so a site can
 * still find a certificate and ask to be shown the fields it needs. Our own screens get the whole listing.
 */
type Listing = { certificates?: Record<string, unknown>[] };
type List = (args: unknown, originator?: string) => Promise<Listing>;

/** The names a listing can carry the opening keys under. */
const OPENING_KEYS = ['keyring', 'masterKeyring', 'keyringForSubject'] as const;

export function guardCertificateListing<T extends object>(wallet: T, deps: { adminOriginator: string }): T {
  const w = wallet as { listCertificates?: List };
  const original = w.listCertificates;
  if (typeof original !== 'function') throw new Error('guardCertificateListing: the wallet has no listCertificates');
  w.listCertificates = async (args, originator) => {
    const r = await original.call(wallet, args, originator);
    if (!originator || originator === deps.adminOriginator || !Array.isArray(r?.certificates)) return r;
    return {
      ...r,
      certificates: r.certificates.map((c) => {
        const shown = { ...c };
        for (const k of OPENING_KEYS) delete shown[k];
        return shown;
      }),
    };
  };
  return wallet;
}

/** The protocol a certificate's fields are encrypted under (@bsv/sdk Certificate.getCertificateFieldEncryptionDetails). */
const FIELD_PROTOCOL = 'certificate field encryption';
/** "<serial number> <field>": the key for one field shown to this wallet by someone else, never one of its own. */
const SHOWN_FIELD = /^[A-Za-z0-9+/]{43}= ./;

/**
 * A site's decrypt that opens a field of the person's own certificate: asked every time, whatever is stored, as one yes
 * would otherwise open every field of every certificate from that certifier. A field someone else showed this wallet
 * (its key is named by serial number too) keeps its standing yes.
 */
export const opensOwnCertificateField = (args: unknown): boolean => {
  const a = args as { protocolID?: unknown; keyID?: unknown } | null | undefined;
  const p = a?.protocolID;
  if (!Array.isArray(p) || typeof p[1] !== 'string' || p[1].trim().toLowerCase() !== FIELD_PROTOCOL) return false;
  return typeof a?.keyID !== 'string' || !SHOWN_FIELD.test(a.keyID);
};
