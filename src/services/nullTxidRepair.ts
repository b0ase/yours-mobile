/**
 * "A truthy value is required." on every send from This device (owner's extension, 30 Oct 2026 03:45Z).
 *
 * wallet-toolbox createAction gathers the BEEF of the change it picked with `verifyTruthy(output.txid)`. Its picker
 * (StorageIdb.allocateChangeInput) takes any managed-change output that is spendable, has no spentBy, and whose
 * transaction is completed/unproven/sending, but never checks the output row's own `txid`. One such row with a null
 * txid makes every payment that picks it throw WERR_INTERNAL before anything is signed.
 *
 * Repair, on the ACTIVE local store only (never the remote, never broadcasts):
 *   1. every spendable output with no txid: copy its transaction's txid when that transaction has one; otherwise
 *      mark it spendable=false so the picker skips it (the coin is not deleted; Find missing coins can add it back);
 *   2. every action left 'unsigned' or 'unprocessed' for more than STALE_MS: abortAction, which releases the coins it
 *      locked. Never one whose txid the network knows (it may have gone out). An action WITH a txid (signed: it may
 *      have been posted) is aborted only after MISSING_CHECKS "not found" answers spread over at least
 *      MISSING_SPAN_MS (review 4 Nov 2026, F5: one WhatsOnChain 404 + one ARC 404 was enough, and a slow tx like
 *      5916dd14 took 16 minutes to show; the toolbox's abort has no chain check of its own for 'unprocessed').
 *
 * Pure apart from the injected deps. Tested in nullTxidRepair.test.ts.
 */

export const STALE_MS = 10 * 60 * 1000;
/** A signed action is aborted only after this many "not found" answers… */
export const MISSING_CHECKS = 3;
/** …the first and the last at least this far apart. */
export const MISSING_SPAN_MS = 30 * 60 * 1000;

/** Persisted "not found" sightings per txid (any "may have it" answer clears them). */
export type MissingLog = {
  load: () => Promise<Record<string, number[]>>;
  save: (m: Record<string, number[]>) => Promise<void>;
};

export const isTruthyRequiredError = (e: unknown): boolean =>
  /A truthy value is required|action batch output is missing its txid/i.test(
    e instanceof Error ? e.message : String((e as { message?: unknown })?.message ?? e),
  );

export interface RepairOutput {
  outputId: number;
  transactionId: number;
  txid?: string | null;
  spendable: boolean;
}
export interface RepairTx {
  transactionId: number;
  txid?: string | null;
  status: string;
  reference: string;
  updated_at?: Date | string;
  /** BRC-177 protected action (toolbox expiry owns it: its own deadline, its own release). Never aborted here. */
  noSendExpiryState?: string | null;
}

export interface NullTxidRepairDeps {
  /** Spendable outputs of the account (active local store). */
  spendableOutputs: () => Promise<RepairOutput[]>;
  transaction: (transactionId: number) => Promise<RepairTx | undefined>;
  /** Actions with status 'unsigned' or 'unprocessed'. */
  pendingActions: () => Promise<RepairTx[]>;
  updateOutput: (outputId: number, patch: { txid?: string; spendable?: boolean }) => Promise<void>;
  abortAction: (reference: string) => Promise<void>;
  /** Drop an action-batch reservation (action_batch_outputs) held on this output, if any. */
  releaseReservation?: (outputId: number) => Promise<boolean>;
  knownOnChain: (txid: string) => Promise<boolean>;
  /**
   * Wallet heal, rule 3 (owner, 14 Dec 2026): before a never-signed action (no txid) is aborted, every coin it holds
   * must be unspent on chain. true = all inputs conclusively unspent (or it holds none); false or undefined (spent,
   * or a lookup that didn't answer) = leave it for the next run. Without this dep the old behaviour stays.
   */
  inputsUnspent?: (transactionId: number) => Promise<boolean | undefined>;
  /** Where "not found" answers are kept between runs. Without it a signed action is never aborted (fail closed). */
  missingLog?: MissingLog;
  now?: () => number;
  log?: (m: string, d?: unknown) => void;
}

export interface NullTxidRepairReport {
  txidFilled: number;
  setAside: number;
  aborted: number;
  skipped: number;
  /** action_batch_outputs entries dropped because they pointed at an output with no txid. */
  reservationsReleased?: number;
}

const TXID = /^[0-9a-f]{64}$/i;

export async function repairNullTxids(d: NullTxidRepairDeps): Promise<NullTxidRepairReport> {
  const log = d.log ?? (() => undefined);
  const now = (d.now ?? Date.now)();
  const r: NullTxidRepairReport = { txidFilled: 0, setAside: 0, aborted: 0, skipped: 0 };

  for (const o of await d.spendableOutputs()) {
    if (o.txid && TXID.test(o.txid)) continue;
    if (d.releaseReservation && (await d.releaseReservation(o.outputId).catch(() => false)))
      r.reservationsReleased = (r.reservationsReleased ?? 0) + 1;
    const tx = await d.transaction(o.transactionId);
    if (tx?.txid && TXID.test(tx.txid) && ['completed', 'unproven', 'sending'].includes(tx.status)) {
      await d.updateOutput(o.outputId, { txid: tx.txid });
      r.txidFilled++;
    } else if (tx?.txid && TXID.test(tx.txid)) {
      // Wallet heal, rule 4 (14 Dec 2026): the record is made whole (its txid copied) but stays aside while its
      // transaction is unsettled; the coin check and the missing-coins step settle it against the chain.
      await d.updateOutput(o.outputId, { txid: tx.txid, spendable: false });
      r.setAside++;
    } else {
      await d.updateOutput(o.outputId, { spendable: false });
      r.setAside++;
    }
  }

  const seenMissing = d.missingLog ? await d.missingLog.load().catch(() => ({}) as Record<string, number[]>) : {};
  let logChanged = false;
  for (const a of await d.pendingActions()) {
    if (a.status !== 'unsigned' && a.status !== 'unprocessed') continue;
    if (a.noSendExpiryState) {
      r.skipped++;
      continue;
    }
    const at = a.updated_at ? new Date(a.updated_at).getTime() : 0;
    if (at && now - at < STALE_MS) {
      r.skipped++;
      continue;
    }
    if (a.txid && TXID.test(a.txid)) {
      const known = await d.knownOnChain(a.txid).catch(() => true); // fail closed: unknown = may have gone out
      if (known) {
        if (seenMissing[a.txid]) {
          delete seenMissing[a.txid];
          logChanged = true;
        }
        r.skipped++;
        continue;
      }
      // Not found now: count it, and abort only after repeated answers over time.
      const times = [...(seenMissing[a.txid] ?? []), now].slice(-10);
      seenMissing[a.txid] = times;
      logChanged = true;
      if (!d.missingLog || times.length < MISSING_CHECKS || now - times[0] < MISSING_SPAN_MS) {
        log('[nullTxidRepair] not found yet; checking again later before any abort', {
          txid: a.txid,
          checks: times.length,
        });
        r.skipped++;
        continue;
      }
      delete seenMissing[a.txid];
    } else if (d.inputsUnspent) {
      // Never signed. Still, only when the chain says every coin it holds is unspent (fail closed).
      const ok = await d.inputsUnspent(a.transactionId).catch(() => undefined);
      if (ok !== true) {
        log('[nullTxidRepair] unsigned action left: its coins are not all proven unspent yet', { ref: a.reference });
        r.skipped++;
        continue;
      }
    }
    try {
      await d.abortAction(a.reference);
      r.aborted++;
    } catch (e) {
      log('[nullTxidRepair] abort failed', e instanceof Error ? e.message : String(e));
      r.skipped++;
    }
  }
  if (logChanged && d.missingLog) await d.missingLog.save(seenMissing).catch(() => undefined);
  if (r.txidFilled || r.setAside || r.aborted || r.reservationsReleased) log('[nullTxidRepair] repaired', r);
  return r;
}

/** chrome.storage.local (extension, phone shim) or localStorage: the "not found" sightings for one identity. */
export function missingLogKV(identityKey: string): MissingLog {
  const key = `bwx.nullTxidMissing.v1.${identityKey.slice(0, 16)}`;
  type ChromeLocal = {
    get: (k: string) => Promise<Record<string, unknown>>;
    set: (items: Record<string, unknown>) => Promise<void>;
  };
  const local = (globalThis as { chrome?: { storage?: { local?: ChromeLocal } } }).chrome?.storage?.local;
  return {
    load: async () => {
      if (local) return ((await local.get(key))[key] as Record<string, number[]> | undefined) ?? {};
      const raw = globalThis.localStorage?.getItem(key);
      return raw ? (JSON.parse(raw) as Record<string, number[]>) : {};
    },
    save: async (m) => {
      if (local) await local.set({ [key]: m });
      else globalThis.localStorage?.setItem(key, JSON.stringify(m));
    },
  };
}
