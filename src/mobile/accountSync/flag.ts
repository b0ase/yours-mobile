/**
 * Account syncing switch (docs/ACCOUNT-SYNC.md). Off unless the build sets VITE_ACCOUNT_SYNC=1, which is done only once
 * the server side is live: with it off nothing here is shown and no request is ever made.
 */
import { BWALLET_PAYMAIL_API } from '../names/config';

export const ACCOUNT_SYNC_ENABLED: boolean = import.meta.env.VITE_ACCOUNT_SYNC === '1';

const originOf = (url: string): string => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
};

/** The one server the sealed copy is kept on. Its origin is part of every signature. '' = none configured. */
export const ACCOUNT_SYNC_ORIGIN: string = originOf(BWALLET_PAYMAIL_API);
