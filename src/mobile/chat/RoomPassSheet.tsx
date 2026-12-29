/**
 * Buying a pass to a chat room that charges (chat/roomPass.ts). One approval sheet, one payment, straight to the room's
 * owner. bWalletX only: a lazy chunk behind ROOM_PASS_SALES_ENABLED.
 *
 * What can go wrong is said before the button, not under Details: we never hold the money, so we can't give it back.
 * A payment already made is finished, never repeated (roomPassSale.ts pending note).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBsv } from '../../utils/guardedSendBsv';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useSnackbar } from '../../hooks/useSnackbar';
import { ApprovalCard, Chip } from '../../components/approval/ApprovalCard';
import { MintHero } from '../../components/approval/ApprovalHeroes';
import { CARD } from '../../components/approval/cardTheme';
import { fetchExchangeRate } from '../../utils/exchangeRate';
import { getErrorMessage } from '../../utils/tools';
import {
  bookAgentSpend,
  checkAgentSpend,
  isAgentAccount,
  releaseAgentSpend,
  settleAgentSpend,
} from '../agents/agentAccounts';
import { serialSpend } from '../agents/spendQueue';
import { useBackClose } from '../backStack';
import { getChatAccount, type BchatClient } from './api';
import { FullSheet } from './FullSheet';
import { dayLabel, type PassNeeded } from './roomPass';
import {
  checkPassQuote,
  claimPass,
  passRequests,
  quoteStale,
  readPending,
  writePending,
  type PassQuote,
  type PendingPass,
} from './roomPassSale';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const MAY: Record<string, string> = {
  read: 'This agent can read',
  answer: 'This agent can read and answer people',
  work: 'This agent can read, answer and offer work',
};

const RoomPassSheet = ({
  client,
  door,
  code,
  onIn,
  onClose,
}: {
  client: BchatClient;
  door: PassNeeded;
  /** An invite code, for an invite-only room. */
  code?: string;
  /** I'm in: open the room. */
  onIn: () => void;
  onClose: () => void;
}) => {
  const { apiContext } = useServiceContext();
  const { addSnackbar } = useSnackbar();
  const account = getChatAccount() ?? '';
  const name = door.name || `$${door.ticker}`;
  const [quote, setQuote] = useState<PassQuote | null>(null);
  const [pending, setPending] = useState<PendingPass | null>(() => readPending(account, door.ticker, Date.now()));
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const paying = useRef(false);
  useBackClose(true, () => !paying.current && onClose());

  const getQuote = useCallback(async () => {
    setBusy('Getting the price…');
    try {
      const raw = await client.roomPassAction(door.ticker, { action: 'quote', ...(code ? { code } : {}) });
      const c = checkPassQuote(raw, await fetchExchangeRate(apiContext.chain, apiContext.wocApiKey), Date.now());
      if (!c.ok) throw new Error(c.why);
      setQuote(c.quote);
      return c.quote;
    } catch (e) {
      setQuote(null);
      setError(errText(e));
      return null;
    } finally {
      setBusy('');
    }
  }, [client, door.ticker, code, apiContext]);

  const finish = useCallback(
    async (p: { quoteId: string; txid: string }) => {
      setBusy('Opening the room…');
      setError('');
      const r = await claimPass(client, door.ticker, { ...p, code });
      setBusy('');
      if (!r.ok) {
        // Settled for good (used, too late): the note would only ask again.
        if (r.final) {
          writePending(account, door.ticker, null);
          setPending(null);
          return setError(r.why);
        }
        return setError(
          `You’ve paid. We couldn’t open the room yet: ${r.why} Tap “Finish” to try again. You won’t pay twice.`,
        );
      }
      writePending(account, door.ticker, null);
      setPending(null);
      if (!r.inside) return setError(r.note ?? 'Your payment is recorded, but you can’t enter this room now.');
      addSnackbar(`You’re in ${name}. Your pass ends on ${dayLabel(r.endsAt)}.`, 'success');
      onIn();
    },
    [client, door.ticker, code, account, name, addSnackbar, onIn],
  );

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (pending?.txid) void finish({ quoteId: pending.quoteId, txid: pending.txid });
    else void getQuote();
  }, [pending, finish, getQuote]);

  const pay = async () => {
    if (!quote || paying.current) return;
    setError('');
    if (quoteStale(quote, Date.now())) {
      const fresh = await getQuote();
      if (fresh) setError('That price ran out, so here’s a new one. Check it, then tap again.');
      return;
    }
    paying.current = true;
    setBusy('Paying…');
    try {
      const send = async () => {
        writePending(account, door.ticker, { quoteId: quote.quoteId, txid: null, at: Date.now() });
        const res = await sendBsv.execute(apiContext, { requests: passRequests(quote) });
        if (!res.txid || res.error) {
          const why = getErrorMessage(res.error) || 'Payment failed';
          // Nothing left the wallet for want of funds; anything else may have.
          if (/insufficient|not enough/i.test(why)) writePending(account, door.ticker, null);
          else setPending({ quoteId: quote.quoteId, txid: null, at: Date.now() });
          throw new Error(why);
        }
        const p = { quoteId: quote.quoteId, txid: res.txid, at: Date.now() };
        writePending(account, door.ticker, p);
        setPending(p);
        return p;
      };
      const p = isAgentAccount(account)
        ? await insideAgentLimits(account, quote, name, apiContext, send)
        : await send();
      await finish(p);
    } catch (e) {
      setError(errText(e));
      setBusy('');
    } finally {
      paying.current = false;
    }
  };

  const paid = !!pending?.txid;
  return (
    <FullSheet>
      <ApprovalCard
        ours
        site="bWalletX"
        siteSub={`$${door.ticker}`}
        onClose={() => !paying.current && onClose()}
        closeDisabled={!!busy && paying.current}
        hero={<MintHero alt="Room pass" number={quote?.amount} badge="PASS" />}
        title={
          paid ? (
            'Finish joining'
          ) : (
            <>
              {quote ? `A ${quote.period} in ` : 'A pass for '}
              <span style={{ color: CARD.gold }}>{name}</span>
            </>
          )
        }
        titleSize={30}
        primary={
          paid
            ? {
                label: busy || 'Finish',
                onClick: () => void finish({ quoteId: pending!.quoteId, txid: pending!.txid! }),
                disabled: !!busy,
                busy: !!busy,
              }
            : quote
              ? { label: busy || `Pay ${quote.amount}`, onClick: () => void pay(), disabled: !!busy, busy: !!busy }
              : {
                  label: busy || 'Try again',
                  onClick: () => (setError(''), void getQuote()),
                  disabled: !!busy,
                  busy: !!busy,
                }
        }
        secondary={{ label: 'Not now', onClick: onClose, disabled: paying.current }}
        error={error || undefined}
        details={
          quote && !paid ? (
            <div className="text-[13px] break-all" style={{ color: CARD.soft }}>
              <div>
                {quote.sats.toLocaleString('en-GB')} sats ({(quote.sats / 1e8).toFixed(8)} BSV), plus a tiny network fee
              </div>
              <div>To: {quote.payee || quote.address}</div>
              <div>{quote.address}</div>
            </div>
          ) : undefined
        }
      >
        {quote && !paid && (
          <>
            <div className="flex flex-wrap gap-2">
              <Chip>Ends {dayLabel(quote.endsAt)}</Chip>
              <Chip>{(quote.sats / 1e8).toFixed(6)} BSV</Chip>
              {quote.kind === 'agent' && <Chip>{MAY[quote.may ?? ''] ?? 'For this agent'}</Chip>}
            </div>
            <ul className="m-0 pl-5 text-[15px] leading-snug list-disc" data-testid="room-pass-terms">
              {quote.before.map((line) => (
                <li key={line} className="mb-1.5">
                  {line}
                </li>
              ))}
            </ul>
            {pending && (
              <p className="m-0 text-[15px]" role="alert" style={{ color: CARD.gold }}>
                Your last try may have gone through. Check your History before you pay again.
              </p>
            )}
          </>
        )}
      </ApprovalCard>
    </FullSheet>
  );
};

/** An agent's account pays only inside the limits its owner set: Stop, the daily cap and the hourly count. */
const insideAgentLimits = async <T extends { txid: string }>(
  id: string,
  quote: PassQuote,
  room: string,
  ctx: ReturnType<typeof useServiceContext>['apiContext'],
  send: () => Promise<T>,
): Promise<T> => {
  const rate = await fetchExchangeRate(ctx.chain, ctx.wocApiKey);
  if (!(rate > 0)) throw new Error('Couldn’t get the BSV price. Try again in a minute.');
  const usd = (quote.sats / 1e8) * rate;
  return serialSpend(async () => {
    const gate = checkAgentSpend(id, usd);
    if (!gate.ok) throw new Error(gate.reason);
    const booking = bookAgentSpend(id, { at: Date.now(), detail: `Room pass: ${room}`, usd });
    try {
      const res = await send();
      settleAgentSpend(id, booking, { action: 'send', detail: `Room pass: ${room}`, txid: res.txid });
      return res;
    } catch (e) {
      // Only a payment that certainly never left comes off the day's count.
      if (/insufficient|not enough/i.test(errText(e))) releaseAgentSpend(id, booking);
      throw e;
    }
  });
};

export default RoomPassSheet;
