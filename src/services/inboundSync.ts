/**
 * Nothing that comes from another store becomes spendable on this device unless the chain or the wallet's own keys say
 * so (b-Aware A3, 0xzero, 25 Oct 2026).
 *
 * Every row a backup store (wallet.1sat.app, or any remote the account names) sends reaches this device through the
 * toolbox's sync merge: StorageIdb.processSyncChunk, the writer side of syncFromReader and syncToWriter. That covers
 * the device-sync pull on every open (services/deviceSync.ts), F-C's pull into the device store (services/localFirst.ts),
 * the restore switch (services/restoreFromRemote.ts), a backup import, the Monitor's backup sync while the remote is
 * active, and the merge the wallet factory runs at boot when the stores disagree about which is active. The merge
 * trusted the sender: a newer row overwrote the device's (spendable, spentBy, basket, change role, script, sender key,
 * record), and a new row went in as sent.
 *
 * The design (review 16c, replacing three rounds of patches): a merge only ever lowers what is spendable. It never
 * makes a coin spendable, never changes what a coin is or how the wallet signs for it, and asks nothing of the network.
 * What only the chain can settle goes on this device's admission list, a database of its own that no sync writes, and
 * admitPending works through that list after the merge, outside the storage locks, re-running every check first.
 *
 * Per page, before the toolbox merges it (verifyInboundChunk):
 *  1. A row this device already holds keeps what the coin is and how the wallet signs for it: script (and offsets),
 *     sender key, record (customInstructions), change role. (The toolbox never merges derivations or amounts.)
 *     So does the basket it is in: a page may take a coin out of its basket (let go on another copy), never move it
 *     to another one; ownMoneyRow is the one exception. A coin in no basket, or new here, goes into the deposit
 *     basket (whose coins are swept into change) only as a plain payment; a token never goes into the funding basket.
 *  2. Its spendability only goes down. Another store may mark it spent; a coin the device holds as spent or not
 *     spendable stays so, and the backup's "spendable" goes on the admission list. A spend link is never removed,
 *     moved to another transaction, or put on a coin the device holds as not spendable: the toolbox frees a coin when
 *     the transaction linked to it fails (reviewStatus, abortAction), so a link is a "spendable later".
 *  3. A row the device has never seen arrives not spendable. Claimed spendable: on the admission list. Linked: only to
 *     a completed transaction (which never fails). Anything that could come back must be the output its transaction
 *     says and pass the token-record and change-key checks, or it is quarantined: not spendable, no link, in no
 *     basket, not change, so nothing lists, sends or funds from it whatever frees it later.
 *  4. Transactions it holds keep their txid and raw bytes. A move to or from failed is the chain's to settle (admission
 *     list); a proven or completed one is never undone. A failed (or 'unfail') proof request arrives to be checked
 *     again.
 *  5. Token tags must match the script (F2); a tracking id (id:) loads one asset (R2), and never comes off one (C2).
 * admitPending (after each device-sync pull, during a restore, and soon after any merge that queued something):
 * transactions first (to failed when the chain has never seen it; from failed once it has, through the wallet's own
 * mined-payment repair), then coins: the row as the device holds it must match its raw transaction, pass the checks
 * in 3, not be an output of a failed transaction or spent by a payment not yet on the network, and the chain must know
 * its transaction and say it is unspent. 25 entries a run, stopping at the first unclear answer; a waiting entry backs
 * off (1 minute, doubling to 6 hours) and is dropped after 3 days, its coin left not spendable.
 *
 * Release rules kept: legacy batch mode (services/actionBatchMode.ts) and "no change on the remote store"
 * (services/localFirst.ts) are untouched; F-C's pull keeps the device store active (this only filters what it merges).
 */
import { BALANCE_SWITCHES } from './balanceSwitches';
import { leaveOutPlans, notePlan, planLeftOff } from './plansOnPage';
import {
  Beef,
  CachedKeyDeriver,
  Hash,
  MerklePath,
  PrivateKey,
  ProtoWallet,
  PublicKey,
  Script,
  Transaction,
  Utils,
  type WalletProtocol,
} from '@bsv/sdk';
import { BSV20, BSV21 } from '@1sat/templates';
import {
  BSV20_BASKET,
  BSV21_BASKET,
  DEPOSIT_BASKET,
  FUNDING_BASKET,
  LEGACY_ONESAT_PROTOCOL,
  LOCK_BASKET,
  OPNS_BASKET,
  ORDINALS_BASKET,
  P1SAT_PROTOCOL,
} from '@1sat/types';
import { isPlainPayment } from '../utils/plainPayment';
import { TAIL_ENTITIES } from './pullTail';
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client';
import type { SpendState } from './unsentExpiry';
import {
  countLeftOut,
  keepOwnCertificates,
  keepOwnLabels,
  keepOwnProofs,
  mendPage,
  pageCounts,
  type EntityMaps,
} from './inboundPage';
import { readPushPage, type ParentStore, type PushArgs, type PushPage } from './pushParents';
import { confirmed, laterThanItWas, mergedVersions, noteWrite, passKeyOf } from './pushLate';
import { withoutLocalCancels } from './localCancel';
import { recheckInputs, type InputStore } from './paymentInputs';
import {
  keepHeld,
  loadToMark,
  markInputs,
  markNoted,
  noteSpendable,
  noteToMark,
  passOnFreed,
  type MarkStore,
} from './spentByPayments';
import { noteAwaiting } from './pullIntegrity';
import { explainMergeError, fileMissingBaskets } from './basketParents';
import { ancestorsOnly, txidOfRaw } from './beefAncestors';
import {
  abandonTail,
  afterPage,
  beforePage,
  finishTail,
  markOf,
  onDemandAllowed,
  overlapped,
  overlappedNext,
  passFromStart,
  rewind,
  rewindDeep,
  syncStateFor,
  tailUnderWay,
  updateMark,
  type FullPassMark,
  type SyncStateRow,
} from './fullPass';

/** The toolbox's BRC-29 payment protocol (change and received payments). */
const BRC29: [2, string] = [2, '3241645161d8'];
/**
 * Records written through the permissions manager are encrypted under its metadata protocol (a private static in the
 * typings, read as the toolbox defines it). Missing: records can't be read here and such rows go to the chain check.
 */
const METADATA_PROTOCOL = (WalletPermissionsManager as unknown as { METADATA_ENCRYPTION_PROTOCOL?: WalletProtocol })
  .METADATA_ENCRYPTION_PROTOCOL;

export const UNCHECKED_PAGE =
  "A page from your backup couldn't be checked, so none of it was taken. It is tried again later.";
export const NO_VERIFIER = 'This device store only takes in backup rows it can check; none is set up for this account';
export const UNFILED_PAGE =
  'A page from your backup names a payment this device has no record of, so none of it was taken. It is tried again later.';

type Bytes = number[] | Uint8Array;
export type OutputRow = {
  outputId?: number;
  userId?: number;
  transactionId?: number;
  basketId?: number | null;
  spentBy?: number | null;
  txid?: string | null;
  vout: number;
  satoshis?: number;
  spendable?: boolean;
  change?: boolean;
  type?: string;
  providedBy?: string;
  purpose?: string;
  derivationPrefix?: string | null;
  derivationSuffix?: string | null;
  senderIdentityKey?: string | null;
  customInstructions?: string | null;
  lockingScript?: Bytes | null;
  scriptLength?: number | null;
  scriptOffset?: number | null;
  spendingDescription?: string | null;
  updated_at?: Date;
};
export type TxRow = {
  inputBEEF?: Bytes | null;
  transactionId?: number;
  txid?: string | null;
  reference?: string | null;
  status?: string;
  rawTx?: Bytes | null;
  provenTxId?: number | null;
  noSendExpiryState?: string | null;
  created_at?: Date | string;
  updated_at?: Date;
};
type ProvenRow = { txid?: string; rawTx?: Bytes | null };
type ReqRow = {
  provenTxReqId?: number;
  batch?: string;
  notify?: string;
  txid?: string;
  status?: string;
  rawTx?: Bytes | null;
  inputBEEF?: Bytes | null;
  attempts?: number;
  history?: string;
  wasBroadcast?: boolean;
  rebroadcastAttempts?: number;
};
/** Transaction states of a payment this device has made but the network may not have yet ('unfail': being re-checked). */
export const IN_FLIGHT = new Set(['nosend', 'unsigned', 'unprocessed', 'sending', 'unproven', 'nonfinal', 'unfail']);
/** Proof-request states in which the toolbox's monitor fails the transaction. */
const REQ_FAILED = new Set(['invalid', 'doubleSpend']);
/** Transaction states of a payment this device holds back or is still building: a page never moves them forward. */
export const HELD_TX = new Set(['nosend', 'unsigned', 'unprocessed']);
/** Every BRC-177 expiry / reclaim field of a transaction row (the toolbox's noSendExpirySnapshot). */
export const EXPIRY_FIELDS = [
  'noSendExpiryMode',
  'noSendExpiryValue',
  'noSendExpiryDeadline',
  'noSendExpiryState',
  'noSendExpiryAnchorTxid',
  'noSendExpiryAnchorVout',
  'noSendExpiryReleasedAt',
  'noSendExpiryObservedAt',
  'noSendExpiryReclaimTxid',
  'noSendExpiryReclaimRawTx',
  'noSendExpiryReclaimDerivationPrefix',
  'noSendExpiryReclaimDerivationSuffix',
  'noSendExpiryReclaimSatoshis',
] as const;
/**
 * A page row's expiry fields, for a transaction the device has: the device row's (so the merge changes none). A new
 * one keeps the page's (a device restored from its backup needs them to reclaim): its reclaim is only ever activated
 * or posted once services/reclaimGuard.ts checkReclaim finds it structurally the wallet's own (review round 4).
 */
function keepExpiryFields(t: TxRow, d: TxRow | undefined) {
  if (!d) return;
  const row = t as Record<string, unknown>;
  const mine = d as Record<string, unknown>;
  for (const k of EXPIRY_FIELDS) {
    if (mine[k] != null) row[k] = mine[k];
    else delete row[k];
  }
}
/**
 * Proof-request states in which this device's Monitor (SendWaiting) posts the payment to the network. A request new to
 * this device is never admitted in one (b-Aware 310/316): only this device's own createAction/signAction (or a release it
 * makes) may arm a send, never a page from a backup, which a hostile one could have written.
 */
export const REQ_SENDABLE = new Set(['unprocessed', 'unsent', 'sending']);
/**
 * A request new to this device starts its proof bookkeeping afresh (b-Aware 310/316, review of task 54, F1). The toolbox's
 * proof timeout (EntityProvenTxReq.applyProofTimeout, run by CheckForProofs / CheckNoSends once `attempts` passes the
 * limit) puts a request it thinks "was broadcast" (its `wasBroadcast` flag, an 'unmined' / 'callback' / 'unconfirmed'
 * status, or such a status note in its `history`) back to 'unsent', and SendWaiting then posts it; the app sets no
 * rebroadcast limit. None of those fields is a page's to set: this device counts its own attempts and has broadcast
 * nothing it did not send itself.
 */
export const freshProofState = (q: ReqRow) => {
  q.attempts = 0;
  q.wasBroadcast = false;
  q.rebroadcastAttempts = 0;
  q.history = '{}';
};
/**
 * A page as another store or file should keep it: a proof request in a state that makes a copy's Monitor send the
 * payment ('unprocessed', 'unsent', 'sending') goes as 'nosend'. This device's own rows are untouched (it still sends
 * what it queued); the toolbox never changes a request's status in a store that has it, so what is written here is what
 * every copy keeps. Same rewrite as the write-ahead push (changeWriteAhead.ts asSending), now on every push path.
 */
const sameBytes = (a: Bytes | null | undefined, b: number[] | undefined) =>
  !!a && !!b && a.length === b.length && Array.from(a).every((x, i) => x === b[i]);
/** One row's inputBEEF cut to its own transaction's ancestors: true when it changed (trimmed or cleared). */
function trimInputBeef(row: { inputBEEF?: Bytes | null }, rawTx: Bytes | null | undefined): boolean {
  if (!row.inputBEEF?.length) return false;
  const cut = ancestorsOnly(row.inputBEEF, rawTx);
  if (sameBytes(row.inputBEEF, cut)) return false;
  row.inputBEEF = cut;
  return true;
}
/** See verifyInboundChunk: a page's rows carry only their own bytes. Mutates the page; returns what it changed. */
export function sanitizeRows(chunk: SyncChunk) {
  const out = { reqsDropped: 0, rawCleared: 0, beefTrimmed: 0 };
  for (const t of chunk.transactions ?? []) {
    if (!t) continue;
    if (t.rawTx?.length) {
      const id = txidOfRaw(t.rawTx);
      if (!id || (t.txid && id !== t.txid.toLowerCase())) {
        t.rawTx = undefined;
        out.rawCleared++;
      }
    }
    if (trimInputBeef(t, t.rawTx)) out.beefTrimmed++;
  }
  const reqs = chunk.provenTxReqs;
  if (reqs?.length) {
    const keep = reqs.filter((q) => {
      if (!q) return true;
      const id = txidOfRaw(q.rawTx);
      if (!id || !q.txid || id !== q.txid.toLowerCase()) {
        out.reqsDropped++;
        return false;
      }
      if (trimInputBeef(q, q.rawTx)) out.beefTrimmed++;
      return true;
    });
    if (keep.length !== reqs.length) reqs.splice(0, reqs.length, ...keep);
  }
  return out;
}
const hasSendableRequest = (chunk: { provenTxReqs?: ReqRow[] } | undefined) =>
  !!chunk?.provenTxReqs?.some((q) => q && REQ_SENDABLE.has(String(q.status)));
/**
 * Is this page going to the store the account has made active? WalletStorageManager.setActive writes the new active's key
 * into the reading store's user row (StorageProvider.setActive) before it syncs that store's rows to every other store,
 * so during a switch the user row names the target. An unreadable row counts as no (the page goes as 'nosend').
 */
async function toActiveStore(store: DeviceStore, args: PushArgs | undefined): Promise<boolean> {
  const to = args?.toStorageIdentityKey;
  if (!to || !args?.identityKey || to === store.getSettings?.()?.storageIdentityKey) return false;
  try {
    const [user] = (await store.findUsers({ partial: { identityKey: args.identityKey } })) as {
      activeStorage?: string;
    }[];
    return user?.activeStorage === to;
  } catch {
    return false;
  }
}
export function noSendRequests<T extends { provenTxReqs?: ReqRow[] }>(chunk: T): T {
  if (!hasSendableRequest(chunk)) return chunk;
  return {
    ...chunk,
    provenTxReqs: (chunk.provenTxReqs ?? []).map((q) =>
      q && REQ_SENDABLE.has(String(q.status)) ? { ...q, status: 'nosend' } : q,
    ),
  };
}
type TagRow = { outputTagId?: number; tag?: string };
type TagMapRow = { outputId?: number; outputTagId?: number; isDeleted?: boolean; updated_at?: Date };
export type SyncChunk = {
  outputs?: OutputRow[];
  transactions?: TxRow[];
  provenTxs?: ProvenRow[];
  outputTags?: TagRow[];
  outputTagMaps?: TagMapRow[];
  provenTxReqs?: ReqRow[];
  outputBaskets?: { basketId?: number; name?: string }[];
};
type SyncArgs = {
  identityKey?: string;
  fromStorageIdentityKey?: string;
  toStorageIdentityKey?: string;
  /** The pass's cursor: rows the reader changed at or after this (none: a pass from the start). */
  since?: Date | string;
  /** The writer's sync state for this reader (what the toolbox reloads). */
  syncStateId?: number;
  maxItems?: number;
  maxRoughSize?: number;
  /** Set by the toolbox's own sync loops (syncFromReader, syncToWriter), never by an export or a USB backup. */
  includeNextCheckpoint?: boolean;
};

/** The storage provider calls this needs (StorageIdb). */
export type DeviceStore = {
  findUsers(a: { partial: { identityKey: string } }): Promise<{ userId: number }[]>;
  findSyncStates(a: { partial: { storageIdentityKey: string; userId: number } }): Promise<{ syncMap?: unknown }[]>;
  findTransactions(a: { partial: Record<string, unknown>; noRawTx?: boolean; trx?: unknown }): Promise<TxRow[]>;
  findOutputs(a: { partial: Record<string, unknown>; trx?: unknown }): Promise<OutputRow[]>;
  getProvenOrRawTx?(txid: string): Promise<{ rawTx?: Bytes; proven?: { rawTx?: Bytes } }>;
  findOutputTags?(a: { partial: Record<string, unknown> }): Promise<TagRow[]>;
  findOutputTagMaps?(a: { partial: Record<string, unknown> }): Promise<TagMapRow[]>;
  findProvenTxReqs?(a: { partial: Record<string, unknown> }): Promise<ReqRow[]>;
  findOutputBaskets?(a: { partial: Record<string, unknown> }): Promise<{ basketId?: number; name?: string }[]>;
  updateOutput?(id: number, update: Record<string, unknown>): Promise<unknown>;
  getSettings?(): { storageIdentityKey?: string };
};

export type InboundVerifier = {
  /** Does `scriptHex` pay a key the wallet derives itself from this row's own derivation or record? */
  owns(row: OutputRow, scriptHex: string): Promise<boolean>;
  /** The chain's word on an outpoint "txid.vout" (WhatsOnChain /spent). */
  spent(outpoint: string): Promise<SpendState>;
  /**
   * The chain's word on many outpoints at once: spent, or unspent (which also means its transaction is known), or
   * 'unknown' (a transaction or output it has never seen). One it gave no clean answer for is left out, and is then
   * asked about on its own. Absent: every coin is asked about on its own.
   */
  look?(outpoints: string[]): Promise<Map<string, SpendState | { state: 'unknown' }>>;
  /**
   * A second source's word on many outpoints (the 1Sat index), for a coin no copy calls spendable: something may have set
   * it aside, so it takes two. One it has no clear answer for is left out. Absent: such a coin waits.
   */
  second?(outpoints: string[]): Promise<Map<string, SpendState>>;
  /** Did this device make this payment (releaseMarks.ts owner)? Then its own row says whether that failed. Absent: no. */
  madeHere?(txid: string): boolean;
  /** Is this the root of the block at that height, by the header itself? Throws when it can't tell. */
  rootStands?(root: string, height: number): Promise<boolean>;
  /** A row's record (customInstructions) as JSON, decrypting what the permissions manager encrypted. */
  readRecord?(customInstructions: string): Promise<Record<string, unknown> | undefined>;
  /**
   * Does the chain know this transaction (WhatsOnChain /tx/hash)? WoC answers /spent with 404 for an outpoint it has
   * never seen, so "unspent" only counts for a transaction the chain knows (review 16, F4). Absent: never known.
   */
  txKnown?(txid: string): Promise<'known' | 'unknown' | 'unclear'>;
  /** Is this payment so deep in the chain that its block won't be undone (services/neverGoes.ts)? Absent: never. */
  buried?(txid: string): Promise<boolean>;
  /**
   * Does ANY source know this transaction: 'unknown' only when every one of them answers "not found", 'unclear' when
   * one gives no clean answer. For giving up on another device's payment (settleTx). Absent: unclear.
   */
  knownAnywhere?(txid: string): Promise<'known' | 'unknown' | 'unclear'>;
  /**
   * The transaction as the chain has it (review 16d, D5): a coin the device has no raw transaction for is admitted
   * only if the chain's output has the row's script and satoshis. Absent: such a coin waits.
   */
  chainTx?(txid: string): Promise<ChainTx>;
  /**
   * The wallet's own repair for a payment it holds as failed that the chain has (services/recoverByTxid.ts): proof,
   * status and outputs, each checked. 'wait': not mined yet, or no answer. Absent: the status alone becomes 'unproven'.
   */
  recover?(txid: string): Promise<'restored' | 'done' | 'wait'>;
  /**
   * The token overlay's word on one BSV-21 coin "txid.vout" (fix 7, 13 Nov 2026), asked only once the chain has called
   * the coin unspent. Read through tokenOverlayVerdict: only 'spent' holds the coin back, and it is asked again later.
   * Any other answer, an error, an overlay that isn't funded or can't be reached, never holds a coin: spendability is
   * the chain's to decide, and a token's validity is checked when it is sent. Absent: the chain alone decides.
   */
  tokenState?(tokenId: string, outpoint: string): Promise<unknown>;
  /** A merge put something on the admission list: run admitPending soon (initWallet schedules it). */
  onQueued?: () => void;
  /** A pass from the start we started paused (a slice used up, or a heal left it): pull again soon (initWallet). */
  onMore?: () => void;
  log?: (...a: unknown[]) => void;
};

/** A transaction as the chain has it: its raw bytes (which must hash to the txid), not there, or no clear answer. */
export type ChainTx = { state: 'found'; rawTx: number[] } | { state: 'unknown' } | { state: 'unclear' };

/** What only the chain can settle: a coin the backup says is spendable, or a status it gives a transaction. */
export type Admission =
  | {
      kind: 'coin';
      txid: string;
      vout: number;
      claim?: undefined;
      /**
       * No copy says it is spendable: one held it back when it was sent on, and only the chain can tell that from a coin
       * long spent. Not counted as arriving, and "spent" is taken at once.
       */
      quiet?: true;
      /**
       * The copies that call it spendable (their storage keys). One that is behind does too, so it never ends a hold or a
       * second look by itself (admitOnce). Absent, and not quiet: this device asks.
       */
      from?: string[];
    }
  | {
      kind: 'tx';
      txid: string;
      claim: string;
      vout?: undefined;
      quiet?: undefined;
      from?: undefined;
    };

export type InboundReport = {
  /** Rows the device holds, kept exactly as it has them (a revival, an unlink or relink, a rewritten txid). */
  kept: number;
  /** New rows that fail a check: not spendable, no link, no basket, not change. */
  quarantined: number;
  /** Coins the backup says are spendable, left not spendable here and put on the admission list. */
  queued: number;
  pinned: number;
  /** Coins this device held as a plain output of a payment, now filed as the wallet's own money (ownMoneyRow). */
  refiled?: number;
  /**
   * Coins the backup files as the wallet's own money that this device holds as what a payment sent away, and nothing here
   * says which key opens them ("txid.vout"). Only said as still being checked: never money on the backup's word.
   */
  claimed?: string[];
  /** Coins a page would have moved to another basket, kept as this device has them. */
  basketsKept?: number;
  /** Token tags (amt:, bsv21:, sym:, dec:) its script doesn't bear out, and id tags that would load a second asset. */
  tagsDropped: number;
  /** Spend links not taken (onto a coin the device holds as not spendable; a new row's, unless to a completed one). */
  linksDropped: number;
  /** Transaction rows kept as the device has them, and failed proof requests taken as to be checked again. */
  keptTx: number;
  /**
   * Proof requests left out because their raw bytes don't hash to their txid, transaction rows whose such bytes were
   * cleared, and inputBEEFs cut to the ancestors of their own transaction (task 54 review, round 2).
   */
  forged?: { reqsDropped: number; rawCleared: number; beefTrimmed: number };
  /**
   * Wallet change the backup holds as spendable that this page leaves NOT spendable here (kept spent, held, not taken).
   * For the log: the restore switch checks the device's store itself (restoreFromRemote.outpointsOnDevice).
   */
  withheldOutputs: number;
  withheldSats: number;
  /** For the admission list (the guard writes them before the merge). */
  admissions: Admission[];
  /**
   * Coins ("txid.vout") that came as used by a payment not completed, whatever becomes of that link here. `by`: the copy
   * and its own number for the payment ("copy:number"); `payment`: its reference, else its txid, when known; `made`: when
   * it was made, if this device can tell.
   */
  usedBy?: { op: string; by: string; txid?: string; payment?: string; made?: number }[];
  /** Coins on this page as the copy itself has them: spendable, or not. */
  coins?: { op: string; free: boolean }[];
  /** The payments on this page as the copy itself has them: failed (given up there), or not. */
  told?: { by: string; txid?: string; failed: boolean }[];
  /**
   * The backup's ids of transactions on this page that this device doesn't hold yet (the merge inserts them): their
   * coins come in later pages, so they are checked for once the pass has caught up (services/pullIntegrity.ts).
   */
  newTx?: number[];
};

/** Wallet change: what the toolbox's funding picks on its own (managedChangeOutputFields + both derivation halves). */
export const isWalletChange = (o: OutputRow): boolean =>
  o.type === 'P2PKH' &&
  o.change === true &&
  o.providedBy === 'storage' &&
  o.purpose === 'change' &&
  typeof o.derivationPrefix === 'string' &&
  o.derivationPrefix.length > 0 &&
  typeof o.derivationSuffix === 'string' &&
  o.derivationSuffix.length > 0;

/** A row time as ms; NaN when it can't be read (callers treat that as "maybe newer"). */
const time = (d: unknown): number => (d instanceof Date ? d.getTime() : new Date(String(d)).getTime());

const hex = (b: Bytes | null | undefined): string | undefined =>
  b && b.length ? Utils.toHex(Array.from(b)).toLowerCase() : undefined;

/** Fields that say what a coin is and how the wallet signs for it: the device's copy wins (rule 1). */
const PINNED = [
  'lockingScript',
  'scriptLength',
  'scriptOffset',
  'senderIdentityKey',
  'customInstructions',
  'change',
  'type',
  'providedBy',
  'purpose',
] as const;

type IdMaps = {
  provenTxReq?: { idMap?: Record<string, number> };
  transaction?: { idMap?: Record<string, number> };
  output?: { idMap?: Record<string, number> };
  outputTag?: { idMap?: Record<string, number> };
  outputBasket?: { idMap?: Record<string, number> };
};

// ── tokens: what a script says, which is what the chain enforces ──

export type TokenFacts = {
  kind: 'bsv21' | 'bsv20';
  /** BSV-21 token id (txid_vout), lowercase; a deploy's is its own outpoint. */
  id?: string;
  /** BSV-20 ticker, lowercase. */
  tick?: string;
  amt: string;
  /** deploy+mint / deploy+auth: the inscription itself carries sym and dec. */
  deploy: boolean;
  auth: boolean;
  sym?: string;
  dec?: string;
};
const normId = (id: string) => id.trim().replace('.', '_').toLowerCase();

/** The token an output script carries (BSV-21, else BSV-20), or null. */
export function tokenFacts(scriptHex: string, txid?: string | null, vout?: number): TokenFacts | null {
  let script: Script;
  try {
    script = Script.fromHex(scriptHex);
  } catch {
    return null;
  }
  try {
    const d = BSV21.decode(script);
    if (d) {
      const td = d.tokenData as { op?: string; id?: string; sym?: string };
      const op = String(td.op ?? '');
      const deploy = op === 'deploy+mint' || op === 'deploy+auth';
      const id = td.id
        ? normId(td.id)
        : deploy && txid && typeof vout === 'number'
          ? normId(`${txid}_${vout}`)
          : undefined;
      return {
        kind: 'bsv21',
        id,
        amt: d.getAmount().toString(),
        deploy,
        auth: op === 'auth' || op === 'deploy+auth',
        sym: deploy && td.sym != null ? String(td.sym) : undefined,
        dec: deploy ? String(d.getDecimals()) : undefined,
      };
    }
  } catch {
    // not BSV-21
  }
  try {
    const d = BSV20.decode(script);
    if (d) {
      const td = d.tokenData as { tick?: string };
      return {
        kind: 'bsv20',
        tick: td.tick ? String(td.tick).toLowerCase() : undefined,
        amt: d.getAmount().toString(),
        deploy: false,
        auth: false,
      };
    }
  } catch {
    // not BSV-20
  }
  return null;
}

const str = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v));

/** A record's token fields (where present) say what the script says. Fields a transfer script can't show pass. */
export function recordAgrees(rec: Record<string, unknown>, f: TokenFacts): boolean {
  const amt = str(rec.amt);
  if (amt !== undefined && amt !== f.amt) return false;
  if (f.kind === 'bsv21') {
    const id = str(rec.id);
    if (id !== undefined && (!f.id || normId(id) !== f.id)) return false;
    if (f.deploy) {
      const sym = str(rec.sym);
      const dec = str(rec.dec);
      if (sym !== undefined && f.sym !== undefined && sym !== f.sym) return false;
      if (dec !== undefined && f.dec !== undefined && dec !== f.dec) return false;
    }
  } else {
    const tick = str(rec.tick);
    if (tick !== undefined && tick.toLowerCase() !== f.tick) return false;
  }
  return true;
}

const TOKEN_TAG = /^(amt|bsv21|sym|dec):/i;
/** Record fields only a token's record carries (@1sat/actions writes {id, amt, op}; BSV-20 names a tick). */
const TOKEN_RECORD_FIELDS = ['amt', 'id', 'op', 'tick'] as const;
/** A tag id no sync map ever holds (ids start at 1): EntityOutputTagMap.mergeFind skips the row. */
const UNMAPPED_ID = -1;
/** A managed tracking id (@1sat/types readAssetIdTag): sends and listings load "this" asset by it. */
const ID_TAG = /^id:/i;
/** A token tag (amount, id, symbol, decimals) the script bears out. sym/dec are only on a deploy inscription. */
export function tagAgrees(tag: string, f: TokenFacts | null): boolean {
  const at = tag.indexOf(':');
  const kind = tag.slice(0, at).toLowerCase();
  const value = tag.slice(at + 1);
  if (!f) return false;
  if (kind === 'amt') return value === f.amt;
  if (kind === 'bsv21') {
    if (f.kind !== 'bsv21') return false;
    if (value.toLowerCase() === 'deploy') return f.deploy;
    if (value.toLowerCase() === 'auth') return f.auth;
    return !!f.id && normId(value) === f.id;
  }
  if (kind === 'sym') return f.kind === 'bsv21' ? f.deploy && f.sym === value : f.tick === value.toLowerCase();
  if (kind === 'dec') return f.kind === 'bsv21' && f.deploy && f.dec === value;
  return false;
}

const parseSyncMap = (raw: unknown): IdMaps | undefined => {
  if (!raw) return undefined;
  if (typeof raw === 'object') return raw as never;
  try {
    return JSON.parse(String(raw));
  } catch {
    return undefined;
  }
};

/**
 * One page's reading of the sync state's map (the guard makes one per page and hands it to each check). The map holds
 * every backup id this device has merged, so its text grows with the wallet, and the guard, the unfiled check and the
 * inbound check each parsed it for every page: three parses of the whole map per page, on a pass of many pages. The
 * same text is parsed once; another text (another sync state row, or the row after a write) is parsed as before.
 * Nothing that reads it changes it, and it is never kept past its page.
 */
export type PageSyncMap = { raw?: string; maps?: IdMaps };
const syncMapOnce = (once: PageSyncMap | undefined, raw: unknown): IdMaps | undefined => {
  if (!once || typeof raw !== 'string') return parseSyncMap(raw);
  if (once.raw !== raw) {
    once.maps = parseSyncMap(raw);
    once.raw = raw;
  }
  return once.maps;
};

/**
 * The pass mark markOf(row) reads, taken from the page's one parse. Only a parsed OBJECT is handed to markOf; a text
 * that parses to anything else (a double-encoded row would parse to a string) goes to markOf as the row, so the answer
 * is always markOf(row)'s (pageMark.test.ts).
 */
export const pageMark = (row: SyncStateRow | undefined, once: PageSyncMap | undefined): FullPassMark => {
  const parsed = typeof row?.syncMap === 'string' ? syncMapOnce(once, row.syncMap) : undefined;
  return markOf(parsed && typeof parsed === 'object' ? { syncMap: parsed } : row);
};

/** A record as JSON (the verifier decrypts what the manager encrypted); undefined when it can't be read. */
async function recordOf(v: InboundVerifier, ci: string): Promise<Record<string, unknown> | undefined> {
  try {
    const o = JSON.parse(ci) as unknown;
    return o && typeof o === 'object' ? (o as Record<string, unknown>) : undefined;
  } catch {
    return v.readRecord ? v.readRecord(ci).catch(() => undefined) : undefined;
  }
}

/**
 * May this row (with this script) become spendable, before asking the chain? A token's record must say what its script
 * says (F2: a forged amount burns tokens on the next send), and wallet change must pay the wallet's own key exactly
 * (F4a: funding would pick a coin the wallet can't sign). Other rows (a site's outputs) then go to the chain.
 */
async function admissibleRow(v: InboundVerifier, row: OutputRow, script: string): Promise<'refuse' | 'check'> {
  const facts = tokenFacts(script, row.txid, row.vout);
  if (typeof row.customInstructions === 'string' && row.customInstructions) {
    const rec = await recordOf(v, row.customInstructions);
    if (facts) {
      if (!rec || !recordAgrees(rec, facts)) return 'refuse';
    } else if (rec && TOKEN_RECORD_FIELDS.some((k) => rec[k] !== undefined && rec[k] !== null)) {
      // A token record on a script that carries no token (D4): a send reads the record, so it would count as tokens.
      return 'refuse';
    }
  }
  if (!isWalletChange(row)) return 'check';
  return (await v.owns(row, script).catch(() => false)) ? 'check' : 'refuse';
}

const parseRawTx = (raw: Bytes | undefined, txid: string): Transaction | undefined => {
  if (!raw?.length) return undefined;
  try {
    const tx = Transaction.fromBinary(Array.from(raw));
    return tx.id('hex') === txid ? tx : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The one exception to rule 1 (owner, 24 Dec 2026: two devices, two balances). A payment to yourself
 * reaches this device first as a plain output of a payment; the copy that received it then files the same output as
 * wallet money. The merge took that row's basket and spendable, but rule 1 kept "not change" here (and the toolbox's
 * merge never copies a derivation), so the coin sat in the funding basket, neither counted nor spendable.
 *
 * So a plain row (no derivation, no record) takes the wallet-money fields when the backup's row is in the funding
 * basket and its derivation gives exactly this output's script from the wallet's own key (`owns`): proven here, never
 * the backup's word. A backup row that lost only the flag (pushed by a device with this fault) counts too: its
 * derivation is the proof. Returns the update for the device's row, or undefined.
 */
async function ownMoneyRow(
  v: InboundVerifier,
  filed: OutputRow,
  o: OutputRow,
  script: string | null | undefined,
): Promise<Record<string, unknown> | undefined> {
  if (filed.change === true || filed.derivationPrefix || filed.derivationSuffix || filed.customInstructions) return;
  if (!script || hex(filed.lockingScript) !== script || filed.satoshis !== o.satoshis) return;
  if (o.customInstructions || tokenFacts(script, filed.txid, filed.vout)) return;
  const money = {
    change: true,
    type: 'P2PKH',
    providedBy: 'storage',
    purpose: 'change',
    derivationPrefix: o.derivationPrefix,
    derivationSuffix: o.derivationSuffix,
    senderIdentityKey: o.senderIdentityKey,
  };
  const row = { ...filed, ...money } as OutputRow;
  if (!isWalletChange(row) || !(await v.owns(row, script).catch(() => false))) return;
  return money;
}

/** Page lists checked in services/inboundPage.ts, whatever else the page carries. */
const BESIDE_COINS = ['certificates', 'certificateFields', 'txLabels', 'txLabelMaps', 'provenTxs'] as const;

/**
 * Make one page safe to merge, in place (rows are rewritten, never removed, so the toolbox's paging is unchanged).
 * Nothing here asks the network: what only the chain can settle is returned in `report.admissions`, which the guard
 * writes to the device's admission list before the merge and admitPending works through after it (review 16c).
 */
export async function verifyInboundChunk(
  store: DeviceStore,
  args: SyncArgs,
  chunk: SyncChunk,
  v: InboundVerifier,
  opts: {
    /**
     * A pass from the start (review 23 re-check, N3): a coin the backup holds as spendable that this device holds as
     * not spendable and unlinked goes on the admission list again, even when the rows are equal (an admission given up
     * after 3 days). The chain still decides.
     */
    requeueHeld?: boolean;
    /** This page's reading of the sync map, when the caller has one (the guard): the same text is not parsed again. */
    syncMap?: PageSyncMap;
    /** A payment another device has only planned, left off the page (services/plansOnPage.ts): when it was made. */
    planLeftOff?: (id: number) => TxRow | undefined;
  } = {},
): Promise<InboundReport> {
  const report: InboundReport = {
    kept: 0,
    quarantined: 0,
    queued: 0,
    pinned: 0,
    tagsDropped: 0,
    linksDropped: 0,
    keptTx: 0,
    withheldOutputs: 0,
    withheldSats: 0,
    admissions: [],
  };
  const outputs = chunk?.outputs ?? [];
  if (
    (!outputs.length &&
      !chunk?.outputTagMaps?.length &&
      !chunk?.transactions?.length &&
      !chunk?.provenTxReqs?.length &&
      !BESIDE_COINS.some((k) => (chunk as Record<string, unknown[] | undefined>)?.[k]?.length)) ||
    !args?.identityKey
  )
    return report;
  // No row brings bytes that aren't its own (task 54 review, round 2): a request whose raw bytes don't hash to its txid
  // is left out of the page, a transaction row's such bytes are cleared, and every inputBEEF keeps only the ancestors
  // of its own transaction (the toolbox merges a request's inputBEEF into the BEEF of every payment spending its
  // outputs, and the broadcaster sends every unproven transaction a BEEF carries: a withheld payment slipped into one
  // went out with this device's next send). An inputBEEF whose transaction can't be read is cleared.
  const forged = sanitizeRows(chunk);
  if (forged.reqsDropped || forged.rawCleared || forged.beefTrimmed) {
    report.forged = forged;
    v.log?.(
      `[inbound-sync] backup page: left out ${forged.reqsDropped} proof request(s) whose bytes aren't their txid's, cleared ${forged.rawCleared} transaction row's bytes, trimmed ${forged.beefTrimmed} inputBEEF(s) to their ancestors`,
    );
  }
  const user = (await store.findUsers({ partial: { identityKey: args.identityKey } }))[0];
  if (!user) return report; // the toolbox refuses a page for an unknown user on its own
  const userId = user.userId;
  const state = args.fromStorageIdentityKey
    ? (await store.findSyncStates({ partial: { storageIdentityKey: args.fromStorageIdentityKey, userId } }))[0]
    : undefined;
  const maps = syncMapOnce(opts.syncMap, state?.syncMap);
  const idMap = maps?.transaction?.idMap ?? {};
  // Certificates, payment labels and proofs this device has filed stay as they are (services/inboundPage.ts).
  const mine = store as never;
  const own =
    (await keepOwnProofs(mine, chunk)) +
    (await keepOwnLabels(mine, chunk, userId, maps as EntityMaps | undefined)) +
    (await keepOwnCertificates(mine, chunk, { userId, identityKey: args.identityKey }, maps as EntityMaps | undefined));
  if (own)
    v.log?.(`[inbound-sync] backup page: ${own} proof(s), label(s) or certificate(s) kept as this device has them`);
  /** A row whose backup id this device files under another of its rows (or one it has since dropped): never merged. */
  const elsewhere = (entity: 'transaction' | 'output' | 'provenTxReq', id: unknown, local: number | undefined) => {
    const at = (maps as EntityMaps | undefined)?.[entity]?.idMap?.[String(id)];
    return typeof at === 'number' && at !== local;
  };
  const misfiled = new Set<object>();
  const pageTx = new Map<number, TxRow>();
  for (const t of chunk.transactions ?? []) if (typeof t.transactionId === 'number') pageTx.set(t.transactionId, t);

  /** The device transaction the merge will file this row's transaction under (EntityTransaction.mergeFind). */
  const txCache = new Map<number, Promise<{ id?: number; txid?: string }>>();
  const deviceTx = (remoteId: number | null | undefined): Promise<{ id?: number; txid?: string }> => {
    if (typeof remoteId !== 'number') return Promise.resolve({});
    if (!txCache.has(remoteId)) txCache.set(remoteId, lookupTx(remoteId));
    return txCache.get(remoteId)!;
  };
  const lookupTx = async (remoteId: number): Promise<{ id?: number; txid?: string }> => {
    const t = pageTx.get(remoteId);
    if (t) {
      let local = t.txid
        ? (await store.findTransactions({ partial: { userId, txid: t.txid }, noRawTx: true }))[0]
        : undefined;
      if (!local && t.reference)
        local = (await store.findTransactions({ partial: { userId, reference: t.reference }, noRawTx: true }))[0];
      return { id: local?.transactionId, txid: t.txid ?? local?.txid ?? undefined };
    }
    const id = idMap[String(remoteId)];
    if (typeof id !== 'number') return {};
    const local = (await store.findTransactions({ partial: { userId, transactionId: id }, noRawTx: true }))[0];
    return { id, txid: local?.txid ?? undefined };
  };
  const deviceTxStatus = async (transactionId: number | null | undefined): Promise<string | undefined> =>
    typeof transactionId === 'number'
      ? (await store.findTransactions({ partial: { userId, transactionId }, noRawTx: true }))[0]?.status
      : undefined;

  /** A raw transaction for `txid` whose bytes really hash to it: from this page, else from the device. */
  const pageRaw = new Map<string, Bytes>();
  for (const t of [...(chunk.provenTxs ?? []), ...(chunk.transactions ?? [])])
    if (t.txid && t.rawTx?.length && !pageRaw.has(t.txid)) pageRaw.set(t.txid, t.rawTx);
  const parsed = new Map<string, Promise<Transaction | undefined>>();
  const rawTxFor = (txid: string): Promise<Transaction | undefined> => {
    if (!parsed.has(txid)) parsed.set(txid, readRawTx(txid));
    return parsed.get(txid)!;
  };
  const readRawTx = async (txid: string): Promise<Transaction | undefined> => {
    let raw: Bytes | undefined = pageRaw.get(txid);
    if (!raw && typeof store.getProvenOrRawTx === 'function') {
      const r = await store.getProvenOrRawTx(txid).catch(() => undefined);
      raw = r?.rawTx ?? r?.proven?.rawTx;
    }
    // Filed by an earlier page, and its request (which has the bytes too) is still to come: its own row has them.
    if (!raw?.length) raw = (await store.findTransactions({ partial: { userId, txid } }))[0]?.rawTx ?? undefined;
    return parseRawTx(raw, txid);
  };

  /** The script this row really locks, or null when the row contradicts its own transaction. */
  const scriptOf = async (o: OutputRow): Promise<string | null | undefined> => {
    const said = hex(o.lockingScript);
    const tx = o.txid ? await rawTxFor(o.txid) : undefined;
    const out = tx?.outputs[o.vout];
    if (tx && !out) return null;
    if (out) {
      const real = out.lockingScript.toHex().toLowerCase();
      if (said && said !== real) return null;
      if (typeof o.satoshis === 'number' && out.satoshis !== o.satoshis) return null;
      return real;
    }
    return said;
  };

  /** The backup counts this row as spendable wallet change and this device doesn't (yet): for the log. */
  const withheld = (o: OutputRow, asFiled: OutputRow) => {
    if (o.spendable !== true || !isWalletChange(asFiled)) return;
    report.withheldOutputs++;
    report.withheldSats += typeof o.satoshis === 'number' ? o.satoshis : 0;
  };
  const keep = (o: OutputRow, filed?: OutputRow) => {
    if (filed && filed.spendable !== true) withheld(o, filed);
    o.updated_at = new Date(0); // EntityOutput.mergeExisting only applies a strictly newer row: the device's stays
    report.kept++;
  };
  /**
   * Not spendable, no link, in no basket, not change: nothing lists, sends or funds from it, even if a toolbox repair
   * later frees it. Kept (the row stays in the page), so the restore check still finds the outpoint on the device.
   */
  const quarantine = (o: OutputRow) => {
    withheld(o, o);
    o.spendable = false;
    o.spentBy = undefined;
    o.basketId = undefined;
    o.change = false;
    report.quarantined++;
  };
  /** Whose page this is. */
  const copy = String(args.fromStorageIdentityKey ?? '');
  const admitLater = (txid: string, vout: number, how: { quiet?: true; from?: string[] } = {}) => {
    report.admissions.push({ kind: 'coin', txid, vout, ...how });
    report.queued++;
  };

  // Transactions the device already holds (review 16, F4; 16b, R3): their txid and raw bytes stay the device's. A move
  // between failed and not failed is the chain's to settle: the device's status stays and the backup's goes on the
  // admission list. A proven or completed transaction is never undone from a backup, and none is set to 'unfail' (a
  // re-check that restores its outputs on the chain's word alone).
  const keptTx = new Set<number>();
  for (const t of chunk.transactions ?? []) {
    if (!t) continue;
    if (t.status !== undefined && !(time(t.created_at as Date | undefined) < Date.now() - HELD_REST_MS))
      (report.told ??= []).push({
        by: `${copy}:${t.transactionId}`,
        ...(t.txid && { txid: t.txid.toLowerCase() }),
        failed: t.status === 'failed',
      });
    let d = t.txid ? (await store.findTransactions({ partial: { userId, txid: t.txid } }))[0] : undefined;
    if (!d && t.reference) d = (await store.findTransactions({ partial: { userId, reference: t.reference } }))[0];
    if (elsewhere('transaction', t.transactionId, d?.transactionId)) {
      misfiled.add(t);
      pageTx.delete(t.transactionId as number);
      continue;
    }
    // BRC-177 expiry and reclaim fields of a transaction the device has are never a page's (review round 3, F2): a
    // page that set a payment's state to 'revocation-requested' and pointed its reclaim at the payment itself made the
    // Monitor's NoSendExpiry task post a withheld payment. A new one keeps the page's, checked before any reclaim.
    keepExpiryFields(t, d);
    if (!d) {
      if (typeof t.transactionId === 'number') (report.newTx ??= []).push(t.transactionId);
      continue;
    }
    const keepTx = () => {
      t.updated_at = new Date(0);
      t.provenTxId = undefined; // no "proof evidence" path around the time check (EntityTransaction.mergeExisting)
      t.noSendExpiryState = d.noSendExpiryState;
      if (typeof t.transactionId === 'number') keptTx.add(t.transactionId);
      report.keptTx++;
    };
    if (d.txid && t.txid && d.txid !== t.txid) {
      keepTx();
      continue;
    }
    if (d.rawTx?.length && t.rawTx?.length && hex(d.rawTx) !== hex(t.rawTx)) t.rawTx = d.rawTx;
    const txid = d.txid ?? t.txid;
    if (t.status === 'unfail' && d.status !== 'unfail') {
      keepTx();
      continue;
    }
    if (d.status === 'failed' && t.status !== undefined && t.status !== 'failed') {
      keepTx();
      if (txid) report.admissions.push({ kind: 'tx', txid, claim: t.status });
      continue;
    }
    const toFailed = t.status === 'failed' && d.status !== 'failed';
    const offCompleted = d.status === 'completed' && t.status !== undefined && t.status !== 'completed';
    const dropsProof = d.provenTxId != null && t.provenTxId == null && t.status !== undefined;
    if (toFailed || offCompleted || dropsProof) {
      keepTx();
      if (toFailed && !offCompleted && d.provenTxId == null && txid)
        report.admissions.push({ kind: 'tx', txid, claim: 'failed' });
      continue;
    }
    // A payment this device holds back or is still building ('nosend', 'unsigned', 'unprocessed') never moves forward
    // on a page's word (review round 3, F1a): a page that set a withheld payment 'unproven' made its change spendable
    // here (the toolbox picks change by its transaction's status), and the next ordinary send carried the withheld
    // payment out as a parent. Only this device's own action moves it, or the chain (CheckNoSends takes its proof once
    // the network has it).
    const addsProof = t.provenTxId != null && d.provenTxId == null;
    if (HELD_TX.has(String(d.status)) && ((t.status !== undefined && t.status !== d.status) || addsProof)) keepTx();
  }

  // A proof request is what the device's monitor fails a transaction by ('invalid' -> failed, which frees the coins
  // linked to it), and 'unfail' restores a failed one's outputs on the chain's word alone. Such a request, new to the
  // device, arrives as one to be checked again (R3): for a transaction the device holds or this page brings, and any
  // 'unfail'. A request the device has keeps its own status (EntityProvenTxReq.mergeExisting never changes it).
  // Every other request new to the device that isn't settled ('completed') arrives as 'nosend' (b-Aware 310/316): no
  // copy's Monitor sends it on a page's word, and CheckNoSends collects its proof once the chain has the payment. Both
  // start their attempts, rebroadcast count, "was broadcast" flag and history afresh (freshProofState), so the proof
  // timeout can never turn one back into a send.
  // A request for a payment neither this device nor the page has is left out: it would be waiting, already refused or
  // already "done", for the day that payment arrives, and the wallet would not send or count it.
  const pageTxids = new Set(
    (chunk.transactions ?? []).map((t) => (t && !misfiled.has(t) ? t.txid : undefined)).filter((x): x is string => !!x),
  );
  const askedFor = async (q: ReqRow): Promise<boolean> => {
    if (pageTxids.has(q.txid!)) return true;
    if ((await store.findTransactions({ partial: { userId, txid: q.txid }, noRawTx: true }))[0]) return true;
    // A payment this device filed before it had its txid: the request names it by number.
    const named = (JSON.parse(q.notify || '{}') as { transactionIds?: number[] }).transactionIds ?? [];
    for (const id of named) if (pageTx.has(id) || typeof (await deviceTx(id)).id === 'number') return true;
    return false;
  };
  for (const q of chunk.provenTxReqs ?? []) {
    if (!q) continue;
    // A page adds no history to any request (EntityProvenTxReq.mergeExisting merges a page's notes into the device's
    // row, and a status note such as 'unmined' makes the toolbox count it as broadcast: review of task 54, F1).
    q.history = '{}';
    if (!q.txid) continue;
    const status = String(q.status);
    const held =
      typeof store.findProvenTxReqs === 'function'
        ? (await store.findProvenTxReqs({ partial: { txid: q.txid } }))[0]
        : undefined;
    if (elsewhere('provenTxReq', q.provenTxReqId, held?.provenTxReqId) || (!held && !(await askedFor(q)))) {
      misfiled.add(q);
      continue;
    }
    if (held) {
      // The merge refuses the page when the two name different batches: the device's stays.
      if (held.batch && q.batch && held.batch !== q.batch) q.batch = undefined;
      continue;
    }
    if (status === 'completed') continue;
    if (!REQ_FAILED.has(status) && status !== 'unfail') {
      // Not counted as a kept transaction: every request new to the device arrives this way, its own included.
      q.status = 'nosend';
      freshProofState(q);
      continue;
    }
    q.status = 'unknown';
    freshProofState(q);
    report.keptTx++;
  }

  /** The status a transaction (a row's spender, or the one it is an output of) has once this page is merged: this page's row, unless it was kept; else the device's. */
  const spenderStatus = async (remoteTxId: number): Promise<string | undefined> => {
    const page = pageTx.get(remoteTxId);
    if (page && !keptTx.has(remoteTxId)) return page.status;
    return deviceTxStatus((await deviceTx(remoteTxId)).id);
  };

  let basketNames: Promise<Map<number, string>> | undefined;
  /** This device's baskets, by id. */
  const deviceBaskets = () =>
    (basketNames ??= (async () => {
      const m = new Map<number, string>();
      for (const b of (await store.findOutputBaskets?.({ partial: { userId } })) ?? [])
        if (typeof b.basketId === 'number' && b.name) m.set(b.basketId, b.name);
      return m;
    })());
  /** The name of the basket the merge will file a row in: the page's own name for it, else through the sync map. */
  const basketNameOf = async (remoteBasketId: number | null | undefined): Promise<string | undefined> => {
    if (typeof remoteBasketId !== 'number') return undefined;
    const named = chunk.outputBaskets?.find((b) => b?.basketId === remoteBasketId)?.name;
    if (named !== undefined) return named;
    const local = maps?.outputBasket?.idMap?.[String(remoteBasketId)];
    return typeof local === 'number' ? (await deviceBaskets()).get(local) : undefined;
  };
  /** The backup's id for one of this device's baskets, when it is known. */
  const remoteBasketOf = (local: number, name: string | undefined): number | undefined => {
    const named = name === undefined ? undefined : chunk.outputBaskets?.find((b) => b?.name === name)?.basketId;
    if (typeof named === 'number') return named;
    const hit = Object.entries(maps?.outputBasket?.idMap ?? {}).find(([, id]) => id === local);
    return hit ? Number(hit[0]) : undefined;
  };
  /** May a coin with this script go into the basket called `name` on a page's word? */
  const mayEnter = (name: string | undefined, o: OutputRow, script: string | null | undefined): boolean => {
    if (name === DEPOSIT_BASKET) return isPlainPayment(script, o.satoshis);
    if (name === FUNDING_BASKET) return !!script && !tokenFacts(script, o.txid, o.vout);
    return true;
  };

  let fundingId: Promise<number | undefined> | undefined;
  /** The device's funding basket, when the backup files this row in its own. */
  const fundingBasketOf = async (o: OutputRow): Promise<number | undefined> => {
    if (typeof o.basketId !== 'number' || !store.findOutputBaskets) return undefined;
    fundingId ??= store
      .findOutputBaskets({ partial: { userId, name: FUNDING_BASKET } })
      .then((b) => b[0]?.basketId)
      .catch(() => undefined);
    const mine = await fundingId;
    if (mine === undefined) return undefined;
    const named = chunk.outputBaskets?.find((b) => b?.basketId === o.basketId)?.name;
    const same =
      named !== undefined ? named === FUNDING_BASKET : maps?.outputBasket?.idMap?.[String(o.basketId)] === mine;
    return same ? mine : undefined;
  };

  /** Remote output id → this page's row and the device row the merge files it under. */
  const pageRows = new Map<number, { row: OutputRow; deviceOutputId?: number }>();
  for (const o of outputs) {
    if (!o || typeof o.vout !== 'number') continue;
    const tx = await deviceTx(o.transactionId);
    // Written down before anything below can drop the link: a coin that has lost it is only asked about once that payment
    // is a week old (admitOnce), whether or not its bytes can be read here.
    const from = o.txid ?? tx.txid;
    if (from)
      (report.coins ??= []).push({
        op: `${from.toLowerCase()}.${o.vout}`,
        free: o.spendable === true && o.spentBy == null,
      });
    if (o.spentBy != null && o.spendable !== true && from && (await spenderStatus(o.spentBy)) !== 'completed') {
      const by = await deviceTx(o.spentBy);
      const page = pageTx.get(o.spentBy);
      const known =
        page ??
        (typeof by.id === 'number'
          ? (await store.findTransactions({ partial: { userId, transactionId: by.id }, noRawTx: true }))[0]
          : opts.planLeftOff?.(o.spentBy));
      const made = time(known?.created_at as Date | undefined);
      (report.usedBy ??= []).push({
        op: `${from.toLowerCase()}.${o.vout}`,
        by: `${copy}:${o.spentBy}`,
        ...((page?.txid ?? by.txid) && { txid: String(page?.txid ?? by.txid).toLowerCase() }),
        payment: known?.reference ?? known?.txid ?? by.txid,
        ...(Number.isNaN(made) ? {} : { made }),
      });
    }
    const filed =
      typeof tx.id === 'number'
        ? (await store.findOutputs({ partial: { userId, transactionId: tx.id, vout: o.vout } }))[0]
        : undefined;
    if (elsewhere('output', o.outputId, filed?.outputId)) {
      misfiled.add(o);
      continue;
    }
    if (typeof o.outputId === 'number') pageRows.set(o.outputId, { row: o, deviceOutputId: filed?.outputId });
    if (filed) {
      // A coin this device filed as a plain output that is provably the wallet's own money (ownMoneyRow). It goes in not
      // spendable, its own time kept, and onto the admission list like any other coin: the chain has the last word.
      if (
        store.updateOutput &&
        typeof filed.outputId === 'number' &&
        (!o.txid || !filed.txid || o.txid === filed.txid)
      ) {
        const basketId = await fundingBasketOf(o);
        const money = basketId === undefined ? undefined : await ownMoneyRow(v, filed, o, await scriptOf(filed));
        if (money) {
          const update = { ...money, basketId, spendable: false };
          await store.updateOutput(filed.outputId, {
            ...update,
            ...(filed.updated_at ? { updated_at: filed.updated_at } : {}),
          });
          const counted = filed.spendable === true && filed.spentBy == null;
          Object.assign(filed, update);
          report.refiled = (report.refiled ?? 0) + 1;
          const txid = filed.txid ?? tx.txid;
          if (counted && txid) admitLater(txid, filed.vout);
        } else if (basketId !== undefined && filed.basketId == null && o.change === true && from)
          (report.claimed ??= []).push(`${from.toLowerCase()}.${o.vout}`);
      }
      // Rule 1: what the coin is and how it is signed for stays the device's.
      let changed = false;
      for (const k of PINNED) {
        const mine = (filed as Record<string, unknown>)[k];
        const theirs = (o as Record<string, unknown>)[k];
        const same = k === 'lockingScript' ? hex(mine as Bytes) === hex(theirs as Bytes) : mine === theirs;
        if (!same) {
          (o as Record<string, unknown>)[k] = mine;
          changed = true;
        }
      }
      if (changed) report.pinned++;
      if (o.txid && filed.txid && o.txid !== filed.txid) {
        keep(o, filed);
        continue;
      }
      // A row the merge won't apply changes nothing; one whose time can't be read is treated as newer.
      if (time(o.updated_at) <= time(filed.updated_at)) {
        // Only a row carrying the backup's own time (an admission given up on). A row the device lowered itself
        // (heal, already-off, orphan, hold) is newer and keeps its own both-lookups undo as the only way back (R1).
        // Equal times with a different spendable come from a merge that lowered the row on arrival (rule 3: StorageIdb
        // stamps every local write with its own time). Fix 7, 13 Nov 2026: the extension held the 1-sat BSV-21 coin
        // 2a5d3e03:0 not spendable at the phone's exact time while the phone held it spendable, and no later pull
        // asked the chain again. So in every pass (not only one from the start), a row in a basket seen again at the
        // same time goes back on the admission list: the chain decides, the same way on every device.
        if (
          (opts.requeueHeld || filed.basketId != null) &&
          time(o.updated_at) === time(filed.updated_at) &&
          o.spendable === true &&
          filed.spendable !== true &&
          filed.spentBy == null
        ) {
          const txid = filed.txid ?? tx.txid;
          if (txid) admitLater(txid, filed.vout, { from: [copy] });
        }
        continue;
      }
      // Rule 1 for its basket: a page never moves a coin from one to another.
      if (typeof o.basketId === 'number') {
        const to = await basketNameOf(o.basketId);
        if (typeof filed.basketId !== 'number') {
          if (!mayEnter(to, filed, await scriptOf(filed))) {
            o.basketId = undefined;
            report.basketsKept = (report.basketsKept ?? 0) + 1;
          }
        } else {
          const from = (await deviceBaskets()).get(filed.basketId);
          if (to !== from) {
            report.basketsKept = (report.basketsKept ?? 0) + 1;
            const mine = remoteBasketOf(filed.basketId, from);
            if (mine === undefined) {
              // The backup has no such basket, so the merge has no way to keep it: the device's row stays, only lowered.
              if (o.spendable !== true && filed.spendable === true && typeof filed.outputId === 'number') {
                await store.updateOutput?.(filed.outputId, { spendable: false });
                filed.spendable = false;
              }
              keep(o, filed);
              continue;
            }
            o.basketId = mine;
          }
        }
      }
      // Rule 2: spendability only goes down. A coin the device holds as spent or not spendable stays as the device
      // has it; the backup's "spendable" is for the chain to settle (C1: no marker the backup can set decides it).
      if (o.spendable === true && (filed.spendable !== true || filed.spentBy != null)) {
        keep(o, filed);
        const txid = filed.txid ?? tx.txid; // a row that came without its txid (D1)
        if (txid) admitLater(txid, filed.vout, { from: [copy] });
        continue;
      }
      // A spend link is kept, never removed or moved: the toolbox frees a coin when its linked transaction fails, so
      // unlinking a coin the device's unsent payment spends (16c H2) or moving it to a transaction the backup then
      // fails would free it unchecked. Nor does a link go on a coin the device holds as not spendable (N1).
      if (filed.spentBy != null) {
        const to = o.spentBy != null ? (await deviceTx(o.spentBy)).id : undefined;
        if (to !== filed.spentBy) keep(o, filed);
      } else if (o.spentBy != null && filed.spendable !== true) {
        o.spentBy = undefined;
        report.linksDropped++;
      }
      continue;
    }
    // Rule 3: a row the device has never seen arrives not spendable.
    // A row pushed without its txid (the 30 Oct "A truthy value is required" rows) takes its transaction's (D1), and is
    // then checked against that transaction like any other.
    if (!o.txid && tx.txid) o.txid = tx.txid;
    const claimed = o.spendable === true;
    const linked = o.spentBy != null;
    if (!claimed && o.spentBy != null) {
      // Linked to a completed transaction: spent for good (a completed transaction never fails). Any other link could
      // free it later without a check (N1: a backup's failed transaction with no proof request), so it goes.
      if ((await spenderStatus(o.spentBy)) === 'completed') continue;
      o.spentBy = undefined;
      report.linksDropped++;
    }
    const twin = o.txid ? (await store.findOutputs({ partial: { userId, txid: o.txid, vout: o.vout } }))[0] : undefined;
    if (twin || (tx.txid && o.txid && tx.txid !== o.txid)) {
      // A second row for an outpoint the device files elsewhere, or a row at odds with its transaction. The device keeps
      // one row per outpoint, so either would refuse this page, or one day the real coin.
      withheld(o, o);
      misfiled.add(o);
      continue;
    }
    if (!o.txid) {
      quarantine(o);
      continue;
    }
    const script = await scriptOf(o);
    if (
      !script ||
      !mayEnter(await basketNameOf(o.basketId), o, script) ||
      (await admissibleRow(v, o, script)) === 'refuse'
    ) {
      quarantine(o);
      continue;
    }
    if (claimed) {
      // Even the wallet's own coins are asked of the chain (review 16, F4d): a backup can hand back spent change.
      withheld(o, o);
      o.spendable = false;
      o.spentBy = undefined;
      admitLater(o.txid, o.vout, { from: [copy] });
    } else if (
      !linked && // a payment has it, whether or not this device knows that payment: its own give-up asks again
      o.basketId != null &&
      typeof o.transactionId === 'number' &&
      SETTLED_TX.has(String(await spenderStatus(o.transactionId)))
    )
      // Not spendable there, and by no payment: often a coin the copy that sent it was still checking when it filled this
      // backup (a restored device's first push to a new one, 30 Dec 2026). Taken at its word it was set aside here for
      // good, with the other copy's row at the very same time, so nothing ever asked again. The chain is asked.
      admitLater(o.txid, o.vout, { quiet: true });
  }

  // Token tags (amt:, bsv21:, sym:, dec:) are where a send falls back to when a record has no amount or id: one
  // that would newly apply to an output must be borne out by that output's script, or it arrives deleted.
  // Tracking ids (id:<x>) are how a send, burn or listing loads "this" asset (limit 1): one id, one output (R2, C2).
  const outputOf = async (
    remoteId: number,
  ): Promise<{ script?: string; txid?: string | null; vout: number; deviceOutputId?: number } | undefined> => {
    const page = pageRows.get(remoteId);
    if (page) {
      const script = await scriptOf(page.row);
      return {
        script: script ?? undefined,
        txid: page.row.txid,
        vout: page.row.vout,
        deviceOutputId: page.deviceOutputId,
      };
    }
    const local = maps?.output?.idMap?.[String(remoteId)];
    if (typeof local !== 'number') return undefined;
    const [d] = await store.findOutputs({ partial: { userId, outputId: local } });
    return d ? { script: hex(d.lockingScript), txid: d.txid, vout: d.vout, deviceOutputId: local } : undefined;
  };
  const tagNameOf = async (remoteTagId: number): Promise<string | undefined> => {
    const page = chunk.outputTags?.find((t) => t.outputTagId === remoteTagId)?.tag;
    if (typeof page === 'string') return page;
    const local = maps?.outputTag?.idMap?.[String(remoteTagId)];
    if (typeof local !== 'number' || typeof store.findOutputTags !== 'function') return undefined;
    return (await store.findOutputTags({ partial: { outputTagId: local } }))[0]?.tag;
  };
  const deviceTagId = async (remoteTagId: number, tag: string): Promise<number | undefined> => {
    const local = maps?.outputTag?.idMap?.[String(remoteTagId)];
    if (typeof local === 'number') return local;
    if (typeof store.findOutputTags !== 'function') return undefined;
    return (await store.findOutputTags({ partial: { userId, tag } }))[0]?.outputTagId;
  };
  const deviceMap = async (deviceOutputId: number | undefined, localTag: number | undefined) =>
    deviceOutputId !== undefined && localTag !== undefined && typeof store.findOutputTagMaps === 'function'
      ? (await store.findOutputTagMaps({ partial: { outputId: deviceOutputId, outputTagId: localTag } }))[0]
      : undefined;
  const pageIds = new Map<string, number>(); // id tag (lowercase) -> remote output it went to on this page
  const pageIdOf = new Map<number, string>(); // remote output -> the id tag it got on this page
  /**
   * Would this id tag point at a second asset? Another device output carries it, the target already has a different
   * id, or this page gives it twice. Deleted maps count (C2): the device store's tag queries ignore isDeleted
   * (StorageIdb.outputMatchesTags), so a deleted `id:` map still loads by that id.
   */
  const idTagTaken = async (
    tag: string,
    remoteOutputId: number,
    deviceOutputId: number | undefined,
    localTag: number | undefined,
  ): Promise<boolean> => {
    const pageOwner = pageIds.get(tag);
    const pageTag = pageIdOf.get(remoteOutputId);
    if ((pageOwner !== undefined && pageOwner !== remoteOutputId) || (pageTag !== undefined && pageTag !== tag))
      return true;
    if (typeof store.findOutputTagMaps === 'function') {
      if (localTag !== undefined) {
        const holders = await store.findOutputTagMaps({ partial: { outputTagId: localTag } });
        if (holders.some((h) => h.outputId !== deviceOutputId)) return true;
      }
      if (deviceOutputId !== undefined && typeof store.findOutputTags === 'function') {
        for (const m of await store.findOutputTagMaps({ partial: { outputId: deviceOutputId } })) {
          if (typeof m.outputTagId !== 'number' || m.outputTagId === localTag) continue;
          const name = (await store.findOutputTags({ partial: { outputTagId: m.outputTagId } }))[0]?.tag;
          if (name && ID_TAG.test(name) && name.toLowerCase() !== tag) return true;
        }
      }
    }
    pageIds.set(tag, remoteOutputId);
    pageIdOf.set(remoteOutputId, tag);
    return false;
  };
  /**
   * Take no part of this tag map. A soft delete is not enough: the device store's tag queries ignore isDeleted
   * (StorageIdb.outputMatchesTags), so a deleted `id:` map still loads by that id. A map whose tag id the sync can't
   * map is skipped by the (patched) toolbox merge, and the row stays in the page, so paging is unchanged.
   */
  const dropTagMap = (tm: TagMapRow) => {
    tm.outputTagId = UNMAPPED_ID;
    tm.isDeleted = true;
    report.tagsDropped++;
  };
  for (const tm of chunk.outputTagMaps ?? []) {
    if (!tm || typeof tm.outputTagId !== 'number' || typeof tm.outputId !== 'number') continue;
    const tag = await tagNameOf(tm.outputTagId);
    if (tm.isDeleted === true) {
      // A tracking id comes off an asset only on this device (C2): taken off from a backup, it could then be put on
      // another NFT, while the old map still matches every load by that id. Nothing honest removes one.
      if (tag !== undefined && ID_TAG.test(tag)) {
        const out = await outputOf(tm.outputId);
        const had = await deviceMap(out?.deviceOutputId, await deviceTagId(tm.outputTagId, tag));
        if (had && had.isDeleted !== true) dropTagMap(tm);
      }
      continue;
    }
    if (tag === undefined) {
      dropTagMap(tm); // a tag the device can't name: never a live token tag or id
      continue;
    }
    const isId = ID_TAG.test(tag);
    if (!isId && !TOKEN_TAG.test(tag)) continue;
    const out = await outputOf(tm.outputId);
    const localTag = await deviceTagId(tm.outputTagId, tag);
    if (await deviceMap(out?.deviceOutputId, localTag)) continue; // this pair is already on the device
    const refuse = isId
      ? await idTagTaken(tag.toLowerCase(), tm.outputId, out?.deviceOutputId, localTag)
      : !tagAgrees(tag, out?.script ? tokenFacts(out.script, out.txid, out.vout) : null);
    if (refuse) dropTagMap(tm);
  }
  if (misfiled.size) {
    for (const rows of [chunk.transactions, chunk.outputs, chunk.provenTxReqs] as (object[] | undefined)[])
      if (rows?.some((r) => misfiled.has(r))) rows.splice(0, rows.length, ...rows.filter((r) => !misfiled.has(r)));
    v.log?.(`[inbound-sync] backup page: left out ${misfiled.size} row(s) this device files elsewhere or can't use`);
  }
  if (
    report.kept ||
    report.quarantined ||
    report.queued ||
    report.tagsDropped ||
    report.linksDropped ||
    report.refiled ||
    report.basketsKept ||
    report.keptTx ||
    report.admissions.length
  )
    v.log?.(
      `[inbound-sync] backup page: kept ${report.kept} device row(s) and ${report.keptTx} transaction(s), quarantined ${report.quarantined} new row(s), ${report.admissions.length} for the chain to settle, dropped ${report.linksDropped} spend link(s) and ${report.tagsDropped} tag(s)${report.basketsKept ? `, kept the basket of ${report.basketsKept}` : ''}`,
    );
  return report;
}

// ── the admission list: this device's own, never written by a sync ──

/** A coin a backup says is spendable, or a transaction status only the chain can settle, waiting on this device. */
export type PendingAdmission = Admission & {
  key: string;
  identityKey: string;
  firstAt: number;
  nextAt: number;
  tries: number;
  /** When the chain first said this coin is spent: asked once more an hour later (a mempool spend can be dropped). */
  spentAt?: number;
  /** Another device's payment it calls failed: since when every clean answer has been "not found". */
  missingAt?: number;
  /**
   * What the last wait was for: 'row' when this device had no row for it yet (its page not merged), else 'other'.
   * Missing on entries written before 6 Nov 2026.
   */
  waitingFor?: 'row' | 'other';
  /** It waits on this device's own state (a payment here still using it), not on the chain. */
  ours?: true;
  /** A payment made within the week spends it, and nothing says that was given up: another device may still send it. */
  held?: true;
  /** When the chain first said it has never seen this coin's transaction. */
  unseenAt?: number;
  /** Everything else agreed, and since when only the second source has given no answer. */
  secondAt?: number;
  /** …and it said so again an hour or more later (or the second source gave none for a day): still asked about now and then, but no longer money on its way. */
  unseen?: true;
};

export type AdmissionList = {
  /**
   * Add these. An entry already there keeps its first time; one that waited for its row is due again at once with its
   * tries reset: the page carrying it again is news its back-off never saw (6 Nov 2026: a coin whose row had not merged
   * yet kept a 4-hour wait after the row came). One waiting on the chain keeps its back-off. A transaction's claim is
   * updated.
   */
  add(identityKey: string, items: Admission[], now: number, opts?: { delayMs?: number }): Promise<void>;
  list(identityKey: string): Promise<PendingAdmission[]>;
  put(e: PendingAdmission): Promise<void>;
  remove(key: string): Promise<void>;
  /**
   * Small numbers this device keeps per account beside the list (fix 7 review): the held-token check's cursor, and when
   * each coin was last refused. In a store of their own, so the list's entries are never mixed with them.
   */
  notes(identityKey: string): Promise<Map<string, number>>;
  setNote(identityKey: string, name: string, value: number | undefined): Promise<void>;
};

const admissionKey = (identityKey: string, a: Admission) =>
  a.kind === 'coin' ? `${identityKey}|coin|${a.txid}.${a.vout}` : `${identityKey}|tx|${a.txid}`;

/** Its own IndexedDB database per device store: the toolbox sync only writes the wallet's own tables. */
export const admissionDbName = (storageIdentityKey: string) => `bwx-inbound-admission-${storageIdentityKey}`;
const ADMISSION_STORE = 'pending';
const NOTES_STORE = 'notes';

const idbRequest = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

function idbAdmissionList(name: string): AdmissionList {
  let opened: Promise<IDBDatabase> | undefined;
  const db = () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(name, 2);
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames.contains(ADMISSION_STORE))
          r.result.createObjectStore(ADMISSION_STORE, { keyPath: 'key' });
        if (!r.result.objectStoreNames.contains(NOTES_STORE))
          r.result.createObjectStore(NOTES_STORE, { keyPath: 'key' });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }).catch((e: unknown) => {
      opened = undefined;
      throw e;
    }));
  const withStore = async <T>(
    mode: IDBTransactionMode,
    body: (s: IDBObjectStore) => Promise<T>,
    storeName: string = ADMISSION_STORE,
  ): Promise<T> => {
    const t = (await db()).transaction(storeName, mode);
    const done = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = t.onabort = () => reject(t.error);
    });
    const out = await body(t.objectStore(storeName));
    await done;
    return out;
  };
  return {
    add: (identityKey, items, now, opts) =>
      withStore('readwrite', async (s) => {
        for (const a of items) {
          const key = admissionKey(identityKey, a);
          const had = (await idbRequest(s.get(key))) as PendingAdmission | undefined;
          // Only an entry that waited for its row (or one from before the reason was kept) starts again: one waiting on
          // the chain keeps its back-off, so WhatsOnChain is not asked again early (review, 6 Nov 2026).
          // One held, or that no copy had called spendable, is looked at again when a copy newly does, or this device asks.
          // Whether that is enough is weighed then (admitOnce), never here.
          const asks = a.kind === 'coin' && !a.quiet && !a.from;
          const more = a.from?.filter((c) => !had?.from?.includes(c)) ?? [];
          const news = !!(had?.held || had?.quiet) && (asks || more.length > 0);
          // Another device's payment that was only known to be going out, and is now said to have failed.
          const said = had?.kind === 'tx' && had.claim === GOING && a.claim !== GOING;
          const fresh = had && (news || said || had.waitingFor === undefined || had.waitingFor === 'row');
          s.put(
            had
              ? {
                  ...had,
                  ...(a.kind === 'tx'
                    ? { claim: a.claim }
                    : more.length
                      ? { from: [...(had.from ?? []), ...more] }
                      : {}),
                  ...(fresh ? { tries: 0, nextAt: Math.min(had.nextAt, now) } : {}),
                }
              : {
                  ...a,
                  key,
                  identityKey,
                  firstAt: now,
                  nextAt: now + Math.max(0, opts?.delayMs ?? 0),
                  tries: 0,
                },
          );
        }
      }),
    list: (identityKey) =>
      withStore('readonly', async (s) =>
        ((await idbRequest(s.getAll())) as PendingAdmission[]).filter((e) => e.identityKey === identityKey),
      ),
    put: (e) => withStore('readwrite', async (s) => void (await idbRequest(s.put(e)))),
    remove: (key) => withStore('readwrite', async (s) => void (await idbRequest(s.delete(key)))),
    notes: (identityKey) =>
      withStore(
        'readonly',
        async (s) => {
          const out = new Map<string, number>();
          const prefix = `${identityKey}|`;
          for (const n of (await idbRequest(s.getAll())) as { key: string; value: number }[])
            if (n.key.startsWith(prefix)) out.set(n.key.slice(prefix.length), n.value);
          return out;
        },
        NOTES_STORE,
      ),
    setNote: (identityKey, name, value) =>
      withStore(
        'readwrite',
        async (s) => {
          const key = `${identityKey}|${name}`;
          if (value === undefined) await idbRequest(s.delete(key));
          else await idbRequest(s.put({ key, value }));
        },
        NOTES_STORE,
      ),
  };
}

const lists = new Map<string, AdmissionList>();
/** The admission list of the device store with this storage identity key. */
export function admissionListFor(storageIdentityKey: string): AdmissionList {
  let l = lists.get(storageIdentityKey);
  if (!l) lists.set(storageIdentityKey, (l = idbAdmissionList(admissionDbName(storageIdentityKey))));
  return l;
}

/**
 * Written before a page of a backup is merged, and taken away only once a pull has caught up (services/pullIntegrity.ts):
 * an app closed half-way still knows its balance isn't the whole of it. Never stops the merge.
 */
export const PULL_OPEN = 'pull|open';
export const PULL_DONE = 'pull|done';
async function markPullOpen(sik: string, identityKey: string, chunk: SyncChunk): Promise<void> {
  if (!sik || !Object.values(chunk).some((rows) => Array.isArray(rows) && rows.length > 0)) return;
  await admissionListFor(sik)
    .setNote(identityKey, PULL_OPEN, Date.now())
    .catch(() => undefined);
}
/** A pull has ended: everything the backup holds is here, or some of it is still to come. */
export async function markPullEnd(sik: string, identityKey: string, whole: boolean, now = Date.now()): Promise<void> {
  const list = admissionListFor(sik);
  if (whole) await list.setNote(identityKey, PULL_DONE, now);
  await list.setNote(identityKey, PULL_OPEN, whole ? undefined : now);
}

/** What is waiting on this device for this account (Settings diagnostics, tests). */
export const pendingAdmissions = (store: { getSettings(): { storageIdentityKey: string } }, identityKey: string) =>
  admissionListFor(store.getSettings().storageIdentityKey).list(identityKey);

// ── admitPending: the only way a coin from another store becomes spendable here ──

type Trx = unknown;
/** The device store calls admitPending needs (StorageIdb). */
export type AdmitStore = Omit<DeviceStore, 'getSettings'> & {
  getSettings(): { storageIdentityKey: string };
  transaction<T>(scope: (trx: Trx) => Promise<T>): Promise<T>;
  updateOutput(id: number, update: Record<string, unknown>, trx?: Trx): Promise<unknown>;
  updateTransaction(id: number, update: Record<string, unknown>, trx?: Trx): Promise<unknown>;
  findOutputBaskets?(a: { partial: Record<string, unknown> }): Promise<{ basketId?: number; name?: string }[]>;
  findProvenTxs?(a: { partial: Record<string, unknown> }): Promise<{ merklePath?: Bytes | null }[]>;
};

export type AdmitReport = {
  /** Coins made spendable. */
  admitted: number;
  /** Transaction statuses settled (failed on the chain's word, or a mined payment repaired). */
  applied: number;
  /** Entries dropped: the row failed a check, the chain says spent or on chain, or nothing is left to settle. */
  refused: number;
  /** Entries asked about and left for later. */
  waiting: number;
  /**
   * Entries given up on after 3 days of waiting on THIS device's own state (a spender of its own still in flight, an
   * output of a transaction it holds failed with nothing queued to settle it). Never one waiting on the chain (D2).
   */
  retired: number;
  /** Some entry got no clear chain answer this run: it is asked again shortly (the rest of the run went on). */
  deferred: boolean;
  /** Entries still on the list after this run. */
  left: number;
  /** Of those, transactions the backup counts as actions that this device still holds as failed (restore check). */
  pendingActions: number;
  /** When the next entry is due (ms), if any are left: the caller runs again then (D2). */
  nextAt?: number;
};

/**
 * Entries one run looks at. Each costs at most three single chain calls; UNCLEAR_STOP ends the asking early when the
 * chain stops answering.
 */
const RUN_LIMIT = 100;
/** …and when coins are asked about many at a time: how many, and how many askings go ahead of the coin being settled. */
const BULK_RUN_LIMIT = 600;
const LOOK_SIZE = 20;
const LOOK_AHEAD = 2;
/** Block headers for the money coins' proofs, before the order is settled: this many at once, for this long at most. */
const PROOFS_AT_ONCE = 8;
const PROOFS_FIRST_MS = 10_000;
const HEADER_MS = 5_000;
/** Headers that didn't come, after which a run asks for no more: every coin's transaction is asked about instead. */
const HEADER_MISSES = 3;
/** An unclear chain answer: asked again after these (then the doubling wait). It never ends the run. */
const UNCLEAR_RETRY_MS = [5_000, 15_000];
/** Unclear chain answers in a row after which a run asks the chain nothing more (task 69 review, A4: a WoC outage). */
const UNCLEAR_STOP = 3;
const FIRST_WAIT_MS = 60_000;
const MAX_WAIT_MS = 6 * 3_600_000;
const SPENT_RECHECK_MS = 3_600_000;
/**
 * A coin no copy calls spendable waits until any payment that spends it is this old, failed or cancelled ones too: a lost
 * device may still send one, and by then every device has given up on a payment that never went out (stuckSends.ts).
 * Counted from when the payment was made, never from the coin's own times: a repair or a restore moves those.
 * What this can't cover, where a coin another device's unsent payment uses may be freed and spent here:
 *  - that device was lost before the payment, or its link to the coin, reached any backup;
 *  - this device was restored by 5.2.83 or older, which dropped the link and kept no note of it;
 *  - the copy it was restored from was filled by such a device;
 *  - the payment's date is wrong, or a clock is more than a week ahead;
 *  - a copy wrongly says the coin is spendable, or the payment failed.
 * No money is lost in any of them: the network takes only one of the two payments, and the other fails.
 */
const HELD_REST_MS = 7 * 24 * 3_600_000;
/** How long the balance says a coin waits for a second check. */
const SECOND_SHOWN_MS = 24 * 3_600_000;
const NOTE_KEEP_MS = 30 * 24 * 3_600_000;
const LOCAL_GIVE_UP_MS = 3 * 24 * 3_600_000;
/**
 * Inside a prompt window (opts.prompt): an entry that arrived with that pull is asked again after this, not after the
 * 1-minute-doubling wait, and its tries are not counted. Owner, 5 Nov 2026: the phone's watcher sees the extension sweep
 * a payment and pulls at once; the sweep's change must then show within seconds, not minutes. Every check is the same.
 */
export const PROMPT_RETRY_MS = 5_000;
/**
 * A listed payment's claim when it is another device's and was going out when it came here. Nothing says it failed, so
 * only a coin of its own spent in a block by another payment ends it: until the network has it, it may still go.
 */
const GOING = 'sending';
/** The network having a payment is asked again after this: one wrong answer isn't for good. */
const SEEN_GOOD_MS = 24 * 3_600_000;
/**
 * Another device's payments going out when they came here go on the admission list, until the network has them. One that
 * has moved on since is looked at now, whatever its wait.
 */
async function listGoing(store: AdmitStore, userId: number, identityKey: string, now: number): Promise<void> {
  const list = admissionListFor(store.getSettings().storageIdentityKey);
  const listed = new Map(
    (await list.list(identityKey)).flatMap((e) => (e.kind === 'tx' ? [[e.txid.toLowerCase(), e] as const] : [])),
  );
  const going = await store.findTransactions({ partial: { userId, status: 'sending' }, noRawTx: true });
  const still = new Set(going.map((t) => t.txid?.toLowerCase()));
  for (const [txid, e] of listed)
    if (e.claim === GOING && !still.has(txid) && e.nextAt > now) await list.put({ ...e, nextAt: now });
  if (!going.length) return;
  const notes = await list.notes(identityKey);
  const add: Admission[] = [];
  for (const t of going) {
    const txid = t.txid?.toLowerCase();
    if (!txid || listed.has(txid) || now - (notes.get(`seen|${txid}`) ?? -Infinity) < SEEN_GOOD_MS) continue;
    if (await isCopyOnly(store, txid)) add.push({ kind: 'tx', txid, claim: GOING });
  }
  if (add.length) await list.add(identityKey, add, now);
}
/** Another device's payment, by its request here: a copy, which this device never sends. */
export const isCopyOnly = async (store: Pick<AdmitStore, 'findProvenTxReqs'>, txid: string): Promise<boolean> => {
  if (typeof store.findProvenTxReqs !== 'function') return false;
  const reqs = await store.findProvenTxReqs({ partial: { txid } });
  return reqs.length > 0 && reqs.every((q) => q.status === 'nosend');
};
/** A device transaction that may already be on the network: sent, or being sent, by this device's monitor. */
const BROADCAST = new Set(['sending', 'unproven', 'unprocessed']);

/**
 * Baskets the wallet shows and counts as its own coins, tokens, collectibles, names and locks (with their legacy names).
 * A site's own basket is not one: what is in it may be locked by the site's contract.
 */
const OWN_COIN_BASKETS: ReadonlySet<string> = new Set([
  ...[FUNDING_BASKET, DEPOSIT_BASKET, ORDINALS_BASKET, BSV21_BASKET, BSV20_BASKET, OPNS_BASKET, LOCK_BASKET],
  ...['ordinals', 'p 1sat ordinals', 'p 1sat bsv21', 'p 1sat opns', 'p 1sat lock'],
]);

/** The coins the balance counts. */
const MONEY_BASKETS: ReadonlySet<string> = new Set([FUNDING_BASKET, DEPOSIT_BASKET]);

const runs = new Map<string, Promise<unknown>>();
/** How often a page's links and failures were noted, by store: a run already going reads them again (admitOnce). */
const linkNews = new Map<string, number>();
/** The last entry whose row each list's pre-pass looked up, by store and account: the next run goes on after it. */
const lastLooked = new Map<string, string>();

/**
 * Work through this device's admission list for this account, outside the storage locks (C5): reads, then the
 * chain's word, then one IndexedDB transaction that writes only if the row is still as it was read. Runs one at a
 * time per store and account. Transactions first, so a coin whose spender another device aborted is free (C3).
 */
export type AdmitOptions = {
  now?: () => number;
  limit?: number;
  /** Entries first listed at or after `from` are retried every PROMPT_RETRY_MS until `until` (a watcher's pull). */
  prompt?: { from: number; until: number };
};

export function admitPending(
  store: AdmitStore,
  identityKey: string,
  v: InboundVerifier,
  opts: AdmitOptions = {},
): Promise<AdmitReport> {
  const key = `${store.getSettings().storageIdentityKey}|${identityKey}`;
  const run = (runs.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => admitOnce(store, identityKey, v, opts));
  runs.set(key, run);
  run.then(
    () => runs.get(key) === run && runs.delete(key),
    () => runs.get(key) === run && runs.delete(key),
  );
  return run;
}

type Waiting = 'chain' | 'local';

/**
 * Outpoints a transaction of this device's not yet settled on the network spends (fix 7 review, finding 1): every
 * transaction in an IN_FLIGHT state, read from its own bytes. Such a coin may have reached this device with its spend
 * link dropped (rule 3 and N1 drop a link to a payment that isn't completed), so its row alone says nothing. A
 * transaction with no bytes yet (unsigned) reserves every output of each transaction its input BEEF carries.
 */
export async function reservedByInFlight(
  store: Pick<DeviceStore, 'findTransactions'>,
  userId: number,
  statuses: Iterable<string> = IN_FLIGHT,
  but?: (t: TxRow) => boolean,
): Promise<{ outpoints: Set<string>; txids: Set<string> }> {
  const outpoints = new Set<string>();
  const txids = new Set<string>();
  for (const status of statuses) {
    for (const t of await store.findTransactions({ partial: { userId, status } })) {
      if (but?.(t)) continue;
      let read = false;
      if (t.rawTx?.length) {
        try {
          for (const i of Transaction.fromBinary(Array.from(t.rawTx)).inputs)
            if (i.sourceTXID) outpoints.add(`${i.sourceTXID.toLowerCase()}.${i.sourceOutputIndex}`);
          read = true;
        } catch {
          // unreadable bytes: fall back to the input BEEF
        }
      }
      if (read) continue;
      if (t.inputBEEF?.length) {
        try {
          for (const b of Beef.fromBinary(Array.from(t.inputBEEF)).txs) txids.add(b.txid.toLowerCase());
        } catch {
          // nothing readable: nothing reserved by it
        }
      }
    }
  }
  return { outpoints, txids };
}
/** A payment that uses a coin: its reference (else its txid), when it was made, and for a copy's link that copy's number for it. */
type UsedBy = { payment: string; txid?: string; at: number; by?: string };
/**
 * Every coin that a payment made since `since` spends, whatever has become of it. By its
 * own bytes; with none that can be read, every output its input BEEF carries ("txid.*").
 */
async function spentSince(
  store: AdmitStore,
  userId: number,
  since: number,
  now: number,
  /** When this device first saw a payment with no date, or one still to come, by its reference. */
  firstSeen: (reference: string) => Promise<number>,
  madeHere: (txid: string) => boolean,
): Promise<Map<string, UsedBy[]>> {
  const out = new Map<string, UsedBy[]>();
  for (const { transactionId, txid, reference, status, created_at } of await store.findTransactions({
    partial: { userId },
    noRawTx: true,
  })) {
    if (status === 'failed' && txid && madeHere(txid)) continue; // its own maker has given it up
    const made = time(created_at as Date | undefined);
    const at = Number.isNaN(made) || made > now ? await firstSeen(String(txid ?? reference ?? transactionId)) : made;
    if (at < since) continue;
    const payment = String(reference ?? txid ?? transactionId);
    const say = (coin: string) =>
      out.set(coin, [...(out.get(coin) ?? []), { payment, at, ...(txid && { txid: txid.toLowerCase() }) }]);
    const [t] = await store.findTransactions({ partial: { userId, transactionId } });
    const got = txid ? await store.getProvenOrRawTx?.(txid).catch(() => undefined) : undefined;
    let read = false;
    for (const raw of [t?.rawTx, got?.rawTx, got?.proven?.rawTx]) {
      if (read || !raw?.length) continue;
      try {
        for (const i of Transaction.fromBinary(Array.from(raw)).inputs)
          if (i.sourceTXID) say(`${i.sourceTXID.toLowerCase()}.${i.sourceOutputIndex}`);
        read = true;
      } catch {
        // unreadable bytes: the next, then the input BEEF
      }
    }
    if (read || !t?.inputBEEF?.length) continue;
    try {
      for (const b of Beef.fromBinary(Array.from(t.inputBEEF)).txs) say(`${b.txid.toLowerCase()}.*`);
    } catch {
      // nothing readable: only the note of a link says what it spends
    }
  }
  return out;
}
const isReserved = (r: { outpoints: Set<string>; txids: Set<string> }, txid: string, vout: number) =>
  r.outpoints.has(`${txid.toLowerCase()}.${vout}`) || r.txids.has(txid.toLowerCase());

/** This device holds a row for the entry: its transaction (a tx entry), or that transaction's output (a coin). */
async function hasRow(store: AdmitStore, userId: number, e: PendingAdmission): Promise<boolean> {
  const [t] = await store.findTransactions({ partial: { userId, txid: e.txid }, noRawTx: true });
  if (e.kind === 'tx') return !!t && typeof t.transactionId === 'number';
  const rows =
    t && typeof t.transactionId === 'number'
      ? await store.findOutputs({ partial: { userId, transactionId: t.transactionId, vout: e.vout } })
      : await store.findOutputs({ partial: { userId, txid: e.txid, vout: e.vout } });
  return rows.some((r) => typeof r.outputId === 'number');
}

/** 0 plain BSV (the default basket, wallet change), 1 token, 2 anything else (names, NFTs, ordinals). */
type CoinClass = 0 | 1 | 2;

/**
 * `due` with its coin entries ordered money first (wallet change and the funding and deposit baskets, the biggest coin
 * first), then tokens, then the rest, each newest first. Transactions stay in front. Reads this device's own rows only;
 * the order is all it decides.
 */
async function plainFirst(
  store: AdmitStore,
  userId: number,
  due: PendingAdmission[],
  proven: (txid: string) => Promise<boolean>,
): Promise<PendingAdmission[]> {
  const baskets = new Map<number, string>();
  try {
    for (const b of (await store.findOutputBaskets?.({ partial: { userId } })) ?? [])
      if (typeof b.basketId === 'number' && b.name) baskets.set(b.basketId, b.name);
  } catch {
    // no basket names: change and token scripts still sort
  }
  const rank = new Map<string, { cls: CoinClass; sats: number; at: number; id: number }>();
  for (const e of due) {
    if (e.kind !== 'coin') continue;
    let r: { cls: CoinClass; sats: number; at: number; id: number } = { cls: 2, sats: 0, at: 0, id: 0 };
    try {
      const [t] = await store.findTransactions({ partial: { userId, txid: e.txid }, noRawTx: true });
      const rows =
        t && typeof t.transactionId === 'number'
          ? await store.findOutputs({ partial: { userId, transactionId: t.transactionId, vout: e.vout } })
          : await store.findOutputs({ partial: { userId, txid: e.txid, vout: e.vout } });
      const row = rows.length === 1 ? rows[0] : undefined;
      if (row) {
        const name = row.basketId != null ? baskets.get(row.basketId) : undefined;
        const script = hex(row.lockingScript);
        const cls: CoinClass =
          isWalletChange(row) || (name !== undefined && MONEY_BASKETS.has(name))
            ? 0
            : (name !== undefined && TOKEN_BASKETS.includes(name)) || (script && tokenFacts(script, e.txid, e.vout))
              ? 1
              : 2;
        const at = time(row.updated_at);
        r = {
          cls,
          sats: cls === 0 ? (row.satoshis ?? 0) : 0,
          at: Number.isNaN(at) ? Number.MAX_SAFE_INTEGER : at,
          id: row.outputId ?? 0,
        };
      }
    } catch {
      // unreadable: ordered last, still checked
    }
    rank.set(e.key, r);
  }
  // The size is the copy's word: money whose transaction is proven in a block goes ahead of any that isn't.
  const inBlock = new Set<string>();
  const money = [...new Set(due.filter((e) => rank.get(e.key)?.cls === 0).map((e) => e.txid))];
  const until = Date.now() + PROOFS_FIRST_MS;
  let next = 0;
  await Promise.all(
    Array.from({ length: PROOFS_AT_ONCE }, async () => {
      while (next < money.length && Date.now() < until) {
        const txid = money[next++];
        if (await proven(txid)) inBlock.add(txid);
      }
    }),
  );
  const txs = due.filter((e) => e.kind === 'tx');
  const coins = due
    .filter((e) => e.kind === 'coin')
    .sort((a, b) => {
      const x = rank.get(a.key)!;
      const y = rank.get(b.key)!;
      return (
        x.cls - y.cls ||
        Number(inBlock.has(b.txid)) - Number(inBlock.has(a.txid)) ||
        y.sats - x.sats ||
        y.at - x.at ||
        y.id - x.id
      );
    });
  return [...txs, ...coins];
}

async function admitOnce(
  store: AdmitStore,
  identityKey: string,
  v: InboundVerifier,
  opts: AdmitOptions,
): Promise<AdmitReport> {
  const now = opts.now?.() ?? Date.now();
  const sik = store.getSettings().storageIdentityKey;
  const list = admissionListFor(sik);
  const report: AdmitReport = {
    admitted: 0,
    applied: 0,
    refused: 0,
    waiting: 0,
    retired: 0,
    deferred: false,
    left: 0,
    pendingActions: 0,
  };
  const count = async () => {
    const left = await list.list(identityKey);
    report.left = left.length;
    report.pendingActions = left.filter((e) => e.kind === 'tx' && e.claim !== 'failed' && e.claim !== GOING).length;
    report.nextAt = left.length ? Math.min(...left.map((e) => e.nextAt)) : undefined;
    return report;
  };
  const user = (await store.findUsers({ partial: { identityKey } }))[0];
  if (!user) return count();
  const userId = user.userId;
  await listGoing(store, userId, identityKey, now);
  const all = await list.list(identityKey);
  // An entry waiting for its row (its page not merged then) is due once the row is here, its back-off reset: the
  // back-off counted tries that could never succeed (6 Nov 2026: the phone's f8e91f14:0 and a1972e3f:0, 12.1M sats, held
  // not spendable for hours after the deep pull merged their rows). Entries from before the reason was kept are looked
  // at once. Only reads of this device's store here (a bounded number per run); every check still runs below.
  // The look-ups go round the list (by key, starting after the last one looked at), so a long list is covered over
  // a few runs rather than its first entries every time.
  const candidates = all
    .filter((e) => e.nextAt > now && e.tries > 0 && (e.waitingFor === undefined || e.waitingFor === 'row'))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const key = `${store.getSettings().storageIdentityKey}|${identityKey}`;
  const last = lastLooked.get(key);
  const start =
    last === undefined
      ? 0
      : Math.max(
          0,
          candidates.findIndex((e) => e.key > last),
        );
  const turn = [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, 4 * (opts.limit ?? RUN_LIMIT));
  for (const e of turn) {
    lastLooked.set(key, e.key);
    if (await hasRow(store, userId, e)) {
      e.nextAt = now;
      e.tries = 0;
    }
  }
  const limit = opts.limit ?? (v.look ? BULK_RUN_LIMIT : RUN_LIMIT);
  const dueAll = all
    .filter((e) => e.nextAt <= now)
    .sort((a, b) => (a.kind !== b.kind ? (a.kind === 'tx' ? -1 : 1) : a.nextAt - b.nextAt));
  const cache = <T>(ask: (txid: string) => Promise<T>) => {
    const m = new Map<string, Promise<T>>();
    return (txid: string) => {
      if (!m.has(txid)) m.set(txid, ask(txid));
      return m.get(txid)!;
    };
  };
  let headerMisses = 0;
  const roots = new Map<string, Promise<boolean>>();
  const rootStands = (root: string, height: number) => {
    const k = `${height}|${root}`;
    if (!roots.has(k))
      roots.set(
        k,
        (async () => {
          if (!v.rootStands || headerMisses >= HEADER_MISSES) return false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              v.rootStands(root, height),
              new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error('no header')), HEADER_MS))),
            ]);
          } catch {
            headerMisses++;
            return false;
          } finally {
            clearTimeout(timer);
          }
        })(),
      );
    return roots.get(k)!;
  };
  /** The proof held here for this transaction is really its place in the block at that height, by the block's header. */
  const proven = cache(async (txid) => {
    try {
      const path = (await store.findProvenTxs?.({ partial: { txid } }))?.[0]?.merklePath;
      if (!path?.length) return false;
      const p = MerklePath.fromBinary(Array.from(path));
      return await rootStands(p.computeRoot(txid), p.blockHeight);
    } catch {
      return false;
    }
  });
  // Only the order changes (never what counts as spendable): money first, what is proven in a block and then the biggest
  // coin first, then tokens, then a site's coins, names, NFTs and ordinals.
  const due = (await plainFirst(store, userId, dueAll, proven)).slice(0, limit);
  // The chain's word on the coins, many at a time and a few askings ahead (a restore can bring hundreds).
  const many = <T>(ops: string[], ask: ((ops: string[]) => Promise<Map<string, T>>) | undefined) => {
    const group = new Map(ops.map((op, i) => [op, Math.floor(i / LOOK_SIZE)]));
    const answers: Promise<Map<string, T>>[] = [];
    return async (op: string): Promise<T | undefined> => {
      const at = group.get(op);
      if (!ask || at === undefined) return undefined;
      for (let i = answers.length; i <= at + LOOK_AHEAD && i * LOOK_SIZE < ops.length; i++)
        answers.push(ask(ops.slice(i * LOOK_SIZE, (i + 1) * LOOK_SIZE)).catch(() => new Map<string, T>()));
      return (await answers[at]).get(op);
    };
  };
  const opsOf = (es: PendingAdmission[]) => es.map((e) => `${e.txid}.${e.kind === 'coin' ? e.vout : 0}`);
  const dueCoins = due.filter((e) => e.kind === 'coin');
  const lookMany = many(
    opsOf(dueCoins),
    v.look &&
      (async (ops) => {
        const said = await v.look!(ops);
        // What each unspent one needs next, begun now: its proof held to its header, else its transaction asked about.
        for (const [op, s] of said)
          if (s.state === 'unspent')
            void proven(op.slice(0, 64)).then((yes) => (yes ? undefined : known(op.slice(0, 64))));
        return said;
      }),
  );
  /** What the many-at-once lookup said about a coin; undefined: no clean answer (or no such lookup), ask on its own. */
  const looked = async (op: string) => {
    const said = await lookMany(op);
    if (said) unclearInRow = 0;
    return said;
  };
  /** Coins refused while no copy called them spendable: one that does later gets them no lighter check. */
  const setAside = new Set([...(await list.notes(identityKey)).keys()].filter((n) => n.startsWith('setaside|')));
  const careful = (e: PendingAdmission) =>
    e.kind === 'coin' && (!!e.quiet || !!e.held || setAside.has(`setaside|${e.txid.toLowerCase()}.${e.vout}`));
  /** The second source's word on such a coin. */
  const secondSays = many(opsOf(dueCoins.filter(careful)), v.second?.bind(v));
  /** Transactions still to be settled: a coin of one of them waits as long as its transaction does. */
  const txQueued = new Set(all.filter((e) => e.kind === 'tx').map((e) => e.txid));

  const finish = async (e: PendingAdmission, outcome: 'admitted' | 'applied' | 'refused') => {
    await list.remove(e.key);
    if (e.kind === 'tx') txQueued.delete(e.txid);
    report[outcome]++;
  };
  /**
   * Ask again later. An entry waiting on the chain is never given up on (D2): its row passed every local check, and
   * an honest coin must come back however long WhatsOnChain and the 1Sat stack take. One waiting on this device's own
   * state is dropped after 3 days, its coin left not spendable (the device's own repairs see it).
   */
  const wait = async (e: PendingAdmission, why: Waiting, at?: number, waitingFor: 'row' | 'other' = 'other') => {
    if (why === 'local' && now - e.firstAt >= LOCAL_GIVE_UP_MS) {
      await list.remove(e.key);
      report.retired++;
      v.log?.(`[inbound-sync] gave up on ${e.kind} ${e.txid}${e.kind === 'coin' ? `.${e.vout}` : ''}: left as is`);
      return;
    }
    const prompt = at === undefined && !!opts.prompt && e.firstAt >= opts.prompt.from && now < opts.prompt.until;
    await list.put(
      prompt
        ? { ...e, waitingFor, nextAt: now + PROMPT_RETRY_MS }
        : {
            ...e,
            waitingFor,
            ours: why === 'local' && waitingFor === 'other' ? true : undefined,
            tries: e.tries + 1,
            nextAt: at ?? now + Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(e.tries, 20)),
          },
    );
    report.waiting++;
  };
  /** Unclear chain answers in a row this run; any clear answer resets it. At UNCLEAR_STOP the run asks no more. */
  let unclearInRow = 0;
  const heard = <T extends string | { state: string }>(x: T): T => {
    if ((typeof x === 'string' ? x : x.state) !== 'unclear') unclearInRow = 0;
    return x;
  };
  /** An unclear chain answer: a short retry (5 s, then 15 s), then the usual doubling wait. */
  const unclearWait = (e: PendingAdmission) => {
    report.deferred = true;
    unclearInRow++;
    const at = UNCLEAR_RETRY_MS[e.tries];
    return wait(e, 'chain', at === undefined ? undefined : now + at);
  };
  /** The chain has never seen this transaction (a coin's, or one a copy doesn't call failed): it waits, and said twice an hour apart it isn't counted as coming. */
  const neverSeen = (e: PendingAdmission) =>
    wait(
      {
        ...e,
        unseenAt: e.unseenAt ?? now,
        ...(e.unseenAt !== undefined && now - e.unseenAt >= SPENT_RECHECK_MS && { unseen: true as const }),
      },
      'chain',
    );
  const known = cache((txid) =>
    (v.txKnown ? v.txKnown(txid).catch((): 'unclear' => 'unclear') : Promise.resolve<'unknown'>('unknown')).then(heard),
  );
  const chainTx = cache((txid) =>
    (v.chainTx
      ? v.chainTx(txid).catch((): ChainTx => ({ state: 'unclear' }))
      : Promise.resolve<ChainTx>({ state: 'unclear' })
    ).then(heard),
  );
  const txStatus = async (transactionId: number | null | undefined) =>
    typeof transactionId === 'number'
      ? (await store.findTransactions({ partial: { userId, transactionId }, noRawTx: true }))[0]?.status
      : undefined;
  /**
   * The raw transaction for `txid` the device holds: its proof's or request's bytes, else its transaction row's. Any
   * bytes that hash to the txid are that transaction, wherever they came from; bytes that don't are null (refused).
   */
  const deviceTx = async (txid: string) => {
    const r =
      typeof store.getProvenOrRawTx === 'function'
        ? await store.getProvenOrRawTx(txid).catch(() => undefined)
        : undefined;
    let raw = r?.rawTx ?? r?.proven?.rawTx;
    if (!raw?.length) raw = (await store.findTransactions({ partial: { userId, txid } }))[0]?.rawTx ?? undefined;
    return raw?.length ? (parseRawTx(raw, txid) ?? null) : undefined;
  };

  /**
   * The chain has a transaction this device holds as failed (C4, D6): not failed. Its status becomes 'unproven' (the
   * monitor proves it from there) and the coins it spends are marked spent by it, all only if it is still as read.
   * A coin it spends that another live payment of this device has spent since is never handed over here (#385 fifth
   * review, L1): 'contested', nothing written; the gated repair (services/failedRowRepair.ts) settles it.
   */
  const settleMined = async (t: TxRow, txid: string): Promise<boolean | 'contested'> => {
    let tx = await deviceTx(txid);
    if (!tx) {
      const c = await chainTx(txid);
      tx = c.state === 'found' ? parseRawTx(c.rawTx, txid) : undefined;
    }
    return store.transaction(async (trx) => {
      const [cur] = await store.findTransactions({
        partial: { userId, transactionId: t.transactionId },
        noRawTx: true,
        trx,
      });
      if (!cur || cur.status !== 'failed' || (cur.provenTxId ?? null) !== (t.provenTxId ?? null)) return false;
      if (!tx) return 'contested'; // its coins can't be checked: never set going unchecked
      for (const input of tx.inputs) {
        if (!input.sourceTXID) continue;
        const [o] = await store.findOutputs({
          partial: { userId, txid: input.sourceTXID, vout: input.sourceOutputIndex },
          trx,
        });
        if (typeof o?.spentBy !== 'number' || o.spentBy === t.transactionId) continue;
        const [by] = await store.findTransactions({
          partial: { userId, transactionId: o.spentBy },
          noRawTx: true,
          trx,
        });
        if (by && by.status !== 'failed') return 'contested';
      }
      await store.updateTransaction(t.transactionId!, { status: 'unproven' }, trx);
      for (const input of tx?.inputs ?? []) {
        if (!input.sourceTXID) continue;
        const [spent] = await store.findOutputs({
          partial: { userId, txid: input.sourceTXID, vout: input.sourceOutputIndex },
          trx,
        });
        if (spent?.outputId !== undefined && (spent.spendable === true || spent.spentBy == null))
          await store.updateOutput(spent.outputId, { spendable: false, spentBy: t.transactionId }, trx);
      }
      return true;
    });
  };
  /** Set a transaction's status if it is still as it was read. */
  const setStatus = (t: TxRow, status: string) =>
    store.transaction(async (trx) => {
      const [cur] = await store.findTransactions({
        partial: { userId, transactionId: t.transactionId },
        noRawTx: true,
        trx,
      });
      if (!cur || cur.status !== t.status || (cur.provenTxId ?? null) !== (t.provenTxId ?? null)) return false;
      await store.updateTransaction(t.transactionId!, { status }, trx);
      return true;
    });
  /**
   * This device is sending or tracking the transaction itself: its own proof request, still live (not failed). A
   * 'nosend' request under a payment that is 'sending' or on its way is a copy of another device's (every copy arrives
   * so, and this device never sends it): the device that made it decides (three-device test, 30 Dec 2026: counted as
   * ours, a payment the other device had given up on stayed "sending" here for ever, its coins missing).
   */
  const ownRequestLive = async (txid: string) =>
    typeof store.findProvenTxReqs === 'function' &&
    (await store.findProvenTxReqs({ partial: { txid } })).some(
      (q) => !REQ_FAILED.has(String(q.status)) && q.status !== 'nosend',
    );
  const hasCopyRequest = async (txid: string) =>
    typeof store.findProvenTxReqs === 'function' &&
    (await store.findProvenTxReqs({ partial: { txid } })).some((q) => q.status === 'nosend');
  /**
   * Can this payment never be on chain? 'never': a coin it spends is spent by another payment deep in the chain. 'may': none is
   * known to be. 'itself': a source says this very payment spent one. 'unclear': a coin couldn't be asked about. Only WhatsOnChain says `confirmed` (chainSources.ts): the
   * second source's word on a spend, by itself, never gives a payment up.
   */
  const outspent = async (txid: string): Promise<'never' | 'may' | 'itself' | 'unclear'> => {
    const tx = await deviceTx(txid);
    if (!tx) return 'may';
    let clear = true;
    let never = false;
    for (const i of tx.inputs.slice(0, 50)) {
      if (!i.sourceTXID) continue;
      const st = heard(
        await v.spent(`${i.sourceTXID}.${i.sourceOutputIndex}`).catch((): SpendState => ({ state: 'unclear' })),
      );
      if (st.state === 'spent' && st.by === txid) return 'itself';
      if (!never && st.state === 'spent' && (st as { confirmed?: boolean }).confirmed)
        never = !!(await v.buried?.(st.by).catch(() => false));
      if (st.state === 'unclear') clear = false;
    }
    if (never) return 'never';
    return clear ? 'may' : 'unclear';
  };

  /**
   * Set a payment failed here. The coins it holds go on the list first (an app closed in between asks again), so the
   * chain decides each: nothing else here would ever look at them, and none is freed unasked. The wait they may have had
   * on this payment is over; one waiting on the chain keeps its own.
   */
  const giveUp = async (e: PendingAdmission, t: TxRow, proven = false): Promise<'applied' | 'refused'> => {
    const linked: { txid: string; vout: number }[] = [];
    // A payment taking back another's coin leaves that coin to it, as the toolbox does.
    const back = await store.findTransactions({ partial: { userId, noSendExpiryReclaimTxid: e.txid }, noRawTx: true });
    if (!back.length)
      for (const o of await store.findOutputs({ partial: { spentBy: t.transactionId } })) {
        if (o.basketId == null) continue;
        const txid =
          o.txid ||
          (await store.findTransactions({ partial: { transactionId: o.transactionId }, noRawTx: true }))[0]?.txid;
        if (txid) linked.push({ txid: txid.toLowerCase(), vout: o.vout });
      }
    await list.setNote(identityKey, `absent|${e.txid.toLowerCase()}`, now);
    linkNews.set(sik, (linkNews.get(sik) ?? 0) + 1);
    const listed = new Set<string>();
    await recheckInputs(
      store as unknown as InputStore,
      userId,
      e.txid,
      async (st, key, coins) => {
        for (const c of coins) listed.add(`${c.txid}.${c.vout}`);
        await queueForAdmission(st, key, coins);
      },
      linked,
    );
    for (const c of listed.size ? await list.list(identityKey) : [])
      if (c.kind === 'coin' && listed.has(`${c.txid}.${c.vout}`) && c.spentAt === undefined && c.nextAt > now)
        await list.put({ ...c, nextAt: now, tries: 0 });
    if (!(await setStatus(t, 'failed'))) return 'refused'; // its status has moved on: it may be going after all
    // It can never go, so it holds none of its coins, whatever the copy that linked them has still to say.
    if (proven) {
      await list.setNote(identityKey, `never|${e.txid.toLowerCase()}`, now);
      linkNews.set(sik, (linkNews.get(sik) ?? 0) + 1);
    }
    return 'applied';
  };
  /**
   * Called failed by the backup, but the network has it: the coins it spends are spent. One a payment of this device's
   * own is using is written down again (the page calling it failed crossed that off), so it goes here if that one fails.
   */
  const notFailed = async (e: PendingAdmission) => {
    const m = await markInputs(store as unknown as MarkStore, userId, e.txid);
    await keepHeld(store as unknown as MarkStore, identityKey, e.txid, m.held);
    return finish(e, 'refused');
  };

  /** Another device's payment, going out when it came here: has the network got it, or can it never go? */
  const settleGoing = async (e: PendingAdmission, t: TxRow) => {
    if (t.status !== 'sending' || !(await isCopyOnly(store, e.txid))) return finish(e, 'refused');
    const seen = async () => {
      await list.setNote(identityKey, `seen|${e.txid.toLowerCase()}`, now);
      return finish(e, 'refused');
    };
    const k = await known(e.txid);
    if (k === 'known') return seen();
    const any = v.knownAnywhere
      ? heard(await v.knownAnywhere(e.txid).catch((): 'unclear' => 'unclear'))
      : ('unclear' as const);
    if (any === 'known') return seen();
    const dead = await outspent(e.txid);
    if (dead === 'itself') return seen();
    // A broadcaster can keep the record of a payment it refused, and then never answers "not found" (neverGoes.ts).
    if (dead === 'never' && k === 'unknown') {
      if (BALANCE_SWITCHES.refusedElsewhere === 'on') return finish(e, await giveUp(e, t, true));
      await list.setNote(identityKey, `would|dead|${e.txid.toLowerCase()}`, now);
    }
    return k === 'unclear' ? unclearWait(e) : wait(e, 'chain');
  };

  const settleTx = async (e: PendingAdmission) => {
    const [t] = await store.findTransactions({ partial: { userId, txid: e.txid }, noRawTx: true });
    // Not there (yet): its page may still be merging, or the app was stopped mid-merge (D3). Asked again shortly.
    if (!t || typeof t.transactionId !== 'number') return wait(e, 'local', undefined, 'row');
    if (e.claim === GOING) return settleGoing(e, t);
    const toFailed = e.claim === 'failed';
    if (toFailed ? t.status === 'failed' || t.status === 'completed' || t.provenTxId != null : t.status !== 'failed')
      return finish(e, 'refused'); // settled already, or a transaction never undone from a backup
    // This device's own payment, sent or being sent and still tracked by its monitor: its monitor decides, not a
    // backup on WhatsOnChain's word (D7: WoC can take minutes to index a broadcast).
    if (toFailed && BROADCAST.has(String(t.status)) && (await ownRequestLive(e.txid))) return finish(e, 'refused');
    const k = await known(e.txid);
    if (k === 'unclear') return unclearWait({ ...e, missingAt: undefined });
    // A copy of a payment another device made, sent or was sending, and now calls failed. Its coins may be free, or it
    // may yet land: failed here only on a definite answer. Either one of its coins is spent in a block by another
    // payment; or every source says "not found", and still does an hour later. No answer proves nothing.
    if (toFailed && BROADCAST.has(String(t.status)) && (await hasCopyRequest(e.txid))) {
      if (k === 'known') return notFailed(e);
      const dead = await outspent(e.txid);
      if (dead === 'itself') return notFailed(e); // a source has it: known, whatever the lookups say
      const any = v.knownAnywhere
        ? heard(await v.knownAnywhere(e.txid).catch((): 'unclear' => 'unclear'))
        : ('unclear' as const);
      if (any === 'known') return notFailed(e); // whatever a block says of its coins
      if (dead === 'never') return finish(e, await giveUp(e, t, true));
      if (any === 'unclear' || dead === 'unclear') return unclearWait({ ...e, missingAt: undefined });
      if (e.missingAt !== undefined && now - e.missingAt >= SPENT_RECHECK_MS) return finish(e, await giveUp(e, t));
      const since = e.missingAt ?? now;
      return wait({ ...e, missingAt: since }, 'chain', since + SPENT_RECHECK_MS);
    }
    // To failed: only when the chain has never seen it (a payment another device saw refused or aborted).
    if (toFailed) return k === 'unknown' ? finish(e, await giveUp(e, t)) : notFailed(e);
    // From failed: only once the chain has it, through the wallet's own mined-payment repair when there is one.
    if (k !== 'known') return neverSeen(e);
    if (v.recover) {
      const r = await v.recover(e.txid).catch((): 'wait' => 'wait');
      if (r === 'wait') return wait(e, 'chain');
      if (r === 'restored') return finish(e, 'applied');
      // Nothing of ours to restore (its change spent elsewhere, or none): the chain still has it, so not failed (D6).
    }
    const settled = await settleMined(t, e.txid);
    if (settled === 'contested') return wait(e, 'chain');
    return settled ? finish(e, 'applied') : finish(e, 'refused');
  };

  /** The device's row for a coin entry: by its transaction and vout (a row may have no txid: D1), else by outpoint. */
  const coinRow = async (e: PendingAdmission): Promise<OutputRow | 'many' | undefined> => {
    const [t] = await store.findTransactions({ partial: { userId, txid: e.txid }, noRawTx: true });
    const rows =
      t && typeof t.transactionId === 'number'
        ? await store.findOutputs({ partial: { userId, transactionId: t.transactionId, vout: e.vout } })
        : await store.findOutputs({ partial: { userId, txid: e.txid, vout: e.vout } });
    return rows.length > 1 ? 'many' : rows[0];
  };
  const sameOutput = (out: { lockingScript: Script; satoshis?: number } | undefined, row: OutputRow, script: string) =>
    !!out &&
    out.lockingScript.toHex().toLowerCase() === script &&
    (typeof row.satoshis !== 'number' || out.satoshis === row.satoshis);

  /**
   * A coin entry dropped, its row left not spendable: why, in the log (fix 7: the extension's 2a5d3e03:0 left no
   * trace), and noted, so the held-token check doesn't list it again for REFUSED_SKIP_MS (fix 7 review, finding 2).
   */
  const refuse = async (e: PendingAdmission, why: string) => {
    v.log?.(`[inbound-sync] ${e.txid}.${e.vout ?? 0} not admitted: ${why}`);
    await list.setNote(identityKey, `refused|${e.txid}.${e.vout ?? 0}`, now).catch(() => undefined);
    if (careful(e))
      await list.setNote(identityKey, `setaside|${e.txid.toLowerCase()}.${e.vout}`, now).catch(() => undefined);
    return finish(e, 'refused');
  };
  /**
   * The chain said spent, and still did an hour later (1p checks, 21 Nov 2026): the row, still not spendable as read,
   * is written again with a fresh time, so the next push tells every backup. Kept at its old time (as a hold is), the
   * backups went on calling the coin spendable, and the next instant restore from our server counted it (85126e91.3).
   */
  const markSpentForBackups = async (outputId: number, read: OutputRow) => {
    await store
      .transaction(async (trx) => {
        const [cur] = await store.findOutputs({ partial: { userId, outputId }, trx });
        if (!cur || cur.spendable === true || (cur.spentBy ?? null) !== (read.spentBy ?? null)) return;
        const at = Math.max(now, Date.now(), (time(cur.updated_at) || 0) + 1);
        await store.updateOutput(outputId, { spendable: false, updated_at: new Date(at) }, trx);
      })
      .catch((err: unknown) => v.log?.('[inbound-sync] a spent coin was not marked for the backups:', err));
  };
  let names: Promise<Map<number, string>> | undefined;
  const basketNames = () =>
    (names ??= (async () => {
      const m = new Map<number, string>();
      for (const b of (await store.findOutputBaskets?.({ partial: { userId } })) ?? [])
        if (typeof b.basketId === 'number' && b.name) m.set(b.basketId, b.name);
      return m;
    })());
  let spentLately: Promise<Map<string, UsedBy[]>> | undefined;
  /** The payments copies have linked each coin to (InboundReport usedBy), and those a copy has as failed: as noted now. */
  type Links = {
    to: Map<string, UsedBy[]>;
    failed: { by: string; txid: string }[];
    free: Set<string>;
    never: Set<string>;
    absent: Set<string>;
  };
  let linked: { at: number; to: Promise<Links> } | undefined;
  const links = () => {
    const at = linkNews.get(sik) ?? 0;
    if (linked?.at !== at)
      linked = {
        at,
        to: list.notes(identityKey).then((notes) => {
          const out: Links = { to: new Map(), failed: [], free: new Set(), never: new Set(), absent: new Set() };
          for (const [name, made] of notes) {
            const [kind, a, b, txid, ...payment] = name.split('|');
            if (kind === 'gaveup') out.failed.push({ by: a, txid: b });
            if (kind === 'free') out.free.add(`${a}|${b}`);
            if (kind === 'never') out.never.add(a);
            if (kind === 'absent') out.absent.add(a);
            if (kind === 'linked')
              out.to.set(a, [...(out.to.get(a) ?? []), { by: b, txid, payment: payment.join('|'), at: made }]);
          }
          return out;
        }),
      };
    return linked.to;
  };
  const copyOf = (by: string) => by.slice(0, by.lastIndexOf(':'));
  /**
   * When the latest payment made within the week that may still use this coin was made; undefined: none, so it needn't
   * wait. Worked out afresh each time, never kept. A link a copy gave stands until that same copy has that same payment
   * (by its txid, else the copy's own number for it) as failed, and either calls the coin spendable or every source
   * says the network doesn't have that payment (giveUp); or until this device, if it
   * made the payment itself, has it as failed, or has found over a day that the network doesn't have one another copy called
   * completed (unheardPayments.ts). Every link has to be over. Another copy's word never ends one, nor does a
   * date from another clock, nor this device's own row for a payment that came from a copy (it can be behind).
   */
  const usedUntil = async (e: PendingAdmission): Promise<number | undefined> => {
    const coin = e.txid.toLowerCase();
    const { to, failed, free, never, absent } = await links();
    const named = to.get(`${coin}.${e.vout}`) ?? [];
    const over: UsedBy[] = [];
    for (const u of named) {
      const by = u.by!;
      const there = failed.some((f) =>
        copyOf(f.by) !== copyOf(by) ? false : f.txid && u.txid ? f.txid === u.txid : f.by === by,
      );
      if (u.txid && never.has(u.txid)) over.push(u);
      else if (there && (free.has(`${coin}.${e.vout}|${copyOf(by)}`) || (u.txid && absent.has(u.txid)))) over.push(u);
      else if (u.txid && v.madeHere?.(u.txid)) {
        const [mine] = await store.findTransactions({ partial: { userId, txid: u.txid }, noRawTx: true });
        if (mine?.status === 'failed') over.push(u);
      }
    }
    const lately = careful(e) ? await (spentLately ??= usedLately()) : undefined;
    const open = [
      ...named.filter((u) => !over.includes(u)),
      ...[...(lately?.get(`${coin}.${e.vout}`) ?? []), ...(lately?.get(`${coin}.*`) ?? [])].filter(
        (u) => !(u.txid && never.has(u.txid)) && !over.some((x) => x.payment === u.payment),
      ),
    ].filter((u) => u.at + HELD_REST_MS > now);
    return open.length ? Math.min(now, Math.max(...open.map((u) => u.at))) : undefined;
  };
  const hold = async (e: PendingAdmission, at: number) => {
    // As it is on the list now: a copy may have said something while this run asked, and then it is due again at once.
    const cur = (await list.list(identityKey)).find((x) => x.key === e.key) ?? e;
    const heard = (cur.from?.length ?? 0) !== (e.from?.length ?? 0);
    const nextAt = heard ? now : at + HELD_REST_MS;
    await list.put({ ...cur, quiet: true, held: true, secondAt: undefined, nextAt } as PendingAdmission);
    report.waiting++;
  };
  let reserved: Promise<{ outpoints: Set<string>; txids: Set<string> }> | undefined;
  /** What the payments this device has from the last week spend (spentSince), and the notes that needs. */
  const usedLately = async () => {
    const notes = await list.notes(identityKey);
    const used = new Set<string>();
    const out = await spentSince(
      store,
      userId,
      now - HELD_REST_MS,
      now,
      async (payment) => {
        const name = `undated|${payment}`;
        used.add(name);
        const had = notes.get(name);
        if (had === undefined) await list.setNote(identityKey, name, now);
        return had ?? now;
      },
      (txid) => !!v.madeHere?.(txid),
    );
    // Notes on payments no longer here, or dated since. One still here keeps its note, or its week would start again.
    for (const [name, at] of notes)
      if (
        now - at > NOTE_KEEP_MS &&
        ((name.startsWith('undated|') && !used.has(name)) || /^(gaveup|free|never|absent|seen)\|/.test(name))
      )
        await list.setNote(identityKey, name, undefined);
    return out;
  };
  const settleCoin = async (e: PendingAdmission) => {
    const vout = e.vout ?? 0;
    const row = await coinRow(e);
    if (row === 'many') return refuse(e, 'more than one row for the outpoint');
    // Not there (yet): its page may still be merging (D3). Asked again shortly.
    if (!row || typeof row.outputId !== 'number') return wait(e, 'local', undefined, 'row');
    if (row.spendable === true) return finish(e, 'refused');
    // In no basket: a quarantined row, or not the wallet's coin.
    if (row.basketId == null) return refuse(e, 'in no basket');
    // An output of a transaction this device holds as failed: WhatsOnChain's 404 is no proof (F4). It waits as long as
    // that transaction is queued to be settled.
    if ((await txStatus(row.transactionId)) === 'failed') return wait(e, txQueued.has(e.txid) ? 'chain' : 'local');
    // Spent by a payment of this device's not yet on the network (R5, C7): the chain hasn't seen that spend.
    const spender = row.spentBy != null ? await txStatus(row.spentBy) : undefined;
    if (spender !== undefined && IN_FLIGHT.has(spender)) return wait(e, 'local');
    // …or by one whose link this row lost on its way here (fix 7 review, finding 1): read from that payment's bytes.
    reserved ??= reservedByInFlight(store, userId);
    if (isReserved(await reserved, e.txid, vout)) return wait(e, 'local');
    const script = hex(row.lockingScript);
    if (!script) return refuse(e, 'no locking script');
    if ((await admissibleRow(v, row, script)) === 'refuse')
      return refuse(e, "its record or key doesn't match its script"); // C1, D4
    // What the output really locks and holds (D5): the device's raw transaction, else the chain's. Never the row's word.
    const local = await deviceTx(e.txid);
    if (local === null) return refuse(e, "the stored transaction doesn't hash to its txid");
    if (local && !sameOutput(local.outputs[vout], row, script))
      return refuse(e, 'the row differs from its transaction');
    const said = await looked(`${e.txid}.${vout}`);
    if (said?.state === 'unknown') return neverSeen(e); // no proof either way (F4b)
    const st = said ?? heard(await v.spent(`${e.txid}.${vout}`).catch((): SpendState => ({ state: 'unclear' })));
    if (st.state === 'unclear') return unclearWait(e);
    if (st.state === 'spent' && e.quiet) return refuse(e, 'the chain says spent');
    if (st.state === 'spent') {
      if (e.spentAt !== undefined && now - e.spentAt >= SPENT_RECHECK_MS) {
        await markSpentForBackups(row.outputId!, row);
        return refuse(e, 'the chain says spent');
      }
      return wait({ ...e, spentAt: e.spentAt ?? now }, 'chain', (e.spentAt ?? now) + SPENT_RECHECK_MS);
    }
    if (!local) {
      const c = await chainTx(e.txid);
      if (c.state === 'unclear') return unclearWait(e);
      if (c.state !== 'found') return neverSeen(e);
      if (!sameOutput(parseRawTx(c.rawTx, e.txid)?.outputs[vout], row, script))
        return refuse(e, "the chain's transaction differs from the row");
    } else if (!(await proven(e.txid))) {
      // "Not spent" may only mean never seen (WhatsOnChain answers /spent with 404 for that, F4b; how its many-at-once
      // lookup says it is written down nowhere): it counts for a transaction proven in a block here, or one the chain knows.
      const k = await known(e.txid);
      if (k === 'unclear') return unclearWait(e);
      if (k !== 'known') return neverSeen(e);
    }
    if (e.unseenAt !== undefined) e = { ...e, unseenAt: undefined, unseen: undefined };
    const used = await usedUntil(e);
    if (used !== undefined) return hold(e, used);
    // No copy called it spendable at first: a coin check may have set it aside, which this device has no list of, and a
    // copy that is behind may say otherwise since. Both sources must call it unspent.
    const twice = careful(e);
    if (e.held) e = { ...e, held: undefined };
    if (twice) {
      const also = await secondSays(`${e.txid}.${vout}`);
      if (also?.state === 'spent')
        return refuse({ ...e, quiet: true } as PendingAdmission, 'the second source says spent');
      if (also?.state !== 'unspent') {
        const secondAt = e.secondAt ?? now;
        // Said as waiting for a second check, for a day; still asked about after that, but not counted as on its way.
        return wait({ ...e, secondAt, ...(now - secondAt >= SECOND_SHOWN_MS && { unseen: true as const }) }, 'chain');
      }
    }
    // In one of the wallet's own baskets, a coin counts as the wallet's: only one its keys can spend may.
    if (row.basketId != null && !isWalletChange(row)) {
      const name = (await basketNames()).get(row.basketId);
      if (name !== undefined && OWN_COIN_BASKETS.has(name) && !(await v.owns(row, script).catch(() => false)))
        return refuse(e, "not at one of this wallet's keys");
    }
    // A BSV-21 coin the chain calls unspent: the token overlay is asked last (fix 7). Only its 'spent' holds the coin
    // back, asked again later (never given up on); an error, 'unknown', 'queued' or an unfunded overlay never does.
    const token = tokenFacts(script, e.txid, vout);
    if (token?.kind === 'bsv21' && token.id && v.tokenState) {
      const said = await v.tokenState(token.id, `${e.txid}.${vout}`).catch(() => undefined);
      if (tokenOverlayVerdict(said) === 'spent') return wait(e, 'chain');
    }
    // Again, last: a link can arrive while this run asks.
    const since = await usedUntil(e);
    if (since !== undefined) return hold(e, since);
    const ok = await store.transaction(async (trx) => {
      const [cur] = await store.findOutputs({ partial: { userId, outputId: row.outputId }, trx });
      if (
        !cur ||
        cur.spendable === true ||
        (cur.spentBy ?? null) !== (row.spentBy ?? null) ||
        hex(cur.lockingScript) !== script
      )
        return false;
      // A row that came without its txid gets it (D1), as nullTxidRepair gives the device's own.
      await store.updateOutput(
        row.outputId!,
        { spendable: true, spentBy: undefined, ...(cur.txid ? {} : { txid: e.txid }) },
        trx,
      );
      return true;
    });
    const mark = `setaside|${e.txid.toLowerCase()}.${vout}`;
    if (ok && setAside.has(mark)) await list.setNote(identityKey, mark, undefined).catch(() => undefined);
    return finish(e, ok ? 'admitted' : 'refused');
  };

  for (const e of due) {
    // A4: after UNCLEAR_STOP unclear answers in a row (WhatsOnChain down or rate-limited) the run asks nothing more;
    // the rest are looked at again in 5 s, their back-off untouched, so outage runs don't each make ~100 calls.
    if (unclearInRow >= UNCLEAR_STOP) {
      await list.put({ ...e, nextAt: now + UNCLEAR_RETRY_MS[0] });
      report.deferred = true;
      report.waiting++;
      continue;
    }
    await (e.kind === 'tx' ? settleTx(e) : settleCoin(e));
  }
  if (report.admitted || report.applied || report.retired)
    v.log?.(
      `[inbound-sync] admitted ${report.admitted} coin(s), settled ${report.applied} transaction(s), gave up on ${report.retired}`,
    );
  return count();
}

// ── token coins held not spendable: asked of the chain again (fix 7, 13 Nov 2026) ──

/**
 * What the token overlay's answer about one coin means for its spendability. The overlay
 * (POST /bsv21/:tokenId/outputs/status) answers valid, spent, queued or unknown; a lookup can also fail, time out, or
 * find the token's overlay not funded ("not-active"). Only 'spent' is a verdict against the coin. 'valid' and 'queued'
 * are for it. Everything else (unknown: never submitted, or not indexed yet; an error; an unfunded or unreachable
 * overlay; a missing answer) is no verdict at all, and never holds a coin back or takes one away.
 */
export function tokenOverlayVerdict(state: unknown): 'spent' | 'valid' | 'unclear' {
  const s = typeof state === 'string' ? state.toLowerCase() : '';
  if (s === 'spent') return 'spent';
  if (s === 'valid' || s === 'queued') return 'valid';
  return 'unclear';
}

/** The wallet's token baskets: 'bsv21' (@1sat/types BSV21_BASKET) and its legacy name (services/legacyBaskets.ts). */
export const TOKEN_BASKETS = ['bsv21', 'p 1sat bsv21'];
/** Transactions whose outputs can be on the chain now: a coin of any other is left to its own transaction's checks. */
const SETTLED_TX = new Set(['completed', 'unproven']);
/** A coin admission refused is not listed again by the held-token check for this long. */
export const REFUSED_SKIP_MS = 7 * 24 * 3_600_000;
/**
 * Entries the held-token check lists wait this long first, so a pull's own entries (due at once, or every few seconds
 * in a prompt window) and fresh sweep change are asked about before them (fix 7 review, finding 3).
 */
export const HELD_TOKEN_DELAY_MS = 60_000;

/**
 * Token coins this device holds as not spendable with no spend recorded, in a token basket, of a transaction that is
 * completed or unproven, go on the admission list (fix 7). The extension held the 1-sat BSV-21 coin 2a5d3e03:0 (unspent,
 * paid to the account's primary address) not spendable while the phone held the same row spendable: the row arrived
 * through the backup merge at the phone's time (most likely: equal times can only come from a merge), lowered on
 * arrival (rule 3), and its admission entry was gone, so no later pull asked the chain again. admitPending then decides
 * every one exactly as it decides a backup's coin: the row must match its raw transaction and pass the record checks,
 * no payment of this device's not yet settled may spend it, the chain must know its transaction and call it unspent
 * (WhatsOnChain, then the 1Sat stack), and the token overlay must not call it spent. A coin the chain calls spent stays
 * not spendable; one it can't answer for waits. Lowering still travels by sync (rule 2), raising never does: each
 * device asks the chain itself, so both arrive at the chain's answer.
 *
 * Never listed: a coin linked to a spending transaction that hasn't failed (the toolbox frees it if it does), one an
 * in-flight transaction of this device spends (its link may have been dropped on the way here), and one refused in
 * the last REFUSED_SKIP_MS. At most `limit` a run, going round the rows by output id from a cursor kept beside the list,
 * so dead rows can't take every slot for ever. Entries already on the list keep their back-off; new ones wait
 * HELD_TOKEN_DELAY_MS. Returns how many coins were listed (new or already waiting).
 */
export async function requeueHeldTokenCoins(
  store: AdmitStore,
  identityKey: string,
  opts: {
    baskets?: string[];
    now?: () => number;
    limit?: number;
    /** As a coin no copy says is spendable (PendingAdmission quiet). */
    quiet?: true;
    /** Asked about at once, not after HELD_TOKEN_DELAY_MS. */
    delayMs?: number;
    /** Coins ("txid.vout") something else here set aside and looks after itself (the coin check's cleared list). */
    skip?: ReadonlySet<string>;
    /** The name of this group's own cursor. */
    cursor?: string;
  } = {},
): Promise<number> {
  const user = (await store.findUsers({ partial: { identityKey } }))[0];
  if (!user || typeof store.findOutputBaskets !== 'function') return 0;
  const userId = user.userId;
  const now = opts.now?.() ?? Date.now();
  const limit = Math.max(1, opts.limit ?? 200);
  const list = admissionListFor(store.getSettings().storageIdentityKey);
  const notes = await list.notes(identityKey);
  const reserved = await reservedByInFlight(store, userId);
  const statusOf = new Map<number, string | undefined>();
  const spender = new Map<number, boolean>();
  /**
   * The payment linked to it failed, and it wasn't freed: that payment took it over from another that failed, and was
   * then failed by another device's word (2 Jan 2027: unsent payments of one coin on two devices; nothing else ever
   * looked at it again). A payment still under way that spends it is found in `reserved`.
   */
  const leftByFailed = async (id: number) => {
    if (BALANCE_SWITCHES.failedSpender === 'off') return false;
    if (!spender.has(id)) {
      const [t] = await store.findTransactions({ partial: { userId, transactionId: id }, noRawTx: true });
      spender.set(id, t?.status === 'failed');
    }
    return spender.get(id)!;
  };
  const candidates: (OutputRow & { outputId: number; txid: string; transactionId: number })[] = [];
  for (const name of opts.baskets ?? TOKEN_BASKETS) {
    const basket = (await store.findOutputBaskets({ partial: { userId, name } }))[0];
    if (typeof basket?.basketId !== 'number') continue;
    for (const r of await store.findOutputs({ partial: { userId, basketId: basket.basketId, spendable: false } })) {
      if (r.spendable === true) continue;
      if (r.spentBy != null && !(await leftByFailed(r.spentBy))) continue;
      if (typeof r.outputId !== 'number' || typeof r.transactionId !== 'number' || !r.txid) continue;
      if (isReserved(reserved, r.txid, r.vout) || opts.skip?.has(`${r.txid.toLowerCase()}.${r.vout}`)) continue;
      const refusedAt = notes.get(`refused|${r.txid}.${r.vout}`);
      if (refusedAt !== undefined && now - refusedAt < REFUSED_SKIP_MS) continue;
      if (r.spentBy != null && BALANCE_SWITCHES.failedSpender !== 'on') {
        const would = `would|left|${r.txid.toLowerCase()}.${r.vout}`;
        if (!notes.has(would)) await list.setNote(identityKey, would, now);
        continue;
      }
      candidates.push(r as never);
    }
  }
  candidates.sort((x, y) => x.outputId - y.outputId);
  const cursorName = opts.cursor ?? 'heldTokenCursor';
  const cursor = notes.get(cursorName) ?? 0;
  const start = candidates.findIndex((r) => r.outputId > cursor);
  const ordered = start < 0 ? candidates : [...candidates.slice(start), ...candidates.slice(0, start)];
  const held: Admission[] = [];
  let last: number | undefined;
  for (const r of ordered) {
    if (held.length >= limit) break;
    if (!statusOf.has(r.transactionId))
      statusOf.set(
        r.transactionId,
        (await store.findTransactions({ partial: { userId, transactionId: r.transactionId }, noRawTx: true }))[0]
          ?.status,
      );
    last = r.outputId;
    const t = statusOf.get(r.transactionId);
    if (!t || !SETTLED_TX.has(t)) continue;
    held.push({
      kind: 'coin',
      txid: r.txid,
      vout: r.vout,
      ...(opts.quiet ? { quiet: opts.quiet } : { from: ['tokens'] }),
    });
  }
  // Next run goes on after the last row looked at; a run that looked at every row starts from the beginning again.
  await list.setNote(identityKey, cursorName, held.length >= limit ? last : undefined).catch(() => undefined);
  if (!held.length) return 0;
  await list.add(identityKey, held, now, { delayMs: opts.delayMs ?? HELD_TOKEN_DELAY_MS });
  return held.length;
}

/**
 * Change an earlier version set aside because it couldn't read the payment that made it: in no basket, not change, but
 * with all the rest of a change row. Where the payment's own bytes, on this device, have this very output and the
 * wallet's own key opens it, it is filed as change again: still not spendable, with its row's time kept, so the chain check
 * decides and no other device hears of it until then. What the row was is noted first. Returns how many.
 */
async function refileSetAside(store: AdmitStore, userId: number, identityKey: string): Promise<number> {
  const v = verifiers.get(identityKey)?.[0];
  const basketId = (await store.findOutputBaskets!({ partial: { userId, name: FUNDING_BASKET } }))[0]?.basketId;
  if (!v || basketId === undefined) return 0;
  const aside = (o: OutputRow) =>
    o.basketId == null &&
    o.change === false &&
    o.spendable !== true &&
    o.spentBy == null &&
    !o.customInstructions &&
    isWalletChange({ ...o, change: true });
  const rows = (await store.findOutputs({ partial: { userId, change: false }, noScript: true } as never)).filter(aside);
  const list = admissionListFor(store.getSettings().storageIdentityKey);
  let n = 0;
  for (const o of rows) {
    const [t] = await store.findTransactions({ partial: { userId, transactionId: o.transactionId } });
    if (!t?.txid || (o.txid && o.txid !== t.txid) || t.status === 'failed') continue;
    const got = await store.getProvenOrRawTx?.(t.txid).catch(() => undefined);
    const tx = parseRawTx(t.rawTx ?? got?.rawTx ?? got?.proven?.rawTx ?? undefined, t.txid);
    const out = tx?.outputs[o.vout];
    const script = out?.lockingScript.toHex().toLowerCase();
    if (!out || !script || out.satoshis !== o.satoshis || tokenFacts(script, t.txid, o.vout)) continue;
    const row = { ...o, change: true, lockingScript: undefined };
    if (!(await v.owns(row, script).catch(() => false))) continue;
    await list.setNote(identityKey, `aside|${t.txid.toLowerCase()}.${o.vout}`, Date.now());
    const done = await store.transaction(async (trx) => {
      const [cur] = await store.findOutputs({ partial: { userId, outputId: o.outputId }, trx });
      const said = hex(cur?.lockingScript);
      if (!cur || !aside(cur) || (said && said !== script)) return false;
      const lockingScript = said ? undefined : out.lockingScript.toBinary();
      const update = { change: true, basketId, ...(lockingScript && { lockingScript }), updated_at: cur.updated_at };
      await store.updateOutput(o.outputId!, update, trx);
      return true;
    });
    if (done) n++;
  }
  return n;
}

/**
 * Every coin held not spendable here with no spend recorded, money first, goes to the chain check: what an earlier
 * restore passed over (verifyInboundChunk rule 3), and what a site needs back in its own basket (a site is only shown
 * coins that are spendable). As the token check above, with its limits; not one the automatic coin check set aside, which
 * has its own way back. Returns how many were listed.
 */
export async function requeueHeldCoins(
  store: AdmitStore,
  identityKey: string,
  opts: { skip?: ReadonlySet<string>; now?: () => number } = {},
): Promise<number> {
  const user = (await store.findUsers({ partial: { identityKey } }))[0];
  if (!user || typeof store.findOutputBaskets !== 'function') return 0;
  await refileSetAside(store, user.userId, identityKey);
  const names = (await store.findOutputBaskets({ partial: { userId: user.userId } }))
    .map((b) => b.name)
    .filter((n): n is string => !!n && !TOKEN_BASKETS.includes(n));
  const quiet = { ...opts, quiet: true as const, delayMs: 0, limit: 1000 };
  const money = names.filter((n) => MONEY_BASKETS.has(n));
  const rest = names.filter((n) => !MONEY_BASKETS.has(n));
  return (
    (await requeueHeldTokenCoins(store, identityKey, { ...quiet, baskets: money, cursor: 'heldMoneyCursor' })) +
    (await requeueHeldTokenCoins(store, identityKey, { ...quiet, baskets: rest, cursor: 'heldOtherCursor' }))
  );
}

// ── the wallet's own keys ──

const hash160Hex = (pub: PublicKey) => Utils.toHex(Hash.hash160(pub.encode(true) as number[])).toLowerCase();
const p2pkhHex = (pub: PublicKey) => `76a914${hash160Hex(pub)}88ac`;
/** The script carries this key: its hash (P2PKH, lock, inscription + P2PKH) or the key itself (PushDrop, multisig). */
const carries = (script: string, pub: PublicKey) =>
  script.includes(`14${hash160Hex(pub)}`) || script.includes(`21${pub.toString().toLowerCase()}`);

/** A record (customInstructions) as a JSON object: plaintext, or decrypted as the permissions manager encrypts it. */
async function readJson(proto: ProtoWallet, ci: unknown): Promise<Record<string, unknown> | undefined> {
  if (typeof ci !== 'string' || !ci) return undefined;
  let text = ci;
  try {
    JSON.parse(text);
  } catch {
    if (!METADATA_PROTOCOL) return undefined;
    try {
      const { plaintext } = await proto.decrypt({
        ciphertext: Utils.toArray(ci, 'base64'),
        protocolID: METADATA_PROTOCOL,
        keyID: '1',
      });
      text = Utils.toUTF8(plaintext);
    } catch {
      return undefined;
    }
  }
  try {
    const o = JSON.parse(text) as unknown;
    return o && typeof o === 'object' ? (o as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The wallet's keys a record can mean. Older records leave out the protocol, or name the key by its two derivation
 * halves (@1sat/actions sweepDeposit reads them so); a lock filed without a record is at the wallet's lock key.
 */
function keysNamed(rec: Record<string, unknown>): { protocolID: WalletProtocol; keyID: string }[] {
  const halves =
    typeof rec.derivationPrefix === 'string' && typeof rec.derivationSuffix === 'string'
      ? `${rec.derivationPrefix} ${rec.derivationSuffix}`
      : undefined;
  const keyID = typeof rec.keyID === 'string' ? rec.keyID : (halves ?? 'lock');
  const protocols = Array.isArray(rec.protocolID)
    ? [rec.protocolID as WalletProtocol]
    : [P1SAT_PROTOCOL as WalletProtocol, LEGACY_ONESAT_PROTOCOL as WalletProtocol, BRC29 as WalletProtocol];
  return protocols.map((protocolID) => ({ protocolID, keyID }));
}

/** `readJson` for the verifier: the account's records, decrypted with its own key (held in this closure). */
export function walletRecords(rootKey: PrivateKey) {
  const proto = new ProtoWallet(rootKey);
  return (ci: string) => readJson(proto, ci);
}

/**
 * `owns` from the wallet's root key and the account's legacy keys (services/legacyOrd.ts), all held in this closure.
 * Change: exactly P2PKH of the BRC-29 key the toolbox signs it with (counterparty = its sender, else the wallet itself).
 */
export function walletOwnership(rootKey: PrivateKey, legacyKeys: (PrivateKey | undefined)[] = []) {
  const kd = new CachedKeyDeriver(rootKey);
  const proto = new ProtoWallet(rootKey);
  const legacy = legacyKeys.filter((k): k is PrivateKey => !!k).map((k) => k.toPublicKey());
  return async (row: OutputRow, scriptHex: string): Promise<boolean> => {
    const script = scriptHex.toLowerCase();
    const change = isWalletChange(row);
    if (row.derivationPrefix && row.derivationSuffix) {
      try {
        const counterparty = row.senderIdentityKey ? PublicKey.fromString(row.senderIdentityKey) : 'self';
        const pub = kd.derivePublicKey(BRC29, `${row.derivationPrefix} ${row.derivationSuffix}`, counterparty, true);
        if (change) return script === p2pkhHex(pub);
        if (carries(script, pub)) return true;
      } catch {
        if (change) return false;
      }
    }
    if (change) return false;
    const rec = (await readJson(proto, row.customInstructions)) ?? {};
    for (const { protocolID, keyID } of keysNamed(rec))
      try {
        // Unnamed: the wallet itself, or a payment from "anyone" (as our paymail server sends them).
        const named = rec.counterparty ?? rec.senderIdentityKey;
        for (const by of named ? [named as string] : ['self', 'anyone'])
          if (carries(script, kd.derivePublicKey(protocolID, keyID, by, true))) return true;
      } catch {
        // an odd record: not the wallet's key
      }
    return legacy.some((pub) => carries(script, pub));
  };
}

// ── rows filed under a transaction this device was never sent (6 Nov 2026) ──
//
// The toolbox pulls a backup incrementally: each pass asks for rows changed at or after the newest time it has seen
// (the sync state's `when`), and a row's time is the time on the device that wrote it. Another copy of the wallet
// (the owner's extension) pushes its rows later than it makes them, so a payment it made before this device's last
// pull arrives on the backup with an older time and no later pass sends it. When that copy then spends the payment's
// coin, the coin's row is newer and comes alone: the toolbox files a row under its transaction through the sync map
// (EntityOutput.mergeFind), finds none, and refuses the whole page ("args.partial.transactionId ... must be not
// undefined"). Every merge from that backup then stops at the same page, so this device never takes the other's coins
// in and never pushes its own (the iPhone, 5 Nov 09:47Z onwards).
// Such a page is not merged: the cursor goes back to the start and the same sync carries on from there, so the missing
// transactions come first and every row is checked as usual. A pass from the start that still can't file a row stops.

/**
 * This device's sync state for the page's reader: the row the toolbox's processSyncChunk reloads, by the page's
 * syncStateId when it names one (review 23, L4: a stray second row is never the one rewound).
 */
const readerSyncState = (store: DeviceStore, args: SyncArgs): Promise<SyncStateRow | undefined> =>
  syncStateFor(store, args?.identityKey, args?.fromStorageIdentityKey, args?.syncStateId);

/**
 * The reader's transaction ids this page files rows under (outputs, commissions: the merges that refuse a page for an
 * unknown one) that neither this page nor the sync map knows.
 */
export async function unfiledTransactions(
  store: DeviceStore,
  args: SyncArgs,
  chunk: SyncChunk,
  row?: SyncStateRow,
  once?: PageSyncMap,
): Promise<number[]> {
  const rows = [
    ...(chunk?.outputs ?? []),
    ...((chunk as { commissions?: { transactionId?: number }[] })?.commissions ?? []),
  ];
  if (!rows.length) return [];
  const idMap = syncMapOnce(once, (row ?? (await readerSyncState(store, args)))?.syncMap)?.transaction?.idMap ?? {};
  const onPage = new Set((chunk.transactions ?? []).map((t) => t?.transactionId));
  const unfiled = new Set<number>();
  for (const r of rows) {
    const id = r?.transactionId;
    if (typeof id === 'number' && !onPage.has(id) && typeof idMap[String(id)] !== 'number') unfiled.add(id);
  }
  return [...unfiled];
}

// ── installation ──

/**
 * By account (identity key), not by store: the device database keeps the storage identity key it was created with,
 * which an older install may not share with the one the account now names, and a check keyed by it would be skipped.
 * Every StorageIdb merge for a registered account is checked; in the app the device store is the only StorageIdb that
 * takes merges (the USB backup reader only reads; backups are StorageClients).
 */
const verifiers = new Map<string, InboundVerifier[]>();
/** A page refused because it couldn't be checked (its admissions not written): a pause, not a broken backup (F5). */
export const isUncheckedPage = (e: unknown): boolean =>
  String((e as { message?: unknown } | null)?.message ?? e).includes(UNCHECKED_PAGE);
/** Device stores that take only checked rows: a page for an account with no verifier is refused, never let through. */
const deviceStores = new Set<string>();

/** Check rows from other stores merged into this device's store for this account. Returns the unregister. */
/** This install's own store, by its real key (initWallet keepDeviceStoreKey): the guard's own-store rules apply to it. */
export function markDeviceStore(storageIdentityKey: string): void {
  if (storageIdentityKey) deviceStores.add(storageIdentityKey);
}

export function registerInboundVerifier(storageIdentityKey: string, identityKey: string, v: InboundVerifier) {
  if (storageIdentityKey) deviceStores.add(storageIdentityKey);
  verifiers.set(identityKey, [...(verifiers.get(identityKey) ?? []), v]);
  if (storageIdentityKey) void loadToMark(storageIdentityKey, identityKey);
  return () => {
    const left = (verifiers.get(identityKey) ?? []).filter((x) => x !== v);
    if (left.length) verifiers.set(identityKey, left);
    else verifiers.delete(identityKey);
  };
}

/**
 * Put coins this device holds back (not spendable, their own time kept) on its admission list, as a merge does, and
 * let the account's check know: admitPending then asks the chain about each, admits it, or (spent, still spent an
 * hour later) marks it spent for the backups. The instant restore's holds (services/spendableFirst.ts; 1p re-review,
 * 21 Nov 2026): a hold that only waited for the next pull could stay forever once that pull had passed the coin.
 */
export async function queueForAdmission(
  store: { getSettings(): { storageIdentityKey: string } },
  identityKey: string,
  coins: { txid: string; vout: number }[],
  /** The copy whose word it is that they are spendable, if it isn't this device that asks (Admission from). */
  from?: string,
  /** The payment that used them, when the network was found not to have it (unheardPayments.ts): it holds none of them. */
  never?: string,
): Promise<void> {
  if (!coins.length) return;
  const sik = store.getSettings().storageIdentityKey;
  if (never) {
    await admissionListFor(sik).setNote(identityKey, `never|${never.toLowerCase()}`, Date.now());
    linkNews.set(sik, (linkNews.get(sik) ?? 0) + 1);
  }
  const items: Admission[] = coins.map((c) => ({
    kind: 'coin',
    txid: c.txid.toLowerCase(),
    vout: c.vout,
    ...(from !== undefined && { from: [from] }),
  }));
  await admissionListFor(sik).add(identityKey, items, Date.now());
  for (const v of verifiers.get(identityKey) ?? []) {
    try {
      v.onQueued?.();
    } catch {
      // scheduling only
    }
  }
}

const INSTALLED = Symbol.for('bwx.inboundSync.original');
const READER = Symbol.for('bwx.inboundSync.reader');
const CHECKPOINT = Symbol.for('bwx.inboundSync.checkpoint');
/** Passes rewound by an unfiled page and not finished yet, by device and reader: one rewind per pass (L4). */
const rewound = new Set<string>();
type ProcessSyncChunk = (this: DeviceStore, args: SyncArgs, chunk: SyncChunk) => Promise<unknown>;
type GetSyncChunk = (this: DeviceStore, args: unknown) => Promise<SyncChunk>;

const WRITES = Symbol.for('bwx.inboundSync.writes');
/** What the merge now running in a store has written. */
const merging = new WeakMap<object, { row: Record<string, unknown>; at: unknown }[]>();
type AnyFn = (this: DeviceStore, ...a: unknown[]) => unknown;
/**
 * When each device store was last written to, on the device's own running clock (services/balanceCheck.ts). Noted just
 * before the write is queued, so a reading that starts later sees it.
 */
const wroteAt = new Map<string, number>();
export const lastWriteAt = (sik: string): number => wroteAt.get(sik) ?? -Infinity;
const noteWritten = (sik: string | undefined) => void (sik && wroteAt.set(sik, performance.now()));

/**
 * Every write to a device store (services/pushLate.ts): its time is noted, and an update that names none gets one later
 * than the row had, whatever this device's clock says.
 */
function hookWrites(proto: Record<string | symbol, unknown>): () => void {
  const names = ['updateIdb', 'updateIdbKey', 'validatePartialForUpdate', 'validateEntityForInsert'] as const;
  if (names.some((n) => typeof proto[n] !== 'function')) return () => undefined;
  const had = names.map((n) => [n, Object.prototype.hasOwnProperty.call(proto, n), proto[n]] as const);
  const sikOf = (s: DeviceStore) => {
    try {
      return s.getSettings?.()?.storageIdentityKey;
    } catch {
      return undefined; // not open yet
    }
  };
  type Trx = { objectStore(n: string): { get(k: unknown): Promise<{ updated_at?: unknown } | undefined> } };
  for (const n of ['updateIdb', 'updateIdbKey'] as const) {
    const update = proto[n] as AnyFn;
    proto[n] = async function (this: DeviceStore, id: unknown, u: Record<string, unknown>, ...rest: unknown[]) {
      const [prop, table, trx] = rest as [unknown, string, unknown];
      if (u?.updated_at != null || table === 'sync_states') return await update.call(this, id, u, ...rest);
      const db = (this as unknown as { toDbTrx(s: string[], m: string, t: unknown): Trx }).toDbTrx(
        [table],
        'readonly',
        trx,
      );
      const rows = db.objectStore(table);
      let at = new Date();
      for (const k of n === 'updateIdb' && Array.isArray(id) ? id : [id]) {
        const t = laterThanItWas((await rows.get(k))?.updated_at, at.getTime());
        if (t > at) at = t;
      }
      return await update.call(this, id, { ...u, updated_at: at }, prop, table, trx);
    };
  }
  const partial = proto.validatePartialForUpdate as AnyFn;
  proto.validatePartialForUpdate = function (this: DeviceStore, ...a: unknown[]) {
    const v = partial.apply(this, a) as { updated_at?: unknown };
    noteWritten(sikOf(this));
    noteSpendable(sikOf(this), a[0] as Record<string, unknown>);
    merging.get(this)?.push({ row: a[0] as Record<string, unknown>, at: v?.updated_at });
    noteWrite(sikOf(this), v?.updated_at);
    return v;
  };
  const insert = proto.validateEntityForInsert as AnyFn;
  proto.validateEntityForInsert = async function (this: DeviceStore, ...a: unknown[]) {
    const v = (await insert.apply(this, a)) as { updated_at?: unknown };
    noteWritten(sikOf(this));
    noteSpendable(sikOf(this), a[0] as Record<string, unknown>);
    merging.get(this)?.push({ row: a[0] as Record<string, unknown>, at: v?.updated_at });
    notePlan(sikOf(this), a[0] as Record<string, unknown>);
    noteWrite(sikOf(this), v?.updated_at);
    return v;
  };
  // A failed payment's coins are freed by the toolbox: one a synced payment spends goes to that payment, in the same write.
  const release = proto.releaseInputsAllocatedToFailedTransaction as AnyFn | undefined;
  const ownRelease = Object.prototype.hasOwnProperty.call(proto, 'releaseInputsAllocatedToFailedTransaction');
  if (typeof release === 'function')
    proto.releaseInputsAllocatedToFailedTransaction = async function (this: DeviceStore, ...a: unknown[]) {
      const r = await release.apply(this, a);
      await passOnFreed(this as unknown as MarkStore, a[1]);
      return r;
    };
  const undo = () => {
    if (ownRelease) proto.releaseInputsAllocatedToFailedTransaction = release;
    else delete proto.releaseInputsAllocatedToFailedTransaction;
    for (const [n, own, fn] of had)
      if (own) proto[n] = fn;
      else delete proto[n];
    delete proto[WRITES];
  };
  proto[WRITES] = undo;
  return undo;
}

/**
 * Wrap processSyncChunk on the device store class (StorageIdb) so every merge for a registered account is checked first,
 * including the one the wallet factory runs before initWallet can touch the instance. A merge into a registered device
 * store for an account with no check is refused. Anything else passes as before. A device store's pages to a backup
 * carry the rows their own are filed under (services/pushParents.ts). Idempotent; returns the uninstall.
 */
export function installInboundSyncGuard(cls: { prototype: object }): () => void {
  const proto = cls.prototype as Record<string | symbol, unknown>;
  if (proto[INSTALLED]) return () => undefined;
  const own = Object.prototype.hasOwnProperty.call(proto, 'processSyncChunk');
  const original = proto.processSyncChunk as ProcessSyncChunk | undefined;
  if (typeof original !== 'function') return () => undefined;
  proto[INSTALLED] = original;
  const ownRead = Object.prototype.hasOwnProperty.call(proto, 'getSyncChunk');
  const read = proto.getSyncChunk as GetSyncChunk | undefined;
  const unhookWrites = hookWrites(proto);
  if (typeof read === 'function') {
    proto[READER] = read;
    /**
     * The same gap going the other way: this device's pages to a backup. A transaction this device took in from a backup
     * keeps its old time, so a push from the backup's cursor never sends it, while the coins under it (spent since, newer)
     * are sent; the backup's merge can't file them and refuses the push (setActive's propagate, updateBackups). Each push
     * page therefore carries the rows its own are filed under (services/pushParents.ts: review 23's L1 and L2 kept).
     * Only in a toolbox sync to another store (L3): an export, a USB backup or a Repair Sync index reads the store as it is.
     * Not tied to the account's registration (owner's iPhone, 7 Nov 2026: the failing push page carried no parent at all
     * while this check waited on it): the store's own identity says what a push from it is.
     */
    proto.getSyncChunk = async function (this: DeviceStore, args: unknown) {
      // A provider stand-in in tests (_mergeUnchecked) serves pages as wallet.1sat.app does: as they are.
      const own = (this as unknown as Record<string, unknown>).processSyncChunk;
      if (Object.prototype.hasOwnProperty.call(this, 'processSyncChunk') && own === original)
        return (await read.call(this, args)) as SyncChunk;
      const page = (await withoutLocalCancels(
        this,
        (await readPushPage(
          this as unknown as ParentStore,
          args as PushArgs,
          async (a) => (await read.call(this, a)) as PushPage,
        )) as never,
      )) as SyncChunk;
      // Every page this device hands on to a copy (a routine sync, BackupSync, updateBackups, a file export or USB
      // backup) carries its sendable requests as 'nosend', so no copy it reaches ever sends them (b-Aware 310/316). A
      // page to the store this account has made active (setActive) carries them as they are: that store's Monitor sends
      // this device's queued payments from now on, and a 'nosend' there would strand them (review of task 54, F2).
      if (!hasSendableRequest(page) || (await toActiveStore(this, args as PushArgs))) return page;
      return noSendRequests(page);
    };
  }
  // A pull starts a little before the newest time it has seen (review 23, M1): a row another copy pushed a few minutes
  // late, with its own older time, still comes. Rows this device holds come again as no-ops (an equal time).
  const ownCheckpoint = Object.prototype.hasOwnProperty.call(proto, 'getSyncCheckpoint');
  const checkpoint = proto.getSyncCheckpoint as ((...a: unknown[]) => Promise<{ since?: Date }>) | undefined;
  if (typeof checkpoint === 'function') {
    proto[CHECKPOINT] = checkpoint;
    proto.getSyncCheckpoint = async function (this: DeviceStore, ...a: unknown[]) {
      const c = await checkpoint.apply(this, a);
      const sik = this.getSettings?.()?.storageIdentityKey;
      return sik && deviceStores.has(sik) && c ? { ...c, since: overlapped(c.since) } : c;
    };
  }
  proto.processSyncChunk = async function (this: DeviceStore, args: SyncArgs, chunk: SyncChunk) {
    const identityKey = args?.identityKey ?? '';
    const list = verifiers.get(identityKey);
    const v = list?.[list.length - 1];
    if (!v) {
      const sik = this.getSettings?.()?.storageIdentityKey;
      if ((sik && deviceStores.has(sik)) || (args?.toStorageIdentityKey && deviceStores.has(args.toStorageIdentityKey)))
        throw new Error(NO_VERIFIER);
      return original.call(this, args, chunk);
    }
    const deviceSik = this.getSettings?.()?.storageIdentityKey ?? '';
    const passKey = `${deviceSik}|${args?.fromStorageIdentityKey ?? ''}`;
    // One row nothing could file would refuse the whole page, on every pull: left out first (services/inboundPage.ts).
    const came = pageCounts(chunk);
    const mended = mendPage(chunk);
    if (mended) v.log?.(`[inbound-sync] backup page: left out ${mended} row(s) that can't be filed`);
    let row = await readerSyncState(this, args);
    /** This page's one reading of the sync map (it grows with the wallet): shared by the checks below. */
    let once: PageSyncMap = {};
    const fromStart = args?.since == null;
    const more = () => {
      try {
        v.onMore?.();
      } catch {
        // scheduling only
      }
    };
    // The same mark markOf(row) reads, from this page's one parse (markOf takes a map already parsed as it is). Only a
    // parsed OBJECT is handed over: a text that parses to anything else (a double-encoded row) goes to markOf as the
    // row, exactly as before the memo.
    const mark = pageMark(row, once);
    /** A tail pass (rows that reached the backup late with old times: services/pullTail.ts), not one from the start. */
    const tail = fromStart && tailUnderWay(mark);
    /** A deep, full or tail pass this device started: the device-sync pulls carry it (services/fullPass.ts). */
    const ours = fromStart
      ? typeof mark.startedAt === 'number' || tail
      : typeof mark.deepStartedAt === 'number' || typeof mark.healStartedAt === 'number';
    // A heal, or a merge with no mode (the factory's at open), leaves it to the pulls (review 23, M2; re-check N2).
    if (beforePage(deviceSik, { fromStart, ours }) === 'stop') {
      more();
      return { done: true, inserts: 0, updates: 0 }; // not merged: the checkpoint stays where it was
    }
    // A tail pass that ends where an entity too large to check begins (pullTail skipped): once the backup reaches it,
    // its rows (and every later entity's) are left out of this page, and the pass ends here.
    let endsHere = false;
    if (tail && mark.tailUntil) {
      const from = TAIL_ENTITIES.findIndex((e) => e.name === mark.tailUntil);
      const rows = chunk as unknown as Record<string, unknown[] | undefined>;
      for (const e of from < 0 ? [] : TAIL_ENTITIES.slice(from))
        if (rows[e.key]?.length) {
          rows[e.key] = [];
          came.delete(e.key);
          endsHere = true;
        }
    }
    // Coins under a basket an earlier pull never sent (6 Dec 2026, services/basketParents.ts): filed by name first, so
    // the toolbox's merge doesn't refuse the page with "An integer is required.". Any still missing: pulled again below.
    // The map as this page already parsed it (cost review, 14 Nov 2026: one parse a page in the guard).
    const baskets = await fileMissingBaskets(this as never, args, chunk as never, row, v.log, () =>
      syncMapOnce(once, row?.syncMap),
    );
    if (baskets.filed) {
      row = await readerSyncState(this, args);
      once = {};
    }
    if (BALANCE_SWITCHES.plansStayHome) {
      const user = (await this.findUsers({ partial: { identityKey } }))[0];
      const n = user ? await leaveOutPlans(this, user.userId, passKey, chunk as never) : 0;
      if (n) v.log?.(`[inbound-sync] ${n} payment(s) another device has only planned: left off the page`);
    }
    const unfiled = await unfiledTransactions(this, args, chunk, row, once);
    if (unfiled.length || baskets.missing.length) {
      const id = typeof row?.syncStateId === 'number' ? row : undefined;
      const named = [
        unfiled.length || !baskets.missing.length ? `${unfiled.length} payment(s)` : '',
        baskets.missing.length ? `${baskets.missing.length} basket(s)` : '',
      ]
        .filter(Boolean)
        .join(' and ');
      // Escalate, never loop: an incremental pass goes back DEEP_OVERLAP_MS; a deep pass goes back to the start when
      // the 24 h limit for error-driven full passes allows (re-check N1); a pass from the start, or one whose rewind
      // didn't land in the row the toolbox reads (L4), stops here.
      const deep = !fromStart && !!id && !ours && !rewound.has(passKey);
      const full = !fromStart && !!id && ours && !mark.startedAt && onDemandAllowed(mark);
      if (!deep && !full) {
        const rows = (chunk.outputs ?? [])
          .filter((o) => typeof o?.transactionId === 'number' && unfiled.includes(o.transactionId))
          .map((o) => `${o.txid ?? '?'}.${o.vout} (backup transaction ${o.transactionId})`);
        for (const o of chunk.outputs ?? [])
          if (o?.basketId != null && baskets.missing.includes(o.basketId))
            rows.push(`${o.txid ?? '?'}.${o.vout} (backup basket ${o.basketId})`);
        // L5: a backup holding such a row never sends its transaction; a retry can't take it. Named for support.
        v.log?.(
          `[inbound-sync] backup page names ${named} this device has no record of and the backup doesn't send${fromStart && !tail ? ', even from the start' : ''}: ${rows.slice(0, 20).join(', ')}${rows.length > 20 ? ` and ${rows.length - 20} more` : ''}`,
        );
        // The next full pass for it: not before 24 h from now (a pass from the start that met it counts as one). A tail
        // pass that met it (its transaction lies before the tail) asks for a full pass when the 24 h limit allows.
        if (id && tail) await abandonTail(this, id, { due: 'unfiled' });
        else if (id)
          await updateMark(this, id, fromStart ? { due: 'unfiled', onDemandAt: Date.now() } : { due: 'unfiled' });
        throw new Error(UNFILED_PAGE);
      }
      if (deep) await rewindDeep(this, id!);
      else await rewind(this, id!, Date.now(), { onDemandAt: Date.now() });
      rewound.add(passKey);
      v.log?.(
        `[inbound-sync] backup page names ${named} an earlier pull skipped: pulling this backup again ${deep ? 'from 48 h back' : 'from the start'}`,
      );
      // Not merged, nothing queued. No checkpoint: the toolbox's sync loop reloads the rewound one and carries on, or
      // (a heal, the factory's merge) leaves it to the device-sync pulls.
      if (beforePage(deviceSik, { fromStart: !deep, ours: true }) === 'stop') {
        more();
        return { done: true, inserts: 0, updates: 0 };
      }
      return { done: false, inserts: 0, updates: 0 };
    }
    const report = await verifyInboundChunk(this, args, chunk, v, {
      requeueHeld: fromStart,
      syncMap: once,
      planLeftOff: (id) => planLeftOff(passKey, id),
    });
    if (report.usedBy?.length || report.told?.length || report.coins?.length) {
      // Kept as first written: seeing a payment again doesn't start its week again.
      try {
        const list = admissionListFor(this.getSettings!()!.storageIdentityKey!);
        const notes = await list.notes(identityKey);
        const now = Date.now();
        const note = async (name: string, value: number) => {
          if (notes.has(name)) return false;
          notes.set(name, value);
          await list.setNote(identityKey, name, value);
          return true;
        };
        for (const { op, by, txid, payment, made } of report.usedBy ?? [])
          await note(`linked|${op}|${by}|${txid ?? ''}|${payment ?? ''}`, Math.min(made ?? Infinity, now));
        const copy = String(args?.fromStorageIdentityKey ?? '');
        let news = false;
        for (const { by, txid, failed } of report.told ?? []) {
          if (failed) {
            news = (await note(`gaveup|${by}|${txid ?? ''}`, now)) || news;
            continue;
          }
          // The same copy has it going again: what it said before no longer counts.
          for (const name of [...notes.keys()])
            if (
              name.startsWith(`gaveup|${by}|`) ||
              (txid && name.startsWith(`gaveup|${copy}:`) && name.endsWith(`|${txid}`))
            ) {
              notes.delete(name);
              await list.setNote(identityKey, name, undefined);
            }
        }
        // What it says of the coins it has linked, now: whatever the dates of its row and this device's.
        const known = new Set([...notes.keys()].filter((n) => n.startsWith('linked|')).map((n) => n.split('|')[1]));
        for (const { op, free } of report.coins ?? []) {
          const name = `free|${op}|${copy}`;
          if (free && known.has(op)) news = (await note(name, now)) || news;
          else if (notes.delete(name)) await list.setNote(identityKey, name, undefined);
        }
        // What this copy said of those coins before it linked them is old news; and a hold may have been for one given up.
        const used = new Set((report.usedBy ?? []).map((u) => u.op));
        if (used.size || news)
          for (const e of await list.list(identityKey)) {
            const stale = e.from?.includes(copy) && used.has(`${e.txid.toLowerCase()}.${e.vout}`);
            const due = news && e.held && e.nextAt > now;
            if (!stale && !due) continue;
            const from = stale ? e.from!.filter((c) => c !== copy) : e.from;
            await list.put({ ...e, ...(from && { from }), ...(due && { nextAt: now }) } as PendingAdmission);
          }
        const sik = this.getSettings!()!.storageIdentityKey!;
        linkNews.set(sik, (linkNews.get(sik) ?? 0) + 1);
      } catch (e) {
        v.log?.('[inbound-sync] coins the backup says a payment uses were not noted:', e);
        throw new Error(UNCHECKED_PAGE);
      }
    }
    if (report.claimed?.length && deviceSik) {
      const list = admissionListFor(deviceSik);
      for (const op of report.claimed)
        await list.setNote(identityKey, `claimed|${op}`, Date.now()).catch(() => undefined); // said, never counted
      noteWritten(deviceSik);
    }
    if (report.admissions.length) {
      // Written before the merge: a page whose admissions can't be kept is not taken (it is fetched again).
      const sik = this.getSettings?.()?.storageIdentityKey;
      try {
        if (!sik) throw new Error('no storage identity key');
        await admissionListFor(sik).add(identityKey, report.admissions, Date.now());
      } catch (e) {
        v.log?.('[inbound-sync] admission list not written:', e);
        throw new Error(UNCHECKED_PAGE);
      }
    }
    countLeftOut(chunk, came);
    // The coins the page's payments spend (services/spentByPayments.ts): written down first, marked once it is merged.
    const markSpent = async () => {
      try {
        const n = await markNoted(this as unknown as MarkStore, identityKey);
        if (n) v.log?.(`[inbound-sync] ${n} coin(s) spent by payments from the backup were still held as unspent`);
      } catch (e) {
        v.log?.('[inbound-sync] coins spent by payments from the backup not marked yet:', e);
      }
    };
    await markSpent(); // left from a sync that was cut short
    try {
      await noteToMark(this as unknown as MarkStore, identityKey, chunk, report.newTx, fromStart);
    } catch (e) {
      v.log?.('[inbound-sync] payments whose coins are to be marked not written down:', e);
    }
    await markPullOpen(deviceSik, identityKey, chunk);
    // A merge that fails names the row it couldn't file (6 Dec 2026: "An integer is required." said nothing more).
    const wrote: { row: Record<string, unknown>; at: unknown }[] = [];
    merging.set(this, wrote);
    const merged = (await original
      .call(this, args, chunk)
      .catch((e: unknown) => {
        throw explainMergeError(e, chunk as never, row?.syncMap);
      })
      .finally(() => merging.delete(this))) as { done?: boolean; nextCheckpoint?: { since?: Date } } | undefined;
    if (deviceSik && args?.fromStorageIdentityKey)
      await confirmed(passKeyOf(deviceSik, args.fromStorageIdentityKey, identityKey), mergedVersions(wrote));
    if (report.admissions.length)
      try {
        v.onQueued?.();
      } catch {
        // scheduling only
      }
    if (!merged) return merged;
    // Still under the sync's lock, so the balance never counts both a payment's change and the coin it spends.
    await markSpent();
    // Transactions new to this device: their coins travel in later pages (or, untouched since the cursor, not at all),
    // so they are checked for once the pass has caught up (services/pullIntegrity.ts). Read after the merge: the page's
    // checkpoint is in the row now.
    if (report.newTx?.length)
      try {
        await noteAwaiting(this, await readerSyncState(this, args), report.newTx);
      } catch (e) {
        v.log?.('[inbound-sync] new payments not noted for the coin check:', e);
      }
    if (merged.done || endsHere) {
      rewound.delete(passKey);
      if (tail) {
        // A tail pass completed: the cursor goes back where it was; recorded as a tail pass, never as a full one.
        row = await readerSyncState(this, args);
        if (row && typeof row.syncStateId === 'number') await finishTail(this, row);
      } else if (fromStart || ours) {
        // A pass from the start (ours, or a store's first) or a deep pull completed: recorded for the schedule.
        row = await readerSyncState(this, args);
        const now = Date.now();
        const m = markOf(row);
        if (row && typeof row.syncStateId === 'number' && !passFromStart(row))
          await updateMark(
            this,
            row,
            fromStart
              ? {
                  doneAt: now,
                  deepDoneAt: now,
                  startedAt: undefined,
                  deepStartedAt: undefined,
                  deepFromWhen: undefined,
                  healStartedAt: undefined,
                  healFromWhen: undefined,
                  due: undefined,
                  // Every row the backup has was read: nothing can still be on its way (services/pullIntegrity.ts).
                  awaitOutputs: undefined,
                  progressKey: undefined,
                  progressSeenAt: undefined,
                  stuckMs: undefined,
                }
              : {
                  ...(typeof m.deepStartedAt === 'number' ? { deepDoneAt: now } : {}),
                  ...(typeof m.healStartedAt === 'number' ? { healDoneAt: now } : {}),
                  deepStartedAt: undefined,
                  deepFromWhen: undefined,
                  healStartedAt: undefined,
                  healFromWhen: undefined,
                  progressKey: undefined,
                  progressSeenAt: undefined,
                  stuckMs: undefined,
                },
          );
      }
      return endsHere ? { ...merged, done: true } : merged;
    }
    // The same overlap as the checkpoint this pass started from (getSyncCheckpoint below, for the same stores): one
    // cursor per pass.
    const next =
      merged.nextCheckpoint && deviceStores.has(deviceSik)
        ? { ...merged.nextCheckpoint, since: overlappedNext(merged.nextCheckpoint.since, args?.since) }
        : undefined;
    const out = next ? { ...merged, nextCheckpoint: next } : merged;
    if (afterPage(deviceSik) === 'yield') {
      more();
      return { ...out, done: true }; // this slice is used up: the checkpoint has this page, the next pull goes on
    }
    return out;
  };
  return () => {
    unhookWrites();
    if (own) proto.processSyncChunk = original;
    else delete proto.processSyncChunk;
    delete proto[INSTALLED];
    if (typeof read === 'function') {
      if (ownRead) proto.getSyncChunk = read;
      else delete proto.getSyncChunk;
      delete proto[READER];
    }
    if (typeof checkpoint === 'function') {
      if (ownCheckpoint) proto.getSyncCheckpoint = checkpoint;
      else delete proto.getSyncCheckpoint;
      delete proto[CHECKPOINT];
    }
  };
}

/**
 * The toolbox's own processSyncChunk for this store, without the guard above (services/spendableFirst.ts only).
 *
 * The spendable-first restore merges our storage server's snapshot pages under their own sync state. Those pages are
 * checked by spendableFirst.ts instead (shape, identity, proofs against headers, token scripts), and every coin they
 * bring is checked again before it is ever signed for (verified BEEF, its output's satoshis and script). Nothing else
 * may call this: every other merge goes through the guard. Without the guard installed it is the store's own method.
 */
export function unguardedProcessSyncChunk(store: object): (args: unknown, chunk: unknown) => Promise<unknown> {
  const proto = Object.getPrototypeOf(store) as Record<string | symbol, unknown> | null;
  const original = proto?.[INSTALLED];
  const own = (store as { processSyncChunk?: unknown }).processSyncChunk;
  const fn = (typeof original === 'function' ? original : own) as
    | ((this: object, args: unknown, chunk: unknown) => Promise<unknown>)
    | undefined;
  if (typeof fn !== 'function') throw new Error('this store has no processSyncChunk');
  return (args, chunk) => fn.call(store, args, chunk);
}

/** Test hook: take the guard off this class again, whoever installed it (a test that ran the real initWallet). */
export const _uninstallInboundSyncGuard = (cls: { prototype: object }) => {
  const proto = cls.prototype as Record<string | symbol, unknown>;
  const original = proto[INSTALLED];
  if (typeof original !== 'function') return;
  (proto[WRITES] as (() => void) | undefined)?.();
  if (
    Object.getPrototypeOf(proto) &&
    (Object.getPrototypeOf(proto) as Record<string, unknown>).processSyncChunk === original
  )
    delete proto.processSyncChunk;
  else proto.processSyncChunk = original;
  delete proto[INSTALLED];
  const parent = Object.getPrototypeOf(proto) as Record<string, unknown> | null;
  const read = proto[READER];
  if (typeof read === 'function') {
    if (parent && parent.getSyncChunk === read) delete proto.getSyncChunk;
    else proto.getSyncChunk = read;
    delete proto[READER];
  }
  const checkpoint = proto[CHECKPOINT];
  if (typeof checkpoint === 'function') {
    if (parent && parent.getSyncCheckpoint === checkpoint) delete proto.getSyncCheckpoint;
    else proto.getSyncCheckpoint = checkpoint;
    delete proto[CHECKPOINT];
  }
};

/** Test hook: forget every registration. */
export const _resetInboundVerifiers = () => {
  verifiers.clear();
  deviceStores.clear();
};

/** Test hook: this store merges unchecked (a stand-in for the provider, which in the app is a StorageClient). */
export const _mergeUnchecked = (store: object) => {
  const original = (Object.getPrototypeOf(store) as Record<symbol, unknown>)[INSTALLED];
  if (typeof original === 'function') (store as { processSyncChunk?: unknown }).processSyncChunk = original;
};
