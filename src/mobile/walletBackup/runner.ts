/**
 * When to back up: soon after opening and 30 seconds after a change, never more than once in five minutes; and at once when
 * the app is put away with something that isn't saved yet. The wallet's stores don't announce their changes, so a cheap look every few seconds finds them.
 */
import type { BackupProblem } from './protocol';

export const AFTER_CHANGE_MS = 30_000;
export const EVERY_MS = 5 * 60_000;
export const LOOK_EVERY_MS = 10_000;

/** Problems that may pass by themselves. The others wait for the app to be opened again, or for a tap. */
const PASSES: readonly BackupProblem[] = ['offline', 'server', 'busy', 'clock', 'full', 'later'];

export type RunnerDeps = {
  now: () => number;
  /** Back up. Never rejects: the problem is in what `last` gives. */
  run: () => Promise<{ on: boolean; mark?: string }>;
  /** Date what changed, and say what the saved things look like now (engine.ts look); null: can't tell. */
  look: () => Promise<{ mark: string; unsent: boolean } | null>;
  last: () => Promise<{ on: boolean; triedAt?: number; problem?: BackupProblem | null }>;
};

export const makeRunner = (d: RunnerDeps) => {
  let mark: string | null = null;
  let changedAt: number | null = null;
  /** Opened, or something failed: a backup is wanted as soon as five minutes allow. */
  let wanted = false;
  let unsent = false;
  let running: Promise<void> | null = null;

  const look = async () => {
    const l = await d.look();
    if (l === null) return;
    const m = l.mark;
    unsent = l.unsent;
    if (mark !== null && m !== mark) changedAt = d.now();
    mark = m;
  };
  const may = async () => {
    const { on, triedAt } = await d.last();
    const since = d.now() - (triedAt ?? -Infinity);
    // A clock set back must not stop it for good.
    return on && (since < 0 || since >= EVERY_MS);
  };
  const go = async () => {
    const startedWith = changedAt;
    wanted = false;
    const r = await d.run();
    // Anything after the moment it looked at this device is a change it didn't have.
    if (r.mark !== undefined) {
      changedAt = null;
      mark = r.mark;
      await look();
    } else {
      changedAt ??= startedWith;
      const { on, problem } = await d.last();
      wanted = on && !!problem && PASSES.includes(problem);
    }
  };
  /** One at a time, in turn. */
  const then = (f: () => Promise<void>): Promise<void> => {
    const mine: Promise<void> = (running ?? Promise.resolve())
      .then(f)
      .catch(() => undefined)
      .finally(() => {
        if (running === mine) running = null;
      });
    return (running = mine);
  };

  return {
    opened: () =>
      then(async () => {
        wanted = true;
        await look();
        if (await may()) await go();
      }),
    /** A look that comes while something runs is that run's business. */
    tick: () =>
      running ??
      then(async () => {
        await look();
        const settled = changedAt !== null && d.now() - changedAt >= AFTER_CHANGE_MS;
        if ((settled || wanted) && (await may())) await go();
      }),
    /** Put away: whatever isn't saved yet goes now, whenever the last one was. Nothing new, nothing sent. */
    putAway: () =>
      then(async () => {
        await look();
        if ((changedAt !== null || unsent) && (await d.last()).on) await go();
      }),
    /** The address book said so. */
    changed: () => {
      changedAt = d.now();
    },
  };
};
export type Runner = ReturnType<typeof makeRunner>;
