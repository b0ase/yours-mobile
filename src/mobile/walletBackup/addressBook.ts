/**
 * The one place the address book and the backup meet. The address book registers itself here at start-up; the backup
 * never looks inside a card, and knows nothing else about contacts.
 *
 * Until something is registered, contacts already in the backup are carried along untouched: never dropped, never
 * counted as lost.
 */
import type { BackupRecord } from './records';

/**
 * `v` is the whole card, or null when deleted. The backup hands it on exactly as it got it: a field it has never heard of
 * (a birthday) stays, `f` (when each field was changed) goes with it, and a list stays a list. `blocked`, `trusted` and `writesFree` are lists of account keys, '*' for
 * every account; they are never yes or no.
 */
export interface AddressBook {
  /**
   * Every card of `owner` (an identity public key), deletes included. `id` is the card's own id; `at` and `dev` are when
   * and where it was last edited. Throw when it can't be read just now: nothing is saved then. An empty list means the
   * person really has no contacts.
   */
  read(owner: string): Promise<BackupRecord[]>;
  /**
   * Two sets of cards as one, by the book's own rules: the backup has none for cards. Pure, the same answer whichever
   * comes first, and merging the answer again changes nothing.
   */
  mergeRecs(a: BackupRecord[], b: BackupRecord[]): BackupRecord[];
  /** An older copy's card brought back over `now`: nothing written since is lost, and nobody is unblocked. Pure. */
  restore(now: BackupRecord | undefined, old: BackupRecord, how: { now: number; dev: string }): BackupRecord;
  /** The card without what belongs to these accounts (identity keys, `bchat:<name>`) alone. Null: all of it does. Pure. */
  without(card: BackupRecord, accounts: ReadonlySet<string>): BackupRecord | null;
  /** What this device is called in the cards' `dev`. */
  device(): string;
  /** Store these merged cards. One edited since `read` is merged with, not written over. */
  write(owner: string, cards: BackupRecord[]): Promise<void>;
  /** Tell the backup something changed. Returns how to stop listening. */
  onChange(changed: () => void): () => void;
}

let book: AddressBook | null = null;
export const setAddressBook = (b: AddressBook | null): void => {
  book = b;
};
export const addressBook = (): AddressBook | null => book;
