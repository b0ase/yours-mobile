/**
 * `window.CWI.connectWith({ calls, contacts })`: one card per connect (docs/ONE-SHEET-PERMISSIONS.md). The usual connect
 * line and the wallet's own lines for calls (callSession.ts) and contacts (contactsRead.ts) stand on the same card, each
 * with its own tick. Every line keeps its own rules, its own words and its own grant; only the moment they are asked is
 * shared.
 *
 * - The other lines are prepared first and join the card at the moment its "who you are" line does, so they are on it
 *   from the start. Already connected: they share a card of their own.
 * - "Who you are" refused: nothing is connected, so nothing ticked beside it is stored or remembered as a No.
 * - A line left unticked still connects. A leave the site had from before is taken away: the card said no.
 * - The wallet locked or on another account since the call came: nothing is stored.
 * - Calls allowed here count as the person's own Allow for the call session that follows (CallSessionMemory.press).
 *
 * Pure over deps.
 */
import { mayAskFor, readConnectWith, type ConnectExtra } from './connectWithAction';
import { allowSiteRead, type SiteReadDeps, type SiteReadMemory } from './siteRead';

export * from './connectWithAction';

export type ConnectLine = {
  deps: Omit<SiteReadDeps<never>, 'read'>;
  memory: SiteReadMemory<never>;
  /** Takes away a leave stored before. */
  drop: (origin: string) => Promise<void>;
  /** Allowed on this card, just now. */
  pressed?: () => void;
};
export type ConnectWithDeps = {
  account: () => string;
  /** Changes with every lock and every switch of account. */
  session: () => number;
  /** The usual connect: resolves with the identity key, rejects on a No. Calls `shown` when its line goes on a card. */
  identity: (origin: string, shown: () => void) => Promise<string>;
  line: (extra: ConnectExtra) => ConnectLine;
};
type Failure = { success: false; error: string; code: string };
export type ConnectWithResult =
  | { success: true; data: { publicKey: string } & Partial<Record<ConnectExtra, boolean>> }
  | Failure;
const CHANGED: Failure = {
  success: false,
  error: 'The wallet was locked or changed. Ask again.',
  code: 'ACCOUNT_CHANGED',
};

/** Rejects when the identity key was refused or could not be asked for: the caller answers it as getPublicKey does. */
export const runConnectWith = async (
  from: { originator?: string; origin?: string; topFrame: boolean },
  params: unknown,
  deps: ConnectWithDeps,
  walletName: string,
): Promise<ConnectWithResult> => {
  const { originator, origin } = from;
  if (!originator || !from.topFrame || !mayAskFor('calls', origin))
    return { success: false, error: 'Only bPhoneX can connect this way', code: 'ORIGIN' };
  const extras = readConnectWith(params);
  if (!extras)
    return { success: false, error: 'Send { calls: true, contacts: true }, or one of them', code: 'INVALID_REQUEST' };

  const [account, session] = [deps.account(), deps.session()];
  const same = () => deps.account() === account && deps.session() === session;
  /** True: the "who you are" line is on a card, or was not needed. False: refused before that. */
  let show: (yes: boolean) => void = () => {};
  const shown = new Promise<boolean>((go) => (show = go));
  let answer: (yes: boolean) => void = () => {};
  const connected = new Promise<boolean>((go) => (answer = go));

  const asked = extras.map((extra) => {
    const { deps: line, memory, drop, pressed } = deps.line(extra);
    let ready = () => {};
    const waiting = new Promise<void>((go) => (ready = go));
    const allowed = allowSiteRead(
      originator,
      {
        ...line,
        // Pressing Connect is a new question: an earlier Not now in this browser session doesn't answer it. A line left
        // unticked a moment ago does (leftUnticked.ts).
        denied: async (o) => {
          const no = await line.denied(o);
          return no === true ? false : no;
        },
        ask: async (o) => {
          ready();
          return (await shown) ? line.ask(o) : false;
        },
        noteDenied: async (o) => {
          if (!(await connected) || !same()) return;
          await line.noteDenied(o);
          await drop(o);
        },
        // The line's own grant looks at the account again, with no wait before it stores.
        grant: async (o, expiry, to) => {
          if (!(await connected) || !same()) throw new Error(CHANGED.error);
          await line.grant(o, expiry, to);
          pressed?.();
        },
      },
      walletName,
      memory,
    ).then(
      (r) => !('success' in r),
      () => false,
    );
    void allowed.then(ready);
    return { extra, waiting, allowed };
  });

  await Promise.all(asked.map((x) => x.waiting));
  let publicKey: string;
  try {
    publicKey = await deps.identity(originator, () => show(true));
  } catch (e) {
    answer(false);
    show(false);
    throw e;
  }
  answer(true);
  show(true);
  const got = await Promise.all(asked.map(async (x) => [x.extra, await x.allowed] as const));
  return same() ? { success: true, data: { publicKey, ...Object.fromEntries(got) } } : CHANGED;
};
