/**
 * App-wide check for names sent to this wallet (RB, 13 Dec 2026: "you get a notification, a permission screen, and you
 * just click accept or deny"). Mounted by NotifyEngine only while unlocked, like the drops checker: checks on open,
 * every few minutes while open, and on resume. Shows one sheet per offer, one at a time. Deny closes the sheet for
 * good on this device; the name waits under Pending names (Settings › Identity) and the sender can still cancel.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { NameOfferSheet } from './NameSheets';
import { signInButton, signInLine } from './nameSocial';
import { useNameSignIn } from './useNameSignIn';
import { denyOffer, keyLabel, loadDenied, offerId, offersToPrompt } from './nameOffers';
import { acceptName, otherAccounts } from './nameSend';
import { handoversFor, listPaymails, paymailEnabled, type Handover } from './paymail';

const f = (u: string, i?: RequestInit) => fetch(u, i);
const CHECK_MS = 5 * 60_000;
const RESUME_GAP_MS = 60_000;

type Offer = Handover & { fromLabel: string };

/**
 * One offer's sheet. A social name (b0asex.x) first asks the recipient to sign in as that account ("You'll sign in
 * with X as @b0asex to accept"); the proof then goes with the accept, and the server refuses it otherwise.
 */
export const OfferSheet = (p: {
  offer: Handover;
  from: string;
  owner: string;
  accept: (social?: { ticket: string; secret: string }) => Promise<void>;
  onDeny: () => void;
}) => {
  const s = useNameSignIn(p.offer.alias, p.owner);
  return (
    <NameOfferSheet
      alias={p.offer.alias}
      from={p.from}
      signIn={
        s.need
          ? {
              line: signInLine(s.need),
              button: signInButton(s.need),
              ready: s.ready,
              error: s.error,
              onSignIn: s.signIn,
            }
          : undefined
      }
      onAccept={async () => {
        await p.accept(s.social);
        s.done();
      }}
      onDeny={p.onDeny}
    />
  );
};

const NameOffersHost = () => {
  const { apiContext, chromeStorageService } = useServiceContext();
  const wallet = apiContext?.wallet;
  const [me, setMe] = useState('');
  const [queue, setQueue] = useState<Offer[]>([]);
  const last = useRef(0);
  const open = useRef(false);
  open.current = queue.length > 0;

  useEffect(() => {
    let live = true;
    setQueue([]);
    wallet
      ?.getPublicKey({ identityKey: true })
      .then(({ publicKey }) => live && setMe(publicKey.toLowerCase()))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [wallet]);

  const check = useCallback(async () => {
    if (!me || open.current || !paymailEnabled()) return;
    last.current = Date.now();
    const offers = await handoversFor(f, me);
    if (!offers) return;
    const next = offersToPrompt(offers, loadDenied(me), me);
    if (!next.length) return;
    const current = chromeStorageService?.getCurrentAccountObject?.()?.account?.addresses?.identityAddress;
    const accounts = otherAccounts(chromeStorageService?.getAllAccounts?.() ?? [], current);
    const labelled = await Promise.all(
      next.map(async (h) => ({
        ...h,
        fromLabel: keyLabel(h.from_key, {
          names: await listPaymails(f, h.from_key).catch(() => null),
          except: h.alias,
          account: accounts.find((a) => a.key === h.from_key.toLowerCase())?.name,
        }),
      })),
    );
    if (!open.current) setQueue(labelled);
  }, [me, chromeStorageService]);

  useEffect(() => {
    if (!me) return;
    void check();
    const timer = setInterval(() => void check(), CHECK_MS);
    const resume = () => {
      if (document.visibilityState === 'visible' && Date.now() - last.current >= RESUME_GAP_MS) void check();
    };
    document.addEventListener('visibilitychange', resume);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [me, check]);

  const head = queue[0];
  if (!head || !wallet) return null;
  const done = () => setQueue((q) => q.slice(1));
  const owner = chromeStorageService?.getCurrentAccountObject?.()?.account?.addresses?.identityAddress ?? '';
  return (
    <OfferSheet
      key={offerId(head)}
      offer={head}
      from={head.fromLabel}
      owner={owner}
      accept={async (social) => {
        await acceptName(f, wallet, head, social);
        done();
      }}
      onDeny={() => {
        denyOffer(me, head);
        done();
      }}
    />
  );
};

export default NameOffersHost;
