/**
 * Merging one account's name, labels, cap and Stop between this device and the saved copy. Three-way: `base` is the
 * copy this device last saw, so a change made on either side since then is kept. Pure.
 *
 * Stop only ever spreads in the safe direction:
 *  - an account the user stopped on one device is stopped on the others;
 *  - resuming on one device never resumes another (each device is resumed by hand);
 *  - an account that arrived here stopped (`pausedHere`) is not "stopped by the user", so it doesn't stop the device
 *    it came from.
 */
import type { AgentMeta, Meta } from './bundle';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Changed on one side: that side. On both: `clash` decides. Never seen before (no base): the saved copy. */
const pick = <T>(base: T | undefined, local: T, remote: T, clash: (l: T, r: T) => T = (l) => l): T => {
  if (same(local, remote)) return local;
  if (base === undefined) return remote;
  if (same(local, base)) return remote;
  if (same(remote, base)) return local;
  return clash(local, remote);
};

export const lowerCap = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));

export type Merged = { local: Meta; remote: Meta; pausedHere: boolean };

const mergeAgent = (
  base: AgentMeta | null | undefined,
  local: AgentMeta | null,
  remote: AgentMeta | null,
  pausedHere: boolean,
): { local: AgentMeta | null; remote: AgentMeta | null; pausedHere: boolean } => {
  if (!local && !remote) return { local: null, remote: null, pausedHere: false };
  if (!local && remote) {
    // Made a normal account here: agents lose it everywhere. Otherwise it became an agent account elsewhere, and
    // starts here stopped.
    if (base) return { local: null, remote: null, pausedHere: false };
    return { local: { ...remote, stopped: true }, remote, pausedHere: !remote.stopped };
  }
  if (local && !remote) {
    if (base) return { local: null, remote: null, pausedHere: false };
    return { local, remote: { ...local, stopped: local.stopped && !pausedHere }, pausedHere };
  }
  const l = local as AgentMeta;
  const r = remote as AgentMeta;
  const was = base?.stopped;
  // What the user chose here: an arrival's own stop doesn't count.
  const chosen = pausedHere && l.stopped ? (was ?? r.stopped) : l.stopped;
  const stopped = was === undefined ? chosen || r.stopped : chosen !== was ? chosen : r.stopped;
  const shared = {
    kind: r.kind,
    labels: pick(base?.labels, l.labels, r.labels),
    dailyCapUsd:
      base?.dailyCapUsd === undefined
        ? lowerCap(l.dailyCapUsd, r.dailyCapUsd)
        : pick(base.dailyCapUsd, l.dailyCapUsd, r.dailyCapUsd, lowerCap),
    createdAt: r.createdAt,
    ...(r.ghostColor ? { ghostColor: r.ghostColor } : {}),
  };
  const localStopped = l.stopped || stopped;
  return {
    local: { ...shared, kind: l.kind, stopped: localStopped },
    remote: { ...shared, stopped },
    pausedHere: localStopped && !stopped,
  };
};

export const mergeMeta = (base: Meta | undefined, local: Meta, remote: Meta, pausedHere: boolean): Merged => {
  const a = mergeAgent(base ? base.agent : undefined, local.agent, remote.agent, pausedHere);
  const name = pick(base?.name, local.name, remote.name);
  // '' = a picture that can't be shared: it neither replaces a link nor is replaced by one.
  const icon = local.icon && remote.icon ? pick(base?.icon, local.icon, remote.icon) : null;
  const pot = (() => {
    if (!local.pot || !remote.pot) return null;
    const potName = pick(base?.pot?.name, local.pot.name, remote.pot.name);
    // What a pot pays in is set on each device (its subscriptions depend on it), so it isn't merged.
    return { local: { ...local.pot, name: potName }, remote: { ...remote.pot, name: potName } };
  })();
  return {
    local: { name, icon: icon ?? local.icon, agent: a.local, pot: pot ? pot.local : local.pot },
    remote: {
      name,
      icon: icon ?? (remote.icon || local.icon),
      agent: a.remote,
      pot: a.remote?.kind === 'pot' ? (pot ? pot.remote : (remote.pot ?? local.pot)) : null,
    },
    pausedHere: a.pausedHere,
  };
};

/** A name no other account here has: "Account 2" arriving beside another "Account 2" becomes "Account 2 (2)". */
export const freeName = (name: string, taken: readonly string[], max = 40): string => {
  const has = (n: string) => taken.some((t) => t.trim().toLowerCase() === n.toLowerCase());
  if (!has(name)) return name;
  for (let i = 2; ; i++) {
    const tail = ` (${i})`;
    const n = `${name.slice(0, max - tail.length)}${tail}`;
    if (!has(n)) return n;
  }
};
