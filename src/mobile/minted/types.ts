import type { WalletInterface } from '@bsv/sdk';

/**
 * bVaultX (/m/vault): one list of everything this wallet has put on chain, whichever app made it. Each app keeps its
 * own records in the wallet; a reader (readers/) turns one app's records into MintedItem rows. To add an app: write a
 * reader and add it to readers/index.ts.
 *
 * Read only: nothing here signs, spends, writes to storage or asks a server for anything.
 */

/** What the wallet has to answer for a reader. Reads only, so none of it can bring up an approval. */
export type ReadWallet = Pick<WalletInterface, 'listOutputs' | 'listActions' | 'decrypt'>;

export type MintedKind = 'picture' | 'music' | 'video' | 'document' | 'sheet' | 'other';
export type SourceId = 'private' | 'public' | 'sheets' | 'documents';

/**
 * Who can read it:
 *   private    the title, the content and whose it is are all hidden
 *   encrypted  the title and the content are hidden, but the record names this wallet's public ID
 *   public     anyone can read it
 *   unchecked  encrypted, but whether it was made public since couldn't be found out
 */
export type Seen = 'private' | 'encrypted' | 'public' | 'unchecked';

export type MintedItem = {
  /** Unique in the list, and the same from one load to the next. */
  key: string;
  source: SourceId;
  kind: MintedKind;
  /** The transaction of the newest version. */
  txid: string;
  outpoint: string;
  /** When it was minted (ms), 0 when the wallet doesn't know. */
  at: number;
  /** Saves of the same document or spreadsheet. */
  versions: number;
  /** Identical copies minted together. */
  copies: number;
  seen: Seen;
  /** A public copy of a private item was made with Reveal. */
  revealed?: boolean;
  /** Only for something whose title is public already. A private title is never here (see Detail). */
  title?: string;
  mime?: string;
  /** Signed, but not on chain yet. */
  pending?: boolean;
  /** Where its reader finds the rest: a position in the wallet's list, an encrypted title. Nothing readable. */
  ref?: { index?: number; id?: string; sealedTitle?: string; edition?: boolean };
};

/** What is only read for a row on screen. Held in memory while the page is open, and nowhere else. */
export type Detail = { title?: string; bytes?: number };
/** A picture small enough to draw on a row, or the cover of a video. In memory, and dropped once it is drawn. */
export type Small = { bytes: Uint8Array; type: string };

export type Reader = {
  id: SourceId;
  /** As in "Couldn't load your …". */
  label: string;
  list: (wallet: ReadWallet, log: ActionLog) => Promise<MintedItem[]>;
  /** `small`, when the same reading already showed whether there is a picture to draw (null: there is none). */
  detail?: (wallet: ReadWallet, item: MintedItem, log: ActionLog) => Promise<Detail & { small?: Small | null }>;
  /** For pictures and videos on screen, once every name there is open. */
  small?: (wallet: ReadWallet, item: MintedItem, log: ActionLog, detail?: Detail) => Promise<Small | null>;
};

export type LoggedAction = { index: number; at: number; status: string; made: boolean };
/** The wallet's own transactions, listed once and shared by the readers (actionLog.ts). */
export type ActionLog = {
  all: () => Promise<Map<string, LoggedAction>>;
  /** The scripts of one transaction, from the wallet's own copy. */
  scripts: (txid: string) => Promise<{ vout: number; hex: string }[] | null>;
};
