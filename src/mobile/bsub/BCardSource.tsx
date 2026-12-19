/**
 * The $b balance card for the Wallet's carousel (RB, 19 Dec 2026): gold, the balance to 2 decimals on the front
 * and to all 8 on the back. Hidden while the balance is 0 and there is no plan. This renders nothing itself: it
 * hands the carousel a card (onCard), so BalanceCarousel keeps one card design. Lazily imported behind
 * B_SUBSCRIBE_ENABLED; no store build carries it.
 */
import { useEffect, useMemo, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { B_CARD_ID, B_CLOSED_TEXT, B_COPY, formatB, renewLine, showBCard } from './bsub';
import { useBPlan } from './useBClient';
import { BArt } from './SubscribeBCard';

/** The fields BalanceCarousel's CardDef needs (kept structural so the carousel need not import this module). */
export type BCard = {
  id: string;
  title: string;
  sub: string;
  issuer: string;
  colour: string;
  logo: ReactNode;
  backLines: string[];
  backButtons: { label: string; run: () => void; primary?: boolean }[];
  amount: string;
};

const BCardSource = ({ onCard }: { onCard: (c: BCard | null) => void }) => {
  const { status, plan, err, closed, go } = useBPlan({ signIn: false });
  const navigate = useNavigate();
  const card = useMemo((): BCard | null => {
    if (!status || !showBCard(status)) return null;
    const renew = renewLine(status);
    return {
      id: B_CARD_ID,
      title: '$b',
      sub: '$b0.00',
      issuer: 'To spend with b · 1 $b = 1¢',
      colour: '#FFD24D',
      logo: <BArt size={22} />,
      amount: formatB(status.units, 2),
      backLines: [
        formatB(status.units, 8),
        'Spend it in Ask b. Unused $b rolls over.',
        ...(renew ? [renew] : []),
        ...(closed ? [B_CLOSED_TEXT] : err ? [err] : []),
      ],
      backButtons: [
        { label: 'Ask b', run: () => navigate('/m/ask-b'), primary: true },
        ...(closed ? [] : [{ label: plan ? B_COPY.manage : B_COPY.subscribe, run: () => void go() }]),
      ],
    };
  }, [status, plan, err, closed, go, navigate]);
  useEffect(() => onCard(card), [card, onCard]);
  useEffect(() => () => onCard(null), [onCard]);
  return null;
};

export default BCardSource;
