import type { useServiceContext } from '../../hooks/useServiceContext';
import { accountNamesFor } from '../names/accountNames';
import { bareName } from '../names/names';
import { sessionHandleOf } from './api';
import type { SignAccount } from './signAs';

type Accounts = Pick<ReturnType<typeof useServiceContext>['chromeStorageService'], 'getAllAccounts'>;

/** Every account in this wallet with the names it goes by (signAs.ts). From the caches only: no network. */
export const signAccounts = (chrome: Accounts): SignAccount[] =>
  chrome.getAllAccounts().map((acct) => {
    const id = acct.addresses.identityAddress;
    const n = accountNamesFor(id, acct.name, acct.settings?.socialProfile?.displayName ?? '');
    const bare = (s: string) => bareName(s).replace(/^\$/, '').toLowerCase();
    const session = bare(sessionHandleOf(id) ?? '') || null;
    const names = [...new Set([...n.names, n.handle, n.paymail].map((s) => bare(s || '')).filter(Boolean))];
    const handle = session ?? bare(n.payable || '');
    return { id, session, names, label: handle ? `$${handle}` : n.displayName || 'another account' };
  });
