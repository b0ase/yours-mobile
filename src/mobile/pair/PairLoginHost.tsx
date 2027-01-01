import { useKeepOpen } from '../../services/keepOpen';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { LogIn } from 'lucide-react';
import { useBackClose } from '../backStack';
import { Capacitor } from '@capacitor/core';
import { answerLogin, currentLogin, onLoginAsk, type LoginAsk, type OpenLogin } from './pairLogin';
import { isOwnComputer, pairWords, shownHost, type PairWords } from './pairWords';
import { FitCard, useFit } from './fitCard';
import { PairButtons, PairWarning } from './PairWarning';
import { APP_NAME } from '../storeBuild';

const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';
const AMBER = '#F5A524';

/** A pairing stored before its code's way in was kept (pairWords.ts). */
const PLAIN = { stop: 'Cancel', yes: 'Sign in' };

function Says({
  host,
  origin,
  handle,
  proven,
  words,
}: Pick<LoginAsk, 'host' | 'origin' | 'handle' | 'proven'> & { words: PairWords | null }) {
  const fit = useFit();
  const small = { fontSize: fit.px(12, 'small'), marginTop: fit.gap(4), marginBottom: 0, color: MUTED };
  return (
    <>
      {words ? (
        <PairWarning words={words} />
      ) : (
        <span
          className="mx-auto grid h-[48px] w-[48px] shrink-0 place-items-center rounded-[16px]"
          style={{ background: 'rgb(var(--bw-accent-rgb) / 0.12)' }}
        >
          <LogIn size={24} color={GOLD} />
        </span>
      )}
      {/* The site the signature is bound to, from the pairing (services/signInBinding.ts), never from the page. */}
      <p
        id="pair-login-title"
        className="w-full break-all font-bold leading-[1.35] text-white"
        style={{ fontSize: fit.px(18), marginTop: fit.gap(16), marginBottom: 0 }}
        data-testid="pair-login-title"
        data-must=""
      >
        {proven ? 'Sign in to ' : 'A site that claims to be '}
        <span className="block" style={{ color: GOLD }}>
          {shownHost(host)}
        </span>
        {proven ? '' : ' wants to sign you in'}
        {handle ? ` as ${handle}` : ''}
      </p>
      <p className="w-full break-all leading-[1.35]" style={small} data-testid="pair-login-origin">
        {proven ? shownHost(origin, 60) : `${shownHost(origin, 60)} (claimed, not confirmed)`}
      </p>
      {!proven && !words && (
        <p className="leading-[1.35]" style={{ ...small, marginTop: fit.gap(8), color: AMBER }}>
          {APP_NAME} can&apos;t confirm this site. Only sign in if you started it on that site yourself.
        </p>
      )}
      <p className="leading-[1.35]" style={{ ...small, fontSize: fit.px(14, 'small'), marginTop: fit.gap(12) }}>
        Proves you hold this wallet. Nothing is spent.
      </p>
    </>
  );
}

function Sheet({ id, host, origin, handle, proven, from, number }: OpenLogin) {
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
  useBackClose(true, () => answerLogin(false, id));
  useKeepOpen(true);
  return createPortal(
    <div
      className="fixed inset-0 z-[430] flex items-end justify-center"
      // Never up into the status bar: what doesn't fit under it is made to (fitCard.tsx).
      style={{ background: 'rgba(0,0,0,0.6)', paddingTop: 'max(env(safe-area-inset-top), 8px)' }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="pair-login-title"
    >
      <FitCard
        what={[id, origin, handle, proven, from, number]}
        sheet
        className="rounded-t-[24px] bg-[var(--bw-bg)] px-[20px] pt-[16px]"
        footStyle={{ paddingBottom: 'max(env(safe-area-inset-bottom), 16px)' }}
        foot={(may) => (
          <PairButtons
            words={words ?? PLAIN}
            onStop={() => answerLogin(false, id)}
            onYes={() => answerLogin(true, id)}
            disabled={!may}
            yesTestId="pair-login-approve"
          />
        )}
      >
        <Says host={host} origin={origin} handle={handle} proven={proven} words={words} />
      </FitCard>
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
  return ask ? <Sheet key={ask.id} {...ask} /> : null;
}

export default PairLoginHost;
