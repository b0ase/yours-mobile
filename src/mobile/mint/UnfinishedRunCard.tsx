import { useState } from 'react';
import type { OneSatContext } from '@1sat/actions';
import { accountWatch } from '../account/accountWatch';
import { fmtBsv } from './mintKinds';
import { mintNumberedRun, numberedCost, NumberedRunStopped } from './numberedRun';
import {
  clearUnfinishedRun,
  loadUnfinishedRun,
  resumeInput,
  saveUnfinishedRun,
  type UnfinishedRun,
} from './unfinishedRun';

const n = (v: number) => v.toLocaleString('en-GB');

/** A numbered run this account began and didn't finish: carries on from the next copy. */
export const UnfinishedRunCard = ({
  apiContext,
  satsPerKb,
  onMinted,
}: {
  apiContext: OneSatContext;
  satsPerKb: number;
  onMinted: () => void;
}) => {
  const account = accountWatch.pageAccount();
  const [run, setRun] = useState<UnfinishedRun | null>(() => loadUnfinishedRun(account));
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  if (!run) return msg ? <p className="m-0 px-4 pt-3 text-xs">{msg}</p> : null;
  const cost = numberedCost({
    fileBytes: 0,
    coverBytes: 0,
    copyBytes: Math.floor((run.copyCover.base64Content.length * 3) / 4),
    editions: run.editions,
    satsPerKb,
    from: run.from,
  });
  const carryOn = async () => {
    setMsg('');
    setBusy('Minting…');
    try {
      await mintNumberedRun(apiContext, {
        ...resumeInput(run),
        onProgress: (p) => setBusy(`Minted ${n(p.minted)} of ${n(p.total)}…`),
      });
      clearUnfinishedRun(account, run.masterId);
      setRun(null);
      setMsg(`All ${n(run.editions)} copies of “${run.title}” are minted.`);
    } catch (e) {
      if (e instanceof NumberedRunStopped) {
        const left = { ...run, from: e.next };
        saveUnfinishedRun(account, left);
        setRun(left);
      }
      setMsg(e instanceof Error ? e.message : 'Mint failed');
    } finally {
      setBusy('');
      onMinted();
    }
  };
  return (
    <div
      className="mx-4 mt-3 flex flex-col gap-2 rounded-2xl p-3 text-xs"
      style={{ background: '#17191E', border: '1px solid #2b2f36' }}
    >
      <p className="m-0 text-white">
        “{run.title}” isn’t finished: copies {n(run.from)} to {n(run.editions)} are still to mint. The first{' '}
        {n(run.from - 1)} are minted and won’t be paid for again.
      </p>
      <button
        type="button"
        disabled={!!busy}
        onClick={() => void carryOn()}
        className="rounded-xl py-2 text-sm font-bold border-0 cursor-pointer disabled:opacity-50"
        style={{ background: 'var(--bw-accent)', color: '#000' }}
      >
        {busy || `Mint the rest (about ${fmtBsv(cost.totalSats)})`}
      </button>
      {msg && (
        <p role="alert" className="m-0" style={{ color: '#FDA29B' }}>
          {msg}
        </p>
      )}
    </div>
  );
};
