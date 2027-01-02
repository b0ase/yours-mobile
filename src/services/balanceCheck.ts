/**
 * Is the number final? Final means: this device has taken in all of the backup it started on, every money coin it has
 * left out is known to be spent, and that was checked against the chain within a day. Until then the wallet says it is
 * still checking, and how much isn't in the number yet (utils/coinCheck.ts). Reads this device's records; the only
 * things it writes are its own notes beside the admission list (inboundSync.ts). It changes no coin.
 */
import { DEPOSIT_BASKET, FUNDING_BASKET } from '@1sat/types';
import { AUTO_RESYNC_KEY, ORPHAN_MARK, type AutoResyncState, type KV } from './autoCoinResync';
import { BALANCE_SWITCHES } from './balanceSwitches';
import { coinState, type Unsure } from './coinState';
import { sameCoin, type SameCoinStore } from './sameCoin';
import {
  admissionListFor,
  isCopyOnly,
  isWalletChange,
  PULL_DONE,
  PULL_OPEN,
  lastWriteAt,
  reservedByInFlight,
  type AdmitStore,
  type InboundVerifier,
  type OutputRow,
  type PendingAdmission,
  type TxRow,
} from './inboundSync';
import { checkedLately } from './spendingHold';

export type UnsureCoin = { op: string; sats: number; why: Unsure; shown: boolean };

export type CoinCheckProgress = {
  done: number;
  total: number;
  /** Every one left has been asked about and the network gave no answer. */
  waiting?: true;
  /** Every one left is waiting out its week (PendingAdmission held). */
  held?: true;
  /** Only the second source has given no answer. */
  second?: true;
  /** What is not in the number yet, and what is in it though its records disagree. */
  sats?: number;
  doubtful?: number;
  /** The rest of the backup is still to come. */
  catchingUp?: true;
  /** Not done for a day: the coins against the chain, or this device against the backup. */
  old?: 'coins' | 'backup';
};

/** A payment that hasn't gone out: "Held by an unsent payment" says its amount (balanceTruth.ts). */
const UNSENT = new Set(['nosend', 'unsigned', 'unprocessed']);

/** The balance adds up the funding basket's own change, and everything in the deposit basket (depositBalance.ts). */
const inBalance = (r: OutputRow, basket: string | undefined): boolean =>
  r.spendable === true &&
  (basket === DEPOSIT_BASKET ||
    (basket === FUNDING_BASKET &&
      r.spentBy == null &&
      r.type === 'P2PKH' &&
      r.change === true &&
      r.providedBy === 'storage' &&
      r.purpose === 'change'));

const opOf = (txid: string, vout: number | undefined) => `${txid.toLowerCase()}.${vout ?? 0}`;

/**
 * Payments another device made that the network isn't known to have: one going out when it came here, or one a copy now
 * calls failed and the chain is still to settle. It may still go, or never; until that is known its coins aren't a
 * settled matter. This device's own payments are its own to follow.
 */
async function unheardPayments(
  store: AdmitStore,
  txs: TxRow[],
  entries: PendingAdmission[],
  notes: Map<string, number>,
): Promise<Map<number, string>> {
  const asked = new Set(entries.filter((e) => e.kind === 'tx').map((e) => e.txid.toLowerCase()));
  const out = new Map<number, string>();
  for (const t of txs) {
    const txid = t.txid?.toLowerCase();
    if (!txid || t.transactionId === undefined || (t.status !== 'sending' && t.status !== 'unproven')) continue;
    if (!asked.has(txid) && (t.status !== 'sending' || notes.has(`seen|${txid}`))) continue;
    if (await isCopyOnly(store, txid)) out.set(t.transactionId, txid);
  }
  return out;
}

/** The money coins of this account nothing can answer for, and how many the balance counts. */
export async function unsureCoins(
  store: AdmitStore,
  identityKey: string,
  cleared: Record<string, string> = {},
): Promise<{ unsure: UnsureCoin[]; counted: number }> {
  const user = (await store.findUsers({ partial: { identityKey } }))[0];
  if (!user) return { unsure: [], counted: 0 };
  const { userId } = user;
  const list = admissionListFor(store.getSettings().storageIdentityKey);
  const baskets = new Map(
    ((await store.findOutputBaskets?.({ partial: { userId } })) ?? []).map((b) => [b.basketId, b.name]),
  );
  const notes = await list.notes(identityKey);
  const claimed = (r: OutputRow) => !!r.txid && r.basketId == null && notes.has(`claimed|${opOf(r.txid, r.vout)}`);
  const rows = (await store.findOutputs({ partial: { userId }, noScript: true } as never)).filter((r) => {
    const name = r.basketId == null ? undefined : baskets.get(r.basketId);
    return (
      name === FUNDING_BASKET || name === DEPOSIT_BASKET || (r.basketId == null && isWalletChange(r)) || claimed(r)
    );
  });
  if (!rows.length) return { unsure: [], counted: 0 };
  const txs = await store.findTransactions({ partial: { userId }, noRawTx: true });
  const byId = new Map(txs.map((t) => [t.transactionId, t]));
  const entries = await list.list(identityKey);
  const txAsked = new Set(entries.filter((e) => e.kind === 'tx' && !e.unseen).map((e) => e.txid.toLowerCase()));
  const unheard = await unheardPayments(store, txs, entries, notes);
  const twice = await sameCoin(store as unknown as SameCoinStore, userId);
  const clearedHere = new Map(Object.entries(cleared).map(([op, by]) => [op.toLowerCase().replace('_', '.'), by]));
  let reserved: Awaited<ReturnType<typeof reservedByInFlight>> | undefined;
  // The chain said twice, an hour apart, that it has never seen the payment: no such coin, unless it turns up.
  const neverSeen = new Set(entries.filter((e) => e.unseenAt && e.unseen).map((e) => opOf(e.txid, e.vout)));
  const unsure: UnsureCoin[] = [];
  let counted = 0;
  for (const r of rows) {
    const made = r.transactionId == null ? undefined : byId.get(r.transactionId);
    const txid = r.txid ?? made?.txid;
    if (!txid) continue;
    const op = opOf(txid, r.vout);
    const basket = r.basketId == null ? undefined : baskets.get(r.basketId);
    // Not counted (services/sameCoin.ts). Once the network has the other payment, there is no such coin.
    if (twice.change.has(op)) {
      if (twice.open.has(op)) unsure.push({ op, sats: Number(r.satoshis) || 0, why: 'same-coin', shown: false });
      continue;
    }
    const shown = inBalance(r, basket);
    const by = clearedHere.get(op);
    const note = notes.has(`spent|${op}`);
    // Back in the balance: what was said of it before no longer stands.
    if (note && shown) await list.setNote(identityKey, `spent|${op}`, undefined).catch(() => undefined);
    const s = coinState(
      { ...r, transactionId: r.transactionId ?? -1, spendable: r.spendable === true },
      {
        status: (id) => byId.get(id)?.status,
        money: basket !== DEPOSIT_BASKET,
      },
    );
    if (s.state === 'counted' && shown) {
      counted++;
      continue;
    }
    // Filed as money and free, but not as the balance adds it up: it isn't known how this device would open it.
    // So is one the backup files as this wallet's money and this device as what a payment sent away.
    const noPath = s.state === 'counted' || s.state === 'not-ours';
    const taken = s.state === 'in-use' && r.spentBy != null && unheard.has(r.spentBy);
    const why = noPath ? 'no-path' : taken ? 'payment-unheard' : s.state === 'unsure' ? s.why : undefined;
    if (!why) continue;
    // Change of a payment another device made and hasn't sent: held back here, and the coin it used is held too. It is
    // this or that coin that counts in the end. (Where another payment wants the same coin, see `twice`.)
    const unsentElsewhere = !shown && why === 'no-spender' && r.change === true && made?.status === 'nosend';
    if (unsentElsewhere) {
      if (!twice.payments.has(made.transactionId!))
        unsure.push({ op, sats: Number(r.satoshis) || 0, why: 'unsent-elsewhere', shown });
      continue;
    }
    if (!shown) {
      if (neverSeen.has(op)) continue;
      if (note || (by !== undefined && by !== ORPHAN_MARK)) continue; // the chain said it is spent
      // Its payment failed, so there is no such coin, and the coins that payment was to use are back in the count. Not
      // while the chain is still to say whether it failed.
      if (made?.status === 'failed' && !txAsked.has(txid.toLowerCase())) continue;
      if (why === 'no-spender' && UNSENT.has(made?.status ?? '')) continue;
    }
    if (!shown && why !== 'no-path' && !taken) {
      // A payment that has gone out uses it, whatever its row says of another. One that never went out doesn't
      // count: it may never go.
      reserved ??= await reservedByInFlight(
        store,
        userId,
        ['sending', 'unproven'],
        (t) => t.transactionId !== undefined && unheard.has(t.transactionId),
      );
      if (reserved.outpoints.has(op) || reserved.txids.has(txid.toLowerCase())) continue;
    }
    unsure.push({ op, sats: Number(r.satoshis) || 0, why, shown });
  }
  for (const op of twice.contested) unsure.push({ op, sats: 0, why: 'same-coin', shown: false });
  return { unsure, counted };
}

/** The money coins of the check now going on, by store and account. */
const checking = new Map<string, Set<string>>();
/** Times on the device's own running clock (ms): a clock set back must not keep an old reading. */
type Read = { from: number; to: number; got: Awaited<ReturnType<typeof unsureCoins>> };
const reads = new Map<string, Read>();
const reading = new Map<string, Promise<Read>>();
/**
 * The reading goes through every coin, and the line is asked for every few seconds. With nothing written since, it is
 * good for READ_SHARE times as long as it took. With something written it is read again, but for at most half the time.
 */
const READ_SHARE = 20;
const AGAIN_SHARE = 1;

/** The last reading, or a new one. `old`: something was written since, and it is too soon to read it all again. */
async function readCoins(
  store: AdmitStore,
  identityKey: string,
  cleared?: Record<string, string>,
  fresh = false,
): Promise<Read & { old: boolean }> {
  const sik = store.getSettings().storageIdentityKey;
  const at = `${sik}|${identityKey}`;
  const last = reads.get(at);
  if (last && !fresh) {
    const took = last.to - last.from;
    const since = performance.now() - last.to;
    const written = lastWriteAt(sik) >= last.from;
    if (since < took * (written ? AGAIN_SHARE : READ_SHARE)) return { ...last, old: written };
  }
  let now = reading.get(at);
  if (!now || fresh) {
    const from = performance.now();
    now = unsureCoins(store, identityKey, cleared).then((got) => ({ got, from, to: performance.now() }));
    reading.set(at, now);
  }
  try {
    const r = await now;
    reads.set(at, r);
    // Written to while it was being read (or while an earlier asking's reading was waited for): not to be called final.
    return { ...r, old: lastWriteAt(sik) >= r.from };
  } finally {
    if (reading.get(at) === now) reading.delete(at);
  }
}

export type FinalityOptions = {
  /** When a run last asked the chain about every coin the balance counts (AutoResyncState okAt). */
  checkedAt?: number;
  cleared?: Record<string, string>;
  /** A backup is set up, so this device has to have caught up with it. */
  backup?: boolean;
  now?: number;
  /** Read again now, however long the last reading took. */
  fresh?: boolean;
};

/** What the coin check keeps in storage for this account: when it last got through, and the coins it set aside. */
export async function coinCheckState(
  kv: Pick<KV, 'get'>,
  identityKey: string,
): Promise<Pick<FinalityOptions, 'checkedAt' | 'cleared'>> {
  const s = ((await kv.get(AUTO_RESYNC_KEY))[AUTO_RESYNC_KEY] as AutoResyncState | undefined)?.[identityKey];
  return { checkedAt: s?.okAt, cleared: s?.cleared };
}

/** How far the check has got; undefined when the balance is final. */
export async function coinCheckProgress(
  store: AdmitStore,
  identityKey: string,
  o: FinalityOptions = {},
): Promise<CoinCheckProgress | undefined> {
  const now = o.now ?? Date.now();
  const sik = store.getSettings().storageIdentityKey;
  const at = `${sik}|${identityKey}`;
  const list = admissionListFor(sik);
  const entries = new Map(
    (await list.list(identityKey)).filter((e) => e.kind === 'coin').map((e) => [opOf(e.txid, e.vout), e]),
  );
  const read = await readCoins(store, identityKey, o.cleared, o.fresh);
  const { unsure, counted } = read.got;
  const notes = await list.notes(identityKey);
  const catchingUp = notes.has(PULL_OPEN);
  const late = (when: number | undefined) => !checkedLately(when, now);
  // With nothing counted there is nothing a check could take away.
  const old =
    counted > 0 && late(o.checkedAt) ? 'coins' : o.backup && late(notes.get(PULL_DONE)) ? 'backup' : undefined;
  if (!unsure.length && !catchingUp && !old && !read.old) {
    checking.delete(at);
    return undefined;
  }
  const seen = checking.get(at) ?? new Set<string>();
  checking.set(at, seen);
  for (const c of unsure) seen.add(c.op);
  const left = unsure.map((c) => entries.get(c.op));
  const every = (f: (e: PendingAdmission) => boolean) => left.length > 0 && left.every((e) => !!e && f(e));
  const sum = (shown: boolean) => unsure.reduce((n, c) => n + (c.shown === shown ? c.sats : 0), 0);
  return {
    done: seen.size - unsure.length,
    total: seen.size,
    ...(every((e) => !!e.held)
      ? { held: true as const }
      : every((e) => e.secondAt !== undefined)
        ? { second: true as const }
        : left.length > 0 && left.every((e) => !e || e.held || e.tries > 0) && { waiting: true as const }),
    ...(sum(false) && { sats: sum(false) }),
    ...(sum(true) && { doubtful: sum(true) }),
    ...(catchingUp && { catchingUp: true as const }),
    ...(old && { old }),
  };
}

const ASK_LIMIT = 200;
const ASK_BATCH = 20;
const ASK_AGAIN_MS = 6 * 3_600_000;
const ASK_SOON_MS = 10 * 60_000;
const ASK_TWICE_MS = 3_600_000;

/**
 * Asks the chain about the coins above that the admission list isn't asking about, so each ends with an answer: one
 * both sources say the same payment spent, or that one says is spent twice an hour apart, is written down as spent.
 * Any other answer leaves it as it is, asked again later. Only notes are written; no coin is changed.
 */
export async function askAboutUnsure(
  store: AdmitStore,
  identityKey: string,
  v: Pick<InboundVerifier, 'look' | 'spent' | 'second'>,
  o: { cleared?: Record<string, string>; now?: number; fresh?: boolean } = {},
): Promise<number> {
  if (!BALANCE_SWITCHES.sayNotFinal) return 0;
  const now = o.now ?? Date.now();
  const sik = store.getSettings().storageIdentityKey;
  const { got, old } = await readCoins(store, identityKey, o.cleared, o.fresh);
  if (old) return 0;
  const list = admissionListFor(sik);
  const listed = new Set((await list.list(identityKey)).map((e) => opOf(e.txid, e.vout)));
  const notes = await list.notes(identityKey);
  const due = got.unsure
    .filter(
      (c) => !c.shown && c.why !== 'unsent-elsewhere' && !listed.has(c.op) && (notes.get(`ask|${c.op}`) ?? 0) <= now,
    )
    .slice(0, ASK_LIMIT);
  let settled = 0;
  for (let i = 0; i < due.length; i += ASK_BATCH) {
    const ops = due.slice(i, i + ASK_BATCH).map((c) => c.op);
    const first = (await v.look?.(ops).catch(() => undefined)) ?? new Map();
    const second = (await v.second?.(ops).catch(() => undefined)) ?? new Map();
    for (const op of ops) {
      const a = first.get(op) ?? (v.look ? undefined : await v.spent(op).catch(() => undefined));
      const b = second.get(op);
      const note = (name: string, value: number | undefined) => list.setNote(identityKey, `${name}|${op}`, value);
      if (a?.state === 'spent') {
        const since = notes.get(`said|${op}`) ?? now;
        const both = b?.state === 'spent' && b.by === a.by;
        if (both || (b?.state !== 'unspent' && now - since >= ASK_TWICE_MS)) {
          await note('spent', now);
          await note('said', undefined);
          await note('ask', undefined);
          settled++;
          continue;
        }
        await note('said', since);
        await note('ask', now + ASK_TWICE_MS);
        continue;
      }
      if (notes.has(`said|${op}`)) await note('said', undefined);
      await note('ask', now + (a?.state === 'unspent' ? ASK_AGAIN_MS : ASK_SOON_MS));
    }
  }
  if (settled) reads.delete(`${sik}|${identityKey}`);
  return settled;
}

/** For tests: nothing remembered from the readings before. */
export const _resetBalanceCheck = () => {
  reads.clear();
  reading.clear();
  checking.clear();
};
