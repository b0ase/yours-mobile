import { useEffect, useState } from 'react';
import { HEAL_EVENT, healLine, type WalletHealResult } from '../services/walletHeal';
import { sendMessageAsync } from '../utils/chromeHelpers';

const MUTED = 'var(--bw-muted, #98A2B3)';
const GOLD = 'var(--bw-accent, #D4AF37)';
/** The "N min ago" moves: re-read the stored result this often while in view. */
export const HEAL_LINE_POLL_MS = 60_000;

type Answer = { success?: boolean; data?: WalletHealResult | null } | undefined;

/** Pure view (tests render this): one quiet line, and an alert only for coins that couldn't be proven ours. */
export const WalletCheckedView = ({
  result,
  now,
  align = 'center',
}: {
  result: WalletHealResult | null;
  now: number;
  align?: 'center' | 'left';
}) => {
  const l = healLine(result, now);
  if (!l) return null;
  return (
    <div data-testid="wallet-checked" style={{ textAlign: align }}>
      <p className="text-[11px] m-0" style={{ color: MUTED }}>
        {l.text}
      </p>
      {l.alert && (
        <p role="status" className="text-[11px] m-0" style={{ color: GOLD }}>
          {l.alert}
        </p>
      )}
    </div>
  );
};

/**
 * "Wallet checked · just now" under the balance (services/walletHeal.ts, owner 14 Dec 2026). The background heals by
 * itself; this only shows when it last looked, and speaks up only when a coin couldn't be proven ours.
 */
export const WalletCheckedLine = ({ align }: { align?: 'center' | 'left' }) => {
  const [result, setResult] = useState<WalletHealResult | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let live = true;
    const ask = () =>
      void sendMessageAsync<Answer>({ action: 'WALLET_HEAL_GET' })
        .then((r) => {
          if (!live) return;
          setNow(Date.now());
          if (r?.success) setResult(r.data ?? null);
        })
        .catch(() => undefined);
    const onMsg = (m: { action?: string; data?: WalletHealResult }) => {
      if (m?.action !== HEAL_EVENT || !m.data) return;
      setResult(m.data);
      setNow(Date.now());
    };
    ask();
    const t = setInterval(ask, HEAL_LINE_POLL_MS);
    chrome.runtime?.onMessage?.addListener(onMsg);
    return () => {
      live = false;
      clearInterval(t);
      chrome.runtime?.onMessage?.removeListener(onMsg);
    };
  }, []);
  return <WalletCheckedView result={result} now={now} align={align} />;
};
