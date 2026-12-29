import { useEffect, useMemo, useState } from 'react';
import { isNative } from '../native';
import { loadFollows } from '../feed/store';
import { splitNames, takeBchat } from '../book/store';
import { useJoined, usePeople } from '../book/usePeople';
import { resolveCallee } from '../calls/peer';
import { BchatClient, defaultHttp, loadSession } from './api';
import { labelsOf, mergeContacts, proveLabels, provenLabel, type BchatContact, type FriendLike } from './contacts';

/** label|key → proven, for this session (a name can move, so never kept across launches). */
const proofCache = new Map<string, boolean>();
const keyOf = async (label: string) => (await resolveCallee((u, i) => fetch(u, i), label)).key;
const proofsOf = (f: FriendLike) => labelsOf(f).map((l) => provenLabel(l, f.key));

/**
 * The friends' "$name" labels proven for their keys (contacts.ts provenLabel). Until a label is proven it shows as
 * "(not verified)" and is never a handle or paymail (b-Aware row 351).
 */
export const useProvenLabels = (friends: readonly FriendLike[]): ReadonlySet<string> => {
  const cached = () => new Set(friends.flatMap(proofsOf).filter((k) => proofCache.get(k) === true));
  const [proven, setProven] = useState<ReadonlySet<string>>(cached);
  const sig = friends.flatMap(proofsOf).join(',');
  useEffect(() => {
    let live = true;
    const todo = friends.filter((f) => proofsOf(f).some((k) => !proofCache.has(k)));
    const moved = new Set<string>();
    void proveLabels(todo, keyOf, moved).then((ok) => {
      for (const k of todo.flatMap(proofsOf)) proofCache.set(k, ok.has(k));
      if (live) setProven(cached());
      splitNames(moved);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);
  return proven;
};

/**
 * The unified contact list outside the DMs page (Calls): the address book, plus Feed follows and
 * bChat contacts when a bChat session already exists (never prompts a sign-in here).
 */
export const useContacts = () => {
  const { friends, others } = usePeople();
  const [bchat, setBchat] = useState<BchatContact[]>([]);
  const session = loadSession();
  const proven = useProvenLabels(friends);
  useEffect(() => {
    if (!session) return;
    void new BchatClient(defaultHttp(isNative), session)
      .contacts()
      .then((list) => {
        takeBchat(session.handle, list);
        setBchat(list);
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.handle]);
  const contacts = useMemo(
    () => mergeContacts(bchat, friends, loadFollows(), session?.handle, proven, others),
    [bchat, friends, others, session?.handle, proven],
  );
  useJoined(contacts);
  return contacts;
};
