import { useEffect, useState } from 'react';
import desert from './just-b-desert.mp4';
import mark from '../brand/bwalletx-glyph.svg';

const SEEN = 'bwx-just-b-intro';
const SHOW_MS = 4200;
/** Longest wait for the desert to start playing before the clock starts anyway. */
const LOAD_MS = 2500;
const FADE_MS = 900;

/**
 * Desktop opens with the Just b advert (owner, 11 Oct 2026): the black-and-gold desert and a big gold b, then
 * it fades into the wallet. Once per browser session; a click or any key skips it; reduced motion skips it.
 */
export const JustBIntro = () => {
  const [phase, setPhase] = useState<'show' | 'fade' | 'gone'>(() => {
    try {
      if (sessionStorage.getItem(SEEN)) return 'gone';
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return 'gone';
    } catch {
      /* storage blocked: show it */
    }
    return 'show';
  });
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (phase !== 'show' || playing) return;
    const t = setTimeout(() => setPlaying(true), LOAD_MS);
    return () => clearTimeout(t);
  }, [phase, playing]);
  useEffect(() => {
    if (phase === 'gone') return;
    try {
      sessionStorage.setItem(SEEN, '1');
    } catch {
      /* ignore */
    }
    if (phase === 'fade') {
      const t = setTimeout(() => setPhase('gone'), FADE_MS);
      return () => clearTimeout(t);
    }
    const skip = () => setPhase('fade');
    addEventListener('keydown', skip);
    if (!playing) return () => removeEventListener('keydown', skip);
    const t = setTimeout(() => setPhase('fade'), SHOW_MS);
    return () => {
      clearTimeout(t);
      removeEventListener('keydown', skip);
    };
  }, [phase, playing]);
  if (phase === 'gone') return null;
  return (
    <div
      role="presentation"
      onClick={() => setPhase('fade')}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 2000,
        background: '#000',
        opacity: phase === 'fade' ? 0 : 1,
        transition: `opacity ${FADE_MS}ms ease`,
        cursor: 'pointer',
        // While it fades the wallet shows through: a tap goes to what it is on.
        pointerEvents: phase === 'fade' ? 'none' : undefined,
      }}
    >
      <video
        src={desert}
        autoPlay
        muted
        loop
        playsInline
        preload="auto"
        onPlaying={() => setPlaying(true)}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
      />
      <h1
        aria-label="b"
        style={{
          position: 'absolute',
          inset: 0,
          margin: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: '#fff',
          fontSize: 'clamp(160px, 28vw, 380px)',
          fontWeight: 800,
          letterSpacing: '-0.02em',
          textShadow: '0 4px 40px rgba(0,0,0,.5)',
        }}
      >
        {/* Just the b, big (owner, 12 Oct 2026: "we don't need the word 'just' there at all"). */}
        <img
          src={mark}
          alt=""
          style={{ height: '1em', width: 'auto', maxWidth: 'none', filter: 'drop-shadow(0 6px 40px rgba(0,0,0,.5))' }}
        />
      </h1>
    </div>
  );
};
