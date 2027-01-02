import { useEffect, useMemo, useReducer } from 'react';
import { blockedCallers, isBlockedCaller, onBlockedCallers } from '../calls/blockedCallers';
import { callsReady, listBlocked, unblockCaller } from '../calls/store';
import { setBlocked } from '../ugc/blocks';
import { isBlocked, onUgcChange } from '../ugc/ugc';
import type { BchatClient } from './api';
import { blockedBy, isBlockedContact, notBlocked, type BlockedBy, type Claim, type Contact } from './contacts';

/** Who this account has blocked, in Chat (by name) and in Calls (by key). A new value whenever either list changes. */
export const useBlocked = (): BlockedBy => {
  const [n, changed] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const off = [onUgcChange(changed), onBlockedCallers(changed)];
    if (callsReady() && !blockedCallers()) void listBlocked().catch(() => undefined);
    return () => off.forEach((f) => f());
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- n: the lists are read at once, from where they are kept
  return useMemo(() => ({ name: (h) => isBlocked(h), key: (k) => isBlockedCaller(k) }), [n]);
};

/**
 * The people to offer for a message, a call or a payment, and apart from them those who are blocked. Nobody is left out
 * without being shown somewhere: Contacts lists them under "Blocked", and a search shows them greyed (BlockedPeople.tsx).
 */
export const useNotBlocked = (contacts: Contact[]): { offered: Contact[]; blocked: Contact[] } => {
  const by = useBlocked();
  return useMemo(
    () => ({ offered: notBlocked(contacts, by), blocked: contacts.filter((c) => isBlockedContact(c, by)) }),
    [contacts, by],
  );
};

/** What the Unblock button needs (BlockedPeople.tsx). */
export type Unblocker = {
  /** Takes off their own, confirmed name and key. Gives back what is blocked and only claimed: to be asked about. */
  own: (c: Contact) => Promise<Claim[]>;
  /** Takes off one of those, after it was shown and pressed. */
  claim: (claim: Claim) => Promise<void>;
};
export const useUnblock = (client: BchatClient | null): Unblocker => {
  const by = useBlocked();
  return {
    own: async (c) => {
      const { own, claimed } = blockedBy(c, by);
      if (own.name) await setBlocked(client, own.name, false);
      if (own.key) await unblockCaller(own.key);
      return claimed;
    },
    claim: async (x) => void (await ('name' in x ? setBlocked(client, x.name, false) : unblockCaller(x.key))),
  };
};
