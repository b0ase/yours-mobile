import { useEffect } from 'react';
import { sendMessageAsync } from '../utils/chromeHelpers';

/** While `on`, and the page is in view: tells the wallet that a payment may be made here in a moment (aboutToPay.ts). */
export const useAboutToPay = (on = true): void => {
  useEffect(() => {
    if (!on) return;
    const id = crypto.randomUUID();
    const say = (open: boolean) => void sendMessageAsync({ action: 'ABOUT_TO_PAY', id, open }).catch(() => undefined);
    const look = () => say(document.visibilityState !== 'hidden');
    look();
    document.addEventListener('visibilitychange', look);
    return () => {
      document.removeEventListener('visibilitychange', look);
      say(false);
    };
  }, [on]);
};
