import { useEffect, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { keyLabel, NAMES_CHANGED, offeredName } from '../names/nameOffers';
import { acceptName, otherAccounts } from '../names/nameSend';
import { OfferSheet } from '../names/NameOffersHost';
import { nameSignIn } from '../names/nameSocial';
import { incomingHandovers, listPaymails, type Handover } from '../names/paymail';
import { handoverIsEmpty } from './handoverEmpty';

const f: typeof fetch = (u, i) => fetch(u, i);

type Pending = Handover & { fromLabel: string };

/**
 * Pending names (Settings › Identity, above the names list): names sent to this wallet that it hasn't accepted yet,
 * including any whose sheet was denied. A name moves only with both signatures, the sender's and this wallet's
 * accept (docs/NAME-BINDINGS.md); we can't move it for anyone, and a lost key can't be recovered. Sending is the
 * Send button on each name below (WalletNames).
 */
export function NameHandover({ onChanged }: { onChanged: () => void }) {
  const { apiContext, chromeStorageService } = useServiceContext();
  const [incoming, setIncoming] = useState<Pending[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  // A social name (b0asex.x) opens the accept sheet, which signs in as that account first.
  const [sheet, setSheet] = useState<Pending | null>(null);
  const owner = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress ?? '';

  useEffect(() => {
    const again = () => setTick((t) => t + 1);
    window.addEventListener(NAMES_CHANGED, again);
    return () => window.removeEventListener(NAMES_CHANGED, again);
  }, []);

  useEffect(() => {
    let live = true;
    const current = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress;
    const accounts = otherAccounts(chromeStorageService.getAllAccounts(), current);
    apiContext.wallet
      .getPublicKey({ identityKey: true })
      .then(({ publicKey }) => incomingHandovers(f, publicKey))
      .then((list) =>
        Promise.all(
          list.map(async (h) => ({
            ...h,
            fromLabel: keyLabel(h.from_key, {
              names: await listPaymails(f, h.from_key).catch(() => null),
              except: h.alias,
              account: accounts.find((a) => a.key === h.from_key.toLowerCase())?.name,
            }),
          })),
        ),
      )
      .then((h) => live && setIncoming(h))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [apiContext.wallet, chromeStorageService, tick]);

  const accept = async (h: Pending) => {
    if (nameSignIn(h.alias)) return setSheet(h);
    setBusy(true);
    setMsg('');
    try {
      await acceptName(f, apiContext.wallet, h);
      setMsg(`${offeredName(h.alias)} is yours.`);
      onChanged();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'That did not work');
    } finally {
      setBusy(false);
    }
  };

  if (handoverIsEmpty(0, incoming.length, msg)) return null;
  return (
    <div className="px-4 py-3 flex flex-col gap-2" style={{ borderBottom: '1px solid #ffffff10' }}>
      {incoming.length > 0 && (
        <>
          <p className="text-sm font-semibold m-0" style={{ color: 'var(--bw-text)' }}>
            Pending names
          </p>
          <p className="text-xs m-0" style={{ color: '#98A2B3' }}>
            Names sent to you wait here. Accept and your wallet signs for it.
          </p>
        </>
      )}
      {incoming.map((h) => (
        <div key={h.alias} className="flex items-center gap-2 text-sm" style={{ color: 'var(--bw-text)' }}>
          <span className="flex flex-col min-w-0">
            <span className="truncate font-semibold">{offeredName(h.alias)}</span>
            <span className="truncate text-xs" style={{ color: '#98A2B3' }}>
              from {h.fromLabel}
            </span>
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void accept(h)}
            className="ml-auto shrink-0 rounded-lg px-3 py-1.5 text-xs font-bold border-0"
            style={{ background: 'var(--bw-accent)', color: 'var(--bw-on-accent, #010101)' }}
          >
            Accept
          </button>
        </div>
      ))}
      {sheet && (
        <OfferSheet
          offer={sheet}
          from={sheet.fromLabel}
          owner={owner}
          accept={async (social) => {
            await acceptName(f, apiContext.wallet, sheet, social);
            setSheet(null);
            setMsg(`${offeredName(sheet.alias)} is yours.`);
            onChanged();
          }}
          onDeny={() => setSheet(null)}
        />
      )}
      {msg && (
        <p role="status" className="text-xs m-0" style={{ color: '#98A2B3' }}>
          {msg}
        </p>
      )}
    </div>
  );
}
