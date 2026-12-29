/**
 * `window.CWI.getContacts({ since })` and `saveContact({ name, … })` (29 Dec 2026): our own apps, bMailX, bPhoneX, bCalX
 * and bDriveX, use the wallet's address book.
 *
 * getContacts is read only, with the same flow as the other read-only calls (services/siteRead.ts): one line, never
 * pre-ticked, remembered for that site and account, removed by Disconnect and Forget site. Nothing is cached: the book is
 * read from the device each time, so somebody blocked or removed is gone from the next answer.
 *
 * What the wallet page left for the apps (mobile/book/appBook.ts) is all there is to read. A $name or paymail is given as
 * theirs only when it was looked up lately and is that contact's key; so is their identity key.
 *
 * saveContact asks every time, on a sheet of its own that shows every field that will be written. It stores no grant. It
 * can only add somebody or fill what is empty, so there is nothing an app can change, remove or trust with it.
 */
import {
  contactsSince,
  knownIn,
  namesToCheck,
  noteProofs,
  planSave,
  queueSave,
  readAppBook,
  type AppBook,
  type AppContacts,
  type Saved,
} from '../mobile/book/appBook';
import { provenLabel } from '../mobile/chat/contacts';
import {
  contactSaveSheet,
  isContactsOrigin,
  readContactsRequest,
  readContactToSave,
  type ContactSaveSheet,
} from './contactsAction';
import { SiteReadMemory, runSiteRead, type SiteReadAnswer, type SiteReadDeps } from './siteRead';

export * from './contactsAction';
export { CONTACTS_READ_BASKET } from './reservedBaskets';

type From = { originator?: string; origin?: string; topFrame: boolean };
type Failure = { success: false; error: string; code: string };
const WRONG_SITE: Failure = { success: false, error: 'Only our own apps can use your contacts', code: 'ORIGIN' };
const SWITCHED: Failure = { success: false, error: 'The account changed. Ask again.', code: 'ACCOUNT_CHANGED' };
const allowed = (from: From): from is From & { originator: string } =>
  !!from.originator && from.topFrame && isContactsOrigin(from.origin);

/* ── Whose a name is ─────────────────────────────────────────────────────────────────── */

const AT_ONCE = 6;
const PER_RUN = 240;
/** A name that could not be looked up is left alone this long. */
const RETRY_MS = 5 * 60_000;
/** An answer waits this long for names; the rest come with a later one. */
export const NAMES_WAIT_MS = 3000;

/** Looks up the names on the contacts, a few at a time and one run at a time (`keyOf`: calls/peer.ts resolveCallee). */
export class NameChecks {
  private running: Promise<void> | null = null;
  private readonly failed = new Map<string, number>();
  constructor(
    private readonly keyOf: (label: string) => Promise<string>,
    private readonly note: (found: Record<string, boolean>) => Promise<void> = noteProofs,
    private readonly now: () => number = Date.now,
  ) {}
  due(m: AppBook) {
    const now = this.now();
    return namesToCheck(m, now).filter(({ label, key }) => {
      const at = this.failed.get(provenLabel(label, key));
      return at === undefined || now - at >= RETRY_MS;
    });
  }
  run(m: AppBook): Promise<void> {
    const todo = this.due(m).slice(0, PER_RUN);
    if (!this.running && todo.length)
      this.running = this.look(todo)
        .catch((e) => console.warn('[contacts] names not checked', e))
        .finally(() => (this.running = null));
    return this.running ?? Promise.resolve();
  }
  private async look(todo: { label: string; key: string }[]) {
    for (let i = 0; i < todo.length; i += AT_ONCE * 4) {
      const found: Record<string, boolean> = {};
      const batch = todo.slice(i, i + AT_ONCE * 4);
      await Promise.all(
        Array.from({ length: AT_ONCE }, async () => {
          for (let x = batch.shift(); x; x = batch.shift()) {
            const k = provenLabel(x.label, x.key);
            try {
              found[k] = (await this.keyOf(x.label.trim())).toLowerCase() === x.key;
              this.failed.delete(k);
            } catch {
              this.failed.set(k, this.now());
            }
          }
        }),
      );
      await this.note(found);
    }
  }
}

/* ── getContacts ─────────────────────────────────────────────────────────────────────── */

type Read = { me: string; book: AppBook | null };
export class ContactsReadMemory extends SiteReadMemory<Read> {
  constructor() {
    super(0);
  }
}
export type ContactsReadDeps = Omit<SiteReadDeps<Read>, 'read'> & {
  /** The identity key of the account that is open now: the one the grant is for. */
  owner: () => string;
  book?: (me: string) => Promise<AppBook | null>;
  names: Pick<NameChecks, 'due' | 'run'>;
};
export type ContactsReadResult = { success: true; data: AppContacts } | Failure;

const NOT_READY: Omit<AppContacts, 'me'> = { contacts: [], removed: [], upTo: 0, total: 0, notReady: true };

/** `from`: where Chrome says the call came from (its origin, and whether it is the page itself, not a frame). */
export const runContactsRead = async (
  from: From,
  params: unknown,
  deps: ContactsReadDeps,
  walletName: string,
  memory: ContactsReadMemory,
): Promise<ContactsReadResult> => {
  // Before any sheet: no other site can even make the wallet ask.
  if (!allowed(from)) return WRONG_SITE;
  const since = readContactsRequest(params);
  if (since === null)
    return {
      success: false,
      error: 'Send { since: a time from an earlier answer } or nothing',
      code: 'INVALID_REQUEST',
    };
  const { owner, names, book = readAppBook, ...flow } = deps;
  const mine = owner();
  const read = async (): Promise<Read> => {
    const me = owner();
    const first = await book(me);
    if (!first || !names.due(first).length) return { me, book: first };
    await Promise.race([names.run(first), new Promise((go) => setTimeout(go, NAMES_WAIT_MS))]);
    return { me, book: await book(me) };
  };
  const answer = async ({ me, book: b }: Read): Promise<AppContacts> =>
    b
      ? { me, ...contactsSince(b, since), ...(names.due(b).length ? { checking: true as const } : {}) }
      : { me, ...NOT_READY };
  const r = await runSiteRead(from.originator, { ...flow, read }, walletName, memory, (v) => v, answer);
  // The contacts are those of the account that was asked about, whatever was switched while they were read.
  return r.success && r.data.me !== mine ? SWITCHED : r;
};

/* ── saveContact ─────────────────────────────────────────────────────────────────────── */

export const SAVES_PER_WINDOW = 10;
export const SAVES_WINDOW_MS = 10 * 60_000;
/** How often an app may ask to save: one sheet at a time, and so many in a while. Kept over a worker restart. */
export class SaveLimit {
  private readonly open = new Set<string>();
  constructor(
    private readonly store: { load: () => Promise<unknown>; save: (v: Record<string, number[]>) => Promise<void> },
    private readonly now: () => number = Date.now,
  ) {}
  /** True when it may ask now; it then has to say when that is over. */
  async start(site: string): Promise<boolean> {
    if (this.open.has(site)) return false;
    this.open.add(site);
    const v = await this.store.load().catch(() => null);
    const all = v && typeof v === 'object' ? (v as Record<string, number[]>) : {};
    const now = this.now();
    const lately = (Array.isArray(all[site]) ? all[site] : []).filter((t) => t <= now && now - t < SAVES_WINDOW_MS);
    if (lately.length >= SAVES_PER_WINDOW) {
      this.open.delete(site);
      return false;
    }
    await this.store.save({ ...all, [site]: [...lately, now] }).catch(() => undefined);
    return true;
  }
  end(site: string) {
    this.open.delete(site);
  }
}

export type ContactSaveDeps = Pick<SiteReadDeps<unknown>, 'locked' | 'account' | 'session' | 'blocked'> & {
  owner: () => string;
  /** Shows the sheet; every call its own. */
  ask: (origin: string, sheet: ContactSaveSheet) => Promise<SiteReadAnswer>;
  book?: (me: string) => Promise<AppBook | null>;
  queue?: (s: Saved) => Promise<void>;
};
export type ContactSaveResult = { success: true; data: { saved: true; me: string } } | Failure;

/** `memory`: getContacts' own, which knows when the site was disconnected. */
export const runContactSave = async (
  from: From,
  params: unknown,
  deps: ContactSaveDeps,
  walletName: string,
  limit: SaveLimit,
  memory: Pick<ContactsReadMemory, 'mark' | 'forgottenSince'>,
): Promise<ContactSaveResult> => {
  if (!allowed(from)) return WRONG_SITE;
  const origin = from.originator;
  const want = readContactToSave(params);
  if (!want)
    return {
      success: false,
      error: 'Send { name, handle?, paymail?, email?, phone? } and nothing else',
      code: 'INVALID_REQUEST',
    };
  const { owner, book = readAppBook, queue = queueSave } = deps;
  const locked: Failure = { success: false, error: `Unlock ${walletName} first`, code: 'LOCKED' };
  const blocked: Failure = { success: false, error: 'This site is blocked', code: 'ERR_PERMISSION_DENIED' };
  let started = '';
  try {
    if (await deps.locked()) return locked;
    if (await deps.blocked(origin)) return blocked;
    const [account, me, session, mark] = [deps.account(), owner(), deps.session?.(), memory.mark()];
    const b = await book(me);
    if (!b) return { success: false, error: `Open ${walletName} once, then save the contact again`, code: 'NOT_READY' };
    const site = `${account}\n${origin}`;
    if (!(await limit.start(site)))
      return { success: false, error: 'Too many contacts to save at once. Try again later', code: 'RATE_LIMITED' };
    started = site;
    const { name, ...fields } = want;
    const plan = planSave(knownIn(b), fields);
    const answer = await deps.ask(origin, contactSaveSheet(name, plan.fields, plan.to?.name ?? null));
    if (!answer) return { success: false, error: 'Declined', code: 'ERR_PERMISSION_DENIED' };
    if ('failed' in answer) return { success: false, error: answer.failed.message, code: answer.failed.code };
    // The yes was about this account, and this site as it was then.
    if (deps.account() !== account) return SWITCHED;
    if (await deps.locked()) return locked;
    if (await deps.blocked(origin)) return blocked;
    if (deps.account() !== account || owner() !== me || deps.session?.() !== session) return SWITCHED;
    if (memory.forgottenSince(mark, origin))
      return { success: false, error: 'The site was disconnected', code: 'ERR_PERMISSION_DENIED' };
    await queue({
      id: crypto.randomUUID(),
      me: me.toLowerCase(),
      at: Date.now(),
      name: plan.to?.name ?? name,
      to: plan.to?.id ?? null,
      fields: plan.fields,
    });
    return { success: true, data: { saved: true, me } };
  } catch (e) {
    if (await deps.locked().catch(() => false)) return locked;
    return { success: false, error: e instanceof Error ? e.message : String(e), code: 'ERROR' };
  } finally {
    if (started) limit.end(started);
  }
};
