import { STORE_BUILD } from '../storeBuild';
import type { MintedItem, MintedKind } from './types';

/** Every word on the Minted page. */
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

export const seenLabel = (i: MintedItem): string =>
  i.seen === 'private' ? 'Private' : i.seen === 'public' ? 'Public' : 'Encrypted, your ID shows';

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
          shows: 'That it is a bSheetsX save, which version it is, when it was saved, and roughly how big it is.',
        },
      ]),
  {
    id: 'documents',
    title: 'Documents',
    hidden: 'The name and the words.',
    shows:
      "Your wallet's public ID, that it is a bWriterX save, which version it is, when it was saved, and how many words and characters it has. Saves from before 29 December 2026 can also show the note and branch name you gave that version.",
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
    shows: "The title, author, number of pages, date and the finished file's fingerprint.",
  },
];
export const MEANING = {
  minted: 'On chain, encrypted. Only you can open it.',
  published: 'On chain, and anyone can read it.',
};
export const PAYMENT_NOTE =
  "The payment for each one is on chain too. Someone who already knows this wallet's coins could follow them here.";
export const RULE =
  "Our rule: bank details, contacts and messages don't go on chain, not even encrypted. At most, a fingerprint does.";
