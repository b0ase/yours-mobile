/**
 * The wallet heals itself (owner, 14 Dec 2026, queue item 24).
 *
 * On open and every few minutes while the wallet is open and in front, the background checks this device's coin
 * records against the chain and fixes what it can prove, in every edition (extension, web, phones: they all run
 * background.ts). Read only on chain: it never builds, signs or broadcasts anything. Four rules:
 *
 *  1. Added back: a coin of ours the chain says is mined and unspent, that the records set aside or never got.
 *     "Ours" is proven, never assumed: recoverPaymentByTxid only adds an output whose BRC-29 script, derived from a
 *     derivation pair this wallet's own records hold, equals the output's locking script, and only on a conclusive
 *     "unspent" answer and a merkle proof (services/recoverByTxid.ts).
 *  2. Marked spent: a coin the chain proves spent comes off the balance (services/autoCoinResync.ts: both indexes name
 *     the same spender, or a confirmed WhatsOnChain spend).
 *  3. Released: a payment that was never signed (status 'unsigned', no txid), untouched for STALE_MS, whose held coins
 *     the chain calls unspent, is aborted so its coins come back (services/nullTxidRepair.ts). BRC-177 protected and
 *     nosend payments keep their own deadlines (unsentExpiry.ts); a signed one keeps the 3-answers-over-30-min rule.
 *  4. Rebuilt: a coin record with no txid takes its transaction's txid; with none anywhere, its locking script is
 *     looked up on chain and, on exactly one unspent match of the same vout and amount, recovered by that txid (the
 *     same proof as rule 1).
 *
 * Chain lookups are capped per run (HEAL_MAX_LOOKUPS) and a txid or record that led nowhere is not asked about again
 * for LOOKED_TTL_MS. One the chain gave no clear answer about is asked again, after the others have had their turn, and
 * the result says how many coins are still unsettled. Pure apart from the injected deps; tested in walletHeal.test.ts.
 */
import type { MissingCoin, RestoreDeps, ScanReport } from './findMissingCoins';
import { restoreMissingCoins } from './findMissingCoins';
import type { NullTxidRepairReport } from './nullTxidRepair';
import type { TxidRecoverReport } from './recoverByTxid';

export const HEAL_KEY = 'bwxWalletHeal';
/** Background → pages: a heal finished (data: WalletHealResult). */
export const HEAL_EVENT = 'WALLET_HEAL_RESULT';
/** A routine run at most this often (the 5-minute alarm, the app coming to the front). */
export const HEAL_GAP_MS = 5 * 60_000;
/** The missing-coins and broken-record steps (chain lookups) at most this often, apart from unlock and the button. */
export const HEAL_FULL_GAP_MS = 30 * 60_000;
/** Unlock: a run only when the last one is older than this. */
export const HEAL_UNLOCK_FLOOR_MS = 90_000;
/** Chain lookups (scan candidates + script lookups) in one run. */
export const HEAL_MAX_LOOKUPS = 8;
/** Of those, kept for records with no txid when both kinds are waiting, so neither uses up every run. */
export const HEAL_ROW_LOOKUPS = 2;
/** A txid or record that led nowhere is looked at again only after this. */
export const LOOKED_TTL_MS = 6 * 60 * 60_000;
/** A txid the chain has never seen (a payment that was never broadcast) is looked at again only after this. */
export const NEVER_SEEN_TTL_MS = 7 * 24 * 60 * 60_000;

export type HealAmount = { count: number; sats: number };
export type Unproven = { txid?: string; outpoint?: string; sats: number; why: string };

export type WalletHealResult = {
  checkedAt: number;
  /** The chain-lookup steps (rules 1 and 4b) ran in this pass. */
  full: boolean;
  addedBack: HealAmount;
  markedSpent: HealAmount;
  /** Never-signed payments aborted (their coins came back). */
  released: number;
  /** Records made whole: txid filled from the transaction, or rebuilt from the chain. */
  rebuilt: number;
  /** Records set aside (no txid anywhere yet, or an unsettled transaction). */
  setAside: number;
  /** Coins on chain whose ownership couldn't be proven: never added; the one thing worth saying out loud. */
  unproven: Unproven[];
  /**
   * Coins that may be missing from the balance and aren't settled yet: no clear answer from the chain, not looked at in
   * this pass, or found but not added back. While there are any, nothing says everything matches.
   */
  unsettled?: number;
  /** Why the check couldn't run in full this time (moving to this device, a step failed). Quiet. */
  notChecked?: string;
};

export type HealState = {
  lastAt: number;
  lastFullAt: number;
  /** txid or `row:<outputId>` → until when it isn't looked up again (it led nowhere, or it's done). */
  looked: Record<string, number>;
  /** The same keys → when they were last asked about without a clear answer (rotation). */
  asked?: Record<string, number>;
  /** txid → until when it counts as found on chain but not added back. */
  stuck?: Record<string, number>;
  result?: WalletHealResult;
};

export const emptyHealState = (): HealState => ({ lastAt: 0, lastFullAt: 0, looked: {} });

/** A coin record with no txid anywhere (rule 4b). */
export type BrokenRow = { outputId: number; vout: number; satoshis: number; lockingScript: string };
/** One unspent output a chain index lists for a script. */
export type ScriptUtxo = { txid: string; vout: number; satoshis: number };

export type HealRunOptions = { unlock?: boolean; foreground?: boolean; force?: boolean };

export interface WalletHealDeps {
  now: () => number;
  load: () => Promise<HealState | null>;
  save: (s: HealState) => Promise<void>;
  /** This device's store is the active one (the record steps edit only that store). */
  isLocal: () => boolean;
  /** Not local: start the existing move to this device (never waits on it). Returns a note for the result. */
  moveToDevice?: () => string | undefined;
  /** Rules 3 and 4a (nullTxidRepair on the active local store). */
  records: () => Promise<NullTxidRepairReport>;
  /** Rule 2 (the coin check): what it marked spent (and any coins it put back). null = didn't run. */
  coins: (o: HealRunOptions) => Promise<{ markedSpent: HealAmount; restored: HealAmount } | null>;
  /** Rule 1: the read-only scan, active store only. */
  scan: (o: {
    skipTxid: (txid: string) => boolean;
    lastAsked: (txid: string) => number;
    maxTxids: number;
  }) => Promise<ScanReport>;
  /** Rule 1: restoreMissingCoins' deps (without UnFail: only the derivation-proof path adds a coin). */
  restore: Omit<RestoreDeps, 'unfail'>;
  /** Rule 4b. `skip`: records not to bring back (looked at lately, or done for good). */
  brokenRows: (skip: (outputId: number) => boolean) => Promise<BrokenRow[]>;
  scriptUtxos: (lockingScriptHex: string) => Promise<ScriptUtxo[] | undefined>;
  log?: (m: string, d?: unknown) => void;
}

/** Due? Unlock: past the floor. Force (the button): always. Otherwise HEAL_GAP_MS. */
export function healDue(s: HealState | null, now: number, o: HealRunOptions = {}): boolean {
  if (o.force) return true;
  const last = s?.lastAt ?? 0;
  return now - last >= (o.unlock ? HEAL_UNLOCK_FLOOR_MS : HEAL_GAP_MS);
}

/** The chain-lookup steps run on unlock, on the button, and at most every HEAL_FULL_GAP_MS otherwise. */
export const fullDue = (s: HealState | null, now: number, o: HealRunOptions = {}): boolean =>
  !!o.force || !!o.unlock || now - (s?.lastFullAt ?? 0) >= HEAL_FULL_GAP_MS;

/** Rule 4b, pure: the one unspent output of this script with the record's vout and amount; none or several: undefined. */
export function matchScriptUtxo(row: Pick<BrokenRow, 'vout' | 'satoshis'>, utxos: ScriptUtxo[]): string | undefined {
  const m = utxos.filter((u) => u.vout === row.vout && u.satoshis === row.satoshis);
  return m.length === 1 && /^[0-9a-f]{64}$/i.test(m[0].txid) ? m[0].txid.toLowerCase() : undefined;
}

/** WhatsOnChain /script/{hash}/unspent/all → ScriptUtxo[] (undefined when the answer isn't the expected shape). */
export function parseWocScriptUnspent(data: unknown): ScriptUtxo[] | undefined {
  const rows = Array.isArray(data) ? data : (data as { result?: unknown })?.result;
  if (!Array.isArray(rows)) return undefined;
  const out: ScriptUtxo[] = [];
  for (const r of rows as { tx_hash?: unknown; tx_pos?: unknown; value?: unknown }[]) {
    if (typeof r?.tx_hash !== 'string' || typeof r.tx_pos !== 'number' || typeof r.value !== 'number') return undefined;
    out.push({ txid: r.tx_hash, vout: r.tx_pos, satoshis: r.value });
  }
  return out;
}

const NO_CHANGE: HealAmount = { count: 0, sats: 0 };
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The balance may have moved: the page should re-read it. */
export const healChanged = (r: WalletHealResult): boolean =>
  r.addedBack.count > 0 || r.markedSpent.count > 0 || r.released > 0 || r.rebuilt > 0 || r.setAside > 0;

/**
 * One heal pass. Never throws (a failed step is noted and the others still run). Returns null when not due.
 */
export async function runWalletHeal(d: WalletHealDeps, o: HealRunOptions = {}): Promise<WalletHealResult | null> {
  const log = d.log ?? (() => undefined);
  const now = d.now();
  const state = (await d.load().catch(() => null)) ?? emptyHealState();
  if (!healDue(state, now, o)) return null;
  const full = fullDue(state, now, o);
  const looked: Record<string, number> = {};
  for (const [k, until] of Object.entries(state.looked ?? {})) if (until > now) looked[k] = until;
  const recent = (k: string) => k in looked;
  const asked: Record<string, number> = {};
  for (const [k, at] of Object.entries(state.asked ?? {})) if (now - at < NEVER_SEEN_TTL_MS) asked[k] = at;
  const stuck: Record<string, number> = {};
  for (const [k, until] of Object.entries(state.stuck ?? {})) if (until > now) stuck[k] = until;
  let unsettled = 0;
  const r: WalletHealResult = {
    checkedAt: now,
    full,
    addedBack: { ...NO_CHANGE },
    markedSpent: { ...NO_CHANGE },
    released: 0,
    rebuilt: 0,
    setAside: 0,
    unproven: [],
  };
  const notes: string[] = [];
  let lookups = 0;

  // "Wallet still loading": the records live on this device. Not there yet: start the move, and leave the record
  // steps for the next run (the coin check below still runs: it reads whichever store is active).
  const local = d.isLocal();
  if (!local) {
    const note = d.moveToDevice?.();
    notes.push(note ?? 'moving your wallet to this device');
  }

  // Rules 3 and 4a: never-signed payments released, broken records made whole (no network apart from the input check).
  if (local)
    try {
      const x = await d.records();
      r.released += x.aborted;
      r.rebuilt += x.txidFilled;
      r.setAside += x.setAside;
    } catch (e) {
      notes.push(`records: ${errText(e)}`);
    }

  // Rule 2: the coin check (rate-limited inside; its own two-source proof).
  try {
    const c = await d.coins(o);
    if (c) {
      r.markedSpent = c.markedSpent;
      r.addedBack.count += c.restored.count;
      r.addedBack.sats += c.restored.sats;
    }
  } catch (e) {
    notes.push(`coin check: ${errText(e)}`);
  }

  if (full && local) {
    let rows: BrokenRow[] = [];
    try {
      rows = (await d.brokenRows((id) => recent(`row:${id}`)))
        .filter((row) => !recent(`row:${row.outputId}`))
        .sort((a, b) => (asked[`row:${a.outputId}`] ?? 0) - (asked[`row:${b.outputId}`] ?? 0));
    } catch (e) {
      notes.push(`broken records: ${errText(e)}`);
    }
    // Rule 1: coins of ours on chain that the records set aside or lost.
    try {
      const scan = await d.scan({
        skipTxid: recent,
        lastAsked: (t) => asked[t] ?? 0,
        maxTxids: HEAL_MAX_LOOKUPS - Math.min(rows.length, HEAL_ROW_LOOKUPS),
      });
      lookups += scan.checked;
      for (const t of scan.unclear) asked[t] = now;
      unsettled += scan.unclear.length + scan.unconfirmed.length + (scan.left ?? 0);
      for (const t of scan.missing ?? []) looked[t] = now + NEVER_SEEN_TTL_MS;
      for (const t of [...scan.spent.map((op) => op.split('.')[0]), ...scan.unconfirmed])
        looked[t] = now + LOOKED_TTL_MS;
      if (scan.found.length) {
        const ran = await restoreProven(scan.found, d.restore);
        for (const x of ran.report.restored) {
          r.addedBack.count++;
          r.addedBack.sats += x.sats;
        }
        r.unproven.push(...ran.notOurs);
        for (const c of scan.found)
          if (!ran.report.restored.some((x) => x.txid === c.txid)) {
            looked[c.txid] = now + LOOKED_TTL_MS;
            stuck[c.txid] = now + LOOKED_TTL_MS;
          }
      }
    } catch (e) {
      notes.push(`missing coins: ${errText(e)}`);
    }

    // Rule 4b: records with no txid anywhere, rebuilt from the chain by their script.
    try {
      for (const [i, row] of rows.entries()) {
        const k = `row:${row.outputId}`;
        if (lookups >= HEAL_MAX_LOOKUPS) {
          unsettled += rows.length - i;
          break;
        }
        lookups++;
        const utxos = await d.scriptUtxos(row.lockingScript).catch(() => undefined);
        if (!utxos) {
          asked[k] = now; // no answer: try again, after the others
          unsettled++;
          continue;
        }
        looked[k] = now + LOOKED_TTL_MS;
        const txid = matchScriptUtxo(row, utxos);
        if (!txid) continue;
        const rec = await d.restore
          .recoverTxid(txid)
          .catch(
            (e): TxidRecoverReport => ({ txid, result: 'error', outputs: [], restoredSats: 0, error: errText(e) }),
          );
        log('[wallet-heal] rebuild by script', { outputId: row.outputId, txid, result: rec.result });
        if (rec.result === 'restored') {
          r.rebuilt++;
          r.addedBack.count++;
          r.addedBack.sats += rec.restoredSats;
          looked[k] = Number.MAX_SAFE_INTEGER; // done for good
        } else if (rec.result === 'already') looked[k] = Number.MAX_SAFE_INTEGER;
        else if (rec.result === 'error') stuck[k] = now + LOOKED_TTL_MS;
        else if (rec.result === 'not-ours')
          r.unproven.push({ outpoint: `${txid}.${row.vout}`, sats: row.satoshis, why: 'not provably this wallet’s' });
      }
    } catch (e) {
      notes.push(`broken records: ${errText(e)}`);
    }
  }

  unsettled += Object.keys(stuck).filter((t) => !r.unproven.some((u) => u.txid === t)).length;
  if (unsettled) r.unsettled = unsettled;
  if (notes.length) r.notChecked = notes.join('; ');
  const next: HealState = {
    lastAt: now,
    lastFullAt: full && local ? now : state.lastFullAt,
    looked,
    asked,
    stuck,
    result: r,
  };
  await d.save(next).catch((e) => log('[wallet-heal] could not save state', errText(e)));
  if (healChanged(r) || r.unproven.length) log('[wallet-heal] healed', r);
  return r;
}

/**
 * Rule 1's restore: restoreMissingCoins (reused as is) without UnFail, so the only way a coin is added is
 * recoverPaymentByTxid's derivation proof. Its answers are kept so "not ours" can be told apart from "not yet".
 */
export async function restoreProven(
  coins: MissingCoin[],
  deps: Omit<RestoreDeps, 'unfail'>,
): Promise<{ report: Awaited<ReturnType<typeof restoreMissingCoins>>; notOurs: Unproven[] }> {
  const answers = new Map<string, TxidRecoverReport['result']>();
  const report = await restoreMissingCoins(coins, {
    ...deps,
    unfail: undefined,
    recoverTxid: async (txid) => {
      const x = await deps.recoverTxid(txid);
      answers.set(txid, x.result);
      return x;
    },
  });
  const notOurs = coins
    .filter((c) => answers.get(c.txid) === 'not-ours')
    .map((c) => ({ txid: c.txid, sats: c.sats, why: 'not provably this wallet’s' }));
  return { report, notOurs };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const ago = (ms: number) => {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
};

/**
 * The one quiet line under the balance: "Wallet checked · just now". Something more only when a coin on chain
 * couldn't be proven ours (alert), never for routine fixes.
 */
export function healLine(r: WalletHealResult | null | undefined, now: number): { text: string; alert?: string } | null {
  if (!r) return null;
  const still = r.unsettled ? ` · ${plural(r.unsettled, 'coin', 'coins')} still to check` : '';
  const line = { text: `Wallet checked · ${ago(Math.max(0, now - r.checkedAt))}${still}` };
  if (!r.unproven.length) return line;
  const sats = r.unproven.reduce((n, u) => n + u.sats, 0);
  const n = r.unproven.length;
  return {
    ...line,
    alert: `${n} coin${n === 1 ? '' : 's'} on chain (${sats.toLocaleString('en-GB')} sats) couldn’t be proven yours, so ${n === 1 ? 'it was' : 'they were'} not added. Check my wallet has the details.`,
  };
}

/** The persisted state for one identity key (chrome.storage.local in every edition). */
export const healKey = (identityKey: string) => `${HEAL_KEY}.${identityKey.slice(0, 16)}`;

const bsv = (sats: number) => (sats / 1e8).toFixed(8).replace(/\.?0+$/, '');

/** The Check my wallet row: what this pass did, in plain words. ok = nothing on chain left unproven. */
export function healSummary(r: WalletHealResult): { ok: boolean; text: string } {
  const parts: string[] = [];
  if (r.addedBack.count)
    parts.push(`Added back ${plural(r.addedBack.count, 'coin', 'coins')} (${bsv(r.addedBack.sats)} BSV)`);
  if (r.markedSpent.count)
    parts.push(`took off ${plural(r.markedSpent.count, 'coin', 'coins')} the chain shows already spent`);
  if (r.released)
    parts.push(
      `released the coins of ${r.released === 1 ? '1 payment that was' : `${r.released} payments that were`} never sent`,
    );
  if (r.rebuilt) parts.push(`fixed ${plural(r.rebuilt, 'record', 'records')}`);
  const waiting = r.unsettled
    ? `${plural(r.unsettled, 'coin', 'coins')} couldn’t be checked yet; ${r.unsettled === 1 ? 'it' : 'they'} may be missing from your balance. We’ll keep trying.`
    : '';
  // "Everything matches" only when everything was looked at and answered.
  const all = !waiting && !r.unproven.length && !r.notChecked;
  let text = parts.length
    ? `${parts.join(', ')}.`
    : all
      ? 'Everything matches the chain.'
      : waiting
        ? ''
        : 'Nothing to fix so far.';
  text = text.charAt(0).toUpperCase() + text.slice(1);
  const alert = healLine(r, r.checkedAt)?.alert;
  if (alert) text += ` ${alert.replace(/ Check my wallet has the details\.$/, '')}`;
  if (waiting) text = `${text} ${waiting}`.trim();
  if (r.notChecked) text += ` Not checked in full: ${r.notChecked}.`;
  return { ok: !r.unproven.length && !r.unsettled, text };
}
