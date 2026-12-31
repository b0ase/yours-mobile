import { STORE_BUILD } from '../storeBuild';
import type { Detail, MintedItem, MintedKind, Seen } from './types';

/** Every word on the bVaultX page. */
export const NAME = 'bVaultX';
export type Filter = 'all' | 'picture' | 'music' | 'video' | 'document' | 'sheet' | 'other';
export const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'picture', label: 'Photos & art' },
  { id: 'music', label: 'Music' },
  { id: 'video', label: 'Video' },
  { id: 'document', label: 'Documents' },
  ...(STORE_BUILD ? [] : [{ id: 'sheet' as const, label: 'Spreadsheets' }]),
  { id: 'other', label: 'Other' },
];

const NOUN: Record<MintedKind, string> = {
  picture: 'Picture',
  music: 'Track',
  video: 'Video',
  document: 'Document',
  sheet: 'Spreadsheet',
  other: 'File',
};
/** What a row is called when its name can't be opened, or hasn't been yet. */
export const nounFor = (i: MintedItem) => (i.ref?.edition ? 'Published edition' : NOUN[i.kind]);

export const seenLabel = (i: MintedItem): string => SEEN_MEANS.find((s) => s.seen === i.seen)!.label;

/** A list has no room to say it all: what each word means is behind the info button. */
export const SEEN_MEANS: { seen: Seen; label: string; means: string }[] = [
  {
    seen: 'private',
    label: 'Private',
    means: 'On chain, encrypted. Only you can open it, and nothing says whose it is.',
  },
  {
    seen: 'encrypted',
    label: 'Encrypted',
    means: "On chain, encrypted. Only you can open it, but your wallet's public ID shows next to it.",
  },
  { seen: 'public', label: 'Public', means: 'On chain, and anyone can read it.' },
  {
    seen: 'unchecked',
    label: 'Not checked',
    means: "On chain, encrypted. Couldn't check whether you have made it public.",
  },
];

/** A new version of a document is a new thing to read. */
export const detailKey = (i: MintedItem) => `${i.key}@${i.txid}`;
/** Undefined until it is open, and when there is none. */
export const titleOf = (i: MintedItem, d: Detail | undefined) => i.title ?? d?.title;

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
/** Finds titles on this device, among those already opened. `unopened` is how many it couldn't look at. */
export function search(items: MintedItem[], details: ReadonlyMap<string, Detail>, query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return { found: items, unopened: 0 };
  let unopened = 0;
  const found = items.filter((i) => {
    const d = details.get(detailKey(i));
    if (!i.title && !d) unopened++;
    const t = fold(titleOf(i, d) ?? '');
    return words.every((w) => t.includes(w));
  });
  return { found, unopened };
}
export const unopenedText = (n: number) =>
  n === 1
    ? "1 title isn't open yet, so it wasn't searched. Clear the search and scroll the list to open it."
    : `${n} titles aren't open yet, so they weren't searched. Clear the search and scroll the list to open them.`;

export const countLabel = (i: MintedItem): string =>
  i.versions > 1 ? `${i.versions} versions` : i.copies > 1 ? `${i.copies} copies` : '';

export const dateLabel = (at: number, now = Date.now()): string => {
  if (!at) return '';
  const d = new Date(at);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString())
    return `Today, ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  return d.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(d.getFullYear() === n.getFullYear() ? {} : { year: 'numeric' }),
  });
};

export const SUB = 'On chain from this wallet.';
export const EMPTY_TITLE = 'Nothing minted yet';
export const EMPTY_TEXT = 'Minting puts a file on chain, encrypted, so only you can open it.';

export const failedText = (labels: string[]): string => {
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1]}` : labels[0];
  return `Couldn't load your ${list}. They are still on chain.`;
};

/** What anyone can see on chain, for each kind of thing. Checked against what each app really writes. */
export const PUBLIC_VIEW: { id: string; title: string; hidden: string; shows: string }[] = [
  {
    id: 'private',
    title: 'Private photos, music, video and files',
    hidden: 'The name, the file, what sort of file it is, and whose it is.',
    shows: 'That something was minted here, when, and roughly how big it is.',
  },
  ...(STORE_BUILD
    ? []
    : [
        {
          id: 'sheets',
          title: 'Spreadsheets',
          hidden: 'The name, the cells, and whose it is.',
          shows:
            'That it is a bSheetsX save, which version it is, when it was saved, and roughly how big it is. Every save of one spreadsheet has the same random ID, so anyone can see which saves belong together.',
        },
      ]),
  {
    id: 'documents',
    title: 'Documents',
    hidden: 'The name and the words.',
    shows:
      "Your wallet's public ID, that it is a bWriterX save, which version it is, when it was saved, roughly how big it is, and how many words and characters it has. Every save of one document has the same random ID, so anyone can see which saves belong together. Saves from before 29 December 2026 can also show the note and branch name you gave that version.",
  },
  {
    id: 'public',
    title: 'Anything marked Public',
    hidden: 'Nothing.',
    shows:
      'All of it: the content, any name and description you gave it, and the date. If you made something public with Reveal, the public copy is there for good.',
  },
  {
    id: 'editions',
    title: 'Published editions',
    hidden: 'The book itself. It is not on chain.',
    shows:
      "The title, author, the edition's name (such as “First edition”), number of pages, date, and the finished file's size and fingerprint.",
  },
];
export const PAYMENT_NOTE =
  "The payment for each one is on chain too. Someone who already knows this wallet's coins could follow them here.";
