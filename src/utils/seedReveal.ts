/**
 * Settings › Show my 12 words (owner, 19 Oct 2026: there was no way to SEE the recovery phrase).
 * Pure helpers so the gate and the clipboard clear can be tested without React.
 *
 * The words never go to a log, a URL, analytics or an error report: callers keep them in component state only,
 * and every error thrown here carries a fixed message, never the phrase.
 */

/** The phrase as numbered words. Extra spaces and line breaks are ignored. */
export const seedWords = (mnemonic: string | undefined): string[] =>
  (mnemonic ?? '').trim().split(/\s+/).filter(Boolean);

export type SeedRevealDeps = {
  verifyPassword: (password: string) => Promise<boolean>;
  /** Decrypts the current account's keys (the wallet is unlocked, so the session passKey is there). */
  readMnemonic: () => Promise<string | undefined>;
};

export class SeedRevealError extends Error {
  constructor(public readonly reason: 'wrong-password' | 'no-phrase' | 'failed') {
    super(
      reason === 'wrong-password'
        ? 'Wrong password'
        : reason === 'no-phrase'
          ? 'This account was imported from a private key, so it has no 12 words'
          : 'Could not read the recovery phrase',
    );
    this.name = 'SeedRevealError';
  }
}

/** Password gate, then the words. `verified` skips the password when biometrics already confirmed the user. */
export const revealSeed = async (
  deps: SeedRevealDeps,
  opts: { password?: string; verified?: boolean },
): Promise<string[]> => {
  if (!opts.verified) {
    if (!opts.password || !(await deps.verifyPassword(opts.password).catch(() => false))) {
      throw new SeedRevealError('wrong-password');
    }
  }
  let mnemonic: string | undefined;
  try {
    mnemonic = await deps.readMnemonic();
  } catch {
    throw new SeedRevealError('failed');
  }
  const words = seedWords(mnemonic);
  if (words.length < 12) throw new SeedRevealError('no-phrase');
  return words;
};

export type ClipboardLike = { writeText: (text: string) => Promise<void> };

export const CLIPBOARD_CLEAR_MS = 60_000;

/**
 * Copies `text` and empties the clipboard after `ms`. It does not read the clipboard first: reading asks for paste
 * permission on iOS and in browsers. Returns a cancel function.
 */
export const copyWithAutoClear = async (
  text: string,
  clipboard: ClipboardLike,
  ms = CLIPBOARD_CLEAR_MS,
  timers: { set: typeof setTimeout; clear: typeof clearTimeout } = { set: setTimeout, clear: clearTimeout },
  onNextFocus: (fn: () => void) => () => void = nextFocus,
): Promise<() => void> => {
  await clipboard.writeText(text);
  let stopWaiting = () => {};
  const wipe = async () => {
    try {
      await clipboard.writeText('');
    } catch {
      // A browser refuses while another window has the focus (pasting the words somewhere): wipe on the way back.
      stopWaiting = onNextFocus(() => void wipe());
    }
  };
  const id = timers.set(wipe, ms);
  return () => {
    timers.clear(id);
    stopWaiting();
  };
};

/** Runs `fn` once when this window next gets the focus. Returns a cancel function. */
const nextFocus = (fn: () => void): (() => void) => {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('focus', fn, { once: true });
  return () => window.removeEventListener('focus', fn);
};

/**
 * What the copy button promises. An iPhone removes the copy itself after a minute, even if the app is closed. Android,
 * a browser page and the extension can only wipe while the wallet stays open, so there it says so.
 */
export const seedCopyText = (systemExpires: boolean) =>
  systemExpires
    ? { button: 'Copy (cleared after 60 s)', done: 'Copied. The clipboard is cleared in 60 seconds.' }
    : {
        button: 'Copy (keep this open 60 s to clear it)',
        done: 'Copied. Keep this open for 60 seconds so we can clear it. If you close it sooner, copy something else.',
      };

/** Copy the 12 words: the phone apps' private, short-lived copy; elsewhere the plain clipboard, wiped after a minute. */
export const copySeedWords = async (
  text: string,
  deps: { native: boolean; copySecret: (text: string) => Promise<void>; clipboard: () => ClipboardLike },
): Promise<(() => void) | undefined> => {
  if (!deps.native) return copyWithAutoClear(text, deps.clipboard());
  await deps.copySecret(text);
  return undefined; // copySecret replaces its own pending wipe
};
