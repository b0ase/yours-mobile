/**
 * When to back up: soon after opening, 30 seconds after a change, and when the app is put away; never more than once in
 * five minutes. The wallet's stores don't announce their changes, so a cheap look every few seconds finds them.
 */
import type { BackupProblem } from './protocol';

export const AFTER_CHANGE_MS = 30_000;
export const EVERY_MS = 5 * 60_000;
export const LOOK_EVERY_MS = 10_000;

/** Problems that may pass by themselves. The others wait for the app to be opened again, or for a tap. */
const PASSES: readonly BackupProblem[] = ['offline', 'server', 'busy', 'clock', 'full'];

export type RunnerDeps = {
  now: () => number;
  /** Back up. Never rejects: the problem is in what `last` gives. */
  run: () => Promise<{ on: boolean; mark?: string }>;
  /** What the saved things look like now (engine.ts currentMark); null: can't tell. */
  mark: () => Promise<string | null>;
  last: () => Promise<{ on: boolean; triedAt?: number; problem?: BackupProblem | null }>;
};

export const makeRunner = (d: RunnerDeps) => {
  let mark: string | null = null;
  let changedAt: number | null = null;
  /** Opened, or something failed: a backup is wanted as soon as five minutes allow. */
  let wanted = false;
  let running: Promise<void> | null = null;

  const look = async () => {
    const m = await d.mark();
    if (m === null) return;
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
  /** One at a time: a look that comes while a backup runs is that backup's business. */
  const once = (f: () => Promise<void>): Promise<void> =>
    (running ??= f()
      .catch(() => undefined)
      .finally(() => (running = null)));

  return {
    opened: () =>
      once(async () => {
        wanted = true;
        await look();
        if (await may()) await go();
      }),
    tick: () =>
      once(async () => {
        await look();
        const settled = changedAt !== null && d.now() - changedAt >= AFTER_CHANGE_MS;
        if ((settled || wanted) && (await may())) await go();
      }),
    /** Put away: whatever changed goes now, without waiting for the 30 seconds. */
    putAway: () =>
      once(async () => {
        await look();
        if ((changedAt !== null || wanted) && (await may())) await go();
      }),
    /** The address book said so. */
    changed: () => {
      changedAt = d.now();
    },
  };
};
export type Runner = ReturnType<typeof makeRunner>;
