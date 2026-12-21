/**
 * The Subscribe to b card (RB, 19 Dec 2026). Shown in Ask b when today's free turns are used up, and in
 * Settings › Ask b. Subscribe opens Stripe Checkout; once subscribed the same card shows the b credits and Manage.
 * Lazily imported behind B_SUBSCRIBE_ENABLED, so no store build carries it.
 */
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { BMark } from '../mint/ServiceBrand';
import {
  B_CLOSED_TEXT,
  B_COPY,
  bReturnParam,
  canSubscribe,
  creditsText,
  fetchBStatus,
  formatSpent,
  renewLine,
  wholeCredits,
} from './bsub';
import { useBClient, useBPlan } from './useBClient';

const GOLD = 'var(--bw-accent-hi, #FFD24D)';
const MUTED = 'var(--bw-muted, #98A2B3)';

/** The gold b on a gold-tinted disc (theme colours, so White stays light): the bAvatar look, never grey. */
export const BArt = ({ size = 56 }: { size?: number }) => (
  <span
    aria-hidden="true"
    style={{
      width: size,
      height: size,
      flex: 'none',
      borderRadius: size / 2,
      display: 'grid',
      placeItems: 'center',
      fontSize: Math.round(size * 0.62),
      background:
        'radial-gradient(circle at 35% 30%, rgb(var(--bw-accent-rgb) / 0.22) 0%, rgb(var(--bw-accent-rgb) / 0.08) 70%)',
      boxShadow: 'inset 0 0 0 1px rgb(var(--bw-accent-rgb) / 0.35), 0 4px 18px rgb(var(--bw-accent-rgb) / 0.15)',
    }}
  >
    <BMark />
  </span>
);

export const SubscribeBCard = ({ note }: { note?: string }) => {
  const { status, plan: subscribed, busy, err, closed, go } = useBPlan();
  const offer = canSubscribe(status);
  const held = !!status && wholeCredits(status.units) > 0n;
  // No plan, no credits, and the server hasn't opened subscribing (or hasn't answered yet): nothing to show.
  if (!subscribed && !offer && !held) return null;

  return (
    <div
      data-testid="subscribe-b"
      style={{
        display: 'flex',
        gap: 14,
        alignItems: 'flex-start',
        padding: 16,
        borderRadius: 18,
        background: 'linear-gradient(160deg, rgb(var(--bw-accent-rgb) / 0.14) 0%, transparent 60%), var(--bw-surface)',
        border: '1px solid rgb(var(--bw-accent-rgb) / 0.28)',
        color: 'var(--bw-text, #f2f2f0)',
      }}
    >
      <BArt />
      <div style={{ display: 'grid', gap: 6, minWidth: 0, flex: 1 }}>
        {note && <span style={{ fontSize: 13, color: MUTED }}>{note}</span>}
        <b style={{ fontSize: 17, color: GOLD }}>{subscribed || offer ? B_COPY.title : 'b credits'}</b>
        {status && subscribed ? (
          <>
            <span style={{ fontSize: 22, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
              {creditsText(status.units)}
            </span>
            {renewLine(status) && <span style={{ fontSize: 13, color: MUTED }}>{renewLine(status)}</span>}
          </>
        ) : (
          <>
            {offer && (
              <>
                <span style={{ fontSize: 15, fontWeight: 600 }}>{B_COPY.price}</span>
                <span style={{ fontSize: 13, color: MUTED, lineHeight: 1.4 }}>{B_COPY.line}</span>
              </>
            )}
            {status && held && (
              <span style={{ fontSize: 13, color: MUTED }}>You have {creditsText(status.units)} to spend.</span>
            )}
          </>
        )}
        <span style={{ fontSize: 12, color: MUTED, lineHeight: 1.4 }}>{B_COPY.fine}</span>
        {closed ? (
          <span style={{ fontSize: 13, color: MUTED }}>{B_CLOSED_TEXT}</span>
        ) : subscribed || offer ? (
          <div style={{ marginTop: 6 }}>
            <button
              type="button"
              disabled={busy}
              onClick={() => void go()}
              style={{
                border: 0,
                borderRadius: 12,
                padding: '10px 18px',
                fontWeight: 700,
                fontSize: 15,
                cursor: busy ? 'default' : 'pointer',
                opacity: busy ? 0.6 : 1,
                ...(subscribed
                  ? { background: 'rgb(var(--bw-accent-rgb) / 0.14)', color: GOLD }
                  : { background: 'var(--bw-accent, #F5B800)', color: 'var(--bw-on-accent, #000)' }),
              }}
            >
              {subscribed ? B_COPY.manage : B_COPY.subscribe}
            </button>
          </div>
        ) : null}
        {err && (
          <span role="alert" style={{ fontSize: 13, color: '#ff8a80' }}>
            {err}
          </span>
        )}
      </div>
    </div>
  );
};

/** Under a reply b answered from the user's b credits: "used 2 b credits", quietly. */
export const SpentLine = ({ spent }: { spent: string }) => {
  const t = formatSpent(spent);
  return t ? (
    <span className="mt-1 block text-[11px]" style={{ color: MUTED }}>
      {t}
    </span>
  ) : null;
};

/** How long to wait for Stripe's webhook to land the first month's credits after Checkout (bit-sign #911: up to ~20 s). */
const RETURN_POLLS = 6;
const RETURN_EVERY_MS = 3500;

/**
 * Back from Stripe on Ask b (`?b=subscribed` / `?b=cancelled`). Subscribed: read the status a few times while the
 * webhook lands the credits, then a calm thank-you. Cancelled: nothing to say. Either way the parameter is dropped.
 */
export const BReturnNote = () => {
  const { search, pathname, hash } = useLocation();
  const navigate = useNavigate();
  const withClient = useBClient();
  const [thanks, setThanks] = useState<string | null>(null);
  // Read once on arrival: dropping the parameter below must not cancel the polling.
  const [ret] = useState(() => bReturnParam(search));
  useEffect(() => {
    if (!ret) return;
    const rest = new URLSearchParams(search);
    rest.delete('b');
    const q = rest.toString();
    navigate(`${pathname}${q ? `?${q}` : ''}${hash}`, { replace: true });
    if (ret !== 'subscribed') return;
    setThanks('Thanks for subscribing. Your b credits are on their way.');
    let on = true;
    let timer = 0;
    const poll = (n: number) => {
      withClient(fetchBStatus).then(
        (s) => {
          if (!on) return;
          if (s.subscribed && wholeCredits(s.units) > 0n)
            setThanks(`Thanks for subscribing. ${creditsText(s.units)} to spend with b.`);
          else if (n > 1) timer = window.setTimeout(() => poll(n - 1), RETURN_EVERY_MS);
        },
        () => {
          if (on && n > 1) timer = window.setTimeout(() => poll(n - 1), RETURN_EVERY_MS);
        },
      );
    };
    poll(RETURN_POLLS);
    return () => {
      on = false;
      window.clearTimeout(timer);
    };
    // Runs once per return: the parameter is gone after the first pass.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ret]);
  return thanks ? (
    <div role="status" className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--bw-text, #f2f2f0)' }}>
      <BArt size={24} />
      <span>{thanks}</span>
    </div>
  ) : null;
};

export default SubscribeBCard;
