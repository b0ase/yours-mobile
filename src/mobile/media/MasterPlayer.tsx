import { useEffect, useReducer, useState } from 'react';
import { contentUrls, itemInfo, type ItemMeta } from '../market/indexer';
import { onSafetyChange, safety } from '../market/safety';
import { limited } from '../issuer/issuerVerify';
import type { ViewKind } from '../airdrops/nftView';
import { claimedMaster, masterView, verifyCopy, type VerifiedCopy } from './masterCopy';

/** The copy's own output script, straight from the chain (the indexer's MAP view drops the signature). */
const scripts = new Map<string, string>(); // immutable: no expiry
const WOC_OUT_HEX = (txid: string, vout: string) =>
  `https://api.whatsonchain.com/v1/bsv/main/tx/${txid}/out/${vout}/hex`;
async function originScript(origin: string): Promise<string | null> {
  if (scripts.has(origin)) return scripts.get(origin)!;
  const [txid, vout] = origin.split('_');
  if (!/^[0-9a-f]{64}$/.test(txid ?? '') || !/^\d{1,6}$/.test(vout ?? '')) return null;
  try {
    const hex = await limited(async () => {
      const r = await fetch(WOC_OUT_HEX(txid, vout), { signal: AbortSignal.timeout(12_000) });
      if (!r.ok) throw new Error(`out ${r.status}`);
      return (await r.text()).trim().replace(/^"|"$/g, '');
    });
    if (!/^[0-9a-f]+$/i.test(hex)) return null;
    scripts.set(origin, hex);
    return hex;
  } catch {
    return null; // transient: not cached
  }
}

type Found = { copy: VerifiedCopy; copyMeta: ItemMeta; masterMeta: ItemMeta; src: string; kind: ViewKind };

const blocked = (f: Found) =>
  safety().check({
    ids: [f.copyMeta.origin],
    collectionId: f.copy.master,
    texts: [f.copyMeta.name, f.copy.name],
    map: f.copyMeta.map,
  }).blocked ||
  safety().check({
    ids: [f.copy.master, f.masterMeta.origin],
    collectionId: f.copy.master,
    texts: [f.masterMeta.name],
    map: f.masterMeta.map,
  }).blocked;

/**
 * On a numbered copy's detail screen (mint/numberedRun.ts): "Copy 7 of 1,000" and the full file from the run's master.
 * Shown only for a copy whose own script is signed by the master's minter (masterCopy.ts verifyCopy), and only while
 * the safety filter passes both the copy and the master. Shows nothing for any other NFT.
 */
export const MasterPlayer = ({ origin }: { origin: string }) => {
  const [found, setFound] = useState<Found | null>(null);
  const [showImage, setShowImage] = useState(false);
  const [, recheck] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onSafetyChange(recheck), []);
  useEffect(() => {
    let live = true;
    setFound(null);
    setShowImage(false);
    void (async () => {
      const copyMeta = origin ? await itemInfo(origin) : null;
      const claimed = copyMeta?.map.master;
      if (!copyMeta || typeof claimed !== 'string' || claimed !== copyMeta.collectionId) return;
      const hex = await originScript(copyMeta.origin);
      const master = hex ? claimedMaster(hex) : null;
      if (!hex || !master || master !== claimed) return;
      const masterMeta = await itemInfo(master);
      if (!masterMeta || masterMeta.origin !== master) return;
      const copy = verifyCopy(hex, master, masterMeta.map);
      const kind = masterView(masterMeta.map, masterMeta.contentType);
      const src = contentUrls(master)[0];
      if (live && copy && kind && src) setFound({ copy, copyMeta, masterMeta, src, kind });
    })();
    return () => {
      live = false;
    };
  }, [origin]);
  if (!found || blocked(found)) return null;
  const label = `Copy ${found.copy.k.toLocaleString('en-GB')} of ${found.copy.n.toLocaleString('en-GB')}`;
  return (
    <div className="flex flex-col gap-2 rounded-xl border p-3" style={{ borderColor: '#3a2f0c' }}>
      <p className="m-0 text-sm font-semibold" style={{ color: 'var(--bw-accent-hi)' }}>
        {label}
      </p>
      <p className="m-0 text-xs" style={{ color: '#999' }}>
        The full file, from the master copy:
      </p>
      {found.kind === 'audio' && <audio src={found.src} controls preload="none" className="w-full" />}
      {found.kind === 'video' && (
        <video src={found.src} controls playsInline preload="none" className="w-full rounded-lg" />
      )}
      {found.kind === 'image' &&
        (showImage ? (
          <img src={found.src} alt={label} className="w-full rounded-lg" />
        ) : (
          <button
            type="button"
            className="rounded-lg border px-3 py-2 text-sm"
            style={{ borderColor: '#3a2f0c', color: 'var(--bw-accent-hi)' }}
            onClick={() => setShowImage(true)}
          >
            Show the full picture
          </button>
        ))}
    </div>
  );
};
