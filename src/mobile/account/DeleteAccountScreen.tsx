/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { useBackClose } from '../backStack';
import { useServiceContext } from '../../hooks/useServiceContext';
import { loadSession } from '../chat/api';
import { walletSigner } from '../chat/signer';
import { identityKeyOf } from '../kyc/kycWallet';
import type { AgreedLoss } from '../names/paymail';
import { YoursNative } from '../native';
import { WIPE_FAILED_HINT, wipeLocalWallet } from '../forgot/wipe';
import { deleteKey } from '../agent/keyStore';
import { PROVIDER_IDS } from '../agent/providers';
import { openDappBrowser } from '../dappBrowser';
import { DELETE_ACCOUNT_URL, SUPPORT_EMAIL } from '../ugc/ugc';
import { deleteSavedCopyIfAny, removeAccountHere } from '../accountSync/engine';
import { errorText } from '../accountSync/status';
import {
  confirmMatches,
  deleteAccount,
  deleteProgress,
  leaveDelete,
  MajorityHolderAsk,
  PaymentsWaiting,
  removeFromDevice,
  type DeleteProgress,
  type DeleteStep,
  type RemoveTarget,
} from './deleteAccount';
import { CLOSE_FOR_RELOAD_ACTION } from './closeForReload';
import { IS_EXTENSION } from '../extension';
import { closeAndReload, releaseGraphics } from './accountSwitch';
import { settleWithin } from '../../utils/settleWithin';
import { ErrorActions } from '../errors/ErrorActions';

const GOLD = 'var(--bw-accent-hi)';
const PANEL = '#17191E';
const LINE = '#2b2f36';
const MUTED = '#98A2B3';
const RED = '#ff6b6b';

const DELETED = [
  'Your name@bwalletx.com paymail and $handle registration',
  'Your bChat profile, contacts, blocks and chat settings',
  'Your direct messages, and your messages in ordinary chat rooms',
  'Notification tokens, b agent payment quotes, call history and other records tied to your identity key',
  'This account’s data on this phone (its keys too, unless you have other accounts here)',
];
const KEPT = [
  'Anything on the blockchain: transactions, tokens, NFTs, inscriptions and on-chain posts are public and permanent. Nobody, including us, can delete them.',
  'Records the law requires us to keep (identity verification, signed agreements, company registers).',
  'Details needed to recover payments sent to your paymail are kept for up to 12 months after your last paymail is deleted.',
];
const STEP_TEXT: Record<DeleteStep, string> = {
  payments: 'Collecting payments waiting for you…',
  bchat: 'Deleting your bChat account…',
  copy: 'Deleting the saved copy of your accounts…',
  paymail: 'Deleting your paymail…',
  local: 'Removing it from this phone…',
};
/** Said both before it starts and at the end. */
const BACK_UP =
  'Funds stay on the blockchain. To get them all back you need your recovery phrase and this wallet’s backup. Back up first: Settings › This account › Account › Wallet Backup.';
const EARLIER: Record<'done' | 'unsure', string> = {
  done: 'Your bChat account is deleted already. Delete again to finish the rest.',
  unsure:
    'An earlier try got no clear answer from bChat, so your account there may be deleted already. Delete again to finish.',
};

/** Settings › Delete account. */
export const DeleteAccountScreen = ({ onBack }: { onBack: () => void }) => {
  const { apiContext, chromeStorageService, wallet } = useServiceContext() as any;
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  useBackClose(true, () => !busy && !removing && onBack());
  const [handle, setHandle] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [step, setStep] = useState<DeleteStep | null>(null);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<string[] | null>(null);
  /** What the server says it means to go on, when it wants a plain yes first. */
  const [ask, setAsk] = useState('');
  /** Payments that haven't reached this wallet, when going on would lose them: exactly what is shown now. */
  const [waiting, setWaiting] = useState<PaymentsWaiting | null>(null);
  /** What an earlier try did, also from before the app was closed. */
  const [earlier, setEarlier] = useState<DeleteProgress>(null);
  const identityKey = useRef<string | null>(null);
  /** They were told what holding most of a company means, and agreed. */
  const majorityOk = useRef(false);

  useEffect(() => {
    let live = true;
    if (apiContext)
      void identityKeyOf(apiContext)
        .then((k) => {
          if (!live) return;
          identityKey.current = k;
          setEarlier(deleteProgress(k));
        })
        .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [apiContext]);

  // The $handle to type, only if the saved bChat session is THIS account's.
  useEffect(() => {
    let live = true;
    const s = loadSession();
    if (!apiContext || !s) return;
    void walletSigner(apiContext)
      .address()
      .then((a) => live && a === s.address && setHandle(s.handle))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [apiContext]);

  const accounts: { addresses: { identityAddress: string } }[] = chromeStorageService?.getAllAccounts?.() ?? [];
  const current: string | undefined = chromeStorageService?.getCurrentAccountObject?.()?.selectedAccount;
  const others = accounts.filter((a) => a.addresses.identityAddress !== current);
  /**
   * The account deleted and the one to switch to, pinned once when the server-side delete succeeds. Never re-read from
   * the selection: after the switch it names the account being KEPT (key-wipe review of 04f9513b, H1).
   */
  const target = useRef<RemoveTarget | null>(null);

  // Leaving without finishing. Once everything is deleted, sign-in stays off until the account leaves this device.
  useEffect(
    () => () => {
      if (!target.current) leaveDelete(identityKey.current);
    },
    [],
  );

  /**
   * Last step: take the account off this phone (the whole wallet when it is the only one). Capped and checked
   * (deleteAccount.ts removeFromDevice): it ends in the reload, or in an error with Try again, never in nothing.
   */
  const removeFromPhone = async () => {
    if (removing || !target.current) return;
    setRemoving(true);
    setRemoveError('');
    const chrome = (globalThis as any).chrome;
    let wholeWallet = false;
    try {
      await removeFromDevice({
        target: target.current,
        readAccounts: async () =>
          ((await chrome.storage.local.get('accounts'))?.accounts ?? {}) as Record<string, unknown>,
        select: (a) => chromeStorageService.switchAccountForReload(a),
        closeWallet: IS_EXTENSION
          ? undefined
          : () => chrome.runtime.sendMessage({ action: CLOSE_FOR_RELOAD_ACTION }) as Promise<unknown>,
        forget: (a) => removeAccountHere(chromeStorageService, a),
        dropCaches: (a) => void indexedDB.deleteDatabase(`txos-${a}-${chromeStorageService.getNetwork()}`),
        wipeWallet: async () => {
          wholeWallet = true;
          for (const p of PROVIDER_IDS) await settleWithin(() => deleteKey(p), 3_000);
          await wipeLocalWallet({ chrome, native: YoursNative, restore: false });
        },
        reload: () => {
          if (!wholeWallet) return closeAndReload(wallet);
          releaseGraphics();
          window.location.reload();
        },
      });
    } catch (e) {
      setRemoving(false);
      setRemoveError(`${e instanceof Error ? e.message : String(e)} ${WIPE_FAILED_HINT}`);
    }
  };

  /** `lose`: the waiting payments they were just shown and said to delete anyway. Never kept for another try. */
  const run = async (lose?: AgreedLoss) => {
    if (!apiContext) return setError('Unlock the wallet first.');
    setBusy(true);
    setError('');
    setAsk('');
    setWaiting(null);
    try {
      const deleted = current; // the account apiContext signs for, read before anything switches
      const next = others[0]?.addresses.identityAddress;
      const r = await deleteAccount(apiContext, {
        onStep: setStep,
        majorityOk: majorityOk.current,
        lose,
        // The main account's saved copy of the user's accounts goes with it (accountSync/engine.ts), once the server agreed.
        savedCopy: deleted
          ? () =>
              deleteSavedCopyIfAny({ store: chromeStorageService }, deleted).catch((e) => {
                throw new Error(errorText(e));
              })
          : undefined,
      });
      target.current ??= { deleted, next };
      setNotes(r.notes);
      setStep(null);
    } catch (e) {
      setStep(null);
      if (e instanceof MajorityHolderAsk) return setAsk(e.message);
      if (e instanceof PaymentsWaiting) return setWaiting(e);
      setError(
        `${e instanceof Error ? e.message : String(e)} Nothing was removed from this phone. Try again, or email ${SUPPORT_EMAIL}.`,
      );
    } finally {
      setBusy(false);
    }
  };

  const ok = confirmMatches(typed, handle);
  const list = (items: string[], color: string) => (
    <ul className="flex flex-col gap-1.5">
      {items.map((t) => (
        <li key={t} className="flex gap-2 text-[13px] leading-snug text-white">
          <span style={{ color }}>•</span>
          <span>{t}</span>
        </li>
      ))}
    </ul>
  );

  return createPortal(
    <div className="fixed inset-0 z-[150] flex flex-col" style={{ background: 'var(--bw-bg)' }}>
      <div
        className="flex items-center gap-2 px-2 pb-2"
        style={{ paddingTop: 'max(env(safe-area-inset-top), 12px)', borderBottom: `1px solid ${LINE}` }}
      >
        <button onClick={onBack} disabled={busy || removing} aria-label="Back" className="p-2 disabled:opacity-40">
          <ArrowLeft size={20} color="white" />
        </button>
        <span className="text-[16px] font-bold text-white">Delete account</span>
      </div>
      <div className="flex-1 overflow-y-auto p-4 pb-24 flex flex-col gap-4">
        {notes ? (
          <div className="rounded-2xl p-4 flex flex-col gap-3" style={{ background: PANEL }}>
            <div className="text-base font-bold text-white">Your account is deleted</div>
            {notes.map((n) => (
              <p key={n} className="text-xs" style={{ color: MUTED }}>
                {n}
              </p>
            ))}
            <p className="text-xs" style={{ color: MUTED }}>
              {target.current?.next
                ? 'Next, this account is removed from this phone and bWallet switches to your other account.'
                : `Next, the wallet is removed from this phone. ${BACK_UP}`}
            </p>
            {removeError && (
              <div className="flex flex-col gap-1.5">
                <p className="text-xs" style={{ color: RED }}>
                  {removeError}
                </p>
                <ErrorActions message={String(removeError)} />
              </div>
            )}
            <button
              onClick={() => void removeFromPhone()}
              disabled={removing}
              className="rounded-full py-3 text-sm font-bold disabled:opacity-60 flex items-center justify-center gap-2"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              {removing && <Loader2 size={16} className="animate-spin" />}
              {removing
                ? 'Removing from this phone…'
                : removeError
                  ? 'Try again'
                  : target.current?.next
                    ? 'Remove it from this phone'
                    : 'Remove the wallet from this phone'}
            </button>
          </div>
        ) : (
          <>
            <div className="rounded-2xl p-4 flex flex-col gap-2" style={{ background: PANEL }}>
              <div className="text-sm font-bold text-white">What is deleted</div>
              {list(DELETED, RED)}
            </div>
            <div className="rounded-2xl p-4 flex flex-col gap-2" style={{ background: PANEL }}>
              <div className="text-sm font-bold text-white">What is kept</div>
              {list(KEPT, MUTED)}
            </div>
            <div
              className="rounded-2xl p-4 flex flex-col gap-2"
              style={{ background: PANEL, border: `1px solid color-mix(in srgb, ${GOLD} 33%, transparent)` }}
            >
              <div className="text-sm font-bold" style={{ color: GOLD }}>
                Back up first
              </div>
              <p className="text-[13px] leading-snug text-white">{BACK_UP}</p>
            </div>
            {earlier && !error && !waiting && (
              <p className="text-[13px] leading-snug" style={{ color: GOLD }}>
                {EARLIER[earlier]}
              </p>
            )}
            <label className="text-xs font-semibold" style={{ color: MUTED }} htmlFor="delete-confirm">
              {handle ? `Type $${handle} or DELETE to confirm` : 'Type DELETE to confirm'}
            </label>
            <input
              id="delete-confirm"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={busy}
              className="w-full rounded-xl px-3 py-2.5 text-sm text-white outline-none"
              style={{ background: PANEL, border: `1px solid ${LINE}` }}
            />
            {error && (
              <div className="flex flex-col gap-1.5">
                <p className="text-xs" style={{ color: RED }}>
                  {error}
                </p>
                <ErrorActions message={String(error)} />
              </div>
            )}
            {ask && (
              <div
                role="alertdialog"
                aria-label="Before you delete this account"
                className="rounded-2xl p-4 flex flex-col gap-3"
                style={{ background: PANEL, border: `1px solid ${RED}` }}
              >
                <p className="text-[13px] leading-snug text-white">{ask}</p>
                <button
                  onClick={() => setAsk('')}
                  className="rounded-full py-3 text-sm font-bold"
                  style={{ background: GOLD, color: '#1a1300' }}
                >
                  Keep my account
                </button>
                <button
                  onClick={() => {
                    majorityOk.current = true;
                    void run();
                  }}
                  className="rounded-full py-3 text-sm font-bold"
                  style={{ border: `1px solid ${RED}`, color: RED }}
                >
                  I understand. Delete it anyway
                </button>
              </div>
            )}
            {waiting && (
              <div
                role="alertdialog"
                aria-label="Payments are waiting for you"
                className="rounded-2xl p-4 flex flex-col gap-3"
                style={{ background: PANEL, border: `1px solid ${RED}` }}
              >
                <p className="text-[13px] leading-snug text-white">{waiting.message}</p>
                <button
                  onClick={() => void run()}
                  className="rounded-full py-3 text-sm font-bold"
                  style={{ background: GOLD, color: '#1a1300' }}
                >
                  Try again
                </button>
                {waiting.agree ? (
                  <button
                    onClick={() => void run(waiting.agree ?? undefined)}
                    className="rounded-full py-3 text-sm font-bold"
                    style={{ border: `1px solid ${RED}`, color: RED }}
                  >
                    {waiting.count > 1
                      ? `Delete anyway. I may lose these ${waiting.count} payments`
                      : 'Delete anyway. I may lose this payment'}
                  </button>
                ) : (
                  <p className="text-[13px] leading-snug" style={{ color: MUTED }}>
                    If they never arrive, email {SUPPORT_EMAIL}.
                  </p>
                )}
              </div>
            )}
            <button
              onClick={() => void run()}
              disabled={!ok || busy || !!ask || !!waiting}
              className="rounded-full py-3 text-sm font-bold disabled:opacity-40 flex items-center justify-center gap-2"
              style={{ background: RED, color: '#1a0000' }}
            >
              {busy && <Loader2 size={16} className="animate-spin" />}
              {busy && step ? STEP_TEXT[step] : 'Delete my account'}
            </button>
            <p className="text-[11px]" style={{ color: MUTED }}>
              The request is signed with this account’s identity key. More detail:{' '}
              <button
                onClick={() => void openDappBrowser(DELETE_ACCOUNT_URL)}
                className="underline"
                style={{ color: GOLD }}
              >
                bchatx.com/delete-account
              </button>
              . Questions: {SUPPORT_EMAIL}
            </p>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
};
