import { handOverOpened, OPENED_KEY, openedWords, type Opened } from '../../services/openedNotice';
import type { NotifyItem } from './notify';
import { keepItems } from './store';

type Storage = {
  local: Parameters<typeof handOverOpened>[0];
  onChanged: {
    addListener(f: (changes: Record<string, unknown>) => void): void;
    removeListener(f: (changes: Record<string, unknown>) => void): void;
  };
};

const idOf = (o: Opened) => `connection:${o.account}:${o.originator}`;
/** Said in this page already. One that couldn't be stored keeps waiting, and isn't said again until the next start. */
const said = new Set<string>();

/**
 * Shows "a new connection opened a document" to the account whose document it was (services/openedNotice.ts), whatever
 * the notification settings are: it is about the person's own documents. Returns the way to stop.
 *
 * In this order: into the list, on the screen, and only then out of the waiting notes. Interrupted in between, it may be
 * said twice; it is never lost.
 */
export function startOpenedNotices(storage: Storage, account: string, show: (text: string) => void): () => void {
  let on = true;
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
          target: { type: 'connections' },
        };
      }),
    );
    for (const o of notes) {
      if (said.has(idOf(o))) continue;
      show(openedWords(o).message);
      said.add(idOf(o));
    }
    if (!stored) return [];
    for (const o of notes) said.delete(idOf(o));
    return notes;
  };
  const run = () =>
    void handOverOpened(storage.local, account, receive).catch((e) =>
      console.warn('[openedNotices]', e instanceof Error ? e.name : typeof e),
    );
  const changed = (c: Record<string, unknown>) => {
    if (OPENED_KEY in c) run();
  };
  storage.onChanged.addListener(changed);
  run();
  return () => {
    on = false;
    storage.onChanged.removeListener(changed);
  };
}
