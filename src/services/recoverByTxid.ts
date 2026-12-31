/**
 * Recover a payment by transaction ID (incident 15 Oct 2026, dkg sweep 9f66943b…).
 *
 * dkg's sweep (9 legacy coins → 1 output of 586.14198569 BSV to 1HQ7kj7…) is mined and unspent, yet his wallet
 * shows the old balance and "Find mined payments" says "Nothing to restore". That repair only looks at rows its
 * storage already holds BY TXID (failed / stuck / settled-with-hidden-change). A sweep whose row is missing, or
 * whose row never got its txid, is invisible to it.
 *
 * Who controls the output: @1sat/actions sweepBsv adds no outputs of its own on a full sweep; the wallet's change
 * output absorbs everything. wallet-toolbox change is BRC-29: key = identityKey.derivePrivateKey([2,'3241645161d8'],
 * `${derivationPrefix} ${derivationSuffix}`, self), both halves 16 random bytes picked at createAction and kept ONLY
 * in the storage row of that output. So the coin belongs to the wallet's identity key, but nobody can spend it
 * without that pair: it cannot be re-derived from the seed. Recovery therefore searches every store this wallet can
 * reach (the device's own and the remote backup) for a row holding a pair whose derived script is exactly the coin's
 * locking script, with or without a txid on the row.
 *
 * What this does for one txid:
 *  1. fetch the raw tx and its merkle proof (mined only; mempool or unknown changes nothing);
 *  2. for each output: unspent on chain (conclusive answer only), and ours: a derivation pair from storage whose
 *     BRC-29 script equals the output's script (checked here, and again by the toolbox when internalizing);
 *  3. make it spendable: internalizeAction as a 'wallet payment' when storage has no settled row for the txid,
 *     otherwise repair the existing rows on the device's store (proof attached, status completed, output spendable);
 *  4. push to the backups so the remote holds it too.
 * Idempotent: an output already spendable is reported and left alone. Nothing that isn't provably ours is added.
 * Coins on a legacy address of this wallet (not BRC-29) are reported, not imported: Sweep moves those.
 */
import { Beef, MerklePath, P2PKH, Transaction, Utils, type TransactionOutput } from '@bsv/sdk';
import { Lock } from '@1sat/templates';
import { P1SAT_PROTOCOL } from '../utils/onesatKeys';
import type { KeyDeriver } from '@bsv/sdk';

export const BRC29_PROTOCOL: [2, string] = [2, '3241645161d8'];
const TXID = /^[0-9a-f]{64}$/i;

/**
 * A row for the wallet's own money that nothing counts: it has the BRC-29 pair only such money has, no recorded
 * spender, and no basket. A row from a backup page the device couldn't check is set aside this way (inboundSync's
 * quarantine: "not change", no basket), so a search by the change flag never sees it and the balance never adds it.
 * This says it is worth checking; whether the coin is ours and unspent is still proven as for any other.
 */
export const isSetAsideMoney = (o: {
  basketId?: number | null;
  spentBy?: number | null;
  derivationPrefix?: string | null;
  derivationSuffix?: string | null;
}): boolean => o.basketId == null && o.spentBy == null && !!o.derivationPrefix && !!o.derivationSuffix;

/** A derivation pair some store holds for one of this wallet's outputs. */
export type Derivation = {
  derivationPrefix: string;
  derivationSuffix: string;
  /** Sender identity key for received payments; undefined for the wallet's own change (counterparty self). */
  senderIdentityKey?: string;
  satoshis?: number;
  txid?: string;
  /** Which store it came from (for the log). */
  store: string;
};

/** The rows the device's (active) store holds for a txid. */
export type ActiveRows = {
  tx?: { transactionId: number; status: string; provenTxId?: number };
  outputs: {
    outputId: number;
    vout: number;
    satoshis?: number;
    lockingScript?: ArrayLike<number> | null;
    spendable: boolean;
    spentBy?: number;
    basketId?: number | null;
    change: boolean;
    derivationPrefix?: string;
    derivationSuffix?: string;
    senderIdentityKey?: string;
  }[];
};

/**
 * Does a stored row say something else than the transaction's own output? A row with no script says nothing about it:
 * the toolbox leaves the script off its own change and off long scripts, and reads it back from the transaction.
 */
export const rowContradicts = (
  row: { satoshis?: number; lockingScript?: ArrayLike<number> | null },
  out: Pick<TransactionOutput, 'lockingScript' | 'satoshis'> | undefined,
): boolean =>
  !out ||
  row.satoshis !== out.satoshis ||
  (!!row.lockingScript?.length && Utils.toHex(Array.from(row.lockingScript)) !== out.lockingScript.toHex());

/** Does a stored row say, in full, what the transaction's own output says: the same amount and the same locking script? */
export const rowMatchesOutput = (
  row: { satoshis?: number; lockingScript?: ArrayLike<number> | null },
  out: Pick<TransactionOutput, 'lockingScript' | 'satoshis'> | undefined,
): boolean => !!row.lockingScript?.length && !rowContradicts(row, out);

export type TxidRecoverDeps = {
  keyDeriver: Pick<KeyDeriver, 'derivePrivateKey'> & { identityKey: string };
  getRawTx: (txid: string) => Promise<number[] | undefined>;
  getMerklePath: (txid: string) => Promise<MerklePath | undefined>;
  /** true: the chain says unspent; false: spent; undefined: no conclusive answer. */
  isUnspent: (outpoint: string) => Promise<boolean | undefined>;
  /**
   * Every derivation pair in every reachable store, narrowed by the outputs' satoshis and txid. Stores that didn't
   * answer are named in `unreachable` (e.g. "the 1Sat backup (wallet.1sat.app)").
   */
  findDerivations: (hint: {
    txid: string;
    satoshis: number[];
  }) => Promise<Derivation[] | { derivations: Derivation[]; unreachable: string[] }>;
  /**
   * The wallet's own record of txid, read from this device's store only (no network, no locks): settled → the
   * payment is already in the wallet and nothing else runs.
   */
  localRecord?: (
    txid: string,
  ) => Promise<{ status: string; satoshis?: number; createdAt?: number; hiddenOutputs?: number } | undefined>;
  /** Live step text for the UI ("Fetching the transaction…"). */
  progress?: (step: string) => void;
  /** Per-step timeout (ms), default 20 s; whole run cap, default 90 s. */
  stepTimeoutMs?: number;
  runTimeoutMs?: number;
  /** Rows the active store holds for txid; undefined when the active store can't be read directly (remote). */
  activeRows: (txid: string) => Promise<ActiveRows | undefined>;
  /**
   * Outputs of txid (vouts) that a transaction of this device not yet on the network spends: a row's spentBy in an
   * in-flight status, or an input of such a transaction (failing a transaction clears its outputs' spend links). The
   * chain can't see those spends yet, so "unspent" there is no reason to make them spendable (inboundSync's rule).
   */
  inFlightSpends?: (txid: string) => Promise<Set<number>>;
  internalize: (args: {
    tx: number[];
    outputs: {
      outputIndex: number;
      protocol: 'wallet payment';
      paymentRemittance: { derivationPrefix: string; derivationSuffix: string; senderIdentityKey: string };
    }[];
    description: string;
    labels?: string[];
  }) => Promise<unknown>;
  /**
   * Repair existing rows on the active store: attach proof, status completed, the given outputs spendable. Their amount
   * and script are written from the transaction itself, whatever the row said.
   */
  repairRows: (args: {
    txid: string;
    rawTx: number[];
    merklePath: MerklePath;
    transactionId: number;
    outputIds: number[];
    /** Rows proven to be the wallet's own money by this pair: one that was set aside is counted as money again. */
    money?: { outputId: number; derivation: Derivation }[];
  }) => Promise<void>;
  /** Push the repair to the other stores afterwards (backups; or the active remote when it is remote). */
  pushBackups?: () => Promise<unknown>;
  /** Also push when the repair store already held it (remote active: the remote may still lack it). */
  pushOnAlready?: boolean;
  /** Addresses this wallet also controls outside BRC-29 (identity, legacy pay / ordinals). */
  legacyAddresses?: { label: string; address: string }[];
  log?: (msg: string) => void;
};

export type TxidOutputResult = {
  vout: number;
  satoshis: number;
  state: 'restored' | 'already' | 'spent' | 'unknown-spend' | 'not-ours' | 'legacy' | 'failed';
  detail?: string;
};

export type TxidRecoverReport = {
  txid: string;
  /** For 'already' from the wallet's own records: amount and date of that record. */
  known?: { status: string; satoshis?: number; createdAt?: number };
  /** Overall: restored something / already fine / nothing of ours / couldn't check. */
  result: 'restored' | 'already' | 'not-ours' | 'not-mined' | 'not-found' | 'invalid' | 'error';
  outputs: TxidOutputResult[];
  restoredSats: number;
  error?: string;
};

/** This seed's time-lock address (P1SAT_PROTOCOL, keyID 'lock', self: what every lock of the wallet pays to). */
export function ownLockAddress(kd: TxidRecoverDeps['keyDeriver']): string | undefined {
  try {
    return kd.derivePrivateKey(P1SAT_PROTOCOL, 'lock', 'self').toAddress();
  } catch {
    return undefined;
  }
}

/** Exactly Lock.lock(<this seed's lock address>, until), nothing around it. */
export function isOwnLock(out: Pick<TransactionOutput, 'lockingScript' | 'satoshis'>, lockAddress: string): boolean {
  if (!out.satoshis || out.satoshis < 1) return false;
  const d = Lock.decode(out.lockingScript);
  return (
    !!d &&
    d.address === lockAddress &&
    d.until > 0 &&
    Lock.lock(lockAddress, d.until).toHex() === out.lockingScript.toHex()
  );
}

/** The P2PKH script hex a BRC-29 derivation pair locks to, for this wallet's identity key. */
export function brc29Script(
  kd: TxidRecoverDeps['keyDeriver'],
  d: Pick<Derivation, 'derivationPrefix' | 'derivationSuffix' | 'senderIdentityKey'>,
): string {
  const counterparty = d.senderIdentityKey || kd.identityKey;
  const priv = kd.derivePrivateKey(BRC29_PROTOCOL, `${d.derivationPrefix} ${d.derivationSuffix}`, counterparty);
  return new P2PKH().lock(priv.toAddress()).toHex();
}

/** Whether a row's own derivation pair (when it has one) gives the same key as the pair proven for its output. */
function pairGives(
  kd: TxidRecoverDeps['keyDeriver'],
  row: Partial<Pick<Derivation, 'derivationPrefix' | 'derivationSuffix' | 'senderIdentityKey'>>,
  proven: Derivation | undefined,
): boolean {
  const { derivationPrefix, derivationSuffix, senderIdentityKey } = row;
  if (!proven || !derivationPrefix || !derivationSuffix) return true;
  try {
    return brc29Script(kd, { derivationPrefix, derivationSuffix, senderIdentityKey }) === brc29Script(kd, proven);
  } catch {
    return false;
  }
}

const p2pkhOf = (address: string) => {
  try {
    return new P2PKH().lock(address).toHex();
  } catch {
    return '';
  }
};

/** AtomicBEEF of a mined tx: the tx with its own proof is complete on its own (no parents needed). */
export function atomicBeefOf(rawTx: number[], merklePath: MerklePath): number[] {
  const tx = Transaction.fromBinary(rawTx);
  tx.merklePath = merklePath;
  const beef = new Beef();
  beef.mergeTransaction(tx);
  return beef.toBinaryAtomic(tx.id('hex'));
}

const SETTLED_FOR_INTERNALIZE = ['completed', 'unproven', 'sending', 'nosend'];

/** A step that didn't answer in time; the message names it for the user. */
export class StepTimeout extends Error {}

/** How long one read of the remote (1Sat) backup may take: it is paged over the network, often on a phone. */
export const REMOTE_READ_MS = 120_000;

/** Run fn with a timeout, logging start/end with elapsed ms (owner, 15 Oct 2026: "Checking…" forever). */
export async function timedStep<T>(
  name: string,
  ms: number,
  what: string,
  fn: () => Promise<T>,
  log: (m: string) => void = (m) => console.log(m),
): Promise<T> {
  const t0 = Date.now();
  log(`[recoverTxid] ${name}: start`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      fn(),
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new StepTimeout(`${what} after ${Math.round(ms / 1000)} s`)), ms);
      }),
    ]);
    log(`[recoverTxid] ${name}: done in ${Date.now() - t0} ms`);
    return r;
  } catch (e) {
    log(`[recoverTxid] ${name}: FAILED after ${Date.now() - t0} ms: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const SETTLED_KNOWN = ['completed', 'unproven', 'sending', 'nosend'];

export async function recoverPaymentByTxid(rawTxid: string, deps: TxidRecoverDeps): Promise<TxidRecoverReport> {
  const runMs = deps.runTimeoutMs ?? 90_000;
  const t0 = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      recoverInner(rawTxid, deps),
      new Promise<TxidRecoverReport>((ok) => {
        timer = setTimeout(
          () =>
            ok({
              txid: rawTxid.trim().toLowerCase(),
              result: 'error',
              outputs: [],
              restoredSats: 0,
              error: `the check took longer than ${Math.round(runMs / 1000)} s; nothing was changed`,
            }),
          runMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    (deps.log ?? console.log)(`[recoverTxid] finished in ${Date.now() - t0} ms`);
  }
}

async function recoverInner(rawTxid: string, deps: TxidRecoverDeps): Promise<TxidRecoverReport> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const ms = deps.stepTimeoutMs ?? 20_000;
  const progress = deps.progress ?? (() => undefined);
  const step = <T>(name: string, label: string, what: string, fn: () => Promise<T>) => {
    progress(label);
    return timedStep(name, ms, what, fn, log);
  };
  const txid = rawTxid.trim().toLowerCase();
  const report: TxidRecoverReport = { txid, result: 'not-ours', outputs: [], restoredSats: 0 };
  if (!TXID.test(txid)) return { ...report, result: 'invalid' };
  try {
    // The wallet's own records first: a payment it already holds answers at once, with no network at all.
    if (deps.localRecord) {
      const known = await step(
        'local record',
        'Checking your wallet…',
        'Couldn’t read this device’s wallet records',
        () => deps.localRecord!(txid),
      );
      if (known && SETTLED_KNOWN.includes(known.status) && !known.hiddenOutputs)
        return {
          ...report,
          result: 'already',
          known: { status: known.status, satoshis: known.satoshis, createdAt: known.createdAt },
        };
    }
    const rawTx = await step(
      'raw tx',
      'Fetching the transaction…',
      'Couldn’t fetch the transaction from the network',
      () => deps.getRawTx(txid),
    );
    if (!rawTx?.length) return { ...report, result: 'not-found' };
    const tx = Transaction.fromBinary(rawTx);
    if (tx.id('hex') !== txid) return { ...report, result: 'not-found', error: 'raw tx does not hash to txid' };
    const merklePath = await step('merkle proof', 'Checking it’s mined…', 'Couldn’t get the block proof', () =>
      deps.getMerklePath(txid),
    );
    // A proof that names this txid, nothing less: mempool or "unknown" leaves everything as it is.
    if (!merklePath?.path?.[0]?.some((l) => l.hash === txid)) return { ...report, result: 'not-mined' };

    const scripts = tx.outputs.map((o) => o.lockingScript.toHex());
    const found = await timedStep(
      'search stores',
      ms * 3,
      'Couldn’t search your wallet records',
      () => deps.findDerivations({ txid, satoshis: tx.outputs.map((o) => o.satoshis ?? 0) }),
      log,
    );
    const derivations = Array.isArray(found) ? found : found.derivations;
    const unreachable = Array.isArray(found) ? [] : found.unreachable;
    // Ours = a stored pair that derives to exactly this script. Each pair is derived once.
    const owned = new Map<number, Derivation>();
    const seen = new Set<string>();
    for (const d of derivations) {
      const key = `${d.derivationPrefix} ${d.derivationSuffix} ${d.senderIdentityKey ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let script: string;
      try {
        script = brc29Script(deps.keyDeriver, d);
      } catch {
        continue;
      }
      scripts.forEach((s, vout) => {
        if (s === script && !owned.has(vout)) owned.set(vout, d);
      });
    }
    const legacy = new Map<string, string>();
    for (const a of deps.legacyAddresses ?? []) {
      const s = p2pkhOf(a.address);
      if (s) legacy.set(s, a.label);
    }

    // This seed's own time locks (review 21 N2): when a lock transaction is held as failed, its lock rows went
    // unspendable with it. They are repaired with the transaction (same conclusive-unspent check, same storage
    // transaction), never imported here: they aren't BRC-29, and Find my locks files a lock the device has no row for.
    const lockAddress = ownLockAddress(deps.keyDeriver);
    const ownLocks = new Set<number>();
    if (lockAddress) tx.outputs.forEach((o, vout) => isOwnLock(o, lockAddress) && ownLocks.add(vout));

    if (!owned.size && !legacy.size && !ownLocks.size && unreachable.length)
      return {
        ...report,
        result: 'error',
        error: `Couldn’t reach ${unreachable.join(' or ')}; nothing was changed. Try again.`,
      };
    const rows = await step('device rows', 'Restoring…', 'Couldn’t read this device’s wallet records', () =>
      deps.activeRows(txid),
    );
    const held = deps.inFlightSpends
      ? await step('in-flight spends', 'Restoring…', 'Couldn’t read this device’s pending payments', () =>
          deps.inFlightSpends!(txid),
        )
      : new Set<number>();
    const toInternalize: { vout: number; d: Derivation }[] = [];
    const toRepair: { vout: number; outputId: number; d?: Derivation }[] = [];
    for (let vout = 0; vout < tx.outputs.length; vout++) {
      const satoshis = tx.outputs[vout].satoshis ?? 0;
      const d = owned.get(vout);
      const legacyLabel = legacy.get(scripts[vout]);
      const lock = !d && !legacyLabel && ownLocks.has(vout);
      if (!d && !legacyLabel && !lock) {
        report.outputs.push({ vout, satoshis, state: 'not-ours' });
        continue;
      }
      const row = rows?.outputs.find((o) => o.vout === vout);
      const setAside = !!d && !!row && isSetAsideMoney(row);
      // A row that says something else than the transaction (or whose pair gives another key) isn't "already there".
      const accurate = !!row && rowMatchesOutput(row, tx.outputs[vout]) && pairGives(deps.keyDeriver, row, d);
      if (row?.spendable && accurate && !setAside && rows?.tx && SETTLED_FOR_INTERNALIZE.includes(rows.tx.status)) {
        report.outputs.push({ vout, satoshis, state: 'already' });
        continue;
      }
      if (held.has(vout)) {
        report.outputs.push({
          vout,
          satoshis,
          state: 'unknown-spend',
          detail: 'spent by a payment of this device not yet on the network',
        });
        continue;
      }
      if (lock && !(row && rows?.tx)) {
        report.outputs.push({
          vout,
          satoshis,
          state: 'not-ours',
          detail: 'a time lock of this wallet (Find my locks)',
        });
        continue;
      }
      const unspent = await step('utxo status', 'Checking it’s unspent…', 'Couldn’t check the coin is unspent', () =>
        deps.isUnspent(`${txid}.${vout}`),
      ).catch(() => undefined);
      if (unspent === false) {
        report.outputs.push({ vout, satoshis, state: 'spent' });
        continue;
      }
      if (unspent !== true) {
        report.outputs.push({ vout, satoshis, state: 'unknown-spend', detail: 'the chain gave no clear answer' });
        continue;
      }
      if (lock && row) {
        toRepair.push({ vout, outputId: row.outputId });
        continue;
      }
      if (!d) {
        report.outputs.push({ vout, satoshis, state: 'legacy', detail: legacyLabel });
        continue;
      }
      if (row && rows?.tx) toRepair.push({ vout, outputId: row.outputId, d });
      else toInternalize.push({ vout, d });
    }

    // Rows exist for this txid on the device's store: fix them in place (internalizeAction refuses a failed /
    // unsigned row and ignores managed change it already holds).
    if (toRepair.length && rows?.tx) {
      try {
        progress('Restoring…');
        await deps.repairRows({
          txid,
          rawTx,
          merklePath,
          transactionId: rows.tx.transactionId,
          outputIds: toRepair.map((r) => r.outputId),
          money: toRepair.flatMap((r) => (r.d ? [{ outputId: r.outputId, derivation: r.d }] : [])),
        });
        for (const r of toRepair) {
          const satoshis = tx.outputs[r.vout].satoshis ?? 0;
          report.outputs.push({
            vout: r.vout,
            satoshis,
            state: 'restored',
            detail: `row repaired (was ${rows.tx.status})`,
          });
          report.restoredSats += satoshis;
        }
      } catch (e) {
        for (const r of toRepair)
          report.outputs.push({
            vout: r.vout,
            satoshis: tx.outputs[r.vout].satoshis ?? 0,
            state: 'failed',
            detail: e instanceof Error ? e.message : String(e),
          });
      }
    }

    if (toInternalize.length) {
      // A row for the txid in a status internalizeAction refuses (failed, unsigned…) and no output row: repair
      // the transaction first so the merge path accepts it.
      try {
        if (rows?.tx && !SETTLED_FOR_INTERNALIZE.includes(rows.tx.status))
          await deps.repairRows({ txid, rawTx, merklePath, transactionId: rows.tx.transactionId, outputIds: [] });
        progress('Restoring…');
        await deps.internalize({
          tx: atomicBeefOf(rawTx, merklePath),
          outputs: toInternalize.map(({ vout, d }) => ({
            outputIndex: vout,
            protocol: 'wallet payment',
            paymentRemittance: {
              derivationPrefix: d.derivationPrefix,
              derivationSuffix: d.derivationSuffix,
              senderIdentityKey: d.senderIdentityKey || deps.keyDeriver.identityKey,
            },
          })),
          description: 'Recovered payment',
          labels: ['recovered'],
        });
        for (const { vout, d } of toInternalize) {
          const satoshis = tx.outputs[vout].satoshis ?? 0;
          report.outputs.push({ vout, satoshis, state: 'restored', detail: `derivation from ${d.store}` });
          report.restoredSats += satoshis;
        }
      } catch (e) {
        for (const { vout } of toInternalize)
          report.outputs.push({
            vout,
            satoshis: tx.outputs[vout].satoshis ?? 0,
            state: 'failed',
            detail: e instanceof Error ? e.message : String(e),
          });
      }
    }

    report.outputs.sort((a, b) => a.vout - b.vout);
    if (report.restoredSats > 0) {
      report.result = 'restored';
      log(`[recoverTxid] ${txid}: restored ${report.restoredSats} sats`);
      progress('Saving to your backup…');
      await timedStep(
        'push',
        ms * 3,
        'Backup push timed out',
        () => deps.pushBackups?.() ?? Promise.resolve(),
        log,
      ).catch((e) => log(`[recoverTxid] backup push failed: ${String(e)}`));
    } else if (report.outputs.some((o) => o.state === 'already')) {
      report.result = 'already';
      if (deps.pushOnAlready)
        await timedStep('push', ms * 3, 'Sync timed out', () => deps.pushBackups?.() ?? Promise.resolve(), log).catch(
          (e) => log(`[recoverTxid] sync to the active store failed: ${String(e)}`),
        );
    } else if (report.outputs.some((o) => o.state === 'failed')) report.result = 'error';
    else report.result = 'not-ours';
  } catch (e) {
    report.result = 'error';
    report.error = e instanceof Error ? e.message : String(e);
  }
  return report;
}

const bsv = (sats: number) => (sats / 1e8).toFixed(8).replace(/\.?0+$/, '');

/** One line for Settings › Troubleshooting. */
export function txidRecoverySummary(r: TxidRecoverReport): string {
  const short = `${r.txid.slice(0, 8)}…`;
  switch (r.result) {
    case 'invalid':
      return 'That isn’t a transaction ID (64 letters and numbers).';
    case 'not-found':
      return `${short} wasn’t found on chain.`;
    case 'not-mined':
      return `${short} isn’t mined yet. Try again after it confirms.`;
    case 'error':
      return `Couldn’t recover ${short}: ${r.error ?? r.outputs.find((o) => o.state === 'failed')?.detail ?? 'unknown error'}`;
    case 'restored':
      return `Found ${bsv(r.restoredSats)} BSV in ${short}; restored.`;
    case 'already':
      if (r.known) {
        const amt = r.known.satoshis
          ? ` (${r.known.satoshis < 0 ? '−' : ''}${bsv(Math.abs(r.known.satoshis))} BSV`
          : '';
        const when = r.known.createdAt ? `${amt ? ', ' : ' ('}${new Date(r.known.createdAt).toLocaleString()}` : '';
        return `Checked: ${short} is in your wallet${amt}${when}${amt || when ? ')' : ''}.`;
      }
      return `Checked: ${short} is already in your wallet.`;
  }
  const legacy = r.outputs.find((o) => o.state === 'legacy');
  if (legacy)
    return `${bsv(legacy.satoshis)} BSV in ${short} is on your ${legacy.detail ?? 'legacy'} address. Use Sweep to move it in.`;
  if (r.outputs.some((o) => o.state === 'unknown-spend'))
    return `${short}: couldn’t confirm the coin is unspent. Nothing changed; try again later.`;
  if (r.outputs.some((o) => o.state === 'spent')) return `${short}: your coin there is already spent.`;
  return `Nothing in ${short} belongs to this wallet’s records on this device or its backup.`;
}
