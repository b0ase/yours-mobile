/**
 * After an account is brought back from its 12 words, the search for its own older change runs by itself: the one behind
 * Settings › Troubleshooting › Recover change from my 12 words (seedChange.ts). That search only reads the chain, sends
 * nothing, and adds only a mined, unspent output it can prove is this wallet's and storage has no row for.
 *
 * It is asked for just before the account is stored, and kept until the search says it has finished. Only with this
 * device's own records, and only after the first address check. A run takes up to 4 minutes and the next one carries on.
 * One that got no clear answer is tried again at a later opening, each time waiting longer.
 */
import type { SeedChangeReport } from './seedChange';

export type ChangeSearch = {
  v: 1;
  /** looking: wanted, or under way. again: it couldn't finish. done: finished. stopped: it can't get further alone. */
  state: 'looking' | 'again' | 'done' | 'stopped';
  since: number;
  /** Searches that ended without finishing, and when the last one did. */
  tries: number;
  at?: number;
  /** Everything it has added so far. */
  addedSats: number;
  /** Change it found that this wallet's records hold back, so it isn't in the balance. */
  heldSats?: number;
  /** When it last ran on a phone's battery; it rests after that until the phone is charging, or for BATTERY_REST_MS. */
  batteryAt?: number;
};
export type ChangeSearchStore = {
  load: () => Promise<ChangeSearch | null>;
  save: (s: ChangeSearch) => Promise<void>;
};

/** Not sooner than this after one that couldn't finish: 10 minutes, then twice as long each time, up to a day. */
export const waitAfter = (tries: number): number => Math.min(10 * 60_000 * 2 ** Math.max(0, tries - 1), 24 * 3600_000);
/** About a week of trying. Then it says so, and the button in Settings is the way on. */
export const MOST_TRIES = 14;
/** On a phone's battery: one run, then a rest this long unless it is plugged in. */
export const BATTERY_REST_MS = 12 * 3600_000;
/** Runs of one search; each that stops at its time limit has got further. */
const MOST_RUNS = 200;

export const wanted = (now: number): ChangeSearch => ({ v: 1, state: 'looking', since: now, tries: 0, addedSats: 0 });

export type ChangeSearchDeps = {
  store: ChangeSearchStore;
  /** This account is still the open one, unlocked. */
  here: () => boolean;
  /** Its records are on this device (never moved for this search). */
  onDevice: () => boolean;
  online: () => boolean;
  /** One run. `since`: the restore it is for, so the scan begins anew once, from every coin the saved one knew. */
  run: (since: number) => Promise<SeedChangeReport>;
  /** Coins were added: the balance is read again. */
  added: (sats: number) => void;
  /** This is a phone running on its battery (services/onBattery.ts). Absent, or not known: no. */
  onBattery?: () => Promise<boolean>;
  /** It has stopped trying: what it kept on the way can go, but for the ids. */
  stopped?: () => Promise<unknown>;
  now?: () => number;
  rest?: () => Promise<unknown>;
};

/** How a run ended: everything found is in the balance and nothing was left out, or it is worth another try. */
export const verdict = (r: SeedChangeReport): 'complete' | 'again' => {
  if (r.error || !r.done) return 'again';
  // A backup that didn't answer may be the only one to know a coin to start from.
  if (r.unread > 0) return 'again';
  // Skipped for want of an answer, not added, or still waiting for a block: that is not an end.
  // Held back by this wallet's own records: found, and not in the balance.
  if (r.gaveUp > 0 || r.failed > 0 || r.pendingSats > 0 || r.heldSats > 0) return 'again';
  return 'complete';
};

/** One opening's search. Does nothing when none is wanted or it isn't time. */
export async function searchForChange(d: ChangeSearchDeps): Promise<'nothing' | 'later' | ChangeSearch['state']> {
  const now = d.now ?? Date.now;
  const rest = d.rest ?? (() => new Promise((r) => setTimeout(r, 2_000)));
  const ready = () => d.here() && d.onDevice() && d.online();
  let s = await d.store.load();
  if (!s || s.state === 'done' || s.state === 'stopped') return 'nothing';
  if (!ready()) return 'later';
  if (s.state === 'again' && Math.abs(now() - (s.at ?? 0)) < waitAfter(s.tries)) return 'later';
  const onBattery = async () => (await d.onBattery?.().catch(() => false)) ?? false;
  const battery = await onBattery();
  if (battery && s.batteryAt !== undefined && Math.abs(now() - s.batteryAt) < BATTERY_REST_MS) return 'later';
  s = { ...s, state: 'looking', batteryAt: battery ? now() : undefined };
  await d.store.save(s);
  for (let runs = 0; runs < MOST_RUNS; runs++) {
    const r: SeedChangeReport = await d
      .run(s.since)
      .catch(
        (e: unknown) => ({ done: false, paused: false, error: String(e), addedSats: 0 }) as unknown as SeedChangeReport,
      );
    if (r.addedSats > 0) {
      s = { ...s, addedSats: s.addedSats + r.addedSats };
      await d.store.save(s);
      d.added(r.addedSats);
    }
    // Locked or switched meanwhile: whatever the run says, it may not have seen everything. The next opening goes on.
    if (!ready()) return 'later';
    // Not saved: the next run would begin where this one did, for ever. That counts as a try.
    if (r.paused && !r.error && !r.unsaved) {
      await rest();
      if (!ready()) return 'later';
      if (await onBattery()) {
        await d.store.save({ ...s, batteryAt: now() });
        return 'later'; // it goes on when the phone is charging
      }
      continue;
    }
    const tries = s.tries + 1;
    s = { ...s, heldSats: r.heldSats ?? 0, at: now() };
    if (verdict(r) === 'complete') s = { ...s, state: 'done' };
    // A damaged scan stays damaged: only Start fresh in Settings goes on from it, after saying what that may cost.
    else s = { ...s, state: tries >= MOST_TRIES || r.damaged === 'damaged' ? 'stopped' : 'again', tries };
    await d.store.save(s);
    if (s.state === 'stopped') await d.stopped?.().catch(() => undefined);
    return s.state;
  }
  return 'later';
}

/** The one line on the Wallet page. Nothing when it has ended and added nothing. */
export const changeSearchLine = (
  s: ChangeSearch | null | undefined,
  now: number,
  money: (sats: number) => string,
  hideAmounts = false,
): string => {
  if (!s) return '';
  const found = s.addedSats > 0 && !hideAmounts ? ` Found so far: ${money(s.addedSats)}.` : '';
  const held = s.heldSats && !hideAmounts ? ` ${money(s.heldSats)} was found and isn’t in your balance yet.` : '';
  if (s.state === 'looking')
    return s.batteryAt === undefined
      ? `Still looking for older change.${found}`
      : `Still looking for older change. It goes faster while your phone is charging.${found}`;
  if (s.state === 'again')
    return `Couldn’t finish looking for older change. It tries again by itself when the wallet is open.${found}${held}`;
  if (s.state === 'stopped')
    return `Some older change couldn’t be checked. To look again: Settings › Troubleshooting › Recover change from my 12 words.${found}${held}`;
  return s.addedSats > 0 && !hideAmounts && now - (s.at ?? 0) < 24 * 3600_000
    ? `Found ${money(s.addedSats)} of older change.`
    : '';
};
