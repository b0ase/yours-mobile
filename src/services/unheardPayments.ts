/**
 * Payments synced in as completed that the network doesn't have (follow-up to PR 815, 30 Dec 2026).
 *
 * A coin such a payment spends is held as spent here, and nothing brought it back: the automatic coin check looks again
 * only at coins it marked itself, and the week-old review (stuckSends.ts) only at payments still unconfirmed. Those stay
 * with that review and the person's own Cancel, where the wallet can say the other device may still send it: never here.
 *
 * Which: another device's, or restored from a backup, held here as completed, holding a coin of this wallet, and either
 *  - with no proof, or
 *  - made in the last week, with a proof whose block was replaced: the header at that height arrived, and has another
 *    root (headerRoots). A header that can't be read says nothing.
 * That only means it is looked at. Never one this device made or is still sending (`madeHere`).
 *
 * A clean look is one where, at the same time,
 *  - WhatsOnChain and ARC each say they don't have the payment, and
 *  - WhatsOnChain and the 1Sat index each say a coin it spends is unspent, WhatsOnChain knowing the coin's own payment (it
 *    answers "not found" for the spend of a coin it has never seen).
 * An error, a rate limit or no reply is no answer: the look doesn't count, and undoes nothing. Any source having the
 * payment starts the count again. It takes LOOKS clean looks, at least LOOK_EVERY_MS apart, over at least UNHEARD_MS: an
 * outage or an index that is behind can't add up to that. A payment spends all its coins or none, so a look asks about a
 * few of them, others each time.
 *
 * Then the payment is set failed, kept, and shown as not gone through (components/HeldPayments.tsx), and its coins go on
 * the admission list: the chain check asks once more about each and frees it, never this. Its change is no longer counted.
 *
 * It is still looked for after that. If the network turns out to have it, it counts again as it did, and takes its coins
 * back; one another payment here has since used goes to it if that payment fails (spentByPayments.ts).
 */
import { queueForAdmission } from './inboundSync';
import { CONTRACT_PAID, DATA_PAID, TOKEN_PAID } from './paidWords';
import { keepHeld, markInputs, type MarkStore } from './spentByPayments';
import { decodePayment, type OwnsOutput } from './stuckSends';

type Row = Record<string, unknown>;
type Known = 'known' | 'unknown' | 'unclear';
type Spent = { state: string; by?: string };

export const UNHEARD_MS = 24 * 3_600_000;
/** Clean looks needed… */
export const LOOKS = 4;
/** …and how far apart. */
export const LOOK_EVERY_MS = 4 * 3_600_000;
/** After no answer, or for a payment set failed (it may turn up): the next look. */
export const SOON_MS = 30 * 60_000;
/** A payment set failed is looked for this often once it has been a week. */
const LATER_MS = 6 * 3_600_000;
const WEEK_MS = 7 * 24 * 3_600_000;
/** Payments a run asks about. */
const PER_RUN = 10;
/** Coins a look asks about. */
export const COINS_A_LOOK = 5;
/** Block headers a run reads; the rest wait their turn. */
export const HEADERS_A_RUN = 20;
/** Payments looked into in one turn with the store. */
const A_TURN = 25;
/** How long a payment is listed as not gone through. */
export const LISTED_MS = 30 * 24 * 3_600_000;

export type Entry = {
  /** The first clean look in the present count, and how many there have been. */
  since?: number;
  looks: number;
  next: number;
  /** Where in its coins the next look starts: others each time, round and round. */
  from?: number;
  /** Set just before the payment is set failed: what it was, and what it pays, for the list. */
  failed?: { at: number; was: string } & Paid;
};
/**
 * When it was made, and what it pays someone else, read from its own bytes (never a backup's word). No amount: its bytes
 * can't be read.
 */
type Paid = { made?: number; amountSats?: number; to?: string[] };
/** An inscription's envelope (OP_FALSE OP_IF "ord"): tokens and collectibles. */
const ORD = '0063036f7264';
const kindOf = (script: string, sats: number) =>
  script.includes(ORD) ? TOKEN_PAID : sats === 0 ? DATA_PAID : CONTRACT_PAID;
/**
 * `sweptAt`: when the completed payments were last gone through (there can be thousands). `proofs`: payments whose proof
 * is still to be held against its block's header.
 */
export type Unheard = { pays: Record<string, Entry>; sweptAt?: number; proofs?: string[] };
/** A payment the network never had, for the list under the balance. */
export type NotSent = { txid: string; at: number } & Paid;

export type UnheardStore = MarkStore & {
  updateTransaction(id: number, update: Row, trx?: unknown): Promise<unknown>;
  findProvenTxReqs(a: { partial: Row }): Promise<Row[]>;
  findProvenTxs(a: { partial: Row }): Promise<Row[]>;
};
export type UnheardDeps = {
  identityKey: string;
  /** A turn with this device's store, no sync running (WalletStorageManager.runAsStorageProvider). */
  run: <T>(fn: (store: unknown) => Promise<T>) => Promise<T>;
  kv: { get(k: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<unknown> };
  stopped: () => boolean;
  /** Does each source have the payment? Every one is asked, and an error is 'unclear'. At least two. */
  has: ((txid: string) => Promise<Known>)[];
  /** Is the coin "txid.vout" spent? As above. */
  spent: ((outpoint: string) => Promise<Spent>)[];
  /** Does WhatsOnChain know the payment a coin came from? */
  coinKnown: (txid: string) => Promise<Known>;
  /** Is this still the root of the block at that height? Throws when it can't tell. */
  rootStands: (root: string, height: number) => Promise<boolean>;
  /** This device made it, let it go out, or holds it back itself (services/releaseMarks.ts). */
  madeHere: (txid: string) => boolean;
  /** Is an output the wallet's own (inboundSync.ts walletOwnership)? For what the payment pays someone else. */
  owns: OwnsOutput;
  pause?: (ms: number) => Promise<unknown>;
  now?: () => number;
  log?: (...a: unknown[]) => void;
};

const keyOf = (identityKey: string) => `bwxUnheardPayments:${identityKey}`;
const read = async (d: Pick<UnheardDeps, 'kv' | 'identityKey'>): Promise<Unheard> =>
  ((await d.kv.get(keyOf(d.identityKey)))?.[keyOf(d.identityKey)] as Unheard | undefined) ?? { pays: {} };

/** Payments set failed here because the network never had them, newest first. */
export async function listNotSent(d: Pick<UnheardDeps, 'kv' | 'identityKey' | 'now'>): Promise<NotSent[]> {
  const now = d.now?.() ?? Date.now();
  return Object.entries((await read(d)).pays)
    .flatMap(([txid, e]) =>
      e.failed && now - e.failed.at < LISTED_MS
        ? [{ txid, at: e.failed.at, made: e.failed.made, amountSats: e.failed.amountSats, to: e.failed.to }]
        : [],
    )
    .sort((a, b) => b.at - a.at);
}

/** Requests of this device's own: anything but a copy, held or never to be sent. */
const COPY_REQ = new Set(['nosend', 'unknown', 'completed', 'invalid', 'doubleSpend']);

type Proof = { root: string; height: number };
type Held = {
  t: Row & { transactionId: number; status: string };
  coins: { op: string; sats: number }[];
  /** Its proof, if it has one: only looked at once that no longer stands. */
  proof?: Proof;
};
async function linkedCoins(store: UnheardStore, transactionId: number): Promise<Held['coins']> {
  const coins: Held['coins'] = [];
  for (const o of await store.findOutputs({ partial: { spentBy: transactionId }, noScript: true })) {
    if (o.basketId == null || o.spendable === true) continue;
    const from =
      o.txid || (await store.findTransactions({ partial: { transactionId: o.transactionId }, noRawTx: true }))[0]?.txid;
    if (from) coins.push({ op: `${String(from).toLowerCase()}.${o.vout}`, sats: Number(o.satoshis) || 0 });
  }
  return coins;
}
/** The payment, if it is one to look at, and the wallet's coins it holds. */
async function heldBy(store: UnheardStore, userId: number, txid: string, madeHere: boolean): Promise<Held | undefined> {
  const [t] = await store.findTransactions({ partial: { userId, txid }, noRawTx: true });
  if (typeof t?.transactionId !== 'number' || madeHere) return undefined;
  if (t.status !== 'completed') return undefined;
  if ((await store.findProvenTxReqs({ partial: { txid } })).some((q) => !COPY_REQ.has(String(q.status))))
    return undefined;
  const coins = await linkedCoins(store, t.transactionId);
  if (!coins.length) return undefined;
  if (t.provenTxId == null) return { t: t as Held['t'], coins };
  const [p] = await store.findProvenTxs({ partial: { provenTxId: t.provenTxId } });
  if (typeof p?.merkleRoot !== 'string' || typeof p.height !== 'number') return undefined;
  return { t: t as Held['t'], coins, proof: { root: p.merkleRoot, height: p.height } };
}

/** What the payment pays someone else, from its own bytes. */
async function paidBy(store: UnheardStore, d: UnheardDeps, t: Held['t']): Promise<Paid> {
  const made = new Date(t.created_at as Date).getTime();
  const when = Number.isFinite(made) ? { made } : {};
  const got = await store.getProvenOrRawTx?.(String(t.txid)).catch(() => undefined);
  let raw = got?.rawTx ?? got?.proven?.rawTx;
  if (!raw?.length)
    raw = (await store.findTransactions({ partial: { transactionId: t.transactionId } }))[0]?.rawTx as typeof raw;
  const rows = await store.findOutputs({ partial: { transactionId: t.transactionId } });
  const theirs: string[] = []; // the scripts of paid.recipients, in the same order
  const paid = await decodePayment(raw, async (vout, script) => {
    const row = rows.find((o) => o.vout === vout);
    const ours = !!row && (await d.owns(row as never, script).catch(() => false));
    if (!ours) theirs.push(script);
    return ours;
  });
  if (!paid) return when;
  const to = paid.recipients.map((r, i) => (r.to === 'a script' ? kindOf(theirs[i], r.sats) : r.to));
  return { ...when, amountSats: paid.amountSats, to };
}

/**
 * Is `root` the root of the block at `height`? Read from the header itself, asked for each time: the client's own
 * isValidRootForHeight says false when the lookup fails, and the wallet keeps headers it has already read
 * (headerPrefetch.ts). Throws unless a whole header arrived.
 */
export function headerRoots(services: unknown): UnheardDeps['rootStands'] {
  const client = (services as { chaintracks?: { getHeaderBytes?: (height: number) => Promise<ArrayLike<number>> } })
    ?.chaintracks;
  return async (root, height) => {
    if (typeof client?.getHeaderBytes !== 'function') throw new Error('no block headers');
    const header = Array.from(await client.getHeaderBytes(height));
    if (header.length !== 80) throw new Error('not a block header');
    const at = header.slice(36, 68).reverse();
    return at.map((b) => b.toString(16).padStart(2, '0')).join('') === root.toLowerCase();
  };
}

/** What the sources say together: 'known' if any has it, 'unknown' only when every one of at least two cleanly does not. */
async function ask(txid: string, sources: UnheardDeps['has']): Promise<Known> {
  if (sources.length < 2) return 'unclear';
  const said = await Promise.all(sources.map((s) => s(txid).catch((): Known => 'unclear')));
  if (said.includes('known')) return 'known';
  return said.every((x) => x === 'unknown') ? 'unknown' : 'unclear';
}

/** How many of these coins every source calls unspent; 'known' if one names this payment as the spender; 'unclear' without an answer. */
async function unspentCoins(d: UnheardDeps, txid: string, coins: Held['coins']): Promise<number | Known> {
  if (d.spent.length < 2) return 'unclear';
  let free = 0;
  for (const c of coins) {
    const said = await Promise.all(d.spent.map((s) => s(c.op).catch((): Spent => ({ state: 'unclear' }))));
    if (said.some((x) => x.state === 'spent' && x.by?.toLowerCase() === txid)) return 'known';
    if (said.every((x) => x.state === 'spent')) continue; // by another payment: not ours to give back
    if (!said.every((x) => x.state === 'unspent')) return 'unclear';
    if ((await d.coinKnown(c.op.slice(0, 64)).catch((): Known => 'unclear')) !== 'known') return 'unclear';
    free++;
  }
  return free;
}

/** Set it failed and put its coins to the chain check. False when it isn't as it was, or something here builds on it. */
async function setAside(
  store: UnheardStore,
  d: UnheardDeps,
  userId: number,
  txid: string,
  proof: Proof | undefined,
): Promise<boolean> {
  const h = await heldBy(store, userId, txid, d.madeHere(txid));
  if (!h || h.proof?.root !== proof?.root) return false; // proven since
  return store.transaction!(async (trx) => {
    const [cur] = await store.findTransactions({
      partial: { transactionId: h.t.transactionId },
      noRawTx: true,
      trx,
    });
    if (cur?.status !== h.t.status || (cur.provenTxId ?? null) !== (h.t.provenTxId ?? null)) return false;
    const change = await store.findOutputs({ partial: { transactionId: h.t.transactionId }, noScript: true, trx });
    // Its change is in a payment of ours: that one would carry it to the network.
    for (const o of change) {
      if (o.spentBy == null) continue;
      const [by] = await store.findTransactions({ partial: { transactionId: o.spentBy }, noRawTx: true, trx });
      if (by && by.status !== 'failed') return false;
    }
    for (const o of change)
      if (o.spendable === true) await store.updateOutput!(o.outputId as number, { spendable: false }, trx);
    await store.updateTransaction(h.t.transactionId, { status: 'failed' }, trx);
    return true;
  });
}

/** The coins still linked to a payment set failed go to the chain check. Again at each look, so none is left behind. */
async function askAboutCoins(store: UnheardStore, d: UnheardDeps, userId: number, txid: string): Promise<void> {
  const [t] = await store.findTransactions({ partial: { userId, txid }, noRawTx: true });
  if (t?.status !== 'failed') return;
  const coins = await linkedCoins(store, t.transactionId as number);
  await queueForAdmission(
    store as never,
    d.identityKey,
    coins.map((c) => ({ txid: c.op.slice(0, 64), vout: Number(c.op.slice(65)) })),
    undefined,
    txid,
  );
}

/** The network has it after all: it counts as it did, its coins are spent, and its change goes to the chain check. */
async function takeBack(store: UnheardStore, d: UnheardDeps, userId: number, txid: string, was: string): Promise<void> {
  const [t] = await store.findTransactions({ partial: { userId, txid }, noRawTx: true });
  if (typeof t?.transactionId !== 'number') return;
  // Repaired by something else already: only its coins are left to see to.
  if (t.status === 'failed') await store.updateTransaction(t.transactionId, { status: was });
  const m = await markInputs(store, userId, txid);
  await keepHeld(store, d.identityKey, txid, m.held);
  const change = (await store.findOutputs({ partial: { transactionId: t.transactionId }, noScript: true })).filter(
    (o) => o.basketId != null && o.spendable !== true && o.spentBy == null,
  );
  await queueForAdmission(
    store as never,
    d.identityKey,
    change.map((o) => ({ txid, vout: o.vout as number })),
  );
}

export type UnheardReport = { asked: number; failed: string[]; back: string[] };

/** One look at what is due. Asks the network outside the store's turns, a few payments a run. */
export async function checkUnheard(d: UnheardDeps): Promise<UnheardReport> {
  const report: UnheardReport = { asked: 0, failed: [], back: [] };
  const now = () => d.now?.() ?? Date.now();
  if (d.stopped()) return report;
  const kept = await read(d);
  const all = kept.pays;
  const save = () => d.kv.set({ [keyOf(d.identityKey)]: kept });
  const sweep = now() - (kept.sweptAt ?? 0) >= LATER_MS;
  const userId = await d.run(
    async (s) => (await (s as UnheardStore).findUsers({ partial: { identityKey: d.identityKey } }))[0]?.userId,
  );
  if (userId === undefined) return report;
  const pause = d.pause ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const heldNow = (txid: string) => d.run((s) => heldBy(s as UnheardStore, userId, txid, d.madeHere(txid)));
  if (sweep) {
    // The list in one read (a later page walks past every row before it, so pages only add up), then short turns to look
    // into each, a payment made meanwhile going first.
    const some = (
      await d.run((s) =>
        (s as UnheardStore).findTransactions({ partial: { userId, status: 'completed' }, noRawTx: true }),
      )
    ).filter(
      (t) =>
        t.txid &&
        !all[String(t.txid).toLowerCase()] &&
        (t.provenTxId == null || now() - new Date(t.created_at as Date).getTime() < WEEK_MS),
    );
    for (let i = 0; i < some.length; i += A_TURN) {
      if (d.stopped()) return report;
      await d.run(async (s) => {
        for (const t of some.slice(i, i + A_TURN)) {
          const txid = String(t.txid).toLowerCase();
          const h = await heldBy(s as UnheardStore, userId, txid, d.madeHere(txid));
          if (h && !h.proof) all[txid] = { looks: 0, next: now() };
          else if (h && !kept.proofs?.includes(txid)) (kept.proofs ??= []).push(txid);
        }
      });
      await pause(20);
    }
    kept.sweptAt = now();
    await save();
  }
  /** One question a block, however many payments are in it. */
  const roots = new Map<string, Promise<boolean | undefined>>();
  const stands = (p: Proof) => {
    const k = `${p.height}|${p.root}`;
    if (!roots.has(k))
      roots.set(
        k,
        d.rootStands(p.root, p.height).catch(() => undefined),
      );
    return roots.get(k)!;
  };
  while (kept.proofs?.length && roots.size < HEADERS_A_RUN && !d.stopped()) {
    const txid = kept.proofs[0];
    const h = all[txid] ? undefined : await heldNow(txid);
    // No answer: asked again after the next sweep.
    if (h && (!h.proof || (await stands(h.proof)) === false)) all[txid] = { looks: 0, next: now() };
    kept.proofs.shift();
  }
  await save();
  const due = Object.keys(all)
    .filter((x) => all[x].next <= now())
    .sort((a, b) => all[a].next - all[b].next);
  for (const txid of due) {
    if (d.stopped() || report.asked >= PER_RUN) break;
    const e = all[txid];
    const again = (ms: number) => void (e.next = now() + ms);
    const [h, status] = await d.run(async (s) => {
      const store = s as UnheardStore;
      const [t] = await store.findTransactions({ partial: { userId, txid }, noRawTx: true });
      return [await heldBy(store, userId, txid, d.madeHere(txid)), t?.status] as const;
    });
    if (e.failed) {
      // Something else has it as sent again (a proof came, or the repair): its coins are seen to, and it is done with.
      const has = status === undefined ? 'gone' : status !== 'failed' && !h ? 'known' : await ask(txid, d.has);
      report.asked++;
      if (has === 'gone') delete all[txid];
      else if (has === 'known') {
        await d.run((s) => takeBack(s as UnheardStore, d, userId, txid, e.failed!.was));
        delete all[txid];
        report.back.push(txid);
      } else if (status !== 'failed')
        delete e.failed; // closed before it was set failed: decided again below, next time
      else {
        await d.run((s) => askAboutCoins(s as UnheardStore, d, userId, txid));
        again(now() - e.failed.at < WEEK_MS ? SOON_MS : LATER_MS);
      }
      await save();
      continue;
    }
    if (!h) {
      delete all[txid]; // proven, given up on, or holding nothing of ours
      await save();
      continue;
    }
    report.asked++;
    const proven = h.proof ? await stands(h.proof) : false;
    if (proven !== false) {
      if (proven)
        delete all[txid]; // proven again
      else again(SOON_MS);
      await save();
      continue;
    }
    const has = await ask(txid, d.has);
    const from = (e.from ?? 0) % h.coins.length;
    const some = [...h.coins.slice(from), ...h.coins.slice(0, from)].slice(0, COINS_A_LOOK);
    const free = has === 'unknown' ? await unspentCoins(d, txid, some) : has;
    if (free === 'unclear' || free === 'unknown') again(SOON_MS);
    else if (free === 'known') all[txid] = { looks: 0, next: now() + LOOK_EVERY_MS };
    else if (!free) {
      // All spent by some other payment: that says nothing of the rest, so on to the next few; soon, until all were asked.
      e.from = from + COINS_A_LOOK;
      again(e.from < h.coins.length ? SOON_MS : LOOK_EVERY_MS);
    } else {
      e.from = from + COINS_A_LOOK;
      e.since ??= now();
      e.looks++;
      again(LOOK_EVERY_MS);
      if (e.looks >= LOOKS && now() - e.since >= UNHEARD_MS && !d.stopped()) {
        const paid = await d.run((s) => paidBy(s as UnheardStore, d, h.t));
        e.failed = { at: now(), was: h.t.status, ...paid };
        e.next = now() + SOON_MS;
        await save(); // before it is set failed, so an app closed in between still looks for it
        if (await d.run((s) => setAside(s as UnheardStore, d, userId, txid, h.proof))) {
          await d.run((s) => askAboutCoins(s as UnheardStore, d, userId, txid));
          report.failed.push(txid);
          d.log?.(
            `[unheard] ${txid} from another device never reached the network: not sent, its coins to the chain check`,
          );
        } else delete e.failed;
      }
    }
    await save();
  }
  await save();
  return report;
}
