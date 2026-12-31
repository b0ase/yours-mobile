import type { Plugin } from 'vite';

/** What is wrong with a build's VITE_ACCOUNT_SYNC, or ''. Pure, for its test. */
export const accountSyncFlagProblem = (value: string | undefined): string =>
  value === '1' || value === '0'
    ? ''
    : 'VITE_ACCOUNT_SYNC is not set: this build would leave out account syncing for everyone who has it on. ' +
      'Build with VITE_ACCOUNT_SYNC=1, or say VITE_ACCOUNT_SYNC=0 to leave it out on purpose.';

/**
 * Every build of the wallet's pages (extension, phones, web, Desktop) stops when nobody said whether account syncing is
 * in it (src/mobile/accountSync/flag.ts). It read as "off" before, so one forgotten word took the feature away.
 */
export const accountSyncFlag = (): Plugin => ({
  name: 'bwallet-account-sync-flag',
  apply: 'build',
  configResolved(c) {
    const problem = accountSyncFlagProblem(c.env.VITE_ACCOUNT_SYNC);
    if (problem) throw new Error(problem);
  },
});
