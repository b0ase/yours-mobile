/**
 * `window.CWI.getMail({ skip })` (29 Dec 2026): bMailX, our own mail app at app.bmailx.com, shows the letters sent to
 * this wallet.
 *
 * The wallet fetches and opens the letters itself and hands over plain text. The app never gets the mail keys
 * ([2,'bmail'] stays reserved) nor a sign-in to the mail server (ownBackendKeys.ts still refuses every site): with those
 * it could write, delete and take in postage as the person, and the wallet would have to ask once per sender.
 *
 * Read only: nothing is acknowledged (the wallet's own mailbox still gets every letter) and no stamp is taken in.
 * `stampClaimedSats` is the sender's claim: the network is not asked, and a made-up payment reads the same as a real one.
 * Only `stampReceived` says the wallet took that stamp in, for that letter.
 *
 * The box is listed once and paged by envelope; only the letters of the page asked for are opened.
 *
 * Same flow as the other read-only calls (services/siteRead.ts): one line, never pre-ticked, remembered for that site and
 * account, removed by Disconnect and Forget site. Pure over sources: unit-tested in mailRead.test.ts.
 */
import type { Envelope, Sealed } from '../mobile/bmail/envelope';
import { stampOutpoint } from '../mobile/bmail/store';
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
  /** What the sender says the stamp is worth; 0 when the wallet knows it paid for something else. Not money received. */
  stampClaimedSats: number;
  /** The wallet has taken this stamp in, for this very letter: it is real. */
  stampReceived?: true;
  /** The letter also carries something only the wallet can show (a document, an NFT, an offer, a note). */
  more?: true;
  /** The wallet could not open it: subject and body are empty. */
  unreadable?: true;
};
export type Mailbox = {
  me: string;
  letters: MailLetter[];
  total: number;
  /** The wallet can't tell yet whom the person blocked, so their letters may be here. Otherwise they are left out. */
  blockedUnknown?: true;
};

export type MailSources = {
  me: () => Promise<string>;
  /** Every letter in the box addressed to `me`, sealed, in the order the mail server has them. */
  list: (me: string) => Promise<Envelope[]>;
  /** What its stamp says, and whether the wallet took it in for this letter (bmail/client.ts stampClaim). */
  stamp: (env: Envelope) => Promise<{ sats: number; received?: true }>;
  open: (env: Envelope) => Promise<Sealed>;
  /** The senders the person blocked, or null when that is not known here. */
  blocked: (me: string) => Promise<ReadonlySet<string> | null>;
};
/** The box as kept for a moment: every envelope, and the letters opened so far. Never leaves the wallet. */
export type MailBox = {
  me: string;
  /** Newest first, each letter once. */
  envs: Envelope[];
  /** A payment shown by several letters of one sender counts for the first the server got: payment → letter id. */
  stamps: ReadonlyMap<string, string>;
  opened: Map<string, Promise<MailLetter>>;
};

/** The box stays in memory this long, so an app that asks page by page doesn't fetch the whole box for each page. */
export const MAIL_CACHE_MS = 30_000;
export class MailReadMemory extends SiteReadMemory<MailBox> {
  constructor() {
    super(MAIL_CACHE_MS);
  }
}

const EXTRAS = ['agreement', 'ordinal', 'offer', 'note', 'wage'] as const;

const claimOf = (env: Envelope) => env.postage && `${env.from} ${stampOutpoint(env.postage)}`.toLowerCase();

/** The whole box, listed only: nothing is opened and no stamp is looked at. */
export const listMailbox = async (src: Pick<MailSources, 'me' | 'list'>): Promise<MailBox> => {
  const me = await src.me();
  const once = new Map<string, Envelope>();
  const stamps = new Map<string, string>();
  for (const env of await src.list(me)) {
    if (once.has(env.id)) continue;
    once.set(env.id, env);
    const claim = claimOf(env);
    if (claim && !stamps.has(claim)) stamps.set(claim, env.id);
  }
  return { me, envs: [...once.values()].sort((a, z) => z.at - a.at), stamps, opened: new Map() };
};

/** One letter for the app, from its known fields only: no envelope, payment or attached part rides out. */
const readLetter = async (box: MailBox, env: Envelope, src: MailSources): Promise<MailLetter> => {
  const stamp = env.postage ? await src.stamp(env) : { sats: 0 };
  const repeat = !stamp.received && !!env.postage && box.stamps.get(claimOf(env) as string) !== env.id;
  const letter = {
    id: env.id,
    from: env.from,
    at: env.at,
    subject: '',
    body: '',
    ...(env.inReplyTo ? { inReplyTo: env.inReplyTo } : {}),
    stampClaimedSats: repeat ? 0 : stamp.sats,
    ...(stamp.received ? { stampReceived: true as const } : {}),
  };
  const s = await src.open(env).catch(() => null);
  if (!s) {
    box.opened.delete(env.id); // asked again next time: the wallet may only have been busy
    return { ...letter, unreadable: true };
  }
  const more = EXTRAS.some((k) => s[k] !== undefined);
  return { ...letter, subject: s.subject, body: s.body, ...(more ? { more: true as const } : {}) };
};

/** One answer: the newest letters the app doesn't have yet, up to the limits, and only those are opened. */
export const mailPage = async (box: MailBox, skip: readonly string[], src: MailSources): Promise<Mailbox> => {
  const have = new Set(skip);
  const blocked = await src.blocked(box.me);
  const envs = blocked ? box.envs.filter((e) => !blocked.has(e.from)) : box.envs;
  const letters: MailLetter[] = [];
  let chars = 0;
  for (const env of envs) {
    if (have.has(env.id)) continue;
    if (letters.length >= MAIL_LETTERS_MAX) break;
    let one = box.opened.get(env.id);
    if (!one) {
      one = readLetter(box, env, src);
      box.opened.set(env.id, one);
      one.catch(() => box.opened.delete(env.id));
    }
    const l = await one;
    chars += l.subject.length + l.body.length;
    if (letters.length && chars > MAIL_CHARS_MAX) break;
    letters.push(l);
  }
  return { me: box.me, letters, total: envs.length, ...(blocked ? {} : { blockedUnknown: true as const }) };
};

export type MailReadDeps = Omit<SiteReadDeps<MailBox>, 'read'> & {
  sources: () => Promise<MailSources>;
  /** The identity key of the account that is open now: the one the grant is for. */
  owner: () => string;
};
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
  const { sources, owner, ...flow } = deps;
  const mine = owner();
  const read = async () => listMailbox(await sources());
  const page = async (box: MailBox) => mailPage(box, skip, await sources());
  const r = await runSiteRead(from.originator, { ...flow, read }, walletName, memory, (box) => box, page);
  // The letters are those of the account that was asked about, whatever was switched while they were read.
  if (r.success && r.data.me !== mine)
    return { success: false, error: 'The account changed. Ask again.', code: 'ACCOUNT_CHANGED' };
  return r;
};
