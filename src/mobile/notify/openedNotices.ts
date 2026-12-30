import { handOverOpened, OPENED_KEY, openedWords, readSaid, writeSaid, type Opened } from '../../services/openedNotice';
import type { NotifyItem } from './notify';
import { inTurn } from '../../services/inTurn';
import { getItems, keepItems, markSaid, reloadItems, subscribeItems } from './store';

type Storage = {
  local: Parameters<typeof handOverOpened>[0];
  onChanged: {
    addListener(f: (changes: Record<string, unknown>) => void): void;
    removeListener(f: (changes: Record<string, unknown>) => void): void;
  };
};

const idOf = (o: Opened) => `connection:${o.account}:${o.originator}`;
/** Said in this page, and that couldn't be stored: not said again. */
const said = new Set<string>();

const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

/**
 * Shows "a new connection opened a document" to the account whose document it was (services/openedNotice.ts), whatever
 * the notification settings are: it is about the person's own documents. Returns the way to stop.
 *
 * Any open page of the wallet puts a waiting note in the list, unread, and only when it is stored there does it leave
 * the waiting notes. The first page the person can see says it, once; with none in sight it stays unsaid in the list
 * until one is. Interrupted in between, it may be said twice; it is never lost.
 */
export function startOpenedNotices(storage: Storage, account: string, show: (text: string) => void): () => void {
  let on = true;
  const oops = (e: unknown) => console.warn('[openedNotices]', e instanceof Error ? e.name : typeof e);

  const receive = (notes: Opened[]): Opened[] => {
    // The account changed meanwhile: they wait for it to be open again.
    if (!on) return [];
    const stored = keepItems(
      notes.map((o): NotifyItem => {
        const { title, message } = openedWords(o);
        return {
          id: idOf(o),
          account: o.account,
          kind: 'connection',
          title,
          body: message,
          at: o.at,
          read: false,
          unsaid: true,
          target: { type: 'connections' },
        };
      }),
    );
    return stored ? notes : [];
  };

  const unsaid = () => getItems().filter((i) => i.unsaid && i.account === account && !said.has(i.id));
  let saying = false;
  const say = async (): Promise<void> => {
    // `saying`: one already on its way takes them all, and one that fails doesn't start itself again.
    if (saying || !on || !visible() || !unsaid().length) return;
    saying = true;
    // One page at a time, so two in sight don't both say it.
    await inTurn('bwx-opened-said', async () => {
      // Another page may just have said it. If that can't be read, twice is better than not at all.
      const before = await readSaid(storage.local).catch(() => new Set<string>());
      if (!on || !visible()) return;
      reloadItems();
      const now = unsaid();
      if (!now.length) return;
      // Read in the list already: there is nothing left to say.
      for (const i of now) {
        if (!i.read && !before.has(i.id)) show(i.body);
        said.add(i.id);
      }
      await writeSaid(
        storage.local,
        now.map((i) => i.id),
      ).catch(oops);
      if (markSaid(now.map((i) => i.id))) for (const i of now) said.delete(i.id);
    }).finally(() => (saying = false));
    await say(); // one that came meanwhile
  };
  const run = () => void handOverOpened(storage.local, account, receive).catch(oops).then(say).catch(oops);

  const changed = (c: Record<string, unknown>) => {
    if (OPENED_KEY in c) run();
  };
  const seen = () => {
    if (visible()) run();
  };
  storage.onChanged.addListener(changed);
  const unsubscribe = subscribeItems(() => void say().catch(oops));
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', seen);
  run();
  return () => {
    on = false;
    storage.onChanged.removeListener(changed);
    unsubscribe();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', seen);
  };
}
