/** The real address book (book/store.ts) as the backup sees it. Merging is the book's own, card by card. */
import type { Rec, Recs } from '../book/cards';
import { mergeRecs, restoreRec, withoutAccounts } from '../book/edits';
import { bookDevice, onBook, personRecs, takeRecs } from '../book/store';
import type { AddressBook } from './addressBook';
import type { BackupRecord } from './records';

const byId = (cards: BackupRecord[]): Recs => Object.fromEntries(cards.map((c) => [c.id, c])) as Recs;

export const bookLink: AddressBook = {
  read: async (owner) => {
    const recs = personRecs(owner);
    // Not "no contacts": nothing is saved until it is open.
    if (!recs) throw new Error('The address book is not open');
    return Object.values(recs);
  },
  mergeRecs: (a, b) => Object.values(mergeRecs(byId(a), byId(b))),
  restore: (now, old, how) => restoreRec(now as Rec | undefined, old as Rec, how),
  without: (card, accounts) => withoutAccounts(card as Rec, accounts),
  device: bookDevice,
  write: async (owner, cards) => takeRecs(owner, byId(cards)),
  onChange: onBook,
};
