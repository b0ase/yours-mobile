/**
 * The wallet-toolbox's confirmDoubleSpend waits 1 s between its three looks at a refused payment's status, on the global
 * clock, with no option to change it. Tests that drive a refusal through it can run those waits at once: every other
 * timer keeps its time. Returns the undo; call it in afterAll/afterEach so nothing leaks into other files.
 */
export function fastToolboxWaits(): () => void {
  const real = globalThis.setTimeout;
  const fast = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) =>
    real(fn, ms === 1_000 && new Error().stack?.includes('confirmDoubleSpend') ? 0 : ms, ...a)) as typeof setTimeout;
  globalThis.setTimeout = fast;
  return () => {
    if (globalThis.setTimeout === fast) globalThis.setTimeout = real;
  };
}
