import { useEffect, useState } from 'react';
import { contentUrls, itemInfo } from '../market/indexer';
import type { ViewKind } from '../airdrops/nftView';
import { copyNumber, masterOfCopy, masterView } from './masterCopy';

/**
 * On a numbered copy's detail screen (mint/numberedRun.ts): "Copy 7 of 1,000" and the full file from the run's master.
 * Shows nothing for any other NFT.
 */
export const MasterPlayer = ({ origin }: { origin: string }) => {
  const [found, setFound] = useState<{ k: number; n: number; src: string; kind: ViewKind } | null>(null);
  useEffect(() => {
    let live = true;
    setFound(null);
    void (async () => {
      const me = origin ? await itemInfo(origin) : null;
      const master = me ? masterOfCopy(me.map, me.collectionId) : null;
      const num = me ? copyNumber(me.map.edition) : null;
      if (!master || !num) return;
      const m = await itemInfo(master);
      const kind = m ? masterView(m.map, m.contentType) : null;
      const src = contentUrls(master)[0];
      if (live && kind && src) setFound({ ...num, src, kind });
    })();
    return () => {
      live = false;
    };
  }, [origin]);
  if (!found) return null;
  const label = `Copy ${found.k.toLocaleString('en-GB')} of ${found.n.toLocaleString('en-GB')}`;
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
      {found.kind === 'image' && <img src={found.src} alt={label} className="w-full rounded-lg" />}
    </div>
  );
};
