/**
 * The one place the address book and the backup meet. The address book registers itself here at start-up; the backup
 * never looks inside a card, and knows nothing else about contacts.
 *
 * Until something is registered, contacts already in the backup are carried along untouched: never dropped, never
 * counted as lost.
 */
import type { BackupRecord } from './records';

export interface AddressBook {
  /**
   * Every card of `owner` (an identity public key), deletes included (v: null). `id` is the card's own id; `at` and `dev`
   * are when and where it was last edited. Throw when it can't be read just now: nothing is saved then. An empty list
   * means the person really has no contacts.
   */
  read(owner: string): Promise<BackupRecord[]>;
  /** Cards from the backup that are newer than what `read` gave. Keep a card that was edited again meanwhile. */
  merge(owner: string, cards: BackupRecord[]): Promise<void>;
  /** Tell the backup something changed. Returns how to stop listening. */
  onChange(changed: () => void): () => void;
}

let book: AddressBook | null = null;
export const setAddressBook = (b: AddressBook | null): void => {
  book = b;
};
export const addressBook = (): AddressBook | null => book;
