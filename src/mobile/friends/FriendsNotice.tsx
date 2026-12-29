import { useEffect, useState } from 'react';
import { friendsNews, onFriends, settleStayed, type Friend, type FriendsNews } from '../calls/friends';
import {
  answerAway,
  answerMissing,
  awayContacts,
  bookUnwritten,
  leaveBchat,
  leftBchat,
  onBook,
  takeBchat,
  unopened,
} from '../book/store';
import { BchatClient, defaultHttp, loadSession } from '../chat/api';
import { isNative } from '../native';
import { safeText } from './model';

/** "Mira", "Mira and Tobias", "Mira, Tobias and 3 more". */
// eslint-disable-next-line react-refresh/only-export-components -- exported for its test
export const someNames = (list: Pick<Friend, 'name'>[]): string => {
  const n = list.map((f) => safeText(f.name));
  if (n.length < 3) return n.join(' and ');
  return `${n.slice(0, 2).join(', ')} and ${n.length - 2} more`;
};
const count = (n: number) => `${n} contact${n === 1 ? '' : 's'}`;

type LeftBchat = ReturnType<typeof leftBchat>;
const bringBack = async (left: LeftBchat) => {
  const session = loadSession();
  if (!session) return;
  const client = new BchatClient(defaultHttp(isNative), session);
  for (const x of left) await client.addContact(x.handle).catch(() => undefined);
  // Those it has again leave the notice; the others are still asked about.
  await client
    .contacts()
    .then((list) => takeBchat(session.handle, list))
    .catch(() => undefined);
};

type Line = { id: string; text: string; does?: { label: string; run: () => void; sure?: string }[] };
/** Everything that happened to the contacts that the person didn't do on this device, in plain words. */
// eslint-disable-next-line react-refresh/only-export-components -- exported for its test
export const newsLines = (
  n: Omit<FriendsNews, 'away'> & { away: (Pick<Friend, 'name'> & { back?: true })[] } & {
    bookUnwritten?: boolean;
    unopened?: number;
    leftBchat?: LeftBchat;
  },
): Line[] => {
  const out: Line[] = [];
  const one = (list: unknown[], a: string, b: string) => (list.length === 1 ? a : b);
  if (n.unstored)
    out.push({
      id: 'room',
      text: `Your device has no room left, so ${count(n.unstored)} ${n.unstored === 1 ? 'is' : 'are'} only kept while the app is open. Free some space.`,
    });
  else if (n.bookUnwritten)
    out.push({
      id: 'room',
      text: 'Your device has no room left, so your latest changes here are only kept while the app is open. Free some space.',
    });
  if (n.missing.length)
    out.push({
      id: 'missing',
      text: `Your saved list came back without ${someNames(n.missing)}. ${one(n.missing, 'They are', 'They are all')} still here.`,
      does: [
        { label: 'Save again', run: () => answerMissing(true) },
        {
          label: 'Remove here too',
          sure: `Remove ${count(n.missing.length)}? Tap again`,
          run: () => answerMissing(false),
        },
      ],
    });
  const gone = n.away.filter((x) => !x.back);
  const again = n.away.filter((x) => x.back);
  if (again.length)
    out.push({
      id: 'away-back',
      text: `Removed and added again on another of your devices: ${someNames(again)}. What you wrote here is not on the new ${one(again, 'contact', 'contacts')}.`,
      does: [
        { label: 'Put it back', run: () => answerAway(true, true) },
        { label: 'OK', run: () => answerAway(false, true) },
      ],
    });
  if (gone.length)
    out.push({
      id: 'away',
      text: `Removed on another of your devices: ${someNames(gone)}.`,
      does: [
        { label: 'Bring back', run: () => answerAway(true) },
        { label: 'OK', run: () => answerAway(false) },
      ],
    });
  const left = n.leftBchat ?? [];
  if (left.length)
    out.push({
      id: 'left-bchat',
      text: `Removed from bChat on another of your devices: ${someNames(left)}. ${one(left, 'They are', 'They are all')} still here.`,
      does: [
        { label: 'Bring back', run: () => void bringBack(left) },
        {
          label: 'Remove here too',
          sure: `Remove ${count(left.length)}? Tap again`,
          run: () => left.forEach((x) => leaveBchat(x.me, x.handle)),
        },
      ],
    });
  if (n.stayed.length)
    out.push({
      id: 'stayed',
      text: `You removed ${someNames(n.stayed)}, but another of your devices changed ${one(n.stayed, 'that contact', 'those contacts')} since, so ${one(n.stayed, 'it is', 'they are')} still here.`,
      does: [{ label: 'OK', run: () => void settleStayed() }],
    });
  if (n.refused.length)
    out.push({
      id: 'refused',
      text: `Only on this device: ${someNames(n.refused.map((r) => r.friend))}. ${n.refused[0].why}`,
    });
  if (n.waiting)
    out.push({
      id: 'waiting',
      text: `${count(n.waiting)} saved here, not on your other devices yet. We’ll keep trying.`,
    });
  if (n.unopened)
    out.push({
      id: 'unopened',
      text: `${n.unopened === 1 ? 'One of your accounts hasn’t' : `${n.unopened} of your accounts haven’t`} been opened here yet. Contacts saved there arrive when you open ${n.unopened === 1 ? 'it' : 'them'}.`,
    });
  return out;
};

const allNews = () => ({
  ...friendsNews(),
  away: awayContacts(),
  bookUnwritten: bookUnwritten(),
  unopened: unopened(),
  leftBchat: leftBchat(),
});

/** At the top of every contact list: nothing a person saved changes without them being told. Empty when all is well. */
export const FriendsNotice = () => {
  const [news, setNews] = useState(allNews);
  const [sure, setSure] = useState(''); // line and label
  useEffect(() => {
    const read = () => setNews(allNews());
    read();
    const offs = [onFriends(read), onBook(read)];
    return () => offs.forEach((off) => off());
  }, []);
  return (
    <>
      {newsLines(news).map((l) => (
        <div
          key={l.id}
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-[#3a3220] bg-[var(--bw-surface)] px-3 py-2 text-sm text-white"
        >
          <span className="flex-1 min-w-[12rem] break-words">{l.text}</span>
          <span className="ml-auto flex flex-wrap justify-end gap-2">
            {l.does?.map((d) => (
              <button
                key={d.label}
                type="button"
                className="text-xs font-semibold bg-transparent border-0 p-1"
                style={{ color: 'var(--bw-accent)' }}
                onClick={() => {
                  if (d.sure && sure !== `${l.id} ${d.label}`) return setSure(`${l.id} ${d.label}`);
                  setSure('');
                  d.run();
                }}
              >
                {d.sure && sure === `${l.id} ${d.label}` ? d.sure : d.label}
              </button>
            ))}
          </span>
        </div>
      ))}
    </>
  );
};
