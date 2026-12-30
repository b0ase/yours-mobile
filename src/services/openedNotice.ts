/**
 * "bWriterX on a new connection opened a document": the one note about a pairing's first document (outsiderWarning.ts).
 *
 * The background writes it down here, and every kind of wallet (phone, web, extension) picks it up on screen
 * (mobile/notify/openedNotices.ts): in the notification list and as a passing note. A system notification alone isn't
 * enough: the web wallet has none, and a phone may not allow them. It waits here when no screen is open.
 */
import { inTurn } from './inTurn';

/** `account` is the one whose document it was, as openAccountId() names it. */
export type Opened = { account: string; originator: string; app: string; what: string; at: number };
export const OPENED_KEY = 'bwx-opened-notices-v1';
/** Most kept for one account, waiting or in the list; the oldest go first. */
export const MOST_OPENED = 200;

/** The open account, named as initWallet names it for permissions. */
export const openAccountId = (now: {
  selectedAccount?: string;
  account?: { addresses?: { identityAddress?: string } };
}): string => now.selectedAccount || now.account?.addresses?.identityAddress || '';

type Area = {
  get(k: string): Promise<Record<string, unknown>>;
  set(i: Record<string, unknown>): Promise<void>;
};

export const openedWords = ({ app, what }: Pick<Opened, 'app' | 'what'>) => ({
  title: `New connection: ${app}`,
  message: `${app} on a new connection opened ${what}. If that wasn’t you, turn it off in Settings › Paired websites.`,
});

const listOf = (v: unknown): Opened[] =>
  Array.isArray(v) ? v.filter((o) => o?.account && typeof o.originator === 'string' && typeof o.at === 'number') : [];

const same = (a: Opened, b: Opened) => a.account === b.account && a.originator === b.originator;

/** Written down once for a connection, however often it is said. Done only when it is stored. */
export const noteOpened = (area: Area, o: Opened): Promise<void> =>
  inTurn(OPENED_KEY, async () => {
    const all = listOf((await area.get(OPENED_KEY))[OPENED_KEY]);
    if (all.some((x) => same(x, o))) return;
    const mine = [...all.filter((x) => x.account === o.account), o].slice(-MOST_OPENED);
    await area.set({ [OPENED_KEY]: [...all.filter((x) => x.account !== o.account), ...mine] });
  });

/**
 * Hands over what is waiting for this account. A note leaves only once `receive` says it has it: if that fails, or the
 * wallet closes in between, it is still here next time. Another account's stays where it is. One page at a time, so two
 * open pages don't both show it.
 */
export const handOverOpened = (
  area: Area,
  account: string,
  receive: (notes: Opened[]) => readonly Opened[],
): Promise<void> =>
  inTurn(OPENED_KEY, async () => {
    const all = listOf((await area.get(OPENED_KEY))[OPENED_KEY]);
    const mine = all.filter((o) => account && o.account === account);
    if (!mine.length) return;
    const got = receive(mine);
    if (got.length) await area.set({ [OPENED_KEY]: all.filter((o) => !got.some((g) => same(g, o))) });
  });

/**
 * Which notes have been said on screen, by list id, and when. Kept beside the waiting notes and not only in the list:
 * the list is in localStorage, and a page in another process can still see it as it was a moment ago.
 */
export const OPENED_SAID_KEY = 'bwx-opened-said-v1';
const MOST_SAID = 500;
const saidOf = (v: unknown): Record<string, number> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : {};

/** Both inside the page lock of whoever says them (openedNotices.ts), so no change comes between them. */
export const readSaid = async (area: Area): Promise<ReadonlySet<string>> =>
  new Set(Object.keys(saidOf((await area.get(OPENED_SAID_KEY))[OPENED_SAID_KEY])));
export const writeSaid = async (area: Area, ids: readonly string[], now = Date.now()): Promise<void> => {
  const all = { ...saidOf((await area.get(OPENED_SAID_KEY))[OPENED_SAID_KEY]) };
  for (const id of ids) all[id] = now;
  const newest = Object.entries(all)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MOST_SAID);
  await area.set({ [OPENED_SAID_KEY]: Object.fromEntries(newest) });
};
