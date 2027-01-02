/**
 * Two payments on this device that use one coin, one of them not sent (2 Jan 2027: a payment signed and not sent, and
 * another device's that had gone out with the same coin; the unsent one's change was counted as well, so the balance was
 * too high by almost a whole coin, as final, until that payment was given up a day later). Only one can ever be in a
 * block. So the change of the one that hasn't gone out isn't counted, nor that of any unsent payment built on it. While
 * neither has reached the network the balance isn't final either; once the network has one, only that one counts.
 * Where every payment that uses the coin is unsent, one of them stays counted, the one that gives the smallest
 * balance: with none of them, the money would seem gone. (Another device's unsent payment counts for nothing here
 * as it is, so then there is nothing to leave out.)
 * Reads this device's records only, and changes none.
 */
import { Transaction } from '@bsv/sdk';
import { BALANCE_SWITCHES } from './balanceSwitches';

type Bytes = ArrayLike<number>;
type Tx = { transactionId?: number; txid?: string | null; status?: string; rawTx?: Bytes | null };
type Out = {
  transactionId?: number;
  txid?: string | null;
  vout: number;
  satoshis?: number;
  spentBy?: number | null;
  spendable?: boolean;
  change?: boolean;
};
export type SameCoinStore = {
  findTransactions(a: { partial: Record<string, unknown>; noRawTx?: boolean }): Promise<Tx[]>;
  findOutputs(a: { partial: Record<string, unknown>; noScript?: boolean }): Promise<Out[]>;
  getProvenOrRawTx?(txid: string): Promise<{ rawTx?: Bytes; proven?: { rawTx?: Bytes } } | undefined>;
};

export type SameCoin = {
  /** Change not to count, by "txid.vout". */
  change: Map<string, number>;
  /** Of it, what belongs to a payment whose rival isn't on the network yet either: it may be the one that goes. */
  open: Set<string>;
  /** Coins only unsent payments want. One of those is counted, so nothing is missing, but it isn't settled which. */
  contested: Set<string>;
  /** Each such unsent payment (transactionId), and the coins its rivals use. */
  payments: Map<number, Set<string>>;
};

/** Signed, and not gone out. */
const UNSENT = ['nosend', 'unprocessed'];
/** Gone out. The network has taken the last two. */
const OUT = ['sending', 'unproven', 'completed'];
const ON_NETWORK = new Set(['unproven', 'completed']);

export async function sameCoin(store: SameCoinStore, userId: number): Promise<SameCoin> {
  const none: SameCoin = { change: new Map(), open: new Set(), contested: new Set(), payments: new Map() };
  if (!BALANCE_SWITCHES.oneCoinOnce) return none;
  const by = async (statuses: string[]) =>
    (await Promise.all(statuses.map((status) => store.findTransactions({ partial: { userId, status } })))).flat();
  const unsent = (await by(UNSENT)).filter((t) => t.txid && t.transactionId !== undefined);
  if (!unsent.length) return none;

  const coinsOf = async (t: Tx): Promise<string[]> => {
    let raw = t.rawTx;
    if (!raw?.length && t.txid) {
      const got = await store.getProvenOrRawTx?.(t.txid).catch(() => undefined);
      raw = got?.rawTx ?? got?.proven?.rawTx;
    }
    if (!raw?.length) return [];
    try {
      return Transaction.fromBinary(Array.from(raw)).inputs.flatMap((i) =>
        i.sourceTXID ? [`${i.sourceTXID.toLowerCase()}.${i.sourceOutputIndex}`] : [],
      );
    } catch {
      return [];
    }
  };
  const uses = new Map<number, string[]>();
  for (const t of unsent) uses.set(t.transactionId!, await coinsOf(t));
  /** Who else uses a coin: by their bytes (unsent, or gone out and not in a block), and by the coin's own row. */
  const users = new Map<string, Map<number, string | undefined>>();
  const takes = (op: string, id: number, status?: string) =>
    users.set(op, (users.get(op) ?? new Map<number, string | undefined>()).set(id, status));
  for (const t of unsent) for (const op of uses.get(t.transactionId!)!) takes(op, t.transactionId!, t.status);
  for (const t of await by(['sending', 'unproven']))
    for (const op of await coinsOf(t)) if (users.has(op)) takes(op, t.transactionId!, t.status);
  for (const op of users.keys()) {
    const [o] = await store.findOutputs({
      partial: { userId, txid: op.slice(0, 64), vout: Number(op.slice(65)) },
      noScript: true,
    });
    if (o?.spentBy == null || users.get(op)!.has(o.spentBy)) continue;
    const [t] = await store.findTransactions({ partial: { userId, transactionId: o.spentBy }, noRawTx: true });
    if (t && [...OUT, ...UNSENT].includes(t.status ?? '')) takes(op, o.spentBy, t.status);
  }

  /** Unsent payments that lose a coin: to one the network has (sure), or to one that may yet go. */
  const lost = new Map<number, { sure: boolean; coins: Set<string> }>();
  /** Those with no rival that has gone out. */
  const waiting = new Set<number>();
  for (const t of unsent) {
    const id = t.transactionId!;
    let gone = false;
    for (const op of uses.get(id)!) {
      const rivals = [...users.get(op)!].filter(([other]) => other !== id);
      if (!rivals.length) continue;
      const was = lost.get(id) ?? { sure: false, coins: new Set<string>() };
      was.coins.add(op);
      was.sure ||= rivals.some(([, status]) => ON_NETWORK.has(status ?? ''));
      lost.set(id, was);
      if (rivals.some(([, status]) => OUT.includes(status ?? ''))) gone = true;
    }
    if (lost.has(id) && !gone) waiting.add(id);
  }
  if (!lost.size) return none;
  const idOf = new Map(unsent.map((t) => [t.txid!.toLowerCase(), t.transactionId!]));
  const txidOf = new Map(unsent.map((t) => [t.transactionId!, t.txid!.toLowerCase()]));
  /** What the balance counts of each unsent payment's change. */
  const counts = new Map<number, Map<string, number>>();
  for (const t of unsent) {
    const mine = new Map<string, number>();
    for (const o of await store.findOutputs({ partial: { userId, transactionId: t.transactionId }, noScript: true }))
      if (o.change && o.spendable === true && o.spentBy == null)
        mine.set(`${t.txid!.toLowerCase()}.${o.vout}`, Number(o.satoshis) || 0);
    counts.set(t.transactionId!, mine);
  }
  /** `id`, and the unsent payments built on it. */
  const line = (id: number): Set<number> => {
    const all = new Set([id]);
    for (let size = 0; size !== all.size; ) {
      size = all.size;
      for (const [other, ops] of uses) if (ops.some((op) => all.has(idOf.get(op.slice(0, 64)) ?? NaN))) all.add(other);
    }
    return all;
  };
  const sum = (id: number) =>
    [...line(id)].reduce((n, i) => n + [...counts.get(i)!.values()].reduce((a, b) => a + b, 0), 0);
  // Of each group that wants the same coins, none of them gone out, the one that leaves the least stays counted. The
  // same one on every device (by its txid, if they leave as much).
  const replaced = new Set<number>();
  const contested = new Set<string>();
  const built = (id: number) => [...lost.keys()].some((other) => other !== id && line(other).has(id));
  const left = new Set([...waiting].filter((id) => !built(id)));
  for (const first of left) {
    const group = new Set([first]);
    for (const id of group)
      for (const op of lost.get(id)!.coins)
        for (const other of users.get(op)!.keys()) if (left.has(other)) group.add(other);
    for (const id of group) left.delete(id);
    for (const id of group) for (const op of lost.get(id)!.coins) contested.add(op);
    // One that counts for nothing here isn't the one to keep.
    const [kept, ...rest] = [...group]
      .filter((id) => sum(id) > 0)
      .sort((a, b) => sum(a) - sum(b) || (txidOf.get(a)! < txidOf.get(b)! ? -1 : 1));
    if (kept === undefined) continue;
    lost.delete(kept);
    for (const id of rest) for (const i of line(id)) replaced.add(i);
  }
  // And those that spend what a payment left out makes.
  for (let more = true; more; ) {
    more = false;
    for (const t of unsent) {
      const id = t.transactionId!;
      for (const op of uses.get(id)!) {
        const parent = lost.get(idOf.get(op.slice(0, 64)) ?? NaN);
        const own = lost.get(id);
        if (!parent || (own && (own.sure || !parent.sure))) continue;
        lost.set(id, { sure: parent.sure, coins: own?.coins ?? new Set() });
        more = true;
      }
    }
  }

  const out: SameCoin = { change: new Map(), open: new Set(), contested, payments: new Map() };
  for (const t of unsent) {
    const l = lost.get(t.transactionId!);
    if (!l) continue;
    out.payments.set(t.transactionId!, l.coins);
    for (const [op, sats] of counts.get(t.transactionId!)!) {
      out.change.set(op, sats);
      if (!l.sure && !replaced.has(t.transactionId!)) out.open.add(op);
    }
  }
  return out;
}

/** What the balance counts of it (satoshis), to take off. */
export const sameCoinSats = async (store: SameCoinStore, userId: number): Promise<number> =>
  [...(await sameCoin(store, userId)).change.values()].reduce((a, b) => a + b, 0);
