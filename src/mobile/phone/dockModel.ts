import { moveItem } from '../reorder';
import { STORE_BUILD, dockItemsFor } from '../storeBuild';
import { SCREENS, type ScreenId } from './screens';

/**
 * The phone layout's dock (docs/PHONE-LAYOUT-PLAN.md §5, §14). Pure state helpers, unit-tested.
 * The b button is not an item: it always sits in the middle of the dock. Wallet is the leftmost slot by default,
 * like the iPhone's Phone app (the safeguard: Send/Receive is on the Wallet page). An empty dock is allowed.
 */
export type DockAction = 'sendReceive';
export type DockItem =
  | { kind: 'screen'; id: ScreenId }
  | { kind: 'action'; id: DockAction }
  | { kind: 'app'; url: string; name: string; icon?: string };
export type DockState = { v: 1; items: DockItem[] };

/** Like the iPhone: four slots plus the fixed centre b (owner, round 4). */
export const DOCK_MAX = 4;
/**
 * A dock saved before the 4-slot limit may hold more (up to the old 12): it is kept as the user left it (never
 * trimmed, so nothing is lost); adding is refused until it is under DOCK_MAX.
 */
export const DOCK_LOAD_MAX = 12;
/** Slots left of the b. The rest sit right of it and scroll. */
export const DOCK_LEFT = 2;
export const DOCK_KEY = 'bwallet:dock:v1';

/**
 * Default dock (owner, 7 Oct 2026 feedback): Wallet · Exchange · ( b ) · Feed · Chat. Send/Receive lives on the
 * Wallet page, so Exchange (the Market) takes its slot, in every build since 9 Dec 2026 (one app). `store` is kept so
 * callers and the cleaning below read the same.
 */
export const defaultDock = (_store = STORE_BUILD): DockItem[] => [
  { kind: 'screen', id: 'wallet' },
  { kind: 'screen', id: 'exchange' },
  { kind: 'screen', id: 'feed' },
  { kind: 'screen', id: 'chat' },
];
export const DEFAULT_DOCK: readonly DockItem[] = defaultDock();

/** The first default (5.1.8x previews): a saved dock exactly equal to it is moved to the new default. */
export const OLD_DEFAULT_DOCK: readonly DockItem[] = [
  { kind: 'screen', id: 'wallet' },
  { kind: 'action', id: 'sendReceive' },
  { kind: 'screen', id: 'chat' },
  { kind: 'screen', id: 'feed' },
];

const isOldDefault = (items: readonly DockItem[]) =>
  items.length === OLD_DEFAULT_DOCK.length && items.every((i, n) => sameItem(i, OLD_DEFAULT_DOCK[n]));

const ACTIONS: readonly DockAction[] = ['sendReceive'];
const SCREEN_IDS = new Set<string>(SCREENS.map((s) => s.id));

export const dockKey = (i: DockItem) => (i.kind === 'app' ? `app:${i.url}` : `${i.kind}:${i.id}`);
export const sameItem = (a: DockItem, b: DockItem) => dockKey(a) === dockKey(b);

const valid = (x: unknown): x is DockItem => {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  if (o.kind === 'screen') return typeof o.id === 'string' && SCREEN_IDS.has(o.id);
  if (o.kind === 'action') return typeof o.id === 'string' && (ACTIONS as readonly string[]).includes(o.id);
  if (o.kind === 'app') return typeof o.url === 'string' && /^https?:\/\//.test(o.url) && typeof o.name === 'string';
  return false;
};

/** True when this build may show the item in the dock (store builds hide Exchange, Games and some app tiles). */
export const dockAllowed = (item: DockItem, store = STORE_BUILD): boolean => dockItemsFor([item], store).length > 0;

/**
 * Stand-ins for a slot a gate takes away, in order of preference. Apps first, exactly as defaultDock does for a
 * store build. The first one the dock does not hold yet (and the gate allows) takes the slot.
 */
export const DOCK_STAND_INS: readonly ScreenId[] = ['apps', 'people', 'home', 'games', 'feed', 'chat', 'wallet'];

/**
 * Owner rule: the dock is always four slots around the b. A gate (store build, UK region) SWAPS a slot, it never
 * removes one: each item `allowed` refuses is replaced, in place, by the first stand-in the dock does not hold yet.
 * Only when every stand-in is already there is the item dropped (a dock that size is over DOCK_MAX anyway).
 */
export const swapGatedSlots = (items: readonly DockItem[], allowed: (i: DockItem) => boolean): DockItem[] => {
  const out: DockItem[] = [];
  const has = (c: DockItem) => items.some((i) => allowed(i) && sameItem(i, c)) || out.some((i) => sameItem(i, c));
  for (const item of items) {
    if (allowed(item)) {
      out.push(item);
      continue;
    }
    const sub = DOCK_STAND_INS.filter((id) => SCREEN_IDS.has(id))
      .map((id): DockItem => ({ kind: 'screen', id }))
      .find((c) => allowed(c) && !has(c));
    if (sub) out.push(sub);
  }
  return out;
};

/** The UK gate (region/region.ts): Exchange may only show when the market is allowed for this visitor. */
const marketGate = (marketOk: boolean, store: boolean) => (i: DockItem) =>
  dockAllowed(i, store) && (marketOk || !(i.kind === 'screen' && i.id === 'exchange'));

/**
 * The dock on show. A restricted (UK) visitor sees Apps (or the next stand-in) in Exchange's slot, so the bar keeps
 * its five places. Switch back to Exchange once the UK directory view ships. Display only: the saved dock is not
 * changed, so Exchange is back in its slot as soon as the gate allows it.
 */
export const shownDockFor = (items: readonly DockItem[], marketOk: boolean, store = STORE_BUILD): DockItem[] =>
  swapGatedSlots(items, marketGate(marketOk, store));

/**
 * Map an edit made on the shown dock back to the saved dock: a stand-in the gate put in becomes the item it stands in
 * for again, so rearranging the dock in the UK never loses the saved Exchange slot.
 */
export const savedDockFrom = (
  next: readonly DockItem[],
  saved: readonly DockItem[],
  marketOk: boolean,
  store = STORE_BUILD,
): DockItem[] => {
  const allowed = marketGate(marketOk, store);
  const shown = swapGatedSlots(saved, allowed);
  const back = new Map<string, DockItem>();
  // Positional: swapGatedSlots keeps every slot in place unless no stand-in is left (then nothing maps back).
  if (shown.length === saved.length)
    saved.forEach((s, n) => {
      if (!allowed(s) && !sameItem(s, shown[n])) back.set(dockKey(shown[n]), s);
    });
  return next.map((i) => back.get(dockKey(i)) ?? i);
};

/**
 * Clean a list: unknown and duplicate items dropped, store-disallowed items swapped for a stand-in (never dropped,
 * swapGatedSlots), capped at DOCK_LOAD_MAX.
 */
export const cleanDock = (items: readonly unknown[], store = STORE_BUILD): DockItem[] => {
  const seen = new Set<string>();
  const out: DockItem[] = [];
  for (const x of items) {
    if (!valid(x)) continue;
    const item: DockItem =
      x.kind === 'app'
        ? { kind: 'app', url: x.url, name: x.name, icon: typeof x.icon === 'string' ? x.icon : undefined }
        : x;
    const k = dockKey(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return swapGatedSlots(out, (i) => dockAllowed(i, store)).slice(0, DOCK_LOAD_MAX);
};

/**
 * Saved JSON → the dock. Missing or corrupt → the default; a saved empty dock stays empty. A saved dock that is
 * exactly the old default (never customised) becomes the new default; any other saved dock is left alone.
 */
export const normaliseDock = (raw: string | null, store = STORE_BUILD): DockItem[] => {
  const fallback = () => cleanDock(defaultDock(store), store);
  if (raw == null) return fallback();
  try {
    const parsed: unknown = JSON.parse(raw);
    const items = (parsed as Partial<DockState> | null)?.items;
    if (!parsed || (parsed as DockState).v !== 1 || !Array.isArray(items)) return fallback();
    const clean = cleanDock(items, store);
    if (isOldDefault(clean) && clean.length === items.length) return fallback();
    return clean;
  } catch {
    return fallback();
  }
};

export const serialiseDock = (items: readonly DockItem[]): string =>
  JSON.stringify({ v: 1, items: [...items] } satisfies DockState);

export type AddResult =
  | { items: DockItem[]; ok: true }
  | { items: DockItem[]; ok: false; reason: 'full' | 'already' | 'blocked' };

export const addToDock = (items: readonly DockItem[], item: DockItem, store = STORE_BUILD): AddResult => {
  if (items.some((i) => sameItem(i, item))) return { items: [...items], ok: false, reason: 'already' };
  if (!valid(item) || !dockAllowed(item, store)) return { items: [...items], ok: false, reason: 'blocked' };
  if (items.length >= DOCK_MAX) return { items: [...items], ok: false, reason: 'full' };
  return { items: [...items, item], ok: true };
};

export const removeFromDock = (items: readonly DockItem[], item: DockItem): DockItem[] =>
  items.filter((i) => !sameItem(i, item));

/** Arrange › Reset to default: the default dock, cleaned for this build. */
export const resetDock = (store = STORE_BUILD): DockItem[] => cleanDock(defaultDock(store), store);

/** True when the dock already is the default (Reset has nothing to do). */
export const isDefaultDock = (items: readonly DockItem[], store = STORE_BUILD): boolean => {
  const d = resetDock(store);
  return items.length === d.length && items.every((i, n) => sameItem(i, d[n]));
};

export const moveInDock = (items: readonly DockItem[], from: number, to: number): DockItem[] =>
  moveItem(items, from, to);

/** Screens and actions not in the dock yet (the Add sheet). */
export const addable = (items: readonly DockItem[], screens: readonly { id: ScreenId }[]): DockItem[] =>
  [
    ...ACTIONS.map((id): DockItem => ({ kind: 'action', id })),
    ...screens.map((s): DockItem => ({ kind: 'screen', id: s.id })),
  ].filter((c) => !items.some((i) => sameItem(i, c)));

/** Split for the layout: the first DOCK_LEFT slots sit left of the b, the rest right of it (scrolling). */
export const splitDock = <T>(items: readonly T[]): { left: T[]; right: T[] } => ({
  left: items.slice(0, DOCK_LEFT),
  right: items.slice(DOCK_LEFT),
});
