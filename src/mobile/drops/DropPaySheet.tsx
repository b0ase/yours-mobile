import { useState } from 'react';
import { Sheet } from '../phone/Sheet';
import { grantLabel, pickupsLine, sheetTitle, type SheetRequest } from './engine';
import { pickerLabel } from './voucher';

const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';
const CARD = '#17191E';

/**
 * One approval sheet per drop (contract §4, §6): who picked it up, a Block toggle per picker, and (on the first sheet)
 * the unticked allowance tick. In TEST mode it renders the same and pays nothing.
 */
export const DropPaySheet = ({
  request,
  live,
  onPay,
  onLater,
}: {
  request: SheetRequest;
  live: boolean;
  onPay: (opts: { grant: boolean; blocked: string[] }) => Promise<void>;
  onLater: (blocked: string[]) => void;
}) => {
  const { drop, vouchers } = request.batch;
  const [blocked, setBlocked] = useState<string[]>([]);
  const [grant, setGrant] = useState(false);
  const [busy, setBusy] = useState(false);
  const paying = vouchers.filter((v) => !blocked.includes(v.pickerKey));
  const n = paying.length;
  const toggle = (k: string) => setBlocked((b) => (b.includes(k) ? b.filter((x) => x !== k) : [...b, k]));
  const pay = async () => {
    setBusy(true);
    try {
      await onPay({ grant, blocked });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet label="Pay drop pickups" onClose={() => !busy && onLater(blocked)}>
      {!live && (
        <span
          className="self-start text-[10px] font-bold rounded px-1.5 py-0.5"
          style={{ background: '#FDB02222', color: '#FDB022' }}
        >
          TEST · nothing is signed or sent
        </span>
      )}
      <div className="text-base font-bold text-white">
        {sheetTitle(n, drop.name, drop.perPickupRaw, drop.dec, drop.sym)}
      </div>
      <p className="text-xs m-0" style={{ color: MUTED }}>
        Each picker gets their tokens at their own signed bWalletX address, in one transaction. The network and token
        indexer fees come from this wallet's BSV.
      </p>
      <div className="flex flex-col gap-1 max-h-[40vh] overflow-y-auto">
        {vouchers.map((v) => {
          const off = blocked.includes(v.pickerKey);
          return (
            <div
              key={v.voucherId}
              className="flex items-center gap-2 rounded-xl px-3 py-2"
              style={{ background: CARD, opacity: off ? 0.55 : 1 }}
            >
              <span className="flex-1 min-w-0 truncate text-sm text-white">{pickerLabel(v)}</span>
              <button
                type="button"
                onClick={() => toggle(v.pickerKey)}
                disabled={busy}
                className="text-xs font-bold bg-transparent border-0 p-0"
                style={{ color: off ? GOLD : MUTED }}
                aria-pressed={off}
              >
                {off ? 'Blocked · undo' : 'Block'}
              </button>
            </div>
          );
        })}
      </div>
      {request.offerGrant && (
        <label className="flex items-start gap-2 text-xs text-white">
          <input
            type="checkbox"
            checked={grant}
            onChange={(e) => setGrant(e.target.checked)}
            disabled={busy}
            className="mt-0.5"
          />
          <span>
            {grantLabel(drop.cap)}
            <span className="block" style={{ color: MUTED }}>
              Only this drop, this token and {pickupsLine(1, drop.perPickupRaw, drop.dec, drop.sym)} each. Ends at the
              cap or when the drop ends. Revoke any time in Pots › Drops.
            </span>
          </span>
        </label>
      )}
      <button
        type="button"
        onClick={() => void pay()}
        disabled={busy || n === 0}
        className="rounded-2xl py-3 font-bold border-0"
        style={{ background: GOLD, color: '#000', opacity: busy || n === 0 ? 0.6 : 1 }}
      >
        {busy ? 'Paying…' : n === 0 ? 'Everyone is blocked' : `Pay ${n} pickup${n === 1 ? '' : 's'}`}
      </button>
      <button
        type="button"
        onClick={() => onLater(blocked)}
        disabled={busy}
        className="text-sm bg-transparent border-0 py-1"
        style={{ color: MUTED }}
      >
        Not now
      </button>
    </Sheet>
  );
};
