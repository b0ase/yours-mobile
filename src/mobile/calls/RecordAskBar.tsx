import { useEffect, useState } from 'react';
import { bareName } from '../names/names';
import type { Peer } from './machine';
import type { RecordView } from './recordAsk';
import { answerRecording, stopRecording } from './store';

const RED = '#e5484d';
/** A tap already on its way to a button under the card isn't an answer to it. */
const ARM_MS = 600;

/** "Alex wants to record this call", and the red dot while it is recorded, over the top of the call screen. */
export const RecordAskBar = ({ peer, record, stopFailed }: { peer: Peer; record: RecordView; stopFailed: boolean }) => {
  // The name this wallet looked up itself, or the person's own for them: a name the caller gave could be anybody's.
  const who = peer.verified || peer.mine ? bareName(peer.label) : 'The other person';
  const ask = record.ask;
  // Of this very card: the other side picks the id, and could send one that was armed before.
  const card = ask?.card ?? 0;
  const [armed, setArmed] = useState(0);
  useEffect(() => {
    if (!card) return;
    const t = window.setTimeout(() => setArmed(card), ARM_MS);
    return () => {
      window.clearTimeout(t);
      setArmed(0);
    };
  }, [card]);
  if (!ask && !record.on && !stopFailed) return null;
  const answer = (yes: boolean) => ask && armed === card && answerRecording(ask.id, yes);
  return (
    <div
      className="absolute inset-x-0 z-[3] px-3 flex flex-col items-center gap-2"
      style={{ top: 'calc(var(--wallet-inset-top, 0px) + 12px)' }}
    >
      {record.on && (
        <div
          role="status"
          className="flex items-center gap-3 rounded-full pl-4 pr-1.5 py-1.5 text-[13px] font-semibold"
          style={{ background: '#1d1e23', color: '#fff', border: `1px solid ${RED}` }}
        >
          <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: RED }} aria-hidden />
          <span>{record.on.agreed ? 'Being recorded' : 'They may be recording without asking'}</span>
          <button
            type="button"
            onClick={stopRecording}
            className="rounded-full px-3 min-h-[36px]"
            style={{ background: RED, color: '#fff' }}
          >
            Stop
          </button>
        </div>
      )}
      {stopFailed && (
        <div
          role="alert"
          className="rounded-xl px-4 py-2 text-[13px]"
          style={{ background: '#1d1e23', color: '#ffb3b3' }}
        >
          Stop didn’t reach them. Hang up to be sure.
        </div>
      )}
      {ask && (
        <div
          role="alertdialog"
          aria-label={`${who} wants to record this call`}
          className="w-full max-w-[360px] rounded-2xl p-4 flex flex-col gap-3 text-left"
          style={{ background: '#1d1e23', color: '#fff', border: '1px solid #2b2f36', boxShadow: '0 12px 40px #000c' }}
        >
          <div className="text-[16px] font-semibold">{who} wants to record this call</div>
          <div className="text-[13px] text-[#c9ccd1]">
            {ask.video ? 'Sound and video.' : 'Sound only.'} They keep the file. You can stop it at any time.
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => answer(false)}
              className="flex-1 rounded-xl min-h-[44px] font-semibold"
              style={{ border: '1px solid #4a4f58' }}
            >
              No thanks
            </button>
            <button
              type="button"
              onClick={() => answer(true)}
              className="flex-1 rounded-xl min-h-[44px] font-semibold"
              style={{ background: '#fff', color: '#111' }}
            >
              Allow
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
