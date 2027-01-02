import { useCallback, useMemo, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import type { Theme } from '../../theme.types';
import { YoursNative } from '../native';
import { openWithPasskey } from '../passkey/askPasskey';
import { saveBackupFile } from '../passkey/passkeyUi';
import { loadLocalBackups, loadPasskeyUnlock } from '../passkey/seedBackup';
import { accountLines, accountsHere } from './readWordsAnswer';
import type { Accepted } from './removalConsent';
import { forgotPasswordWipe, wipeLocalWallet } from './wipe';
import { wordsWarning } from './wordsWarning';
import { WordsWarningView } from './WordsWarningView';

/** Unlock-screen escape hatch: wipe this device's wallet and restore from the 12 words. */
export const ForgotPassword = ({ theme }: { theme: Theme }) => {
  const { chromeStorageService } = useServiceContext();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // The wallet is locked: nothing in it can be read. Only the accounts' names are known.
  const load = useCallback(
    async () =>
      wordsWarning(
        { kind: 'locked' },
        {
          about: 'wallet',
          accounts: accountLines(accountsHere(chromeStorageService), null),
          passkey: !!loadPasskeyUnlock(),
          sealed: loadLocalBackups().length,
        },
      ),
    [chromeStorageService],
  );
  const passkey = useMemo(() => asking && !!loadPasskeyUnlock(), [asking]);
  const saveSealed = async () => {
    let said = '';
    for (const b of loadLocalBackups()) said = await saveBackupFile(b);
    return said;
  };
  const run = async (accepted: Accepted) => {
    setAsking(false);
    setBusy(true);
    setError('');
    const failed = await forgotPasswordWipe(
      () => wipeLocalWallet({ accepted, chrome, native: YoursNative }),
      () => window.location.reload(),
    );
    if (failed) {
      setError(failed);
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setAsking(true)}
        disabled={busy}
        className="text-xs bg-transparent border-none p-2 mt-4 underline underline-offset-2 disabled:opacity-50"
        style={{ color: theme.color.global.gray, fontFamily: "'Inter', Arial, Helvetica, sans-serif" }}
      >
        {busy ? 'Removing wallet...' : error ? 'Try again' : 'Forgot password? Restore with recovery phrase'}
      </button>
      {error && (
        <p
          role="alert"
          className="text-xs px-4 text-center"
          style={{ color: '#ff6b6b', fontFamily: "'Inter', Arial, Helvetica, sans-serif" }}
        >
          {error}
        </p>
      )}
      {asking && (
        <WordsWarningView
          account="wallet"
          load={load}
          removeLabel="Remove this wallet and restore from my words"
          stay="Try the password again"
          onPasskey={
            passkey
              ? () => {
                  setAsking(false);
                  openWithPasskey();
                }
              : undefined
          }
          onSaveSealed={saveSealed}
          onCancel={() => setAsking(false)}
          onRemove={(a) => void run(a)}
        />
      )}
    </>
  );
};
