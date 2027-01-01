import { useKeepOpen } from '../../services/keepOpen';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { LogIn } from 'lucide-react';
import { useBackClose } from '../backStack';
import { Capacitor } from '@capacitor/core';
import { answerLogin, currentLogin, onLoginAsk, type LoginAsk } from './pairLogin';
import { isOwnComputer, pairWords, shownHost } from './pairWords';
import { PairButtons, PairWarning } from './PairWarning';
import { APP_NAME } from '../storeBuild';

const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';
const AMBER = '#F5A524';
const PANEL = '#17191E';

function Sheet({ host, origin, handle, proven, from, number }: LoginAsk) {
  // The same words as its Connect card, and "Stop" ends the pairing (sessions.ts).
  const words = from
    ? pairWords(from, {
        phone: Capacitor.isNativePlatform(),
        signIn: true,
        number,
        local: isOwnComputer(origin),
        later: true,
      })
    : null;
  useBackClose(true, () => answerLogin(false));
  useKeepOpen(true);
  return createPortal(
    <div
      className="fixed inset-0 z-[430] flex items-end justify-center"
      style={{ background: 'rgba(0,0,0,0.6)' }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="pair-login-title"
    >
      <div
        className="w-full max-w-md rounded-t-3xl px-5 pt-6 text-center"
        style={{ background: 'var(--bw-bg)', paddingBottom: 'max(env(safe-area-inset-bottom), 20px)' }}
      >
        {words ? (
          <PairWarning words={words} />
        ) : (
          <span
            className="mx-auto grid h-12 w-12 place-items-center rounded-2xl"
            style={{ background: 'rgb(var(--bw-accent-rgb) / 0.12)' }}
          >
            <LogIn size={24} color={GOLD} />
          </span>
        )}
        {/* The site the signature is bound to, from the pairing (services/signInBinding.ts), never from the page. */}
        <p id="pair-login-title" className="mt-4 break-all text-lg font-bold text-white" data-testid="pair-login-title">
          {proven ? 'Sign in to ' : 'A site that claims to be '}
          <span className="block" style={{ color: GOLD }}>
            {shownHost(host)}
          </span>
          {proven ? '' : ' wants to sign you in'}
          {handle ? ` as ${handle}` : ''}
        </p>
        <p className="mt-1 break-all text-xs" style={{ color: MUTED }} data-testid="pair-login-origin">
          {proven ? shownHost(origin, 60) : `${shownHost(origin, 60)} (claimed, not confirmed)`}
        </p>
        {!proven && !words && (
          <p className="mt-2 text-xs" style={{ color: AMBER }}>
            {APP_NAME} can&apos;t confirm this site. Only sign in if you started it on that site yourself.
          </p>
        )}
        <p className="mt-3 text-sm" style={{ color: MUTED }}>
          Proves you hold this wallet. Nothing is spent.
        </p>
        {words ? (
          <div className="mt-5">
            <PairButtons
              words={words}
              onStop={() => answerLogin(false)}
              onYes={() => answerLogin(true)}
              yesTestId="pair-login-approve"
            />
          </div>
        ) : (
          <div className="mt-6 flex gap-3">
            <button
              onClick={() => answerLogin(false)}
              className="flex-1 rounded-xl py-3 font-semibold text-white"
              style={{ background: PANEL }}
            >
              Cancel
            </button>
            <button
              onClick={() => answerLogin(true)}
              className="flex-1 rounded-xl py-3 font-bold"
              style={{ background: GOLD, color: '#000' }}
              data-testid="pair-login-approve"
            >
              Sign in
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** The sign-in sheet for a paired site (pairLogin.ts), one at a time. */
export function PairLoginHost() {
  const [ask, setAsk] = useState(currentLogin);
  useEffect(() => {
    const f = () => setAsk(currentLogin());
    f();
    return onLoginAsk(f);
  }, []);
  return ask ? <Sheet {...ask} /> : null;
}

export default PairLoginHost;
