import { useState } from 'react';
import type { PartUnsureError } from './payOnce';

const BTN = 'rounded-lg px-3 py-1.5 text-xs font-bold border-0 cursor-pointer disabled:opacity-40';

/**
 * A part that may have gone out (or has): only the person, after looking in History, decides. `onSent` gets the
 * transaction id when the rest of the job needs it (`needsId`).
 */
export const UnsurePart = ({
  unsure,
  needsId,
  onSent,
  onNotSent,
  onAgain,
}: {
  unsure: PartUnsureError;
  needsId?: boolean;
  onSent: (txid: string) => void;
  onNotSent: () => void;
  /** For one that certainly went out (`unsure.done`): the person means to pay for it again. */
  onAgain?: () => void;
}) => {
  const [txid, setTxid] = useState('');
  const id = txid.trim().toLowerCase();
  const ready = !needsId || /^[0-9a-f]{64}$/.test(id);
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-xl p-3 text-xs" style={{ background: '#2a1414' }}>
      <p className="m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
        {unsure.message}
      </p>
      {!unsure.done && needsId && (
        <input
          className="w-full rounded-lg border bg-transparent px-2 py-1.5 text-xs text-white outline-none"
          style={{ borderColor: '#3a1f1f' }}
          placeholder="If it is in History, paste its transaction ID"
          aria-label="Transaction ID from History"
          value={txid}
          onChange={(e) => setTxid(e.target.value)}
          spellCheck={false}
        />
      )}
      <div className="flex flex-wrap gap-2">
        {!unsure.done && (
          <button
            type="button"
            className={BTN}
            style={{ background: 'var(--bw-accent)', color: '#000' }}
            disabled={!ready}
            onClick={() => onSent(id)}
          >
            It went out
          </button>
        )}
        {(!unsure.done || onAgain) && (
          <button
            type="button"
            className={BTN}
            style={{ background: '#3a1f1f', color: 'var(--bw-lt-danger, #FDA29B)' }}
            onClick={unsure.done ? onAgain : onNotSent}
          >
            {unsure.done ? 'Do it again anyway' : 'I checked: it didn’t go out'}
          </button>
        )}
      </div>
    </div>
  );
};
