import { useState, type ReactNode } from 'react';
import { BPulse } from '../../components/BPulse';
import { bappIconUrl } from '../brand/bappIcons';
import { joinFieldNames } from '../../services/certificateWords';
import type { ProofEntry } from './proofLog';
import { contentsOf, longDay, over18Text, type BidxState } from './model';

/** What bIDX shows, with no wallet or network of its own (BidxPage.tsx feeds it), so each state can be drawn and tested. */

const BLUE = '#9BE7FF';
const TEXT = 'var(--bw-text)';
const MUTED = 'var(--bw-muted, #98A2B3)';
const LINE = 'var(--bw-line)';
const CARD = 'rounded-2xl p-4 flex flex-col gap-3';
const cardStyle = { background: 'var(--bw-surface)', border: `1px solid ${LINE}` };
const BTN = 'rounded-xl px-4 min-h-[44px] text-sm font-bold border-0 cursor-pointer disabled:opacity-50';
/** Shares listed before "Show all". */
const SHORT_LIST = 8;

export type BidxViewProps = {
  state: BidxState;
  /** Reading has taken a while. */
  slow?: boolean;
  online: boolean;
  busy: boolean;
  /** The result of adding a certificate. */
  message: { text: string; tone: 'ok' | 'error'; next?: 'try' | 'check' | null } | null;
  /** null while it is being read. */
  proofs: ProofEntry[] | null;
  onCheck: () => void;
  onAdd: () => void;
  onTry: () => void;
  onRetry: () => void;
  onClear: () => void;
};

const Primary = ({ children, ...p }: { children: ReactNode; onClick: () => void; disabled?: boolean }) => (
  <button type="button" className={BTN} style={{ background: BLUE, color: '#010101' }} {...p}>
    {children}
  </button>
);
const Secondary = ({ children, ...p }: { children: ReactNode; onClick: () => void; disabled?: boolean }) => (
  <button
    type="button"
    className={BTN}
    style={{ background: 'transparent', color: TEXT, border: `1px solid ${LINE}` }}
    {...p}
  >
    {children}
  </button>
);

const Title = ({ children }: { children: ReactNode }) => (
  <h2 className="m-0 text-[15px] font-bold" style={{ color: TEXT }}>
    {children}
  </h2>
);
const Small = ({ children }: { children: ReactNode }) => (
  <p className="m-0 text-[13px] leading-relaxed" style={{ color: MUTED }}>
    {children}
  </p>
);

const Covered = ({ label }: { label: string }) => (
  <div className="flex items-center justify-between gap-3" style={{ minHeight: 34 }}>
    <span className="text-[13px] shrink-0" style={{ color: MUTED }}>
      {label}
    </span>
    <span className="flex items-center gap-2 min-w-0">
      <span className="text-[11px] text-right" style={{ color: MUTED }}>
        Not in this certificate
      </span>
      <span aria-hidden className="shrink-0 rounded" style={{ width: 64, height: 14, background: LINE }} />
    </span>
  </div>
);

const IdCard = ({ state }: { state: Extract<BidxState, { kind: 'verified' | 'expired' }> }) => {
  const { kyc } = state;
  const lit = state.kind === 'verified' && state.age === 'over18';
  return (
    <section
      aria-label="Your ID card"
      className="rounded-3xl p-5 flex flex-col gap-2"
      style={{
        background: 'var(--bw-surface)',
        border: `1px solid ${lit ? BLUE : LINE}`,
        boxShadow: lit ? '0 0 32px rgb(155 231 255 / 0.18)' : undefined,
      }}
    >
      <div className="flex items-center justify-between gap-3 pb-1">
        <span className="text-[13px] font-bold" style={{ color: TEXT }}>
          Your ID check
        </span>
        <span className="text-[12px]" style={{ color: MUTED }}>
          Checked by bChatX
        </span>
      </div>
      <Covered label="Name" />
      <Covered label="Date of birth" />
      <Covered label="Address" />
      <div
        className="flex items-center justify-between rounded-xl px-4 mt-1"
        style={{
          minHeight: 52,
          background: lit ? BLUE : 'transparent',
          color: lit ? '#010101' : TEXT,
          border: `1px solid ${lit ? BLUE : LINE}`,
        }}
      >
        <span className="text-[15px] font-bold">Over 18</span>
        <span className="text-[17px] font-extrabold">{over18Text(kyc)}</span>
      </div>
      <span className="text-[12px]" style={{ color: MUTED }}>
        {state.kind === 'expired' ? 'Ended' : 'Good until'} {longDay(kyc.expiresAt)}
      </span>
    </section>
  );
};

const Actions = ({
  p,
  check = 'Get your ID checked',
  add = 'Add my certificate',
}: {
  p: BidxViewProps;
  check?: string;
  add?: string;
}) => (
  <div className="flex flex-col gap-2">
    <Primary onClick={p.onCheck} disabled={!p.online}>
      {check}
    </Primary>
    <Secondary onClick={p.onAdd} disabled={!p.online || p.busy}>
      {p.busy ? 'Adding…' : add}
    </Secondary>
    {!p.online && (
      <p className="m-0 text-[13px]" role="status" style={{ color: MUTED }}>
        You’re offline. Connect to the internet to do this.
      </p>
    )}
  </div>
);

const Message = ({ p }: { p: BidxViewProps }) =>
  p.message && (
    <div
      role={p.message.tone === 'error' ? 'alert' : 'status'}
      className="rounded-2xl p-4 flex flex-col gap-3"
      style={{
        background: 'var(--bw-surface)',
        border: `1px solid ${p.message.tone === 'error' ? 'var(--bw-danger, #F97066)' : BLUE}`,
      }}
    >
      <p className="m-0 text-sm font-semibold" style={{ color: TEXT }}>
        {p.message.text}
      </p>
      {p.message.next === 'try' && <Primary onClick={p.onTry}>Try it</Primary>}
      {p.message.next === 'check' && <Primary onClick={p.onCheck}>Get your ID checked</Primary>}
    </div>
  );

const when = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const Shown = ({ proofs, onClear }: { proofs: ProofEntry[] | null; onClear: () => void }) => {
  const [all, setAll] = useState(false);
  const [asking, setAsking] = useState(false);
  if (!proofs) return null;
  const list = all ? proofs : proofs.slice(0, SHORT_LIST);
  return (
    <section className={CARD} style={cardStyle} aria-label="Who you’ve shown it to">
      <div className="flex items-center justify-between gap-3">
        <Title>Who you’ve shown it to</Title>
        {proofs.length > 0 && !asking && (
          <button
            type="button"
            className="border-0 bg-transparent text-[13px] font-semibold cursor-pointer min-h-[44px] px-2"
            style={{ color: TEXT }}
            onClick={() => setAsking(true)}
          >
            Clear
          </button>
        )}
      </div>
      {asking && (
        <div className="flex flex-col gap-2">
          <Small>Clear this list? The sites keep what you showed them.</Small>
          <div className="grid grid-cols-2 gap-2">
            <Secondary onClick={() => setAsking(false)}>Keep it</Secondary>
            <Primary
              onClick={() => {
                setAsking(false);
                onClear();
              }}
            >
              Clear list
            </Primary>
          </div>
        </div>
      )}
      {proofs.length === 0 ? (
        <Small>Nobody yet. Sites you show it to from now on are listed here.</Small>
      ) : (
        <ul className="m-0 p-0 list-none flex flex-col">
          {list.map((e, i) => (
            <li
              key={`${e.at}-${i}`}
              className="flex flex-col gap-0.5 py-2.5"
              style={{ borderTop: i ? `1px solid ${LINE}` : undefined }}
            >
              <span className="flex items-baseline justify-between gap-3">
                <span className="text-sm font-semibold break-all" style={{ color: TEXT }}>
                  {e.site}
                </span>
                <span className="text-[12px] shrink-0" style={{ color: MUTED }}>
                  {when(e.at)}
                </span>
              </span>
              <span className="text-[13px] break-words" style={{ color: MUTED }}>
                {e.other ? 'Another certificate: ' : ''}
                {e.fields.length ? (e.other ? e.fields.join(', ') : joinFieldNames(e.fields)) : 'No details'}
                {e.linked ? ' · linked by QR code' : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {proofs.length > SHORT_LIST && !all && (
        <Secondary onClick={() => setAll(true)}>Show all {proofs.length}</Secondary>
      )}
      <Small>Kept on this device only.</Small>
    </section>
  );
};

// The store edition doesn't name adult sites. Literal env check so its bundle carries only its own wording.
const NOT_YET =
  import.meta.env.VITE_STORE_BUILD === '1' ||
  import.meta.env.VITE_CHANNEL === 'ios-store' ||
  import.meta.env.VITE_CHANNEL === 'android-play'
    ? 'This is early. Shops and other sites don’t accept it yet.'
    : 'This is early. Shops and adult sites don’t accept it yet.';

export const BidxView = (p: BidxViewProps) => {
  const { state: s } = p;
  const has = s.kind === 'verified' || s.kind === 'expired';
  return (
    <div className="w-full max-w-xl mx-auto px-4 pt-4 flex flex-col gap-4" data-testid="bidx" data-state={s.kind}>
      <header className="flex items-center gap-3">
        <img src={bappIconUrl('bidx')} alt="" width={52} height={52} className="rounded-[14px] shrink-0" />
        <div className="flex flex-col gap-0.5 min-w-0">
          <h1 className="m-0 text-xl font-bold" style={{ color: TEXT }}>
            bIDX
          </h1>
          <p className="m-0 text-sm" style={{ color: MUTED }}>
            Prove your age, keep your name
          </p>
        </div>
      </header>

      <Message p={p} />

      {s.kind === 'loading' && (
        <div className="flex flex-col items-center gap-4 py-12" role="status" aria-label="Loading">
          <BPulse size={28} />
          {p.slow && (
            <>
              <Small>Your wallet is still opening. This can take a minute.</Small>
              <Secondary onClick={p.onRetry}>Try again</Secondary>
            </>
          )}
        </div>
      )}

      {s.kind === 'unread' && (
        <section className={CARD} style={cardStyle}>
          <Title>Couldn’t read your certificate</Title>
          <Small>It may still be in your wallet. Nothing was changed.</Small>
          <Primary onClick={p.onRetry}>Try again</Primary>
        </section>
      )}

      {s.kind === 'none' && (
        <section className={CARD} style={cardStyle}>
          <Title>Prove you’re over 18, not who you are</Title>
          <Small>
            Get your ID checked once and keep the result in your wallet. A site you allow sees that you’re over 18, not
            your name or date of birth.
          </Small>
          <Actions p={p} />
          <Small>When your check is done, come back here and add your certificate.</Small>
        </section>
      )}

      {has && <IdCard state={s} />}

      {s.kind === 'expired' && (
        <section className={CARD} style={cardStyle}>
          <Title>Your ID check has ended</Title>
          <Small>Get your ID checked again, then add the new certificate.</Small>
          <Actions p={p} check="Get your ID checked again" add="Add my new certificate" />
        </section>
      )}

      {s.kind === 'verified' && s.age === 'under18' && (
        <section className={CARD} style={cardStyle}>
          <Title>This can’t prove you’re over 18</Title>
          <Small>
            Your ID check says you’re under 18. When you turn 18, get your ID checked again and add the new certificate.
          </Small>
          <Actions p={p} check="Get your ID checked again" add="Add my new certificate" />
        </section>
      )}

      {s.kind === 'verified' && s.age === 'unknown' && (
        <section className={CARD} style={cardStyle}>
          <Title>Your age isn’t recorded</Title>
          <Small>
            Your ID was checked, but this certificate doesn’t say if you’re over 18, so it can’t prove it. You can get
            your ID checked again.
          </Small>
          <Actions p={p} check="Get your ID checked again" add="Add my new certificate" />
        </section>
      )}

      {s.kind === 'verified' && s.age === 'over18' && (
        <section className={CARD} style={cardStyle}>
          {p.message?.next !== 'try' && <Primary onClick={p.onTry}>Try it</Primary>}
          <Small>
            Try it on our own test page, bidentityx.com. {NOT_YET} Two sites could also tell it’s the same person: every
            proof carries the same certificate number and wallet key.
          </Small>
        </section>
      )}

      {s.kind === 'verified' && (
        <section className={CARD} style={cardStyle} aria-label="What’s in it">
          <Title>What’s in it</Title>
          <dl className="m-0 flex flex-col">
            {contentsOf(s.kyc).map((r, i) => (
              <div
                key={r.label}
                className="flex items-baseline justify-between gap-4 py-2"
                style={{ borderTop: i ? `1px solid ${LINE}` : undefined }}
              >
                <dt className="text-[13px]" style={{ color: MUTED }}>
                  {r.label}
                </dt>
                <dd className="m-0 text-sm font-semibold text-right" style={{ color: TEXT }}>
                  {r.value}
                </dd>
              </div>
            ))}
          </dl>
          <Small>Each one is separate. A site gets only the ones it asks for and you allow.</Small>
        </section>
      )}

      {(has || !!p.proofs?.length) && <Shown proofs={p.proofs} onClear={p.onClear} />}
    </div>
  );
};
