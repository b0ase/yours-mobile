import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AppearShield } from '../../pages/requests/AppearShield';
import { checkAgentSpend } from '../agents/agentAccounts';
import { cachedExchangeRate } from '../../utils/wallet';
import { answerBills, billsWaiting, stillDue, watchBills, type Bills, type BillsAnswer } from './billsDue';
import { amountUsd, formatAmount, getPot, onPotsChange, type Subscription } from './pots';
import { chargeSoon } from './potsEngine';

const when = (t: number, s: Subscription) =>
  new Date(t).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    ...(typeof s.period === 'object' ? { hour: 'numeric', minute: '2-digit' } : {}),
  });

/** The three answers look the same: none of them is the one to press. */
const Choice = (p: { label: string; amount?: string; disabled?: boolean; onClick: () => void }) => (
  <button
    type="button"
    onClick={p.onClick}
    disabled={p.disabled}
    className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left text-[15px] font-bold"
    style={{
      background: 'var(--bw-card2)',
      color: p.disabled ? 'var(--bw-muted)' : 'var(--bw-text)',
      border: '1px solid var(--bw-line)',
    }}
  >
    <span>{p.label}</span>
    {p.amount && <span>{p.amount}</span>}
  </button>
);

/** Which of the payments due are paid. `blocked`: why all of them can't be, now. */
export const BillsDueCard = (p: {
  sub: Subscription;
  due: number[];
  potName: string;
  blocked?: string;
  onAnswer: (a: BillsAnswer) => void;
}) => {
  const { sub, due } = p;
  const n = due.length;
  const one = formatAmount(sub.amount);
  const all = formatAmount({ ...sub.amount, value: sub.amount.value * n });
  return (
    <>
      <div className="flex items-start gap-3">
        <h2 id="bills-due-title" className="m-0 flex-1 text-lg font-bold" style={{ color: 'var(--bw-text)' }}>
          {n} payments to {sub.payee.name} are due
        </h2>
        <button
          type="button"
          onClick={() => p.onAnswer(null)}
          className="rounded-lg border-0 px-3 py-2 text-sm font-bold"
          style={{ background: 'var(--bw-card2)', color: 'var(--bw-text)' }}
        >
          Close
        </button>
      </div>
      <p className="m-0 text-sm" style={{ color: 'var(--bw-muted)' }}>
        Which should be paid from your {p.potName} pot?
      </p>
      <ul
        className="m-0 flex max-h-[30vh] list-none flex-col gap-1 overflow-y-auto p-0"
        tabIndex={n > 6 ? 0 : undefined}
      >
        {due.map((t) => (
          <li key={t} className="flex justify-between gap-3 text-sm" style={{ color: 'var(--bw-text)' }}>
            <span>{when(t, sub)}</span>
            <span>{one}</span>
          </li>
        ))}
      </ul>
      <Choice label={`Pay all ${n}`} amount={all} disabled={!!p.blocked} onClick={() => p.onAnswer('all')} />
      {p.blocked && (
        <p className="m-0 text-sm" style={{ color: 'var(--bw-muted)' }}>
          All of them can’t be paid now: {p.blocked}
        </p>
      )}
      <Choice label="Only the latest" amount={one} onClick={() => p.onAnswer('latest')} />
      <Choice label="None, and pause it" onClick={() => p.onAnswer('none')} />
      <p className="m-0 text-sm" style={{ color: 'var(--bw-muted)' }}>
        Payments you don’t choose are skipped, not paid later
        {sub.maxCount !== null ? `, and still count towards the ${sub.maxCount}` : ''}. If you close this, nothing is
        paid and they stay due.
      </p>
    </>
  );
};

const Sheet = ({ bills, sub, onAnswer }: { bills: Bills; sub: Subscription; onAnswer: (a: BillsAnswer) => void }) => {
  const box = useRef<HTMLDivElement>(null);
  // On the sheet itself, not on an answer.
  useEffect(() => box.current?.focus(), []);
  const usd = amountUsd(sub.amount, cachedExchangeRate()) * bills.due.length;
  const gate = checkAgentSpend(sub.potId, usd);
  return createPortal(
    <div
      className="fixed inset-0 z-[250] flex items-end justify-center"
      style={{ background: 'rgba(0,0,0,0.6)' }}
      onClick={(e) => e.target === e.currentTarget && onAnswer(null)}
      onKeyDown={(e) => e.key === 'Escape' && onAnswer(null)}
    >
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby="bills-due-title"
        tabIndex={-1}
        data-testid="bills-due"
        className="flex max-h-[92vh] w-full max-w-[480px] flex-col gap-3 overflow-y-auto rounded-t-2xl px-4 pt-4 outline-none"
        style={{ background: 'var(--bw-bg)', paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)' }}
      >
        <BillsDueCard
          sub={sub}
          due={bills.due}
          potName={getPot(sub.potId)?.name ?? ''}
          blocked={gate.ok ? undefined : gate.reason}
          onAnswer={onAnswer}
        />
      </div>
    </div>,
    document.body,
  );
};

/** One question at a time (billsDue.ts). Mounted by NotifyEngine, only while unlocked. */
const BillsDueHost = () => {
  const first = useSyncExternalStore(watchBills, billsWaiting)[0];
  const [, again] = useState(0);
  useEffect(() => {
    const look = () => again((n) => n + 1);
    const off = onPotsChange(look);
    window.addEventListener('storage', look); // answered in another window
    return () => {
      off();
      window.removeEventListener('storage', look);
    };
  }, []);
  const sub = first ? stillDue(first) : null;
  // Paid, paused or cancelled meanwhile: nothing left to ask.
  useEffect(() => {
    if (first && !sub) void answerBills(first, null);
  }, [first, sub]);
  if (!first || !sub) return null;
  return (
    <AppearShield id={first}>
      <Sheet
        key={`${first.id}|${first.due.length}`}
        bills={first}
        sub={sub}
        onAnswer={(a) => void answerBills(first, a).then((pay) => pay && chargeSoon())}
      />
    </AppearShield>
  );
};

export default BillsDueHost;
