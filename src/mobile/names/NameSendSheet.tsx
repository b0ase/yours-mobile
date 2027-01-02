import { usePayments } from '../../hooks/usePayments';
import { useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { Sheet } from '../phone/Sheet';
import { offeredName, SEND_NOTE } from './nameOffers';
import { nameSignIn, recipientSignInLine } from './nameSocial';
import { sendName, sendTarget, type OwnAccount, type SendTarget } from './nameSend';
import { NameSendConfirm } from './NameSheets';

const f = (u: string, i?: RequestInit) => fetch(u, i);
const MUTED = '#98A2B3';

/**
 * Send name (RB, 13 Dec 2026): pick who it goes to, see the name and their paymail on one card, sign. The name stays
 * this wallet's until they accept; the names list shows "waiting for them to accept" with Cancel.
 */
export const NameSendSheet = (p: {
  alias: string;
  /** This wallet's identity key. */
  me: string;
  accounts: readonly OwnAccount[];
  onClose: () => void;
  onSent: (label: string) => void;
}) => {
  const { apiContext } = useServiceContext();
  const payOnce = usePayments(apiContext);
  const [to, setTo] = useState('');
  const [target, setTarget] = useState<SendTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const signIn = nameSignIn(p.alias);
  const chip = p.accounts.find((a) => a.key === to);

  const next = async () => {
    setBusy(true);
    setError('');
    try {
      setTarget(await sendTarget(f, to, p.me, p.accounts));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't find that wallet");
    } finally {
      setBusy(false);
    }
  };

  if (target)
    return (
      <NameSendConfirm
        alias={p.alias}
        to={target.label}
        onBack={() => setTarget(null)}
        onSend={async () => {
          await payOnce('name', (ctx) => sendName(f, ctx.wallet, p.me, p.alias, target));
          p.onSent(target.label);
        }}
      />
    );

  return (
    <Sheet label="Send name" onClose={() => !busy && p.onClose()}>
      <div className="text-xs font-semibold" style={{ color: MUTED }}>
        Send name
      </div>
      <div className="text-xl font-bold text-white break-all">{offeredName(p.alias)}</div>
      {p.accounts.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs" style={{ color: MUTED }}>
            Your other accounts
          </span>
          <div className="flex flex-wrap gap-1.5" aria-label="Your other accounts">
            {p.accounts.map((a) => (
              <button
                key={a.key}
                type="button"
                disabled={busy}
                onClick={() => setTo(a.key)}
                className="rounded-full px-3 py-1.5 text-sm border-0"
                style={{
                  color: to === a.key ? 'var(--bw-on-accent, #010101)' : '#fff',
                  background: to === a.key ? 'var(--bw-accent)' : '#ffffff14',
                }}
              >
                {a.name}
              </button>
            ))}
          </div>
        </div>
      )}
      <input
        value={chip?.name ?? to}
        onChange={(e) => setTo(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && to.trim() && !busy && void next()}
        placeholder="$name, name@domain or identity key"
        aria-label="Send to"
        autoCapitalize="none"
        autoCorrect="off"
        className="w-full rounded-xl px-3 py-3 text-base text-white outline-none"
        style={{ background: '#ffffff10', border: '1px solid #ffffff1f' }}
      />
      <p className="text-xs m-0" style={{ color: MUTED }}>
        {SEND_NOTE}
        {signIn && ` ${recipientSignInLine(signIn)}`}
      </p>
      {error && (
        <p role="alert" className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
          {error}
        </p>
      )}
      <button
        type="button"
        disabled={busy || !to.trim()}
        onClick={() => void next()}
        className="rounded-2xl py-3 font-bold border-0"
        style={{ background: 'var(--bw-accent)', color: 'var(--bw-on-accent, #010101)', opacity: busy ? 0.6 : 1 }}
      >
        {busy ? 'Checking…' : 'Next'}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={p.onClose}
        className="text-sm bg-transparent border-0 py-1"
        style={{ color: MUTED }}
      >
        Cancel
      </button>
    </Sheet>
  );
};
