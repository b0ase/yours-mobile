/**
 * Item 26 (owner, 14 Dec 2026): after a repair or recovery said "Restored", the balance stayed old until refresh was
 * tapped. Every repair that changed coins now tells open pages (notifyBalanceUpdate) so the new figure shows at once.
 * Pure: did this report change coins? Tested in recoveryChanged.test.ts.
 */
export type RecoveryKind = 'resync' | 'txid' | 'seed' | 'restore-missing' | 'mined' | 'repair';

export function recoveryChangedCoins(kind: RecoveryKind, report: unknown): boolean {
  if (!report || typeof report !== 'object') return false;
  const r = report as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' ? v : Array.isArray(v) ? v.length : 0);
  switch (kind) {
    case 'resync':
      return n(r.released) > 0;
    case 'txid':
      return r.result === 'restored';
    case 'seed':
      return n(r.restored) > 0 || n(r.restoredSats) > 0;
    case 'restore-missing':
    case 'mined':
      return n(r.restored) > 0;
    case 'repair':
      return n(r.txidFilled) + n(r.setAside) + n(r.aborted) + n(r.reservationsReleased) > 0;
  }
}
