import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ChevronDown, ChevronUp, ShieldCheck } from 'lucide-react';
import { useBackClose } from '../backStack';
import { BackupStep } from '../backup/BackupStep';
import { useOwnLook } from '../theme/ownLook';
import { isWebApp } from '../webApp';
import { accept, ANSWER_MS, type Accepted } from './removalConsent';
import { typedRight, wordsWarning, type Go, type Warning } from './wordsWarning';

const GOLD = 'var(--bw-accent-hi)';
const PANEL = '#17191E';
const LINE = '#2b2f36';
const MUTED = '#98A2B3';
const RED = '#ff6b6b';

/** What the big button says for each thing to do first. */
const GO: Record<Go, string> = {
  'backup-file': 'Save a backup file',
  'check-again': 'Check again',
  'open-account': 'Open this account',
  passkey: 'Open with my passkey',
  'save-sealed': 'Save the sealed copy',
};

export type WordsWarningProps = {
  /** Identity address of the account that goes, or 'wallet' for everything on this device. */
  account: string | 'wallet';
  /** Works out the warning. Asked again by "Check again". */
  load: () => Promise<Warning>;
  /** The small button: "Remove this account". */
  removeLabel: string;
  /** The wallet is open, so a backup file can be saved from here. */
  canBackUp?: boolean;
  /** Opens the account the warning is about. */
  onOpenAccount?: () => void;
  /** Opens the wallet with its passkey. */
  onPasskey?: () => void;
  /** Saves the sealed copies of the words as files. Resolves to what to say about it. */
  onSaveSealed?: () => Promise<string>;
  /** The answer given a while ago is asked for again. */
  askedAgain?: boolean;
  /** The big button when there is nothing else to do here: "Try the password again". */
  stay?: string;
  /** Leaves without removing anything. Always there, also while it checks. */
  onCancel: () => void;
  /** The warning was answered. Nothing has been removed yet. */
  onRemove: (accepted: Accepted) => void;
  /** Said in place of the remove button: this account can't be removed from here. */
  cannot?: string;
};

/**
 * The last thing anybody sees before a wallet or an account is removed: what its 12 words would not find, and what to
 * do about it. The safe choice is the big button. Removing is the small one, and needs the amount typed in.
 */
export const WordsWarningView = (p: WordsWarningProps) => {
  useOwnLook();
  const [warning, setWarning] = useState<Warning | null>(null);
  const [typed, setTyped] = useState('');
  const [more, setMore] = useState(false);
  const [refused, setRefused] = useState(false);
  const [saving, setSaving] = useState(false);
  const [again, setAgain] = useState(!!p.askedAgain);
  const [said, setSaid] = useState('');
  const shownAt = useRef(0);
  const turn = useRef(0);
  const { load, account } = p;
  const cancel = () => {
    turn.current++;
    p.onCancel();
  };
  useBackClose(true, cancel);
  const check = useCallback(() => {
    const mine = ++turn.current;
    setWarning(null);
    setTyped('');
    void load()
      .catch(() => null)
      .then((w) => {
        if (mine !== turn.current) return;
        // What another account's words find says nothing about this one.
        if (w?.about !== account) w = wordsWarning({ kind: 'unreadable' }, { about: account });
        shownAt.current = Date.now();
        setWarning(w);
      });
  }, [load, account]);
  const gone = useCallback(() => void turn.current++, []);
  useEffect(() => {
    check();
    return gone;
  }, [check, gone]);

  const offered = warning?.first.flatMap((f) => f.go ?? []) ?? [];
  const ways: Record<Go, (() => void) | undefined> = {
    'check-again': () => {
      setAgain(false);
      check();
    },
    'open-account': p.onOpenAccount,
    passkey: p.onPasskey,
    'save-sealed': p.onSaveSealed && (() => void p.onSaveSealed!().then(setSaid)),
    'backup-file': p.canBackUp ? () => setSaving(true) : undefined,
  };
  const does = (g: Go) => ways[g];
  const best = offered.find((g) => does(g));
  const remove = () => {
    const age = Date.now() - shownAt.current;
    if (warning?.ages && (age > ANSWER_MS || age < 0)) {
      check();
      setAgain(true);
      return;
    }
    const ok = warning && accept(warning, typed, p.account);
    if (ok) p.onRemove(ok);
    else setRefused(true);
  };
  const ready = !!warning && typedRight(warning, typed);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Before you remove it"
      className="fixed inset-0 z-[440] flex flex-col"
      style={{ background: 'var(--bw-bg)', color: '#fff' }}
    >
      <div
        className="flex-1 overflow-y-auto w-full mx-auto px-4"
        style={{ maxWidth: 560, paddingTop: 'max(env(safe-area-inset-top), 16px)' }}
      >
        {!warning ? (
          <div className="py-16 text-center" role="status">
            <p className="text-base font-bold m-0">Checking what your 12 words find…</p>
            <p className="text-sm mt-2" style={{ color: MUTED }}>
              This can take a minute. Nothing has been removed.
            </p>
          </div>
        ) : (
          <>
            <div className="flex items-start gap-2.5">
              {warning.tone === 'ok' ? (
                <ShieldCheck size={24} color="#2ecc71" className="shrink-0 mt-0.5" aria-hidden />
              ) : (
                <AlertTriangle size={24} color={RED} className="shrink-0 mt-0.5" aria-hidden />
              )}
              <h1 className="text-[19px] leading-snug font-bold m-0">{warning.title}</h1>
            </div>
            {again && (
              <p role="status" className="text-[13px] leading-snug m-0 mt-2">
                That answer was a few minutes old, so we checked again. Nothing has been removed.
              </p>
            )}

            <section aria-label="First" className="mt-3 rounded-2xl p-3" style={{ background: PANEL }}>
              <h2 className="text-[13px] font-bold m-0 mb-1.5" style={{ color: GOLD }}>
                First
              </h2>
              <ul className="m-0 p-0 list-none flex flex-col gap-1.5">
                {warning.first.map((f) => (
                  <li key={f.title} className="text-[13px] leading-snug">
                    <b>{f.title}.</b> <span style={{ color: MUTED }}>{f.text}</span>
                    {f.go === 'save-sealed' && f.go !== best && does(f.go) && (
                      <button
                        type="button"
                        onClick={does(f.go)}
                        className="block py-1 text-[13px] font-semibold underline underline-offset-2 bg-transparent border-0"
                        style={{ color: GOLD }}
                      >
                        {GO[f.go]}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>

            {warning.groups.map((g) => (
              <section key={g.title} className="mt-3">
                <h2 className="text-[13px] font-semibold m-0" style={{ color: MUTED }}>
                  {g.title}
                </h2>
                <ul className="m-0 mt-0.5 p-0 list-none">
                  {g.lines.map((l) => (
                    <li key={l} className="text-[14px] leading-snug py-0.5">
                      {l}
                    </li>
                  ))}
                </ul>
              </section>
            ))}

            <button
              type="button"
              aria-expanded={more}
              onClick={() => setMore((m) => !m)}
              className="mt-3 py-1 flex items-center gap-1 text-[13px] bg-transparent border-0"
              style={{ color: GOLD }}
            >
              What does this mean? {more ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
            {more &&
              warning.details.map((d) => (
                <p key={d} className="text-[13px] leading-snug m-0 mt-1.5" style={{ color: MUTED }}>
                  {d}
                </p>
              ))}

            {p.cannot ? (
              <p className="text-[13px] leading-snug mt-4 mb-4">{p.cannot}</p>
            ) : (
              <section aria-label={p.removeLabel} className="mt-4 mb-4 pt-3" style={{ borderTop: `1px solid ${LINE}` }}>
                {warning.type && (
                  <label className="block text-[13px] leading-snug">
                    {warning.type.label}
                    <input
                      value={typed}
                      onChange={(e) => {
                        setTyped(e.target.value);
                        setRefused(false);
                      }}
                      placeholder={warning.type.exact}
                      aria-label="Type it here"
                      autoCapitalize="characters"
                      autoCorrect="off"
                      autoComplete="off"
                      spellCheck={false}
                      className="mt-1.5 w-full rounded-xl px-3 py-2 text-sm text-white outline-none"
                      style={{ background: PANEL, border: `1px solid ${LINE}` }}
                    />
                  </label>
                )}
                {refused && (
                  <p role="alert" className="text-xs mt-1.5 mb-0" style={{ color: RED }}>
                    That isn’t what was asked for, so nothing was removed.
                  </p>
                )}
                <button
                  type="button"
                  disabled={!ready}
                  onClick={remove}
                  className="mt-2 py-1.5 text-[13px] underline underline-offset-2 bg-transparent border-0 disabled:opacity-40"
                  style={{ color: RED }}
                >
                  {p.removeLabel}
                </button>
              </section>
            )}
          </>
        )}
      </div>
      <div
        className="w-full mx-auto px-4 pt-2.5 flex flex-col gap-1"
        style={{
          maxWidth: 560,
          borderTop: `1px solid ${LINE}`,
          paddingBottom: 'max(env(safe-area-inset-bottom), 10px)',
        }}
      >
        {said && (
          <p role="status" className="text-[13px] leading-snug m-0 text-center">
            {said}
          </p>
        )}
        {warning && (best || p.stay) && (
          <button
            type="button"
            onClick={() => (best ? does(best)!() : cancel())}
            className="w-full rounded-full py-3 text-[15px] font-bold border-0"
            style={{ background: GOLD, color: '#1a1300' }}
          >
            {best ? GO[best] : p.stay}
          </button>
        )}
        <button
          type="button"
          onClick={cancel}
          className="w-full py-2 text-[14px] font-semibold bg-transparent border-0"
          style={{ color: '#fff' }}
        >
          Cancel
        </button>
      </div>
      {saving && (
        <BackupStep
          start="file"
          exit="close"
          web={isWebApp()}
          onExit={() => setSaving(false)}
          onComplete={() => {
            setSaving(false);
            check();
          }}
        />
      )}
    </div>,
    document.body,
  );
};
