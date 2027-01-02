/**
 * A payment is planned before it is signed: storage writes an 'unsigned' row and sets its coins aside. It isn't a
 * payment yet: no id, no scripts, and it may never be one. A save or a pull in that moment used to carry it to the
 * other devices, where it was never put right again (found 2 Jan 2027, two-device sim): its rows had no id to be known
 * by, so the signed payment that came later was kept out, its change was never counted, and once the plan was failed as
 * abandoned the coins it had spent were counted again.
 *
 * So:
 *  - a push leaves a plan out for its first two minutes, with its outputs and the coins it sets aside (`holdPlans`): an
 *    ordinary payment is signed within seconds. Signing writes its rows again, and the coins' rows are found not to have
 *    gone (pushLate.ts), so the signed payment goes whole. This also keeps it from devices on a version before this one;
 *  - a payment a site leaves unsigned for longer does go, as its coins must be held back on the other devices too;
 *  - a pull never files another device's plan, nor its outputs (`leaveOutPlans`). The coins it sets aside come as used
 *    by it, and are held back here until it is signed, given up, or a week old (inboundSync.ts `linked|`).
 * Nothing already on a device is changed by either.
 */
type Row = Record<string, unknown>;
type Page = Record<string, unknown>;
type Store = { findTransactions(a: { partial: Row; noRawTx?: boolean }): Promise<unknown[]> };

/** The plans left off this run's pages, by pass: an output of one may come on a later page than the plan. */
const left = new Map<string, Map<unknown, Row>>();
/** A plan left off: when it was made, for the coins it sets aside. */
export const planLeftOff = (key: string, id: unknown) => left.get(key)?.get(id);
export const _forgetPlans = () => (left.clear(), keptHere.clear());

/** Never signed: signing writes its id, and its bytes, in the same step. */
export const isPlan = (t: Row | undefined) =>
  t?.status === 'unsigned' && !t.txid && !(t.rawTx as unknown[] | undefined)?.length;

/** Tests: stores that stand in for the backup on a server, which leaves nothing out of what it sends. */
export const _servers = new WeakSet<object>();

/** A plan younger than this isn't sent. */
export const PLAN_YOUNG_MS = 2 * 60_000;
/** This device's two clocks: one that only goes forward, and the one its rows are dated by. */
export const planClock = { running: () => performance.now(), date: () => Date.now() };
/** When this run of the app began, and when it first knew of each plan, by store and reference. */
let began = planClock.date();
const firstKnown = new Map<string, number>();
/** Test hook: a relaunch. */
export const _relaunchPlans = () => {
  firstKnown.clear();
  began = planClock.date();
};
/** A plan written here now (inboundSync.ts hooks every insert). */
export const notePlan = (sik: string | undefined, t: Row) => void (isPlan(t) && youngFor(sik, t));

/**
 * How long this plan still stays here (ms); 0: it may go. Counted from when this run first knew of it, on the clock that
 * only goes forward, so a date set back or on can't send it at once or keep it here. One from before this run is no
 * payment being signed now: it goes if its date says it is old enough, and is counted like any other if not.
 */
export function youngFor(sik: string | undefined, t: Row): number {
  if (!isPlan(t)) return 0;
  const at = `${sik}|${t.reference ?? t.transactionId}`;
  const now = planClock.running();
  const since = firstKnown.get(at);
  const made = +new Date(t.updated_at as Date);
  if (since === undefined) {
    if (made < began && planClock.date() - made >= PLAN_YOUNG_MS) return 0;
    firstKnown.set(at, now);
    return PLAN_YOUNG_MS;
  }
  return Math.max(0, since + PLAN_YOUNG_MS - now);
}
/** When the first of the plans kept here at the last push may go (ms from now); undefined: none was. Told once a push. */
const keptHere = new Map<string, number>();
export const planGoesIn = (): number | undefined => {
  if (!keptHere.size) return undefined;
  const at = Math.min(...keptHere.values());
  keptHere.clear();
  return Math.max(0, at - planClock.running());
};
export const pushBegins = (key: string) => void keptHere.delete(key);

/** Takes another device's plans off a page from the backup (in place). Returns how many it met. */
export async function leaveOutPlans(store: Store, userId: number, key: string, page: Page): Promise<number> {
  const rows = (k: string) => ((page[k] as Row[] | undefined) ?? []).filter(Boolean);
  const known = left.get(key) ?? new Map<unknown, Row>();
  let met = 0;
  for (const t of rows('transactions')) {
    const here =
      isPlan(t) &&
      (!t.reference ||
        (await store.findTransactions({ partial: { userId, reference: t.reference }, noRawTx: true })).length > 0);
    if (isPlan(t) && !here) {
      known.set(t.transactionId, { reference: t.reference, created_at: t.created_at });
      met++;
    } else known.delete(t.transactionId);
  }
  if (!known.size) return met;
  left.set(key, known);
  const gone = new Set(rows('outputs').flatMap((o) => (known.has(o.transactionId) ? [o.outputId] : [])));
  const without = (k: string, drop: (r: Row) => boolean) => {
    if (rows(k).some(drop)) page[k] = (page[k] as Row[]).filter((r) => !r || !drop(r));
  };
  for (const k of ['transactions', 'outputs', 'commissions', 'txLabelMaps'])
    without(k, (r) => known.has(r.transactionId));
  without('outputTagMaps', (r) => gone.has(r.outputId));
  return met;
}

export type Read = Record<string, { id: string; held: boolean; row: Row }[]>;
const ID: Record<string, string[]> = {
  transactions: ['transactionId'],
  outputs: ['outputId'],
  commissions: ['commissionId'],
  txLabelMaps: ['txLabelId', 'transactionId'],
  outputTagMaps: ['outputTagId', 'outputId'],
};
const idOf = (k: string, r: Row) => ID[k].map((f) => String(r[f])).join('|');

/**
 * How many held rows of a list count as read, once the page is as it goes: those before the first row that had to wait
 * for the next page. Counting one after it would skip that row.
 */
export function heldAsRead(k: string, read: Read[string], sent: readonly Row[] | undefined): number {
  const went = new Set((sent ?? []).map((r) => idOf(k, r)));
  const stop = read.findIndex((r) => !r.held && !went.has(r.id));
  return read.slice(0, stop < 0 ? undefined : stop).filter((r) => r.held).length;
}

/**
 * Takes this device's own young plans off a page for the backup (in place), with every row that names one. Returns, for
 * each list that lost any, its rows in the order read: the paging counts a held row as read (`heldAsRead`).
 */
export async function holdPlans(
  store: { findTransactions(a: { partial: Row; status: string[]; noRawTx: true }): Promise<unknown[]> },
  page: Page,
  key = '',
): Promise<Read> {
  const rows = (k: string) => ((page[k] as Row[] | undefined) ?? []).filter(Boolean);
  const mine = (await store.findTransactions({ partial: {}, status: ['unsigned'], noRawTx: true })) as Row[];
  // And those the page was read with: one may have been signed since.
  const plans = new Set<unknown>();
  for (const t of [...mine, ...rows('transactions')]) {
    const ms = youngFor(key.split('|')[0], t);
    if (!ms) continue;
    plans.add(t.transactionId);
    keptHere.set(key, Math.min(keptHere.get(key) ?? Infinity, planClock.running() + ms));
  }
  if (!plans.size) return {};
  const lost: Read = {};
  const gone = new Set<unknown>();
  const hold = (k: string, names: (r: Row) => boolean) => {
    const read: Read[string] = [];
    for (const row of rows(k)) read.push({ id: idOf(k, row), held: names(row), row });
    if (!read.some((r) => r.held)) return;
    lost[k] = read;
    page[k] = read.filter((r) => !r.held).map((r) => r.row);
  };
  hold('outputs', (o) => {
    const held = plans.has(o.transactionId) || plans.has(o.spentBy);
    if (held) gone.add(o.outputId);
    return held;
  });
  for (const k of ['transactions', 'commissions', 'txLabelMaps']) hold(k, (r) => plans.has(r.transactionId));
  hold('outputTagMaps', (r) => gone.has(r.outputId));
  return lost;
}
