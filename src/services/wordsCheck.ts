/**
 * What an account's 12 words bring back on a new device, item by item.
 *
 * Every screen that removes a wallet or an account shows this answer first. An item is marked:
 *  - 'words':  a restore finds it from the 12 words and a public index of the chain, with no record of this wallet;
 *  - 'backup': a restore needs its record, and the online backup was just read and holds that same record;
 *  - 'device': a restore needs its record, and it was not found anywhere but on this device;
 *  - 'unsure': this device can't say whether the item is still there, or which key opens it (services/coinState.ts).
 * When in doubt an item is 'device' or 'unsure', and the answer is never "safe". 'words' is given only where the restore's own steps reach the item:
 *
 *  1. 'scan'   Plain coins on the fixed addresses the address sync reads (services/prioritySyncRun.ts, legacyOrd.ts).
 *  2. 'locks'  Time locks on the wallet's one lock address (mobile/locks/lockFinder.ts).
 *  3. 'change' Change made from the wallet's own key (services/seedChange.ts). The key only RECOGNISES such change in a
 *              transaction already in hand. The search starts at the fixed addresses and walks forward through this
 *              wallet's own change, so it is found only when there is an unbroken chain of such change from a fixed
 *              address. walkReach() below makes the same walk over this wallet's records.
 *
 * Unmined payments, an account with no 12 words (an imported key) or with its own key paths, and a wallet with more
 * payments than one search may look at never get 'words'.
 *
 * Pure: no network, no storage. services/wordsCheckWiring.ts reads the facts.
 */
import type { Transaction } from '@bsv/sdk';
import { JIG_DUST } from '../sweep/runGuard';
import type { Unsure } from './coinState';
import type { Outside } from './outsideItems';

/** The public index of the chain a find relies on. Neither holds anything about this wallet. */
export type ChainIndex = '1Sat' | 'WhatsOnChain';
export type FindStep = 'scan' | 'locks' | 'change';

/** Why the words alone don't bring an item back. */
export type NeedsRecord =
  | 'no-words' // imported key, or keys made another way: there are no 12 words that open it as it is
  | 'not-mined' // its payment isn't in a block yet
  | 'no-transaction' // this device can't show the transaction it is in
  | 'too-many-payments' // more payments than one search looks at
  | 'received' // paid to a one-off address the sender (or a name's server) picked
  | 'random-change' // change made before it came from the wallet's key, or for a payment whose coins a site named
  | 'no-path' // change from the wallet's key, with no chain of it back to a fixed address
  | 'random-key' // a token, collectible or name on a one-off key
  | 'other'; // anything else: not proven, so not promised

export type HeldKind = 'coin' | 'lock' | 'token' | 'collectible' | 'name' | 'other';

/** One output this wallet holds, from its own records. */
export type HeldItem = {
  txid: string;
  vout: number;
  satoshis: number;
  kind: HeldKind;
  /** The status of its transaction on this device. */
  status: string;
  derivationPrefix?: string | null;
  derivationSuffix?: string | null;
  senderIdentityKey?: string | null;
  customInstructions?: string | null;
  /** A token's id and amount, in base units. */
  token?: { id: string; amt: string };
  /** Why this device isn't sure of it. Never 'words' then, whatever else is known. */
  unsure?: Unsure;
};

/** One transaction of this wallet's, as far as the walk needs it. */
export type WalkTx = { txid: string; tx: Transaction; mined: boolean };

export type WordsFacts = {
  /** The account is made from 12 words the usual way, so typing them makes the same keys. */
  fromWords: boolean;
  identityKey: string;
  /** The state of every coin, token and payment record these facts were read from (wordsCheckWiring.ts recordsStamp). */
  stamp: string;
  items: HeldItem[];
  /** Every transaction this device holds (raw bytes checked against the txid). */
  txs: Map<string, WalkTx>;
  /** Scripts (hex) of coins spent here whose own transaction isn't in `txs`, by "txid.vout", read from its bytes. */
  spentScripts?: Map<string, string>;
  /** How many transactions this device has records of, whether or not it could read them. */
  txCount: number;
  /** Locking scripts (hex) the address sync takes plain coins from, on a new device. */
  scanScripts: Set<string>;
  /** Locking scripts (hex) whose history the change search starts from, on a new device. */
  walkScripts: Set<string>;
  /** The outputs of a transaction that are this wallet's own-key change (seedChange.ts deterministicChangeOf). */
  ownChange: (tx: Transaction) => number[];
  /** Exactly this wallet's time lock, and large enough for the lock search to take in. */
  isOwnLock: (tx: Transaction, vout: number) => boolean;
  /** The records the online backup answered with just now (recordKey), or undefined: none, or no answer. */
  backup?: { records: Set<string>; readAt: number };
  /** Payments that haven't finished: their coins and change can still move. */
  unfinished: number;
  /** Outputs of this wallet's own payments that need more than one key, and that nothing here has opened. */
  sharedKeys: number;
  /** A restore would read an online backup, and it didn't answer. */
  backupSilent: boolean;
  /** Symbol and decimals of the tokens held, by id, as their records say. */
  tokens: Record<string, { sym?: string; dec: number }>;
};

export type Verdict =
  | { mark: 'words'; index: ChainIndex; step: FindStep }
  | { mark: 'backup'; why: NeedsRecord; readAt: number }
  | { mark: 'device'; why: NeedsRecord }
  | { mark: 'unsure'; why: Unsure };

export type CheckedItem = HeldItem & { verdict: Verdict };

export type WordsCheck = {
  checkedAt: number;
  unfinished: number;
  /** The account has 12 words that make these same keys. */
  fromWords: boolean;
  items: CheckedItem[];
};

/**
 * The change search stops at 20,000 transactions, strangers' payments to the fixed addresses included
 * (seedChange.ts maxTxs), and at 10,000 steps from a fixed address. With no more than this many of its own, a wallet
 * can't run into either unless strangers sent it 15,000 payments.
 */
export const MOST_PAYMENTS = 5_000;

/** The same record, here and in the backup: the output and every detail needed to spend it. */
export const recordKey = (
  o: Pick<
    HeldItem,
    'txid' | 'vout' | 'satoshis' | 'derivationPrefix' | 'derivationSuffix' | 'senderIdentityKey' | 'customInstructions'
  >,
): string =>
  JSON.stringify([
    o.txid.toLowerCase(),
    o.vout,
    o.satoshis,
    o.derivationPrefix || '',
    o.derivationSuffix || '',
    o.senderIdentityKey || '',
    o.customInstructions || '',
  ]);

/**
 * The transactions the change search reaches from the fixed addresses, mined ones only. It starts at every
 * transaction that pays a fixed address or spends a coin on one (that address's history), and steps from a reached
 * transaction's own-key change to the transaction that spent it. Answers only from what this device can show.
 */
export function walkReach(f: Pick<WordsFacts, 'txs' | 'spentScripts' | 'walkScripts' | 'ownChange'>): {
  reached: Set<string>;
  ownChange: (txid: string) => ReadonlySet<number>;
} {
  const spender = new Map<string, string>();
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (txid: string) => {
    if (reached.has(txid)) return;
    reached.add(txid);
    queue.push(txid);
  };
  for (const { txid, tx, mined } of f.txs.values()) {
    if (!mined) continue;
    let starts = tx.outputs.some((o) => f.walkScripts.has(o.lockingScript.toHex()));
    for (const i of tx.inputs) {
      const from = (i.sourceTXID ?? '').toLowerCase();
      spender.set(`${from}.${i.sourceOutputIndex}`, txid);
      if (starts) continue;
      // The coin it spends: only its own transaction says what script it was on. An inscription in front of the same
      // key is another script, with another history, so a matching key alone proves nothing.
      const script =
        f.txs.get(from)?.tx.outputs[i.sourceOutputIndex]?.lockingScript.toHex() ??
        f.spentScripts?.get(`${from}.${i.sourceOutputIndex}`);
      if (script && f.walkScripts.has(script)) starts = true;
    }
    if (starts) reach(txid);
  }
  const change = new Map<string, Set<number>>();
  const ownChange = (txid: string): ReadonlySet<number> => {
    let c = change.get(txid);
    if (!c) {
      const t = f.txs.get(txid);
      c = new Set(t ? f.ownChange(t.tx) : []);
      change.set(txid, c);
    }
    return c;
  };
  for (let txid = queue.pop(); txid; txid = queue.pop())
    for (const vout of ownChange(txid)) {
      const by = spender.get(`${txid}.${vout}`);
      if (by) reach(by);
    }
  return { reached, ownChange };
}

const whyOf = (o: HeldItem, identityKey: string): NeedsRecord => {
  if (o.kind === 'token' || o.kind === 'collectible' || o.kind === 'name') return 'random-key';
  if (o.kind !== 'coin' || !o.derivationPrefix) return 'other';
  return o.senderIdentityKey && o.senderIdentityKey !== identityKey ? 'received' : 'random-change';
};

/** Mark every item (see the header). */
export function checkWords(f: WordsFacts, now = Date.now()): WordsCheck {
  let walk: ReturnType<typeof walkReach> | undefined;
  const fromWords = (o: HeldItem): { index: ChainIndex; step: FindStep } | NeedsRecord => {
    if (!f.fromWords) return 'no-words';
    const t = f.txs.get(o.txid.toLowerCase());
    const out = t?.tx.outputs[o.vout];
    // The record must describe what is on chain: the words bring back the coin, not the record.
    if (!t || !out || out.satoshis !== o.satoshis) return o.status === 'completed' ? 'no-transaction' : 'not-mined';
    if (!t.mined || o.status !== 'completed') return 'not-mined';
    if (o.kind === 'lock') return f.isOwnLock(t.tx, o.vout) ? { index: '1Sat', step: 'locks' } : 'other';
    // 1-sat items on a fixed address usually come back too, but not by a step this check can vouch for.
    if (o.kind !== 'coin') return whyOf(o, f.identityKey);
    if (o.satoshis > 1 && f.scanScripts.has(out.lockingScript.toHex()))
      return JIG_DUST.has(o.satoshis) ? 'other' : { index: '1Sat', step: 'scan' };
    if (f.txCount > MOST_PAYMENTS) return 'too-many-payments';
    walk ??= walkReach(f);
    if (!walk.ownChange(t.txid).has(o.vout)) return whyOf(o, f.identityKey);
    return walk.reached.has(t.txid) ? { index: 'WhatsOnChain', step: 'change' } : 'no-path';
  };
  const items = f.items.map((o): CheckedItem => {
    if (o.unsure) return { ...o, verdict: { mark: 'unsure', why: o.unsure } };
    const r = fromWords(o);
    if (typeof r !== 'string') return { ...o, verdict: { mark: 'words', ...r } };
    // A record in the backup is worth its bytes only for a mined payment: the chain then holds the rest.
    const kept = r !== 'not-mined' && r !== 'no-words' && !!f.backup?.records.has(recordKey(o));
    return { ...o, verdict: kept ? { mark: 'backup', why: r, readAt: f.backup!.readAt } : { mark: 'device', why: r } };
  });
  return { checkedAt: now, unfinished: f.unfinished, fromWords: f.fromWords, items };
}

export type Pile = {
  sats: number;
  coins: number;
  locks: number;
  lockSats: number;
  /** Amount per token id, in base units. */
  tokens: Record<string, string>;
  collectibles: number;
  names: number;
  other: number;
};

const emptyPile = (): Pile => ({
  sats: 0,
  coins: 0,
  locks: 0,
  lockSats: 0,
  tokens: {},
  collectibles: 0,
  names: 0,
  other: 0,
});

export const pileOf = (items: readonly CheckedItem[]): Pile => {
  const p = emptyPile();
  for (const o of items) {
    if (o.kind === 'coin') {
      p.coins++;
      p.sats += o.satoshis;
    } else if (o.kind === 'lock') {
      p.locks++;
      p.lockSats += o.satoshis;
    } else if (o.kind === 'token') {
      const id = o.token?.id ?? '';
      p.tokens[id] = (BigInt(p.tokens[id] ?? '0') + BigInt(o.token?.amt ?? '0')).toString();
    } else if (o.kind === 'collectible') p.collectibles++;
    else if (o.kind === 'name') p.names++;
    else {
      p.other++;
      if (o.satoshis > 1) p.sats += o.satoshis;
    }
  }
  return p;
};

export const pileCount = (p: Pile): number =>
  p.coins + p.locks + Object.keys(p.tokens).length + p.collectibles + p.names + p.other;

export type WordsSummary = {
  /** Two answers. `alone`: from the words and a public index. `withServers`: also with today's online backup. */
  alone: { found: Pile; missing: Pile };
  withServers: { found: Pile; missing: Pile };
  /** What only the online backup brings back. */
  backup: Pile;
  /** What this device isn't sure of: in neither answer above, and to be shown with its amount. */
  unsure: Pile;
  /** What is not in the list of coins at all (outsideItems.ts). Undefined: nobody looked. */
  outside?: Outside[];
  /** Every public index the found items rely on. */
  indexes: ChainIndex[];
  /** Found only after Settings › Troubleshooting › Recover change from my 12 words is run on the new device. */
  needsRecoverChange: boolean;
  fromWords: boolean;
  /** Payments still moving. */
  unfinished: number;
  /** All of it found with the words alone, nothing unsure, nothing outside the list, and no payment still moving. */
  safe: boolean;
};

/** The same answer once the notes beside the wallet have been looked at too. */
export const withOutside = (s: WordsSummary, outside: Outside[]): WordsSummary => ({
  ...s,
  outside,
  safe: s.fromWords && !s.unfinished && !outside.length && !pileCount(s.alone.missing) && !pileCount(s.unsure),
});

export function summarize(c: WordsCheck, outside: Outside[] | undefined): WordsSummary {
  const by = (m: Verdict['mark'][]) => c.items.filter((o) => m.includes(o.verdict.mark));
  const words = by(['words']);
  const missing = by(['backup', 'device']);
  const unsure = by(['unsure']);
  const at = words.map((o) => o.verdict as Extract<Verdict, { mark: 'words' }>);
  return {
    alone: { found: pileOf(words), missing: pileOf(missing) },
    withServers: { found: pileOf(by(['words', 'backup'])), missing: pileOf(by(['device'])) },
    backup: pileOf(by(['backup'])),
    unsure: pileOf(unsure),
    outside,
    indexes: [...new Set(at.map((v) => v.index))].sort(),
    needsRecoverChange: at.some((v) => v.step === 'change'),
    fromWords: c.fromWords,
    unfinished: c.unfinished,
    safe: c.fromWords && missing.length === 0 && unsure.length === 0 && outside?.length === 0 && c.unfinished === 0,
  };
}
