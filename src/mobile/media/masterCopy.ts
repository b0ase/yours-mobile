/**
 * Numbered copies (mint/numberedRun.ts) carry a small picture; the full file is the run's master inscription.
 * These pure checks decide when a copy's detail screen may say "Copy k of N" and play the master.
 *
 * Anyone can inscribe a MAP naming a master (security review, 22 Dec 2026), so a copy counts only when:
 *   - its MAP is exactly the copy layout (COPY_KEYS, nothing extra) and AIP-signed, and the signature is valid;
 *   - the signing address is the master's own `signer` (written by the real minter inside the master);
 *   - the numbers agree (k of N, the master's editions, collectionId and mintNumber);
 *   - `seal` is the sha256 of the script bytes before the MAP (the picture's envelope and the owner lock). AIP signs only
 *     the MAP, so without the seal the signed MAP could be moved onto another picture or another owner's lock; with it,
 *     a copied signature is valid only on an identical output, locked to the minter.
 * Only <img>, <video> and <audio> are ever used (airdrops/nftView.ts viewKind), so markup is never rendered.
 */
import { Hash, OP, Script, Utils } from '@bsv/sdk';
import { aipValid, MAP_PREFIX, parseCanonicalSigned } from '../issuer/issuer';
import { viewKind, type ViewKind } from '../airdrops/nftView';

/** Keys of a copy's MAP in the order numberedRun writes them ('kind' optional). */
export const COPY_KEYS = [
  'app',
  'type',
  'name',
  'subType',
  'subTypeData',
  'kind',
  'edition',
  'editions',
  'master',
  'seal',
] as const;

const OUTPOINT = /^[0-9a-f]{64}_\d+$/;

/** "7/1000" → { k: 7, n: 1000 }; null if it isn't a copy number. */
export function copyNumber(edition: unknown): { k: number; n: number } | null {
  const m = typeof edition === 'string' ? /^([1-9]\d{0,6})\/([1-9]\d{0,6})$/.exec(edition) : null;
  if (!m) return null;
  const k = Number(m[1]);
  const n = Number(m[2]);
  return k <= n ? { k, n } : null;
}

/** The unsigned MAP script for these fields if they are exactly a copy's layout, else null. */
export function rebuildCopy(fields: Record<string, string>): Script | null {
  const keys = Object.keys(fields);
  const want = COPY_KEYS.filter((k) => k !== 'kind' || 'kind' in fields);
  if (keys.length !== want.length || keys.some((k, i) => k !== want[i])) return null;
  if (keys.some((k) => !fields[k])) return null;
  const s = new Script().writeOpCode(OP.OP_FALSE).writeOpCode(OP.OP_RETURN);
  s.writeBin(Utils.toArray(MAP_PREFIX, 'utf8'));
  s.writeBin(Utils.toArray('SET', 'utf8'));
  for (const k of keys) {
    s.writeBin(Utils.toArray(k, 'utf8'));
    s.writeBin(Utils.toArray(fields[k], 'utf8'));
  }
  return s;
}

/** sha256 (hex) of a copy's script bytes before its MAP: the picture's envelope and the owner lock. */
export const sealOf = (prefixHex: string) => Utils.toHex(Hash.sha256(Utils.toArray(prefixHex, 'hex')));

/** The raw script bytes (hex) before the first top-level OP_RETURN, or null. */
export function beforeMap(scriptHex: string): string | null {
  const chunks = Script.fromHex(scriptHex).chunks;
  const ret = chunks.findIndex((c) => c.op === OP.OP_RETURN);
  if (ret <= 0) return null;
  const prefix = new Script(chunks.slice(0, ret)).toHex();
  return scriptHex.toLowerCase().startsWith(prefix) ? prefix : null;
}

/** The master a copy's script names (NOT verified: only to know which master to look up), else null. */
export function claimedMaster(scriptHex: string): string | null {
  try {
    const p = parseCanonicalSigned(Script.fromHex(scriptHex), rebuildCopy);
    const m = p?.fields.master ?? '';
    return OUTPOINT.test(m) ? m : null;
  } catch {
    return null;
  }
}

export type VerifiedCopy = { k: number; n: number; master: string; name: string };

/**
 * A copy's origin script checked against its master's MAP (from the indexer, read from the master's own outpoint).
 * null unless every check in the file header passes.
 */
export function verifyCopy(
  scriptHex: string,
  masterId: string,
  masterMap: Record<string, unknown>,
): VerifiedCopy | null {
  let script: Script;
  try {
    script = Script.fromHex(scriptHex);
  } catch {
    return null;
  }
  const p = parseCanonicalSigned(script, rebuildCopy);
  if (!p) return null;
  const f = p.fields;
  if (!OUTPOINT.test(masterId) || f.master !== masterId) return null;
  if (masterMap.edition !== 'master' || masterMap.subType !== 'collection') return null;
  if (typeof masterMap.signer !== 'string' || p.address !== masterMap.signer) return null;
  if (!aipValid(p.message, p.signature, p.address)) return null;
  const num = copyNumber(f.edition);
  if (!num || f.editions !== String(num.n) || masterMap.editions !== f.editions) return null;
  if (f.subType !== 'collectionItem') return null;
  try {
    const std = JSON.parse(f.subTypeData) as { collectionId?: unknown; mintNumber?: unknown };
    if (std.collectionId !== masterId || std.mintNumber !== num.k) return null;
  } catch {
    return null;
  }
  const prefix = beforeMap(scriptHex);
  if (!prefix || sealOf(prefix) !== f.seal) return null;
  return { ...num, master: masterId, name: f.name };
}

/** What the copy's screen shows for the master: only a real master (edition "master") of a viewable type. */
export function masterView(map: Record<string, unknown>, contentType: string | null): ViewKind | null {
  if (map.edition !== 'master' || map.subType !== 'collection') return null;
  const k = viewKind(contentType);
  return k === 'image' || k === 'video' || k === 'audio' ? k : null;
}
