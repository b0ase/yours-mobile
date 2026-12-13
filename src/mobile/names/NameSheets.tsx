import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ApprovalCard } from '../../components/approval/ApprovalCard';
import { NameHero } from '../../components/approval/ApprovalHeroes';
import { CARD } from '../../components/approval/cardTheme';
import { APP_NAME } from '../storeBuild';
import { BWALLET_PAYMAIL_DOMAIN } from './config';
import { SEND_NOTE } from './nameOffers';
import { nameSignIn, recipientSignInLine } from './nameSocial';

/**
 * The two approval cards for moving a name (one card per request, big readable text, like every wallet approval):
 * the sender's "Send to …" and the recipient's "Accept / Deny".
 */

const Screen = (p: { children: ReactNode }) =>
  createPortal(
    <div
      className="fixed inset-0 z-[420] flex flex-col"
      style={{
        background: CARD.bg,
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
      }}
    >
      {p.children}
    </div>,
    document.body,
  );

const hero = (alias: string, badge: string) => (
  <NameHero name={alias} domain={BWALLET_PAYMAIL_DOMAIN || undefined} badge={badge} />
);

const errText = (e: unknown) => (e instanceof Error ? e.message : 'That did not work. Try again.');

/** Step 2 of Send name: what goes where, then the wallet signs. */
export const NameSendConfirm = (p: { alias: string; to: string; onSend: () => Promise<void>; onBack: () => void }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const signIn = nameSignIn(p.alias);
  const send = async () => {
    setBusy(true);
    setError('');
    try {
      await p.onSend();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <Screen>
      <ApprovalCard
        ours
        site={APP_NAME}
        siteSub="Send name"
        onClose={p.onBack}
        closeLabel="Back"
        closeDisabled={busy}
        testId="name-send-confirm"
        hero={hero(p.alias, 'SEND')}
        title={
          <>
            Send to <span style={{ color: CARD.gold, wordBreak: 'break-word' }}>{p.to}</span>
          </>
        }
        primary={{ label: busy ? 'Sending…' : 'Send', onClick: () => void send(), disabled: busy, busy }}
        secondary={{ label: 'Back', onClick: p.onBack, disabled: busy }}
        error={error}
      >
        <p className="m-0" style={{ fontSize: 16, color: CARD.soft }}>
          {SEND_NOTE}
          {signIn && ` ${recipientSignInLine(signIn)}`}
        </p>
      </ApprovalCard>
    </Screen>
  );
};

/**
 * The permission sheet for a name sent to this wallet. Accept: the wallet signs for it, and that signature is the
 * receipt. Deny (or ×): the sheet closes and the name waits under Pending names; it is never shown again by itself.
 * Future 1Sat-ordinal names arrive as the ordinal, and this same card asks for the recipient's binding signature.
 */
export const NameOfferSheet = (p: {
  alias: string;
  from: string;
  onAccept: () => Promise<void>;
  onDeny: () => void;
  /** A social name (b0asex.x): sign in as that account first (names/useNameSignIn.ts). */
  signIn?: { line: string; button: string; ready: boolean; error: string; onSignIn: () => Promise<void> };
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const signFirst = !!p.signIn && !p.signIn.ready;
  const primary = signFirst
    ? { label: busy ? 'Signing in…' : p.signIn!.button, onClick: () => void run(p.signIn!.onSignIn) }
    : { label: busy ? 'Accepting…' : 'Accept', onClick: () => void run(p.onAccept) };
  return (
    <Screen>
      <ApprovalCard
        ours
        site={APP_NAME}
        siteSub="A name for you"
        onClose={p.onDeny}
        closeLabel="Deny"
        closeDisabled={busy}
        testId="name-offer-sheet"
        hero={hero(p.alias, 'FOR YOU')}
        title={
          <>
            <span style={{ color: CARD.gold }}>{p.alias}</span> was sent to you
          </>
        }
        primary={{ ...primary, disabled: busy, busy }}
        secondary={{ label: 'Deny', onClick: p.onDeny, disabled: busy }}
        error={error || p.signIn?.error || ''}
      >
        <p className="m-0" style={{ fontSize: 18, fontWeight: 600, wordBreak: 'break-word' }}>
          from {p.from}
        </p>
        {p.signIn && (
          <p className="m-0" data-testid="name-offer-signin" style={{ fontSize: 15, fontWeight: 600 }}>
            {p.signIn.line}
          </p>
        )}
        <p className="m-0" style={{ fontSize: 14, color: CARD.muted }}>
          Accept and your wallet signs for it: it&apos;s yours. Deny and it waits under Pending names.
        </p>
      </ApprovalCard>
    </Screen>
  );
};
