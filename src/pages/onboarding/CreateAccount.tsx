import { useKeepOpen } from '../../services/keepOpen';
import { useEffect, useRef, useState } from 'react';
import { discardJustMade, hasRoom, justMade, openNext, type JustMade } from './discardJustMade';
import { storeNewWallet } from './storeNewWallet';
import { wordsSoFar } from './wordsSoFar';
import { WalletHere } from './WalletHere';
import { enterWalletNow } from './enterWallet';
import { AccountNameField } from '../../components/AccountNameField';
import { accountNameError, cleanAccountName, suggestAccountName } from '../../utils/accountNameRules';
import { motion, AnimatePresence } from 'framer-motion';
import { ArrowLeft, Copy, Check, CheckCircle, FileLock2 } from 'lucide-react';
import { Button } from '../../components/Button';
import { Input } from '../../components/Input';
import { PageLoader } from '../../components/PageLoader';
import { Show } from '../../components/Show';
import { ObsidianBackdrop } from '../../mobile/ui/ObsidianBackdrop';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { useSnackbar } from '../../hooks/useSnackbar';
import { useTheme } from '../../hooks/useTheme';
import { sleep } from '../../utils/sleep';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useNavigate } from 'react-router-dom';
import { TermsLine } from '../../mobile/ugc/UgcSheets';
import { acceptTerms, termsAccepted } from '../../mobile/ugc/ugc';
import { useLocation } from 'react-router-dom';
import { YoursIcon } from '../../components/YoursIcon';
import { saveAccountDataToChromeStorage } from '../../utils/chromeStorageHelpers';
import { copySecret } from '../../mobile/secretClipboard';
import { BackupStep } from '../../mobile/backup/BackupStep';
import { createBackupFile, saveBackupFile, saveRoute } from '../../mobile/backup/backupFile';
import { backupCovers, markBackedUp } from '../../mobile/backup/backupState';
import { strongEnoughForBackup } from '../../mobile/backup/passwordStrength';
import { isNative } from '../../mobile/native';
import { clearHelpDeskUnpin } from '../../mobile/chat/helpDeskPin';
import { isWebApp } from '../../mobile/webApp';
import { PasskeyBackupButton } from '../../mobile/passkey/PasskeyBackup';
import { SEEDLESS_ENABLED } from '../../mobile/passkey/prf';
import { PasskeyCreatePanel, PasskeySavedBanner, PasskeyUnlockButton } from '../../mobile/passkey/PasskeyCreate';
import type { NewPasskey } from '../../mobile/passkey/makePasskey';
import { offerSavePassword } from '../../mobile/passkey/passkeyUi';
import { PairDevicePanel } from '../../mobile/passkey/PairDevice';
import { walletFingerprint } from '../../mobile/passkey/openHere';
import { NewAccountSyncNote } from '../../mobile/accountSync/AccountSync';
import { noteAccountMade } from '../../mobile/accountSync/state';
import { useOwnLook } from '../../mobile/theme/ownLook';

export type CreateAccountProps = {
  onNavigateBack: () => void;
  newWallet?: boolean;
};

const TOTAL_STEPS = 3;

const stepVariants = {
  enter: { opacity: 0, x: 24 },
  center: { opacity: 1, x: 0 },
  exit: { opacity: 0, x: -24 },
};

export const CreateAccount = ({ onNavigateBack, newWallet = false }: CreateAccountProps) => {
  useOwnLook();
  useKeepOpen(true);
  const { theme } = useTheme();
  const navigate = useNavigate();
  const { addSnackbar, clearSnackbar } = useSnackbar();
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [step, setStep] = useState(1);
  const [leaving, setLeaving] = useState(false);
  const made = useRef<JustMade | null>(null);
  /** A wallet is here that this page may not replace: it says so, and leads into it. */
  const [walletHere, setWalletHere] = useState<false | 'here' | 'gone'>(false);
  /** These words took the place of earlier ones shown here. */
  const [replaced, setReplaced] = useState(false);
  const [seedWords, setSeedWords] = useState<string[]>([]);
  const [identityAddress, setIdentityAddress] = useState('');
  const { hideMenu, showMenu } = useBottomMenu();
  const [loading, setLoading] = useState(false);
  const { keysService, chromeStorageService } = useServiceContext();
  // Required, prefilled with an editable "Account N" (owner, 18 Oct 2026: utils/accountNameRules.ts).
  const otherAccountNames = () => chromeStorageService.getAllAccounts().map((a) => a.name ?? '');
  const [accountName, setAccountName] = useState(() => suggestAccountName(otherAccountNames()));
  const [nameError, setNameError] = useState('');
  const [iconURL, setIconURL] = useState('');
  const [copied, setCopied] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [backupSaved, setBackupSaved] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  // "Continue with a passkey" (VITE_SEEDLESS=1, web): the passkey supplies the password (mobile/passkey/PasskeyCreate.tsx).
  const { search } = useLocation();
  const viaPasskey = SEEDLESS_ENABLED && newWallet && new URLSearchParams(search).get('via') === 'passkey';
  const [passkeyPassword, setPasskeyPassword] = useState('');
  /** The passkey that password comes from. Written down once the account is stored with it (storeNewWallet.ts). */
  const newPasskey = useRef<NewPasskey | null>(null);
  const [passkeySaved, setPasskeySaved] = useState<'saving' | 'saved' | 'failed'>('saving');
  const [showWords, setShowWords] = useState(false);
  const [pairLater, setPairLater] = useState(false);
  // Somebody has kept the account these words open, or is doing so now.
  const kept =
    backupSaved || backupBusy || passkeySaved === 'saved' || (viaPasskey && seedWords.length > 0 && passkeySaved !== 'failed');
  // "Your phone has it": a fingerprint of the new words (never the words) for the pair step's one-time channel.
  const [walletFp, setWalletFp] = useState('');
  useEffect(() => {
    if (viaPasskey && seedWords.length) void walletFingerprint(seedWords.join(' ')).then(setWalletFp);
  }, [viaPasskey, seedWords]);

  useEffect(() => {
    if (newWallet) hideMenu();
    return () => {
      showMenu();
    };
  }, [hideMenu, showMenu, newWallet]);

  // An error about the password goes with the password step: it was still up over the recovery phrase.
  useEffect(() => (step === 1 ? () => clearSnackbar() : undefined), [step, clearSnackbar]);

  const handleKeyGeneration = async (event?: React.FormEvent<HTMLFormElement>) => {
    try {
      event?.preventDefault();
      setLoading(true);
      // For a new wallet the only account there can be is the one it takes the place of.
      const badName = accountNameError(accountName, newWallet ? [] : otherAccountNames());
      setNameError(badName);
      if (badName) {
        setLoading(false);
        addSnackbar(badName, 'error');
        return;
      }
      if (password.length < 8) {
        addSnackbar(newWallet ? 'The password must be at least 8 characters!' : 'Invalid Password!', 'error');
        return;
      }

      if (newWallet && password !== passwordConfirm) {
        addSnackbar('The passwords do not match!', 'error');
        return;
      }

      await sleep(50);

      const passkey = viaPasskey ? newPasskey.current : null;
      const stored = newWallet
        ? await storeNewWallet({
            cs: chromeStorageService,
            keys: keysService,
            password,
            made: made.current,
            kept,
            passkey,
            onRoom: (again) => {
              made.current = null;
              setSeedWords([]);
              setPasskeySaved('saving');
              if (again) setReplaced(true);
            },
          })
        : { keys: await keysService.generateSeedAndStoreEncrypted(password, false) };
      if (stored === 'here') return setWalletHere('here');
      const { keys } = stored;
      if (passkey) void offerSavePassword(passkey.name, password);

      if (!keys?.mnemonic) {
        addSnackbar('An error occurred while creating the wallet!', 'error');
        return;
      }
      setSeedWords(keys.mnemonic.split(' '));
      // A new wallet starts with the bWallet Help Desk pinned (its unpin is per device only).
      clearHelpDeskUnpin();

      if (!keys.identityAddress) {
        addSnackbar('An error occurred while getting the identity address!', 'error');
        return;
      }
      setIdentityAddress(keys.identityAddress);
      // Made here with fresh words, so it is the user's own (accountSync/engine.ts isIncluded).
      await noteAccountMade(chromeStorageService, keys.identityAddress).catch(() => undefined);
      await saveAccountDataToChromeStorage(chromeStorageService, cleanAccountName(accountName), iconURL);
      if (newWallet) made.current = await justMade(chromeStorageService, keys.identityAddress);
      setStep(2);
    } catch (error) {
      console.log(error);
      addSnackbar('An error occurred while creating the account! Make sure your password is correct.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (passkeyPassword && password === passkeyPassword && passwordConfirm === passkeyPassword) {
      setPasskeyPassword('');
      void handleKeyGeneration();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, when the passkey has filled both fields
  }, [passkeyPassword, password, passwordConfirm]);

  // Sensitive / local-only copy, wiped after 60 s if still on the clipboard (src/mobile/secretClipboard.ts).
  const handleCopyToClipboard = () => {
    copySecret(seedWords.join(' ').trim()).then(
      () => {
        setCopied(true);
        addSnackbar('Copied!', 'success');
        setTimeout(() => setCopied(false), 2000);
      },
      () => addSnackbar("Couldn't copy. Write the words down instead.", 'error'),
    );
  };

  // "Download encrypted backup" next to Copy (owner, 14 Oct 2026). The backup covers the open account, so the
  // new account is switched to first (as Next does); saving it marks the wallet backed up, so the Wallet tab's
  // backup step after onboarding doesn't ask again.
  //
  // Owner, 26 Oct 2026: it took four clicks (Download → retype password + "Make backup file" → "Save backup file" →
  // "I've saved it"), then back to this card. The master password was typed on the previous screen and is still in
  // this form, so the file is made with it straight away: one click, then the browser's own save (or the phone's
  // share sheet). Same encryption, same file (backupFile.ts createBackupFile, which still verifies the password).
  // A password too weak to lock a file (strongEnoughForBackup) or any failure opens the full BackupStep as before.
  const openBackup = async () => {
    setBackupBusy(true);
    try {
      await Promise.race([
        chromeStorageService.switchAccount(identityAddress).catch(() => undefined),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
      if (!password || !strongEnoughForBackup(password)) return setBackupOpen(true);
      const file = await createBackupFile(chromeStorageService, password);
      if (!(await saveBackupFile(file, saveRoute(file, isNative)))) return; // share sheet cancelled: try again
      const ids = chromeStorageService
        .getAllAccounts()
        .map((a) => a.addresses?.identityAddress ?? '')
        .filter(Boolean);
      await markBackedUp(chromeStorageService, 'file', Date.now(), backupCovers('file', identityAddress, ids));
      setBackupSaved(true);
      addSnackbar('Encrypted backup saved', 'success');
    } catch (e) {
      console.error('[create] one-click backup', e);
      setBackupOpen(true);
    } finally {
      setBackupBusy(false);
    }
  };

  const accentLeft = theme.color.component.primaryButtonLeftGradient;
  const accentRight = theme.color.component.primaryButtonRightGradient;
  const contrast = theme.color.global.contrast;
  const gray = theme.color.global.gray;
  const row = theme.color.global.row;
  const bg = theme.color.global.walletBackground;

  // Step progress dots — plain JSX, not a component, so it doesn't
  // unmount/remount (replaying animations) on every parent re-render.
  const stepIndicator = (
    <div className="flex items-center gap-2 mb-6">
      {Array.from({ length: TOTAL_STEPS }).map((_, i) => (
        <motion.div
          key={i}
          animate={{
            width: step === i + 1 ? 24 : 8,
            opacity: step > i + 1 ? 0.4 : step === i + 1 ? 1 : 0.25,
          }}
          transition={{ type: 'spring', stiffness: 300, damping: 28 }}
          className="h-1.5 rounded-full"
          style={{
            background: step >= i + 1 ? `linear-gradient(90deg, ${accentLeft}, ${accentRight})` : gray + '40',
          }}
        />
      ))}
    </div>
  );

  const passwordStep = (
    <div className="flex flex-col items-center w-full pb-20">
      {stepIndicator}
      <h2 className="text-xl font-bold mb-1 text-center" style={{ color: contrast }}>
        {viaPasskey ? 'Protect your wallet with a passkey' : <>{newWallet ? 'Create password' : 'New Account'}</>}
      </h2>
      <p className="text-xs mb-5 text-center" style={{ color: gray }}>
        {viaPasskey ? 'Face ID, fingerprint or your device PIN.' : <>{newWallet ? 'This will be used to unlock your wallet.' : 'Enter your existing password.'}</>}
      </p>

      {/* Add account on a passkey wallet: one Face ID / Touch ID prompt stands in for the master password. */}
      {SEEDLESS_ENABLED && !newWallet && (
        <PasskeyUnlockButton
          label="Use passkey"
          onPassword={(pw) => {
            setPassword(pw);
            setPasswordConfirm(pw);
            setPasskeyPassword(pw);
          }}
        />
      )}
      {viaPasskey && (
        <PasskeyCreatePanel
          room={() => hasRoom(chromeStorageService, made.current, kept)}
          onHere={() => setWalletHere('here')}
          onPassword={(pw, passkey) => {
            newPasskey.current = passkey;
            setPassword(pw);
            setPasswordConfirm(pw);
            setPasskeyPassword(pw);
          }}
        />
      )}
      {newWallet && seedWords.length > 0 && (
        <p role="status" className="w-[85%] m-0 mb-3 text-xs text-center" style={{ color: contrast }}>
          {wordsSoFar(!kept ? 'none' : backupSaved || passkeySaved === 'saved' ? 'saved' : 'saving', viaPasskey)}
        </p>
      )}
      <form
        onSubmit={handleKeyGeneration}
        className="flex flex-col items-center w-full gap-0"
        style={viaPasskey ? { display: 'none' } : undefined}
      >
        <AccountNameField
          theme={theme}
          value={accountName}
          error={nameError}
          onChange={(v) => {
            setAccountName(v);
            if (nameError) setNameError('');
          }}
        />
        <Input
          theme={theme}
          placeholder="Icon URL"
          type="text"
          value={iconURL}
          onChange={(e) => setIconURL(e.target.value)}
        />
        <Input
          theme={theme}
          placeholder="Password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Show when={newWallet}>
          <Input
            theme={theme}
            placeholder="Confirm password"
            type="password"
            value={passwordConfirm}
            onChange={(e) => setPasswordConfirm(e.target.value)}
          />
        </Show>

        <Button
          theme={theme}
          type="primary"
          label={newWallet ? 'Generate Seed' : 'Create New Account'}
          disabled={loading}
          isSubmit
        />
      </form>
    </div>
  );

  const copySeedStep = (
    <div className="flex flex-col items-center w-full">
      {stepIndicator}
      {viaPasskey && (
        <PasskeySavedBanner state={passkeySaved} shown={showWords} onShow={() => setShowWords((v) => !v)} />
      )}
      {!viaPasskey && (
        <>
          <h2 className="text-xl font-bold mb-1 text-center" style={{ color: contrast }}>
            Your recovery phrase
          </h2>
          <p className="text-xs mb-4 text-center px-4" style={{ color: gray }}>
            Safely write down and store your seed phrase in a safe place.
          </p>
        </>
      )}

      {!newWallet && <NewAccountSyncNote />}
      {replaced && (
        <p role="status" className="w-[87%] rounded-xl m-0 mb-3 px-3 py-2 text-xs font-semibold text-center" style={{ color: '#1a1300', background: accentLeft }}>
          These are new words. The ones you saw before no longer count: cross them out.
        </p>
      )}

      {/* Word grid (passkey flow: hidden until "Show my 12 words"; still mounted so the passkey backup runs) */}
      <div
        className="w-[87%] rounded-xl border p-4 mb-1"
        style={{
          backgroundColor: row,
          borderColor: gray + '30',
          ...(viaPasskey && !showWords ? { display: 'none' } : {}),
        }}
      >
        <div className="grid grid-cols-3 gap-x-3 gap-y-2">
          {seedWords.map((word, i) => (
            <div key={i} className="flex items-center gap-1.5 rounded-lg px-2 py-1.5" style={{ backgroundColor: bg }}>
              <span className="text-[10px] font-mono w-4 shrink-0 text-right" style={{ color: gray }}>
                {i + 1}
              </span>
              <span className="text-xs font-semibold truncate" style={{ color: contrast }}>
                {word}
              </span>
            </div>
          ))}
        </div>

        {/* Copy row */}
        <motion.button
          whileHover={{ opacity: 0.8 }}
          whileTap={{ scale: 0.95 }}
          onClick={handleCopyToClipboard}
          className="flex items-center gap-2 mt-4 mx-auto"
          style={{ background: 'none', border: 'none', cursor: 'pointer' }}
        >
          <AnimatePresence mode="wait">
            {copied ? (
              <motion.span
                key="check"
                initial={{ scale: 0.6, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.6, opacity: 0 }}
                transition={{ duration: 0.2 }}
              >
                <Check size={14} style={{ color: accentLeft }} />
              </motion.span>
            ) : (
              <motion.span
                key="copy"
                initial={{ scale: 0.6, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.6, opacity: 0 }}
                transition={{ duration: 0.2 }}
              >
                <Copy size={14} style={{ color: accentLeft }} />
              </motion.span>
            )}
          </AnimatePresence>
          <span className="text-xs font-medium underline underline-offset-2" style={{ color: accentLeft }}>
            {copied ? 'Copied!' : 'Copy to clipboard'}
          </span>
        </motion.button>
        <button
          type="button"
          onClick={() => void openBackup()}
          disabled={backupSaved || backupBusy}
          className="flex items-center gap-2 mt-3 mx-auto"
          style={{ background: 'none', border: 'none', cursor: backupSaved ? 'default' : 'pointer' }}
          data-testid="create-download-backup"
        >
          {backupSaved ? (
            <Check size={14} style={{ color: accentLeft }} />
          ) : (
            <FileLock2 size={14} style={{ color: accentLeft }} />
          )}
          <span className="text-xs font-medium underline underline-offset-2" style={{ color: accentLeft }}>
            {backupSaved ? 'Encrypted backup saved' : backupBusy ? 'Making backup…' : 'Download encrypted backup'}
          </span>
        </button>
        {backupOpen && (
          <BackupStep
            start="file"
            web={isWebApp()}
            exit="close"
            onComplete={() => {
              setBackupOpen(false);
              setBackupSaved(true);
            }}
            onExit={() => setBackupOpen(false)}
          />
        )}
        {/* Prototype, VITE_SEEDLESS=1 only: renders nothing unless the browser can do passkey PRF. */}
        {SEEDLESS_ENABLED && (
          <PasskeyBackupButton
            words={seedWords}
            label={cleanAccountName(accountName)}
            accountId={identityAddress}
            identityWif={() => keysService.retrieveKeys(password).then((k) => (k as { identityWif?: string }).identityWif)}
            onSaved={(ok) => {
              setPasskeySaved(ok ? 'saved' : 'failed');
              if (!ok) setShowWords(true);
            }}
          />
        )}
      </div>

      {(!viaPasskey || showWords) && (
        <p className="text-[10px] mt-2 mb-4 text-center px-6" style={{ color: gray + 'bb' }}>
          Make sure you are in a safe place and no one is watching.
        </p>
      )}

      <Button
        theme={theme}
        type="primary"
        label={viaPasskey ? 'Continue' : 'Next'}
        onClick={async () => {
          // Clear the words only after leaving this step: clearing first re-rendered this screen with an
          // empty grid while switchAccount ran, which looked like a second "Your recovery phrase" screen.
          if (leaving) return;
          setLeaving(true);
          // Never on to a wallet other than the one these words open (it can have been removed in another window).
          if (newWallet && (await openNext(chromeStorageService, identityAddress)) === 'gone') return setWalletHere('gone');
          // "Enter" reloads into the wallet next. Outside the extension that reload restarts the background, which
          // opens the account once; switching here as well opened it twice (ChromeStorage.service.ts).
          await chromeStorageService.switchAccountForReload(identityAddress);
          setStep(3);
          setSeedWords([]);
          setLeaving(false);
        }}
      />
    </div>
  );

  const successStep =
    viaPasskey && !pairLater ? (
      <div className="flex flex-col items-center w-full">
        {stepIndicator}
        <PairDevicePanel fp={walletFp} onLater={() => setPairLater(true)} />
      </div>
    ) : (
    <div className="flex flex-col items-center w-full">
      {stepIndicator}
      <motion.div
        initial={{ scale: 0.4, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 260, damping: 18, delay: 0.1 }}
        className="mb-5 mt-2"
      >
        <CheckCircle size={56} style={{ color: accentLeft }} strokeWidth={1.5} />
      </motion.div>

      <motion.h2
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.25 }}
        className="text-2xl font-bold mb-2 text-center"
        style={{ color: contrast }}
      >
        Wallet Ready!
      </motion.h2>
      <motion.p
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.33 }}
        className="text-sm mb-3 text-center"
        style={{ color: gray }}
      >
        Your wallet is set up and ready to use.
      </motion.p>

      <motion.p
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.38 }}
        className="text-[11px] mb-6 text-center leading-relaxed px-2"
        style={{ color: '#667085' }}
      >
        Your transactions are backed up to 1Sat Storage. Manage anytime in Settings &gt; Wallet Backup.
      </motion.p>

      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.42 }}
        className="w-full"
      >
        {/* Terms of Use at setup (owner, 3 Nov 2026): Enter agrees, so Feed, Chat, DMs and Calls just open later. */}
        {(newWallet || !termsAccepted()) && <TermsLine className="mb-3 px-4" />}
        <Button
          theme={theme}
          type="primary"
          label="Enter"
          onClick={async () => {
            // Into the wallet whose words were shown, whatever another window has opened or removed meanwhile.
            if (newWallet) {
              const now = await openNext(chromeStorageService, identityAddress);
              if (now === 'gone') return setWalletHere('gone');
              if (now === 'other') await chromeStorageService.switchAccountForReload(identityAddress);
            }
            acceptTerms();
            enterWalletNow(newWallet);
          }}
        />
      </motion.div>
    </div>
    );

  if (walletHere) return <WalletHere gone={walletHere === 'gone'} />;
  return (
    <Show when={!loading} whenFalseContent={<PageLoader theme={theme} message="Generating keys..." />}>
      <div className="flex flex-col items-center w-full px-2 pt-4 pb-4" style={{ isolation: 'isolate' }}>
        <ObsidianBackdrop />
        {/* Back button + title — hidden on final "Wallet Ready" step */}
        {step < TOTAL_STEPS && (
          <div
            className="flex w-full items-center gap-3 px-4 pb-4 pt-4 sticky top-0 z-10"
            style={{ backgroundColor: bg }}
          >
            <motion.button
              whileTap={{ scale: 0.9 }}
              onClick={async () => {
                if (step === 1) {
                  // If keys were already generated (user went to step 2 then came back),
                  // take them away again, unless anybody has this wallet or another one is there (discardJustMade.ts).
                  // A backup file or a passkey of it was saved: somebody means to keep it.
                  if (newWallet && !kept) await discardJustMade(chromeStorageService, made.current);
                  if (newWallet) navigate('/');
                  else onNavigateBack();
                } else {
                  setStep(step - 1);
                }
              }}
              className="flex h-8 w-8 items-center justify-center rounded-lg flex-shrink-0 border-0 outline-none cursor-pointer"
              style={{ background: '#17191E' }}
            >
              <ArrowLeft size={16} style={{ color: '#FFFFFF' }} />
            </motion.button>
            <span className="text-base font-bold" style={{ color: '#FFFFFF' }}>
              {newWallet ? 'Create Account' : 'New Account'}
            </span>
          </div>
        )}

        <Show when={newWallet}>
          <motion.div
            initial={{ opacity: 0, scale: 0.85 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.4, ease: 'easeOut' }}
            className="mb-4"
          >
            <YoursIcon width="4rem" />
          </motion.div>
        </Show>

        <AnimatePresence mode="wait">
          {step === 1 && (
            <motion.div
              key="step1"
              variants={stepVariants}
              initial="enter"
              animate="center"
              exit="exit"
              transition={{ duration: 0.25, ease: 'easeInOut' }}
              className="w-full"
            >
              {passwordStep}
            </motion.div>
          )}
          {step === 2 && (
            <motion.div
              key="step2"
              variants={stepVariants}
              initial="enter"
              animate="center"
              exit="exit"
              transition={{ duration: 0.25, ease: 'easeInOut' }}
              className="w-full"
            >
              {copySeedStep}
            </motion.div>
          )}
          {step === 3 && (
            <motion.div
              key="step3"
              variants={stepVariants}
              initial="enter"
              animate="center"
              exit="exit"
              transition={{ duration: 0.25, ease: 'easeInOut' }}
              className="w-full"
            >
              {successStep}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Show>
  );
};
