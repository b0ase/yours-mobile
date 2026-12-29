/**
 * `window.CWI.getMail({ skip })` (29 Dec 2026): bMailX, our own mail app at app.bmailx.com, shows the letters sent to
 * this wallet.
 *
 * The wallet fetches and opens the letters itself and hands over plain text. The app never gets the mail keys
 * ([2,'bmail'] stays reserved) nor a sign-in to the mail server (ownBackendKeys.ts still refuses every site): with those
 * it could write, delete and take in postage as the person, and the wallet would have to ask once per sender.
 *
 * Read only: nothing is acknowledged (the wallet's own mailbox still gets every letter) and no stamp is taken in, so
 * `stampSats` is what the letter carries, checked against the key it pays, not money received.
 *
 * Same flow as the other read-only calls (services/siteRead.ts): one line, never pre-ticked, remembered for that site and
 * account, removed by Disconnect and Forget site. Pure over sources: unit-tested in mailRead.test.ts.
 */
import type { Envelope, Sealed } from '../mobile/bmail/envelope';
import { MAIL_CHARS_MAX, MAIL_LETTERS_MAX, isMailReadOrigin, readMailRequest } from './mailReadAction';
import { SiteReadMemory, runSiteRead, type SiteReadDeps } from './siteRead';

export * from './mailReadAction';
export { MAIL_READ_BASKET } from './reservedBaskets';

export type MailLetter = {
  id: string;
  /** The sender's identity key: the mail server checked it was theirs when they sent it. */
  from: string;
  /** Unix ms, as the sender claims. */
  at: number;
  subject: string;
  body: string;
  inReplyTo?: string;
  stampSats: number;
  /** The letter also carries something only the wallet can show (a document, an NFT, an offer, a note). */
  more?: true;
  /** The wallet could not open it: subject and body are empty. */
  unreadable?: true;
};
export type Mailbox = { me: string; letters: MailLetter[]; total: number };

export type MailSources = {
  me: () => Promise<string>;
  /** Every letter in the box addressed to `me`, with its checked stamp (bmail/client.ts peekMail). */
  list: (me: string) => Promise<{ env: Envelope; sats: number }[]>;
  open: (env: Envelope) => Promise<Sealed>;
};

/** Letters stay in memory this long, so an app that asks page by page doesn't fetch the whole box for each page. */
export const MAIL_CACHE_MS = 30_000;
export class MailReadMemory extends SiteReadMemory<Mailbox> {
  constructor() {
    super(MAIL_CACHE_MS);
  }
}

const EXTRAS = ['agreement', 'ordinal', 'offer', 'note', 'wage'] as const;

/** The whole box, newest first, each letter once. */
export const readMailbox = async (src: MailSources): Promise<Mailbox> => {
  const me = await src.me();
  const once = new Map<string, { env: Envelope; sats: number }>();
  for (const m of await src.list(me)) if (!once.has(m.env.id)) once.set(m.env.id, m);
  const letters: MailLetter[] = [];
  for (const { env, sats } of [...once.values()].sort((a, z) => z.env.at - a.env.at)) {
    const head = {
      id: env.id,
      from: env.from,
      at: env.at,
      ...(env.inReplyTo ? { inReplyTo: env.inReplyTo } : {}),
      stampSats: sats,
    };
    try {
      const s = await src.open(env);
      letters.push({
        ...head,
        subject: s.subject,
        body: s.body,
        ...(EXTRAS.some((k) => s[k] !== undefined) ? { more: true as const } : {}),
      });
    } catch {
      letters.push({ ...head, subject: '', body: '', unreadable: true });
    }
  }
  return { me, letters, total: letters.length };
};

/** One answer: the newest letters the app doesn't have yet, up to the limits. `total` counts the whole box. */
export const mailPage = (box: Mailbox, skip: readonly string[]): Mailbox => {
  const have = new Set(skip);
  const letters: MailLetter[] = [];
  let chars = 0;
  for (const l of box.letters) {
    if (have.has(l.id)) continue;
    chars += l.subject.length + l.body.length;
    if (letters.length >= MAIL_LETTERS_MAX || (letters.length && chars > MAIL_CHARS_MAX)) break;
    letters.push(l);
  }
  return { me: box.me, letters, total: box.total };
};

/** Rebuilt from its known fields, so nothing else a reader returns rides out. */
const publicMail = (b: Mailbox): Mailbox => ({
  me: b.me,
  total: b.total,
  letters: b.letters.map((l) => ({
    id: l.id,
    from: l.from,
    at: l.at,
    subject: l.subject,
    body: l.body,
    ...(l.inReplyTo ? { inReplyTo: l.inReplyTo } : {}),
    stampSats: l.stampSats,
    ...(l.more ? { more: true as const } : {}),
    ...(l.unreadable ? { unreadable: true as const } : {}),
  })),
});

export type MailReadDeps = Omit<SiteReadDeps<Mailbox>, 'read'> & { sources: () => Promise<MailSources> };
export type MailReadResult = { success: true; data: Mailbox } | { success: false; error: string; code: string };

/** `from`: where Chrome says the call came from (its origin, and whether it is the page itself, not a frame). */
export const runMailRead = async (
  from: { originator?: string; origin?: string; topFrame: boolean },
  params: unknown,
  deps: MailReadDeps,
  walletName: string,
  memory: MailReadMemory,
): Promise<MailReadResult> => {
  // Before any sheet: no other site can even make the wallet ask.
  if (!from.originator || !from.topFrame || !isMailReadOrigin(from.origin))
    return { success: false, error: 'Only bMailX can read your mail', code: 'ORIGIN' };
  const skip = readMailRequest(params);
  if (!skip) return { success: false, error: 'Send { skip: [letter ids] } or nothing', code: 'INVALID_REQUEST' };
  const { sources, ...flow } = deps;
  const read = async () => readMailbox(await sources());
  const r = await runSiteRead(from.originator, { ...flow, read }, walletName, memory, publicMail);
  return r.success ? { success: true, data: mailPage(r.data, skip) } : r;
};
