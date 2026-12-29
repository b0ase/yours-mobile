import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useAccountSwitch } from '../account/accountSwitch';
import { useBackClose } from '../backStack';
import { isWebApp } from '../webApp';
import { WIDE_ON } from '../wide/flag';
import { addressHoldsLink, currentSignAsk, onSignAsk, saveSignLinkForSwitch, setSignAsk } from './signAs';

/**
 * "This link is for $alice. You're on $helper1." (signAs.ts): one screen, before a signing link opens on the wrong account.
 * The main button switches and opens the link there; "Stay" (or Back) carries on as today. Mounted once per layout.
 */
export const SignAsHost = () => {
  const req = useSyncExternalStore(onSignAsk, currentSignAsk);
  const { isReady } = useServiceContext();
  const { switchingTo, switchAccount } = useAccountSwitch();
  const [tapped, setTapped] = useState(false);
  useEffect(() => setTapped(false), [req]);
  const stay = () => {
    if (switchingTo) return;
    setSignAsk(null);
    req?.stay?.();
  };
  useBackClose(!!req, stay);
  // Tapped while the wallet was still starting: it goes as soon as it can.
  useEffect(() => {
    if (!req || !tapped || !isReady || switchingTo) return;
    setTapped(false);
    void switchAccount(req.target, () => {
      const inAddressBar = isWebApp() && !WIDE_ON && addressHoldsLink(req.link, window.location.href);
      if (!inAddressBar) saveSignLinkForSwitch(req.link, req.target);
    });
    // switchAccount is new on every render; the tap is what starts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req, tapped, isReady, switchingTo]);
  if (!req) return null;
  return createPortal(
    <SignAsScreen
      as={req.as}
      me={req.me}
      busy={tapped || !!switchingTo}
      onSwitch={() => setTapped(true)}
      onStay={stay}
    />,
    document.body,
  );
};

/** The screen itself. Handles are text; a long one wraps. */
export const SignAsScreen = ({
  as,
  me,
  busy,
  onSwitch,
  onStay,
}: {
  as: string;
  me: string;
  busy: boolean;
  onSwitch: () => void;
  onStay: () => void;
}) => (
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="sign-as-title"
    data-testid="sign-as"
    className="fixed inset-0 z-[1100] flex flex-col justify-end px-5"
    style={{
      background: '#010101',
      paddingTop: 'calc(env(safe-area-inset-top, 0px) + 1.25rem)',
      paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 1.25rem)',
    }}
  >
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center text-center">
      <h1
        id="sign-as-title"
        className="m-0 text-[26px] font-extrabold leading-tight text-[#F2F2F0]"
        style={{ overflowWrap: 'anywhere' }}
      >
        This link is for <span style={{ color: 'var(--bw-lt-text, #FFC107)' }}>${as}</span>.
      </h1>
      <p className="mt-3 text-[17px] leading-snug text-[#D0D5DD]" style={{ overflowWrap: 'anywhere' }}>
        You&apos;re on {me}.
      </p>
    </div>
    <div className="mx-auto flex w-full max-w-md flex-col gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={onSwitch}
        className="min-h-[54px] w-full rounded-2xl border-0 px-4 py-3 text-[17px] font-bold leading-snug text-black"
        style={{ background: '#FFC107', opacity: busy ? 0.7 : 1, overflowWrap: 'anywhere' }}
      >
        {busy ? 'Switching…' : `Switch to $${as} and open it`}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onStay}
        className="min-h-[48px] w-full border-0 bg-transparent px-4 text-[15px] font-semibold text-[#98A2B3]"
        style={{ overflowWrap: 'anywhere', visibility: busy ? 'hidden' : 'visible' }}
      >
        Stay on {me}
      </button>
    </div>
  </div>
);
