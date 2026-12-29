/**
 * `window.CWI.connectWith({ calls, contacts })`: one card per connect (docs/ONE-SHEET-PERMISSIONS.md). The usual connect
 * line and the wallet's own lines for calls (callSession.ts) and contacts (contactsRead.ts) stand on the same card, each
 * with its own tick. Every line keeps its own rules, its own words and its own grant; only the moment they are asked is
 * shared.
 *
 * - The other lines are prepared first and join the card at the moment its "who you are" line does, so they are on it
 *   from the start. Already connected: they share a card of their own.
 * - "Who you are" refused: nothing is connected, so nothing ticked beside it is stored or remembered as a No. That holds
 *   for everybody waiting for the line: a getContacts() or getCallSession() that shares it hears the same.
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
  /** Takes away this site's leave from the account the call began under, whichever is open by now. */
  drop: (origin: string) => Promise<void>;
  /** Allowed on this card, just now, by this account in this unlock. */
  pressed?: (account: string, session: number) => void;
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
  error: 'Your wallet was locked or changed account while you were connecting. Connect again.',
  code: 'ACCOUNT_CHANGED',
};

/** What everybody waiting for a line hears when "who you are" was not allowed: not that line's own No. */
const NOT_CONNECTED = { failed: { message: 'Not connected', code: 'ERR_PERMISSION_DENIED' } };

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

  // The account and the unlock this call began under: whatever it stores is for these, or it stores nothing.
  const [account, session] = [deps.account(), deps.session()];
  const same = () => deps.account() === account && deps.session() === session;
  /** Where the "who you are" line is: on a card, not needed, or refused before that. */
  let show: (at: 'card' | 'not needed' | 'refused') => void = () => {};
  const shown = new Promise<'card' | 'not needed' | 'refused'>((go) => (show = go));
  let answer: (yes: boolean) => void = () => {};
  const connected = new Promise<boolean>((go) => (answer = go));
  /** Nothing beside "who you are" counts without it, nor after a lock or a switch. */
  const gate = async () =>
    !(await connected) ? NOT_CONNECTED : same() ? null : { failed: { message: CHANGED.error, code: CHANGED.code } };

  const asked = extras.map((extra) => {
    const { deps: line, memory, drop, pressed } = deps.line(extra);
    const open = memory.gate(`${account}\n${originator}`, gate);
    let ready = () => {};
    const waiting = new Promise<void>((go) => (ready = go));
    const allowed = allowSiteRead(
      originator,
      {
        ...line,
        // Pressing Connect is a new question: an earlier Not now in this browser session doesn't answer it. The line is
        // asked for next, or its open sheet is shared.
        denied: async () => {
          ready();
          return false;
        },
        // On the connect card every line that isn't allowed yet is in view, also one that was left unticked before. With no
        // such card, one left unticked a moment ago waits its turn (leftUnticked.ts).
        ask: async (o) => {
          const at = await shown;
          if (at === 'refused') return NOT_CONNECTED;
          const left = at === 'card' ? false : await line.denied(o);
          return left && left !== true ? { failed: left } : line.ask(o);
        },
        noteDenied: async (o) => {
          await line.noteDenied(o);
          if (same()) await drop(o);
        },
        // The line's own grant looks at the account again, with no wait before it stores.
        grant: async (o, expiry, to) => {
          if (!same()) throw new Error(CHANGED.error);
          await line.grant(o, expiry, to);
          // Locked or switched while it was being stored: it is taken back, and nobody pressed anything.
          if (!same()) {
            await drop(o);
            throw new Error(CHANGED.error);
          }
          pressed?.(account, session);
        },
      },
      walletName,
      memory,
    )
      .then(
        (r) => !('success' in r),
        () => false,
      )
      .finally(open);
    void allowed.then(ready);
    return { extra, waiting, allowed };
  });

  await Promise.all(asked.map((x) => x.waiting));
  let publicKey: string;
  try {
    publicKey = await deps.identity(originator, () => show('card'));
  } catch (e) {
    answer(false);
    show('refused');
    throw e;
  }
  answer(true);
  show('not needed');
  const got = await Promise.all(asked.map(async (x) => [x.extra, await x.allowed] as const));
  return same() ? { success: true, data: { publicKey, ...Object.fromEntries(got) } } : CHANGED;
};

/** Something that happened for a site while somebody was listening for it. */
export class SiteSignal {
  private readonly listeners = new Map<string, Set<() => void>>();
  listen(site: string): { happened: () => boolean; stop: () => void } {
    let yes = false;
    const mine = () => (yes = true);
    const all = this.listeners.get(site) ?? new Set();
    this.listeners.set(site, all.add(mine));
    return {
      happened: () => yes,
      stop: () => {
        all.delete(mine);
        if (!all.size && this.listeners.get(site) === all) this.listeners.delete(site);
      },
    };
  }
  happened(site: string): void {
    for (const tell of this.listeners.get(site) ?? []) tell();
  }
}

/**
 * The identity key for one connect. A site the person disconnected gets it only after a yes given now: to the wallet's own
 * permission for the key, when this very call had to ask for that, or to the reconnect sheet. While that sheet is open
 * its answer decides for every call, and nothing is given or recorded before it. A line that was shown is not a yes.
 */
export const keyForConnect = async (d: {
  disconnected: boolean;
  /** Is it still, now? A yes to another call's sheet meanwhile was for the site. */
  still: () => Promise<boolean>;
  /** Asks for the permission when the site hasn't got it; rejects on a No. */
  read: () => Promise<string>;
  /** The person approved that permission while `read` was waiting for it. */
  approved: () => boolean;
  sheetOpen: () => boolean;
  /** The reconnect sheet, one for all calls; rejects on a No, and records a yes itself. */
  ask: () => Promise<void>;
  reconnected: () => Promise<unknown>;
}): Promise<string> => {
  const key = await d.read();
  if (!d.disconnected) return key;
  if (d.approved() && !d.sheetOpen()) await d.reconnected();
  else if (d.sheetOpen() || (await d.still())) await d.ask();
  return key;
};
