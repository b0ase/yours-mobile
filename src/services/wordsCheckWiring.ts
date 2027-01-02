/**
 * The facts for "what do my 12 words bring back?" (services/wordsCheck.ts), read from this wallet.
 *
 * Reads only: this device's store, and the online backup a restore would read. Nothing is written, signed or
 * broadcast. Anything it can't read is thrown, and the screens then treat everything as at risk; a backup that doesn't
 * answer in full counts as no backup.
 */
import { BSV21 } from '@1sat/templates';
import {
  BSV20_BASKET,
  BSV21_BASKET,
  DEPOSIT_BASKET,
  LEGACY_ONESAT_PROTOCOL,
  LOCK_BASKET,
  ONESAT_PROTOCOL,
  OPNS_BASKET,
  ORDINALS_BASKET,
} from '@1sat/types';
import { Beef, Hash, MerklePath, OP, P2PKH, PublicKey, Transaction, Utils, type KeyDeriver } from '@bsv/sdk';
import type { StorageProvider } from '@bsv/wallet-toolbox-client';
import { planAddressScan } from './addressScan';
import { coinState, UNDER_WAY } from './coinState';
import { minedDeep, type DeepDeps } from './minedDeep';
import { isOwnLock, ownLockAddress, timedStep } from './recoverByTxid';
import { managedStores, withRepairStore, type TxidWiring } from './recoverByTxidWiring';
import { deterministicChangeOf, p2pkhHex, type SeedKeyDeriver } from './seedChange';
import { recordKey, type HeldItem, type HeldKind, type WalkTx, type WordsFacts } from './wordsCheck';

/** Statuses of a payment that hasn't finished: its coins may yet come back, or its change may never exist. */
const UNFINISHED = new Set([...UNDER_WAY, 'nonfinal', 'unfail']);
/** The smallest lock the lock search files (mobile/locks/lockFinder.ts MIN_FOUND_LOCK_SATS). */
export const MIN_LOCK_FOUND = 1_000;
/** The receive addresses a new device starts with (initWallet.ts: maxKeyIndex 4): the change search reads these. */
export const NEW_DEVICE_ADDRESSES = 5;
const PAGE = 1_000;
const DEPOSIT_PREFIX = '1sat';

export type WordsKeyDeriver = SeedKeyDeriver & Pick<KeyDeriver, 'derivePublicKey'>;

/** The fixed addresses a new device reads, from the account's keys alone. */
export function fixedScripts(
  kd: WordsKeyDeriver,
  legacy: { pay?: string; ord?: string },
): Pick<WordsFacts, 'scanScripts' | 'walkScripts'> {
  const receive = (protocol: typeof ONESAT_PROTOCOL, i: number) =>
    new P2PKH().lock(kd.derivePublicKey(protocol as never, `${DEPOSIT_PREFIX} ${i}`, 'self', true).toAddress()).toHex();
  const old = [legacy.pay, legacy.ord].map((a) => (a ? p2pkhHex(a) : '')).filter(Boolean);
  // A new device has no settings of this account: it scans what an account with none scans.
  const { count } = planAddressScan(undefined, undefined);
  const scan = [ONESAT_PROTOCOL, LEGACY_ONESAT_PROTOCOL].flatMap((p) =>
    Array.from({ length: count }, (_, i) => receive(p as typeof ONESAT_PROTOCOL, i)),
  );
  return {
    scanScripts: new Set([...scan, ...old]),
    walkScripts: new Set([
      ...Array.from({ length: NEW_DEVICE_ADDRESSES }, (_, i) => receive(ONESAT_PROTOCOL, i)),
      ...old,
      p2pkhHex(PublicKey.fromString(kd.identityKey).toAddress()),
    ]),
  };
}

const KIND: Record<string, HeldKind> = {
  default: 'coin',
  [DEPOSIT_BASKET]: 'coin',
  [LOCK_BASKET]: 'lock',
  [BSV21_BASKET]: 'token',
  [BSV20_BASKET]: 'token',
  [ORDINALS_BASKET]: 'collectible',
  [OPNS_BASKET]: 'name',
};

const tokenOf = (tx: Transaction | undefined, txid: string, vout: number): HeldItem['token'] => {
  try {
    const out = tx?.outputs[vout];
    const t = out && BSV21.decode(out.lockingScript);
    if (!t?.tokenData) return undefined;
    return { id: t.tokenData.id || `${txid}_${vout}`, amt: String(t.tokenData.amt) };
  } catch {
    return undefined;
  }
};

/**
 * Failed payments that can never go through: another payment took one of the same coins, and that one is in a block for
 * good by two sources (minedDeep.ts). Without that proof a failed payment's change stays "unsure". Asked only for a
 * failed payment that has such a rival here, so an ordinary check asks nothing.
 */
const voidedPayments = async (
  failed: Set<string>,
  txs: Map<string, WalkTx>,
  deep: (txid: string) => Promise<boolean>,
): Promise<Set<string>> => {
  const coin = (i: Transaction['inputs'][number]) => `${(i.sourceTXID ?? '').toLowerCase()}.${i.sourceOutputIndex}`;
  const takenBy = new Map(
    [...txs.values()].flatMap((t) => (t.mined ? t.tx.inputs.map((i) => [coin(i), t.txid] as const) : [])),
  );
  const asked = new Map<string, Promise<boolean>>();
  const ask = (txid: string) => asked.get(txid) ?? asked.set(txid, deep(txid)).get(txid)!;
  const out = new Set<string>();
  for (const txid of failed)
    for (const rival of new Set(txs.get(txid)?.tx.inputs.map((i) => takenBy.get(coin(i)))))
      if (rival && rival !== txid && (await ask(rival).catch(() => false))) {
        out.add(txid);
        break;
      }
  return out;
};

type Row = {
  txid?: string;
  vout: number;
  satoshis: number;
  spendable: boolean;
  spentBy?: number | null;
  basketId?: number | null;
  transactionId: number;
  derivationPrefix?: string | null;
  derivationSuffix?: string | null;
  senderIdentityKey?: string | null;
  customInstructions?: string | null;
};
type TxRow = { transactionId: number; txid?: string; status: string; isOutgoing?: boolean; inputBEEF?: number[] };

/**
 * One line that changes with any coin, token or payment of an account: one more, one gone, spent, moved to another list,
 * or a payment that finished or failed. The order the store gives them in doesn't matter.
 */
export const recordsStamp = (rows: Row[], txs: TxRow[]): string => {
  const lines = [
    ...rows.map((o) =>
      JSON.stringify(['o', o.txid, o.vout, o.satoshis, !!o.spendable, o.spentBy ?? 0, o.basketId ?? 0]),
    ),
    ...txs.map((t) => JSON.stringify(['t', t.transactionId, t.txid ?? '', t.status])),
  ].sort();
  return `${rows.length}.${txs.length}.${Utils.toHex(Hash.sha256(Utils.toArray(lines.join('\n'), 'utf8')))}`;
};

/** Every coin and payment record of one account, as this device holds them. */
const accountRows = async (sp: StorageProvider, userId: number, inTime: () => void = () => undefined) => {
  const txRows = (await sp.findTransactions({ partial: { userId }, noRawTx: true })) as unknown as TxRow[];
  const rows: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    inTime();
    const page = (await sp.findOutputs({
      partial: { userId },
      noScript: true,
      paged: { limit: PAGE, offset },
    })) as unknown as Row[];
    rows.push(...page);
    if (page.length < PAGE) return { rows, txRows };
  }
};

/**
 * The stamp of any account of this device, open or not: they share one store. Undefined when it holds nothing of it.
 * Reads only.
 */
export const readStamp = (storage: TxidWiring['storage'], identityKey: string): Promise<string | undefined> =>
  withRepairStore(storage, async (sp: StorageProvider) => {
    const user = await sp.findUserByIdentityKey(identityKey);
    if (!user) return undefined;
    const { rows, txRows } = await accountRows(sp, user.userId);
    return recordsStamp(rows, txRows);
  });

export type WordsCheckWiring = {
  storage: TxidWiring['storage'];
  keyDeriver: WordsKeyDeriver;
  /** Made from 12 words, with the usual key paths: typing the words makes these same keys. */
  fromWords: boolean;
  /** The old pay and ordinals addresses, only when the usual paths of these words make them. */
  legacy: { pay?: string; ord?: string };
  /** The online stores a wallet restored from its words reads by itself (utils/constants.ts DEFAULT_ACCOUNT). */
  restoreRemotes: string[];
  /** To prove that a failed payment can never go through (voidedPayments). Without it that is never claimed. */
  deep?: DeepDeps;
  backupTimeoutMs?: number;
  /** Longest the whole read may take on this device, before it is given up as "can't tell". */
  timeoutMs?: number;
  log?: (m: string) => void;
  now?: () => number;
};

const sameHost = (a: string, b: string) => {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
};

/** Every record the restore's own online store holds, or undefined when there is none or it didn't answer in full. */
async function readBackup(w: WordsCheckWiring): Promise<Pick<WordsFacts, 'backup' | 'backupSilent'>> {
  const log = w.log ?? (() => undefined);
  const records = new Set<string>();
  let read = false;
  let silent = false;
  for (const { name, m } of managedStores(w.storage)) {
    if (!m.user || (m as { isStorageProvider?: boolean }).isStorageProvider) continue;
    const url = (m.storage as unknown as { endpointUrl?: string }).endpointUrl ?? '';
    if (!w.restoreRemotes.some((r) => sameHost(r, url))) continue;
    try {
      const found = await timedStep(
        `words check: read ${name}`,
        w.backupTimeoutMs ?? 30_000,
        'Couldn’t reach the backup',
        async () => {
          const out: string[] = [];
          for (let offset = 0; offset < 1_000_000; offset += PAGE) {
            const page = (await m.storage.findOutputsAuth(
              { userId: m.user!.userId, identityKey: w.keyDeriver.identityKey },
              { partial: { spendable: true }, noScript: true, paged: { limit: PAGE, offset } },
            )) as unknown as Row[];
            for (const o of page) if (o.txid) out.push(recordKey({ ...o, txid: o.txid }));
            if (page.length < PAGE) return out;
          }
          throw new Error('too many records to read');
        },
        log,
      );
      for (const k of found) records.add(k);
      read = true;
    } catch (e) {
      silent = true;
      log(`[wordsCheck] the backup doesn't count: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { backup: read ? { records, readAt: (w.now ?? Date.now)() } : undefined, backupSilent: silent };
}

/** Symbol and decimals, from the note the wallet keeps with a token (buildBsv21CustomInstructions). */
const tokenNote = (customInstructions?: string | null): { id: string; sym?: string; dec: number } | undefined => {
  try {
    const t = (
      JSON.parse(customInstructions || 'null') as { token?: { id?: unknown; sym?: unknown; dec?: unknown } } | null
    )?.token;
    if (typeof t?.id !== 'string') return undefined;
    const dec = Number(t.dec ?? 0);
    if (!Number.isInteger(dec) || dec < 0 || dec > 18) return undefined;
    return { id: t.id, dec, ...(typeof t.sym === 'string' && t.sym ? { sym: t.sym.slice(0, 32) } : {}) };
  } catch {
    return undefined;
  }
};

/**
 * Deals, escrows and plans sit in scripts that need more than one key. They are in none of the wallet's lists, but the
 * payment that made one is its own: counted here while no payment this device holds has opened it.
 */
const openShared = (txs: Map<string, WalkTx>, outgoing: Set<string>): number => {
  const spent = new Set(
    [...txs.values()].flatMap((t) =>
      t.tx.inputs.map((i) => `${(i.sourceTXID ?? '').toLowerCase()}.${i.sourceOutputIndex}`),
    ),
  );
  const shared = (o: Transaction['outputs'][number]) =>
    o.lockingScript.chunks.some((c) => c.op === OP.OP_CHECKMULTISIG || c.op === OP.OP_CHECKMULTISIGVERIFY);
  return [...txs.values()].reduce(
    (n, t) =>
      outgoing.has(t.txid) ? n + t.tx.outputs.filter((o, v) => shared(o) && !spent.has(`${t.txid}.${v}`)).length : n,
    0,
  );
};

export async function readWordsFacts(w: WordsCheckWiring): Promise<WordsFacts> {
  // With another store active the device's copy may be short: what is missing from it would go unmentioned.
  if (!w.storage.isActiveStorageProvider()) throw new Error('The wallet is still loading on this device.');
  const now = w.now ?? Date.now;
  const until = now() + (w.timeoutMs ?? 60_000);
  const inTime = () => {
    if (now() > until) throw new Error('Checking this wallet took too long.');
  };
  const kd = w.keyDeriver;
  const scripts = fixedScripts(kd, w.legacy);

  const device = await withRepairStore(w.storage, async (sp: StorageProvider, userId) => {
    const baskets = new Map(
      (await sp.findOutputBaskets({ partial: { userId } })).map((b) => [b.basketId, b.name] as const),
    );
    const { rows, txRows } = await accountRows(sp, userId, inTime);
    const txs = new Map<string, WalkTx>();
    const proofs = new Map<string, MerklePath>();
    for (const t of txRows) {
      inTime();
      const txid = t.txid?.toLowerCase();
      if (!txid) continue;
      try {
        const { rawTx, proven } = await sp.getProvenOrRawTx(txid);
        const raw = proven?.rawTx ?? rawTx;
        const tx = raw?.length ? Transaction.fromBinary(Array.from(raw)) : undefined;
        if (tx?.id('hex') === txid) {
          txs.set(txid, { txid, tx, mined: t.status === 'completed' && !!proven });
          if (proven?.merklePath) proofs.set(txid, MerklePath.fromBinary(Array.from(proven.merklePath)));
        }
      } catch {
        /* this device can't show it: nothing is claimed from it */
      }
    }
    // Coins swept in from a fixed address: their own transactions are only in the payment's input record.
    const spentScripts = new Map<string, string>();
    for (const { txid, tx } of txs.values()) {
      const unknown = tx.inputs.filter((i) => !txs.has((i.sourceTXID ?? '').toLowerCase()));
      if (!unknown.length) continue;
      inTime();
      try {
        const [full] = (await sp.findTransactions({ partial: { userId, txid } })) as unknown as TxRow[];
        if (!full?.inputBEEF?.length) continue;
        const beef = Beef.fromBinary(Array.from(full.inputBEEF));
        for (const i of unknown) {
          const from = beef.findTxid(i.sourceTXID!)?.tx;
          const out = from?.id('hex') === i.sourceTXID ? from?.outputs[i.sourceOutputIndex] : undefined;
          if (out) spentScripts.set(`${i.sourceTXID!.toLowerCase()}.${i.sourceOutputIndex}`, out.lockingScript.toHex());
        }
      } catch {
        /* no input record: nothing is claimed from it */
      }
    }
    return { baskets, txRows, rows, txs, proofs, spentScripts };
  });

  const statusOf = new Map(device.txRows.map((t) => [t.transactionId, t.status]));
  const voided = await voidedPayments(
    new Set(device.txRows.flatMap((t) => (t.status === 'failed' && t.txid ? [t.txid.toLowerCase()] : []))),
    device.txs,
    async (txid) => !!w.deep && (inTime(), minedDeep(txid, device.proofs.get(txid), w.deep)),
  );
  const items: HeldItem[] = [];
  for (const o of device.rows) {
    const txid = (o.txid ?? '').toLowerCase();
    const basket = o.basketId == null ? undefined : device.baskets.get(o.basketId);
    // No basket, and a path: only the wallet's own money has one.
    const kind: HeldKind = o.basketId == null ? 'coin' : (KIND[basket ?? ''] ?? 'other');
    // The one rule for what may be left out (coinState.ts). All the rest is listed, unsure or not.
    const s = coinState(o, { status: (id) => statusOf.get(id), money: kind === 'coin', voided: voided.has(txid) });
    if (s.state !== 'counted' && s.state !== 'unsure') continue;
    items.push({
      txid,
      vout: o.vout,
      satoshis: o.satoshis,
      kind,
      status: statusOf.get(o.transactionId) ?? '',
      derivationPrefix: o.derivationPrefix,
      derivationSuffix: o.derivationSuffix,
      senderIdentityKey: o.senderIdentityKey,
      customInstructions: o.customInstructions,
      ...(s.state === 'unsure' ? { unsure: s.why } : {}),
      ...(kind === 'token' ? { token: tokenOf(device.txs.get(txid)?.tx, txid, o.vout) } : {}),
    });
  }

  const lockAddress = ownLockAddress(kd);
  return {
    fromWords: w.fromWords,
    identityKey: kd.identityKey,
    stamp: recordsStamp(device.rows, device.txRows),
    items,
    txs: device.txs,
    spentScripts: device.spentScripts,
    txCount: device.txRows.length,
    ...scripts,
    ownChange: (tx) => {
      inTime();
      return deterministicChangeOf(kd, tx).map((c) => c.vout);
    },
    isOwnLock: (tx, vout) => {
      const out = tx.outputs[vout];
      return !!lockAddress && !!out && (out.satoshis ?? 0) >= MIN_LOCK_FOUND && isOwnLock(out, lockAddress);
    },
    ...(items.length ? await readBackup(w) : { backup: undefined, backupSilent: false }),
    sharedKeys: openShared(
      device.txs,
      new Set(
        device.txRows.flatMap((t) => (t.isOutgoing && t.txid && t.status !== 'failed' ? [t.txid.toLowerCase()] : [])),
      ),
    ),
    tokens: Object.fromEntries(
      items.flatMap((o) => {
        const t = o.kind === 'token' ? tokenNote(o.customInstructions) : undefined;
        return t ? [[t.id, { dec: t.dec, ...(t.sym ? { sym: t.sym } : {}) }]] : [];
      }),
    ),
    unfinished: device.txRows.filter((t) => UNFINISHED.has(t.status)).length,
  };
}
