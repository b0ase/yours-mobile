import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useServiceContext } from '../../hooks/useServiceContext';
import { paymentRunningFrom } from '../../services/keepOpen';
import { LOOK_ONLY } from '../../services/openSheets';
import { accountWatch } from './accountWatch';
import { coverPage } from './coverPage';

/** Over every sheet and dialog; an approval shown inside the page goes over it (extension.css, coverPage.ts). */
const Z = 2_147_483_000;

/** A payment that never answers can't hold the page for longer than this. */
export const RELOAD_WAIT_MS = 30_000;

export const accountChangedText = (name: string | undefined) =>
  `You switched account in another tab. Reload to carry on${name ? ` as ${name}` : ''}.`;

/** Covers this page when the account was switched in another one (accountWatch.ts). It never reloads by itself. */
export const AccountChangedCard = () => {
  const { chromeStorageService, isLocked, isReady, isSwitchingAccount } = useServiceContext();
  useEffect(() => {
    if (isReady) accountWatch.setLocked(isLocked);
  }, [isLocked, isReady]);
  const to = useSyncExternalStore(accountWatch.subscribe, accountWatch.covered);
  if (!to || isLocked || isSwitchingAccount) return null;
  return <Card to={to} store={chromeStorageService} />;
};

const Card = ({
  to,
  store,
}: {
  to: string;
  store: {
    getAndSetStorage: () => Promise<unknown>;
    getAllAccounts: () => { name?: string; addresses?: { identityAddress?: string } }[];
  };
}) => {
  const [host] = useState(() => {
    const d = document.createElement('div');
    d.setAttribute('data-account-changed', '');
    return d;
  });
  const button = useRef<HTMLButtonElement>(null);
  // Payments asked for after the switch are refused, so only one begun before it is waited for, and not for ever.
  const [since] = useState(() => Date.now());
  const look = () => {
    const paying = paymentRunningFrom(since);
    return { paying, wait: paying && Date.now() - since < RELOAD_WAIT_MS };
  };
  const [{ paying, wait }, setState] = useState(look);
  useEffect(() => {
    document.body.appendChild(host);
    const uncover = coverPage(host);
    document.documentElement.setAttribute('data-page-covered', '');
    // Keys pressed here stay here: the page's own shortcuts are behind the card too.
    const keep = (e: Event) => e.stopPropagation();
    host.addEventListener('keydown', keep);
    button.current?.focus();
    return () => {
      document.documentElement.removeAttribute('data-page-covered');
      host.removeEventListener('keydown', keep);
      uncover();
      host.remove();
    };
  }, [host]);
  // A reload would cut off what this page still does for a payment (its note, the next part of a longer one).
  useEffect(() => {
    const t = setInterval(() => setState(look()), 500);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // This page's own copy of the accounts can be a few seconds old, and an account just made gets its name last.
  const [name, setName] = useState<string>();
  useEffect(() => {
    let live = true;
    const read = async () => {
      await store.getAndSetStorage().catch(() => undefined);
      if (live) setName(store.getAllAccounts().find((a) => a.addresses?.identityAddress === to)?.name);
    };
    void read();
    const t = setInterval(() => void read(), 2000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [store, to]);
  return createPortal(
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="account-changed"
      {...{ [LOOK_ONLY]: '' }}
      className="fixed inset-0 flex items-center justify-center p-6"
      style={{ zIndex: Z, background: 'var(--bw-bg, #0d0e11)' }}
    >
      <div
        className="flex flex-col gap-4 rounded-2xl p-6 text-center"
        style={{ maxWidth: 360, background: 'var(--bw-surface, #17191E)', border: '1px solid #2b2f36', color: '#fff' }}
      >
        <p id="account-changed" className="m-0 text-base font-semibold" style={{ overflowWrap: 'anywhere' }}>
          {accountChangedText(name)}
        </p>
        <button
          ref={button}
          type="button"
          aria-disabled={wait}
          onClick={() => {
            if (!look().wait) window.location.reload();
          }}
          className="rounded-xl py-3 text-sm font-bold border-0 cursor-pointer"
          style={{ background: 'var(--bw-accent-hi, #f5b800)', color: '#000', opacity: wait ? 0.5 : 1 }}
        >
          Reload
        </button>
        <p role="status" className="m-0 text-xs" style={{ color: '#98A2B3' }}>
          {wait
            ? 'A payment is still going through here. You can reload when it’s done.'
            : paying
              ? 'A payment here hasn’t finished. You can reload now, but it may still go through: check History before you pay again.'
              : ''}
        </p>
      </div>
    </div>,
    host,
  );
};
