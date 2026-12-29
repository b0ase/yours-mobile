import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { getFriends, onFriends, refreshFriends } from '../calls/friends';
import type { BookEntry, Contact, FriendLike } from '../chat/contacts';
import { bookVersion, joinPeople, listed, onBook, refreshFollows } from './store';

/** Everyone in the address book, from every account; the open account's own list while there is no book yet. */
export const usePeople = (): { friends: FriendLike[]; others: BookEntry[] } => {
  const version = useSyncExternalStore(onBook, bookVersion);
  const [own, setOwn] = useState(getFriends());
  useEffect(() => {
    const off = onFriends(setOwn);
    refreshFollows();
    void refreshFriends().catch(() => undefined);
    return off;
  }, []);
  return useMemo(() => {
    const all = listed();
    if (!all) return { friends: own, others: [] };
    return {
      friends: all.flatMap((e) =>
        e.identityKey ? [{ key: e.identityKey, name: e.name, avatar: e.avatar, entry: e }] : [],
      ),
      others: all.filter((e) => !e.identityKey),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [own, version]);
};

/** Cards that turned out to be one person (a proven name or key) become one. */
export const useJoined = (contacts: Contact[]) =>
  useEffect(() => joinPeople(contacts.flatMap((c) => ((c.cards?.length ?? 0) > 1 ? [c.cards!] : []))), [contacts]);
