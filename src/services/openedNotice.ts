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
/** Most kept waiting for one account. */
const MOST = 20;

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

export const noteOpened = (area: Area, o: Opened): Promise<void> =>
  inTurn(OPENED_KEY, async () => {
    const all = listOf((await area.get(OPENED_KEY))[OPENED_KEY]);
    const mine = [...all.filter((x) => x.account === o.account), o].slice(-MOST);
    await area.set({ [OPENED_KEY]: [...all.filter((x) => x.account !== o.account), ...mine] });
  });

/** What is waiting for this account; it is not kept once taken. Another account's stays where it is, for that account. */
export const takeOpened = (area: Area, account: string): Promise<Opened[]> =>
  inTurn(OPENED_KEY, async () => {
    const all = listOf((await area.get(OPENED_KEY))[OPENED_KEY]);
    const mine = all.filter((o) => account && o.account === account);
    if (mine.length) await area.set({ [OPENED_KEY]: all.filter((o) => o.account !== account) });
    return mine;
  });
