/**
 * "bWriterX on a new connection opened a document": the one note about a pairing's first document (outsiderWarning.ts).
 *
 * The background writes it down here, and every kind of wallet (phone, web, extension) picks it up on screen
 * (mobile/notify/openedNotices.ts): in the notification list and as a passing note. A system notification alone isn't
 * enough: the web wallet has none, and a phone may not allow them. It waits here when no screen is open.
 */
export type Opened = { originator: string; app: string; what: string; at: number };
export const OPENED_KEY = 'bwx-opened-notices-v1';
const MOST = 20;

type Area = {
  get(k: string): Promise<Record<string, unknown>>;
  set(i: Record<string, unknown>): Promise<void>;
};

export const openedWords = ({ app, what }: Pick<Opened, 'app' | 'what'>) => ({
  title: `New connection: ${app}`,
  message: `${app} on a new connection opened ${what}. If that wasn’t you, turn it off in Settings › Paired websites.`,
});

const listOf = (v: unknown): Opened[] =>
  Array.isArray(v) ? v.filter((o) => typeof o?.originator === 'string' && typeof o?.at === 'number') : [];

// One change at a time in this context.
let queue: Promise<unknown> = Promise.resolve();
const inTurn = <T>(f: () => Promise<T>): Promise<T> => {
  const run = queue.then(f);
  queue = run.catch(() => undefined);
  return run;
};

export const noteOpened = (area: Area, o: Opened): Promise<void> =>
  inTurn(async () => {
    const had = listOf((await area.get(OPENED_KEY))[OPENED_KEY]);
    await area.set({ [OPENED_KEY]: [...had, o].slice(-MOST) });
  });

/** What is waiting to be shown; it is not kept once taken. */
export const takeOpened = (area: Area): Promise<Opened[]> =>
  inTurn(async () => {
    const all = listOf((await area.get(OPENED_KEY))[OPENED_KEY]);
    if (all.length) await area.set({ [OPENED_KEY]: [] });
    return all;
  });
