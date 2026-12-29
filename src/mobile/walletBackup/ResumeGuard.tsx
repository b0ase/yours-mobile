/**
 * Resume, for a pot or a subscription: when the newest backup says another device runs it, ask first. Without a backup
 * (or with the feature off) it just resumes, as before.
 */
import { useContext, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ServiceContext } from '../../contexts/ServiceContext';
import { Heading, Line, Main, Plain } from '../accountSync/AccountSync';
import { backUpNow, runHere, runningElsewhere, type Elsewhere, type Payment } from './engine';
import { walletBackupAvailable } from './flag';
import { resumeText } from './status';

/** A tap shouldn't wait longer than this for an answer. */
const WAIT_MS = 8_000;

export const useResumeGuard = () => {
  const store = useContext(ServiceContext)?.chromeStorageService;
  const [asking, setAsking] = useState<{ found: Elsewhere; go: () => void } | null>(null);
  const [checking, setChecking] = useState(false);
  const busy = useRef(false);

  const resume = async (payments: Payment[], go: () => void): Promise<void> => {
    if (!walletBackupAvailable() || !store) return go();
    if (busy.current) return;
    busy.current = true;
    setChecking(true);
    const late = new Promise<Elsewhere>((r) => setTimeout(() => r({ state: 'unknown' }), WAIT_MS));
    const found = await Promise.race([runningElsewhere({ store }, payments), late]);
    busy.current = false;
    setChecking(false);
    // Saved at once, so the device it was taken from hears of it as soon as it looks.
    const goNow = () => {
      go();
      void backUpNow({ store })
        .then((r) => (r.on ? undefined : runHere({ store }, payments)))
        .catch(() => undefined);
    };
    if (found.state === 'no') goNow();
    else setAsking({ found, go: goNow });
  };

  const words = asking && resumeText(asking.found);
  const sheet =
    asking && words
      ? createPortal(
          <div
            role="alertdialog"
            aria-label={words.title}
            className="fixed inset-0 z-[1200] flex items-end justify-center"
            style={{ background: 'rgba(0,0,0,0.6)' }}
          >
            <div
              className="flex w-full max-w-[480px] flex-col gap-2 rounded-t-2xl px-4 pt-3"
              style={{ background: 'var(--bw-bg)', paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)' }}
            >
              <Heading>{words.title}</Heading>
              <Line>{words.text}</Line>
              <Main label="Leave it stopped here" onClick={() => setAsking(null)} />
              <Plain
                label={words.go}
                onClick={() => {
                  setAsking(null);
                  asking.go();
                }}
              />
            </div>
          </div>,
          document.body,
        )
      : null;
  return { resume, sheet, checking };
};
