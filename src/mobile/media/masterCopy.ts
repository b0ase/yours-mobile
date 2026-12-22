/**
 * Numbered copies (mint/numberedRun.ts) carry a small picture; the full file is the run's master inscription.
 * These pure checks decide when a copy's detail screen may play the master. Only <img>, <video> and <audio> are
 * ever used (airdrops/nftView.ts viewKind), so markup in a master is never rendered.
 */
import { viewKind, type ViewKind } from '../airdrops/nftView';

const OUTPOINT = /^[0-9a-f]{64}_\d+$/;

/** "7/1000" → { k: 7, n: 1000 }; null if it isn't a copy number. */
export function copyNumber(edition: unknown): { k: number; n: number } | null {
  const m = typeof edition === 'string' ? /^(\d{1,7})\/(\d{1,7})$/.exec(edition) : null;
  if (!m) return null;
  const k = Number(m[1]);
  const n = Number(m[2]);
  return k >= 1 && k <= n ? { k, n } : null;
}

/**
 * The master outpoint of a numbered copy, from the copy's MAP: `master` must equal its collectionId and the copy
 * must carry a valid "k/N" edition. null for anything else.
 */
export function masterOfCopy(map: Record<string, unknown>, collectionId: string | null): string | null {
  const master = typeof map.master === 'string' ? map.master.trim().toLowerCase().replace('.', '_') : '';
  if (!OUTPOINT.test(master)) return null;
  if (!collectionId || collectionId.toLowerCase().replace('.', '_') !== master) return null;
  return copyNumber(map.edition) ? master : null;
}

/** What the copy's screen shows for the master: only a real master (edition "master") of a viewable type. */
export function masterView(map: Record<string, unknown>, contentType: string | null): ViewKind | null {
  if (map.edition !== 'master' || map.subType !== 'collection') return null;
  const k = viewKind(contentType);
  return k === 'image' || k === 'video' || k === 'audio' ? k : null;
}
