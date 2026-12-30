import { OPENED_KEY, openedWords, takeOpened } from '../../services/openedNotice';
import type { NotifyItem } from './notify';
import { pushItems } from './store';

type Storage = {
  local: Parameters<typeof takeOpened>[0];
  onChanged: {
    addListener(f: (changes: Record<string, unknown>) => void): void;
    removeListener(f: (changes: Record<string, unknown>) => void): void;
  };
};

/**
 * Shows "a new connection opened a document" to the account whose document it was (services/openedNotice.ts), whatever the notification
 * settings are: it is about the person's own documents. Returns the way to stop.
 */
export function startOpenedNotices(storage: Storage, account: string, show: (text: string) => void): () => void {
  let on = true;
  const look = async () => {
    const all = await takeOpened(storage.local, account);
    const added = pushItems(
      all.map((o): NotifyItem => {
        const { title, message } = openedWords(o);
        return {
          id: `connection:${o.account}:${o.originator}`,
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
    // The account may have changed meanwhile: it is in that account's list, and not said over another one.
    if (on) for (const i of added) show(i.body);
  };
  const run = () => void look().catch((e) => console.warn('[openedNotices]', e instanceof Error ? e.name : typeof e));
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
