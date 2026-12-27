/** The exact text inscribed at an outpoint, read from the chain through ORDFS: never from the catalogue selling it. */
export const ORDFS_CONTENT = 'https://ordfs.network/content/';
const OUTPOINT_RE = /^[0-9a-f]{64}_\d{1,10}$/;

export const isOutpointId = (v: unknown): v is string => typeof v === 'string' && OUTPOINT_RE.test(v);

/** Throws when it can't be read. */
export const inscriptionText = async (outpoint: string): Promise<string> => {
  if (!isOutpointId(outpoint)) throw new Error('not an outpoint');
  const r = await fetch(`${ORDFS_CONTENT}${outpoint}`);
  if (!r.ok) throw new Error(String(r.status));
  return r.text();
};
