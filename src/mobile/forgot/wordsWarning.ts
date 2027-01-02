/**
 * The words on every screen that is about to remove a wallet or an account: what its 12 words would find again, what
 * they may not, and what to do first. Text only; services/wordsCheck.ts has the answer it reads from, and
 * WordsWarningView.tsx draws it in this order: title, what to do first, amounts, details.
 *
 * ⚠ The 12 words are never called a full backup here, and anything that isn't known is said to be at risk.
 */
import type { Outside, OutsideKind } from '../../services/outsideItems';
import type { Unchecked } from '../../services/wordsAnswer';
import type { Pile, WordsSummary } from '../../services/wordsCheck';

/**
 * `unreadable`: the check failed or ran out of time. `locked`: the password is forgotten, so nothing can be read.
 * `closed`: an account that isn't the open one, and wasn't checked lately.
 */
export type WordsAnswer =
  | { kind: 'checked'; summary: WordsSummary; unchecked: Unchecked[] }
  | { kind: 'unreadable' }
  | { kind: 'locked' }
  | { kind: 'closed'; name: string };

/** One account that goes with the wallet. */
export type AccountLine = { name: string; kind: 'account' | 'agent' | 'pot'; checked: boolean };

export type Go = 'backup-file' | 'check-again' | 'open-account' | 'passkey' | 'save-sealed';
export type Warning = {
  /** The account it describes (its identity address), or 'wallet'. A yes to it counts for nothing else. */
  about?: string;
  /** It says what was found at one moment, so it is asked again before it is acted on much later. */
  ages?: boolean;
  tone: 'ok' | 'risk';
  title: string;
  /** What to do before removing anything, the most useful first. Shown right under the title. */
  first: { title: string; text: string; go?: Go }[];
  /** What is there, in groups, the worst first. */
  groups: { title: string; lines: string[] }[];
  /** Behind "What does this mean?". */
  details: string[];
  /** What has to be typed before the remove button works, and why. */
  type: { exact: string; label: string } | null;
};

/** How a token's amount is written ("1,200 ABC"); undefined when its details aren't known here. */
export type TokenText = (id: string, amount: string) => string | undefined;
export type WarningContext = {
  /** The account this is about (its identity address), or 'wallet' for everything on this device. */
  about?: string;
  token?: TokenText;
  /** An amount in the person's own money ("£8"), or undefined when there is no price. Never a guess. */
  money?: (sats: number) => string | undefined;
  /** Every account that goes, when the whole wallet does. Empty: one account is removed and the others stay. */
  accounts?: AccountLine[];
  /** This browser's wallet opens with a passkey. */
  passkey?: boolean;
  /** Copies of 12 words sealed with a passkey and kept on this device. They go with the wallet. */
  sealed?: number;
  /** There are other accounts on this device, and they stay. */
  othersStay?: boolean;
  now?: number;
};

export const bsvText = (sats: number): string => {
  const [whole, part] = (sats / 1e8).toFixed(8).split('.');
  const rest = part.replace(/0+$/, '');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${rest ? `.${rest}` : ''} BSV`;
};
const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The person's own money first, then the exact BSV. */
const amount = (sats: number, c: WarningContext) => {
  const own = c.money?.(sats);
  return own ? `about ${own} (${bsvText(sats)})` : bsvText(sats);
};
const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const pileLines = (p: Pile, c: WarningContext): string[] => {
  const tokens = Object.entries(p.tokens);
  const named = tokens.flatMap(([id, amt]) => c.token?.(id, amt) ?? []);
  const unnamed = tokens.length - named.length;
  return [
    ...(p.sats ? [upper(amount(p.sats, c))] : []),
    ...(p.locks ? [`${some(p.locks, 'time lock')} holding ${amount(p.lockSats, c)}`] : []),
    ...named,
    ...(unnamed ? [some(unnamed, 'other token', 'other kinds of token')] : []),
    ...(p.collectibles ? [some(p.collectibles, 'collectible')] : []),
    ...(p.names ? [some(p.names, 'name')] : []),
    ...(p.other ? [some(p.other, 'item kept for an app', 'items kept for apps')] : []),
  ];
};

const OUTSIDE: Record<OutsideKind, (n: number) => string> = {
  mnee: (n) => `${n.toLocaleString('en-US', { maximumFractionDigits: 5 })} MNEE`,
  'token-lock': (n) => some(n, 'token lock'),
  inheritance: (n) => some(n, 'inheritance plan'),
  listing: (n) => `${some(n, 'token offer')} still open`,
  listening: (n) => `Money left in ${some(n, 'listening session')}`,
  launch: (n) => `Locked coins of ${some(n, 'token')} you launched`,
  invite: (n) => `Paid invites in ${some(n, 'room')}`,
};
const outsideLines = (o: Outside[]) => o.map((x) => OUTSIDE[x.kind](x.count));

const ago = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? some(m, 'minute') : some(Math.round(m / 60), 'hour');
};
const uncheckedLine = (u: Unchecked, now: number): string => {
  if (u.what === 'name-payments')
    return u.count
      ? `${some(u.count, 'payment')} to your name still on the way in`
      : 'Payments to your name that may be on the way in';
  if (u.what === 'deals')
    return u.found ? 'A shared deal or plan made with this account' : 'Whether a shared deal or plan is open';
  if (u.what === 'backup') return 'What the online backup holds: it didn’t answer';
  return `Anything since this account was checked, ${ago(now - u.at)} ago`;
};

const KIND: Record<AccountLine['kind'], string> = { account: '', agent: ', agent account', pot: ', pot' };
const accountsGroup = (c: WarningContext) =>
  (c.accounts?.length ?? 0) > 1
    ? [
        {
          title: 'Every account here goes, and each has its own 12 words',
          lines: c.accounts!.map((a) => `${a.name}${KIND[a.kind]}: ${a.checked ? 'checked' : 'not checked'}`),
        },
      ]
    : [];

const DEVICE_ONLY = 'Notes, saved apps, drafts and settings kept only on this device go too.';
const OTHERS_STAY = 'Your other accounts stay on this device.';
const FILE_DETAIL =
  'A backup file holds the records your words can’t replace. You open it with the password you save it with. An old file doesn’t know about newer payments, so save a new one.';
const FILE = { title: 'Save a backup file', text: 'It keeps what your words can’t.', go: 'backup-file' as const };
const RECOVER = {
  title: 'On the new device, run Recover change',
  text: 'After you type your words: Settings › Troubleshooting › Recover change from my 12 words. Some of your money only comes back after that.',
};
const RECOVER_MAYBE =
  'If you bring this account back with its words, also run Settings › Troubleshooting › Recover change from my 12 words on the new device. Some money may only come back after that.';
/** Said behind every answer that was worked out: nothing on this device knows of these. */
const UNSEEN =
  'We can’t see everything: payments still waiting in the message box, or an escrow or shared deal that only the other side has paid into.';
const BLIND = { exact: 'REMOVE', label: 'Type REMOVE to remove it without knowing what you could lose' };

const unreadable = (c: WarningContext): Warning => ({
  tone: 'risk',
  title: 'We couldn’t check what your 12 words find',
  first: [{ title: 'Check again', text: 'Stay online while it checks.', go: 'check-again' }, FILE],
  groups: [{ title: 'Not known', lines: ['Treat everything here as at risk'] }, ...accountsGroup(c)],
  details: [RECOVER_MAYBE, FILE_DETAIL, DEVICE_ONLY, ...(c.othersStay ? [OTHERS_STAY] : [])],
  type: BLIND,
});

/** A wallet made with a passkey never had a password, and its 12 words may never have been written down. */
const sealedCopy = (n: number) =>
  n === 1 ? 'The sealed copy of your 12 words on this device' : `The ${n} sealed copies of 12 words on this device`;
const locked = (c: WarningContext): Warning => ({
  tone: 'risk',
  title: c.passkey
    ? 'Open this wallet with your passkey instead'
    : c.sealed
      ? 'Your passkey can still open your 12 words'
      : 'Your 12 words may not find everything in this wallet',
  first: [
    ...(c.passkey
      ? [
          {
            title: 'Use your passkey',
            text: 'Face ID, fingerprint or your device PIN opens this wallet. You don’t need a password.',
            go: 'passkey' as const,
          },
        ]
      : []),
    ...(c.sealed
      ? [
          {
            title: 'Save the sealed copy of your words',
            text: 'Only your passkey opens it, under Restore with a passkey.',
            go: 'save-sealed' as const,
          },
        ]
      : []),
    ...(c.passkey
      ? []
      : [
          { title: 'Try the password again', text: 'Check capitals and the keyboard language.' },
          { title: 'Try Face ID, fingerprint or your passkey', text: 'It opens the wallet without the password.' },
        ]),
    { title: 'See if it is open on another device', text: 'If it is, save a backup file there.' },
  ],
  groups: [
    ...(c.sealed
      ? [
          {
            title: 'Goes with the wallet',
            lines: [`${sealedCopy(c.sealed)}, which your passkey opens`],
          },
        ]
      : []),
    { title: 'Not known', lines: ['The wallet is locked, so we can’t see what you could lose'] },
    ...accountsGroup(c),
  ],
  details: [
    'Payments to your name, change from older payments, tokens and collectibles often need this wallet’s own records, not only the words.',
    RECOVER_MAYBE,
    DEVICE_ONLY,
  ],
  type: c.sealed
    ? { exact: 'REMOVE', label: 'Type REMOVE only if you have your 12 words written down: the sealed copy goes too' }
    : BLIND,
});

const closed = (name: string): Warning => ({
  tone: 'risk',
  title: `We can’t see what is in ${name}`,
  first: [
    { title: 'Open it first', text: 'Then press Delete Account there to see what its words find.', go: 'open-account' },
    FILE,
  ],
  groups: [{ title: 'Not known', lines: ['Only the open account can be checked'] }],
  details: [
    `${name} has its own 12 words. The words of another account don’t open it.`,
    RECOVER_MAYBE,
    FILE_DETAIL,
    DEVICE_ONLY,
    OTHERS_STAY,
  ],
  type: BLIND,
});

export const wordsWarning = (a: WordsAnswer, c: WarningContext = {}): Warning => ({ ...said(a, c), about: c.about });

function said(a: WordsAnswer, c: WarningContext): Warning {
  if (a.kind === 'unreadable') return unreadable(c);
  if (a.kind === 'locked') return locked(c);
  if (a.kind === 'closed') return closed(a.name);
  const s = a.summary;
  if (!s.outside) return unreadable(c); // nobody looked at what is outside the list of coins
  const missing = pileLines(s.alone.missing, c);
  const unsure = pileLines(s.unsure, c);
  const outside = outsideLines(s.outside);
  const found = pileLines(s.alone.found, c);
  const held = pileLines(s.backup, c);
  const unchecked = a.unchecked.map((u) => uncheckedLine(u, c.now ?? Date.now()));
  const risks = missing.length + unsure.length + outside.length;
  const atRisk = s.alone.missing.sats + s.alone.missing.lockSats + s.unsure.sats + s.unsure.lockSats;
  const several = (c.accounts?.length ?? 0) > 1 || !!c.othersStay;
  const group = (title: string, lines: string[]) => (lines.length ? [{ title, lines }] : []);
  const findable = group('Your 12 words should find', found);
  const recover = s.needsRecoverChange ? [RECOVER] : [];
  const details = [
    ...(held.length
      ? [
          `1Sat’s online backup has the records for ${held.join(', ')}. It is another company’s server, so don’t rely on it alone.`,
        ]
      : []),
    ...(s.indexes.length
      ? [`The search uses ${s.indexes.join(' and ')}, which list what is on the blockchain. They aren’t ours.`]
      : []),
    UNSEEN,
    ...(risks || unchecked.length ? [FILE_DETAIL] : []),
    DEVICE_ONLY,
    ...(c.othersStay ? [OTHERS_STAY] : []),
  ];

  // The only answer that needs nothing typed: one account, all of it found, and every question answered.
  if (s.safe && !unchecked.length && !several)
    return {
      tone: 'ok',
      ages: true,
      title: found.length
        ? 'Your 12 words should find all the money we can see in this account'
        : 'We can’t see any money in this account',
      first: [
        { title: 'Check you have the 12 words', text: 'Written down, in order, for this account.' },
        ...recover,
        FILE,
      ],
      groups: findable,
      details,
      type: null,
    };
  return {
    tone: 'risk',
    ages: true,
    title: atRisk
      ? `You could lose ${amount(atRisk, c)}${risks > 1 ? ' and more' : ''}`
      : risks
        ? 'You could lose some of what is in this account'
        : !s.fromWords
          ? 'This account has no 12 words'
          : s.unfinished
            ? 'A payment hasn’t finished'
            : unchecked.length || (c.accounts?.length ?? 0) > 1
              ? 'We couldn’t check everything'
              : 'Check before you remove this account',
    first: [
      ...(s.unfinished
        ? [{ title: 'Wait', text: `${some(s.unfinished, 'payment hasn’t', 'payments haven’t')} finished yet.` }]
        : []),
      FILE,
      ...recover,
      ...(s.outside.some((x) => x.kind !== 'mnee')
        ? [{ title: 'Finish what is open', text: 'Close offers, collect invites, keep each plan’s own file.' }]
        : []),
      ...(unsure.length || unchecked.length
        ? [{ title: 'Check again', text: 'Some of it isn’t clear yet.', go: 'check-again' as const }]
        : []),
    ],
    groups: [
      ...group(
        s.fromWords
          ? 'Your 12 words may not find'
          : 'This account came from a private key. Nothing finds these without that key',
        missing,
      ),
      ...group('We’re not sure these are still there', unsure),
      ...group('Also here, not in the amounts above', outside),
      ...group('We couldn’t check', unchecked),
      ...findable,
      ...accountsGroup(c),
    ],
    details,
    type: atRisk
      ? { exact: bsvText(atRisk), label: `Type ${bsvText(atRisk)} to accept that it may be gone for good` }
      : { exact: 'REMOVE', label: 'Type REMOVE to accept that some of this may be gone for good' },
  };
}

/** Spaces, commas and capitals don't matter; the amount does. */
export const typedRight = (w: Warning, typed: string): boolean => {
  const plain = (x: string) => x.replace(/[\s,]+/g, '').toUpperCase();
  return !w.type || plain(typed) === plain(w.type.exact);
};
