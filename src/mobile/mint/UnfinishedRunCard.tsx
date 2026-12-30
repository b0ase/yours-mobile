import { useState } from 'react';
import type { OneSatContext } from '@1sat/actions';
import { accountWatch } from '../account/accountWatch';
import { MAY_BE_OUT, oneJobAtATime, PartUnsureError } from '../account/payOnce';
import { UnsurePart } from '../account/UnsurePart';
import { fmtBsv } from './mintKinds';
import { mintNumberedRun, numberedCost, NumberedRunStopped } from './numberedRun';
import { accountName, clearRun, loadRuns, resumeInput, saveRun, settled, type UnfinishedRun } from './unfinishedRun';

const n = (v: number) => v.toLocaleString('en-GB');
export const runLock = (run: Pick<UnfinishedRun, 'id' | 'account'>) => `numbered.${run.account}.${run.id}`;

/** Keeps a run's place; a finished one goes. */
export const keepPlace =
  (run: UnfinishedRun) =>
  (place: Pick<UnfinishedRun, 'masterId' | 'from' | 'sending'>): boolean => {
    const { sending: _s, note: _n, attempt: _a, ...rest } = run;
    return place.from > run.editions
      ? clearRun(run)
      : saveRun({ ...rest, ...place, ...(place.sending && { attempt: crypto.randomUUID() }) });
  };

/** The numbered runs this account began and didn't finish: each carries on from the next copy. */
export const UnfinishedRuns = (p: { apiContext: OneSatContext; satsPerKb: number; onMinted: () => void }) => {
  const account = accountName(accountWatch.pageAccount());
  const [runs] = useState(() => loadRuns(account));
  return (
    <>
      {runs.map((r) => (
        <UnfinishedRunCard key={r.id} first={r} {...p} />
      ))}
    </>
  );
};

const UnfinishedRunCard = ({
  first,
  apiContext,
  satsPerKb,
  onMinted,
}: {
  first: UnfinishedRun;
  apiContext: OneSatContext;
  satsPerKb: number;
  onMinted: () => void;
}) => {
  const [run, setRun] = useState<UnfinishedRun | null>(first);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(first.note ?? '');

  /**
   * One tab at a time, and only what is kept on the device counts: another tab may have carried on since this card was
   * drawn. When the run isn't as this card shows it, nothing is done but show it as it is.
   */
  const withRun = async (f: (now: UnfinishedRun) => Promise<void>) => {
    if (!run) return;
    setMsg('');
    try {
      await oneJobAtATime(runLock(run), async () => {
        if (accountName(accountWatch.pageAccount()) !== run.account || accountWatch.mustReload())
          throw new Error('Another account began this. Switch back to it to finish.');
        const now = loadRuns(run.account).find((r) => r.id === run.id) ?? null;
        if (!now) {
          setRun(null);
          return setMsg(`“${run.title}” was finished or removed in another tab.`);
        }
        if (now.from !== run.from || now.masterId !== run.masterId || now.attempt !== run.attempt) {
          setRun(now);
          return setMsg('Another tab has carried on with this since. This is where it is now.');
        }
        await f(now);
      });
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Mint failed');
    } finally {
      setBusy('');
    }
  };

  const carryOn = () =>
    withRun(async (now) => {
      if (now.sending) return;
      setBusy('Minting…');
      try {
        await mintNumberedRun(apiContext, {
          ...resumeInput(now),
          save: keepPlace(now),
          onProgress: (p) => setBusy(`Minted ${n(p.minted)} of ${n(p.total)}…`),
        });
        clearRun(now);
        setRun(null);
        setMsg(`All ${n(now.editions)} copies of “${now.title}” are minted.`);
      } catch (e) {
        if (e instanceof NumberedRunStopped) setRun(loadRuns(now.account).find((r) => r.id === now.id) ?? null);
        throw e;
      } finally {
        onMinted();
      }
    });

  const decide = (went: Parameters<typeof settled>[1]) =>
    withRun(async (now) => {
      const next = settled(now, went);
      if (next) saveRun(next);
      else clearRun(now);
      setRun(next);
    });

  if (!run) return msg ? <p className="m-0 px-4 pt-3 text-xs">{msg}</p> : null;
  const box = 'mx-4 mt-3 flex flex-col gap-2 rounded-2xl p-3 text-xs';
  const look = { background: '#17191E', border: '1px solid #2b2f36' };
  if (run.sending) {
    const part = run.sending === 'master' ? 'The master' : `Copies ${n(run.sending[0])} to ${n(run.sending[1])}`;
    return (
      <div className={box} style={look}>
        <p className="m-0 text-white">“{run.title}” stopped part-way.</p>
        <UnsurePart
          unsure={new PartUnsureError(part, run.id)}
          needsId={run.sending === 'master'}
          onSent={(txid) => void decide({ out: true, txid })}
          onNotSent={() => void decide({ out: false })}
        />
        {msg && !msg.includes(MAY_BE_OUT) && <p className="m-0 text-white">{msg}</p>}
      </div>
    );
  }
  const cost = numberedCost({
    fileBytes: 0,
    coverBytes: 0,
    copyBytes: Math.floor((run.copyCover.base64Content.length * 3) / 4),
    editions: run.editions,
    satsPerKb,
    from: run.from,
  });
  return (
    <div className={box} style={look}>
      <p className="m-0 text-white">
        “{run.title}” isn’t finished: copies {n(run.from)} to {n(run.editions)} are still to mint.
        {run.from > 1 && ` The first ${n(run.from - 1)} are minted and won’t be paid for again.`}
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
