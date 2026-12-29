import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { cachedExchangeRate, fetchExchangeRate } from '../../utils/wallet';
import {
  clearMoved,
  getSub,
  isLowFunds,
  listPots,
  saveSub,
  listSubs,
  onPotsChange,
  pauseSub,
  potCovers,
  potCoversPnee,
  type Subscription,
} from './pots';
import { payDue, UNCHECKED } from './payDue';
import { answerOnly, runHere, takenElsewhere, type BackupDeps, type Payment } from '../walletBackup/engine';
import { setAgentStopped } from '../agents/agentAccounts';
import { applyStoppedSites, noteSubscribedSites } from './stopSiteSubs';
import { siteKey } from '../../services/siteBlockGate';
import {
  broadcastPnee,
  broadcastRaw,
  potBalanceSats,
  potPneeUnits,
  potTxKnown,
  resolvePayee,
  signFromPot,
  signPneeFromPot,
} from './potSend';
import { PNEE_POTS_ENABLED } from '../storeBuild';
import { notifyLowFunds, notifyPot, reschedulePotReminders } from './notifyPots';

/**
 * Runs pay-on-open while the wallet is unlocked: once at start and on every resume / return to the tab.
 * Started from NotifyEngine (mounted only while unlocked). Does nothing when there are no standing orders.
 */
type Env = BackupDeps;
let env: Env | null = null;
let resumeSub: { remove: () => Promise<void> } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let offChange: (() => void) | null = null;

/** Too many missed payments: ask once per order per app session (window.confirm on every platform). */
const asked = new Set<string>();
const confirmCatchUp = async (s: Subscription, missed: number) => {
  if (asked.has(s.id)) return false;
  asked.add(s.id);
  return window.confirm(
    `${s.payee.name}: ${missed} payments were missed while the app was closed. Pay all ${missed} now? Cancel pays only the latest 3.`,
  );
};

/**
 * How the scheduler resolves a payee: the full destination with the payee's key, so payDue can pin the first key
 * that verified and stop the payment when it changes (payeeBinding.ts). Resolving to the address alone left pinning
 * inert (b-Aware 25 Oct 2026, mahetagaurang22; 28 Oct hilmiadi677 H-4).
 */
export const engineResolve = (p: Subscription['payee']) => resolvePayee(p);

/** A site the user revoked or blocked since the last run: its subscriptions end first. False: couldn't check. */
const stopSubsOfStoppedSites = async (): Promise<boolean> => {
  try {
    for (const s of await applyStoppedSites(chrome.storage.local))
      void notifyPot(
        'Subscription stopped',
        `You removed or blocked ${siteKey(s.payee.origin ?? '')}, so its subscription was cancelled.`,
      );
    return true;
  } catch {
    return false;
  }
};

const tick = async () => {
  const e = env;
  if (!e || !(await stopSubsOfStoppedSites())) return; // unreadable: nothing is paid this time
  if (!listSubs().some((s) => s.status === 'active' || s.status === 'lowFunds')) return;
  const bsvUsd = await fetchExchangeRate('main').catch(() => cachedExchangeRate());
  const paid = await payDue({
    bsvUsd,
    endStopped: stopSubsOfStoppedSites,
    takenOver: (potId, subId) => takenElsewhere(e, { potId, subId }),
    resolve: engineResolve,
    sign: (potId, outputs, memo) => signFromPot(e.store, potId, outputs, memo),
    broadcast: broadcastRaw,
    txKnown: potTxKnown,
    ...(PNEE_POTS_ENABLED
      ? {
          signPnee: (potId: string, outputs: Parameters<typeof signPneeFromPot>[2], memo?: string) =>
            signPneeFromPot(e.store, potId, outputs, memo),
          broadcastPnee,
        }
      : {}),
    confirm: confirmCatchUp,
    notify: (t, b) => void notifyPot(t, b),
  }).catch(() => []);
  for (const p of listPots()) {
    const subs = listSubs(p.identityAddress);
    if (!subs.some((s) => s.status === 'active' || s.status === 'lowFunds')) continue;
    if (p.unit === 'PNEE') {
      if (!PNEE_POTS_ENABLED) continue;
      const units = await potPneeUnits(e.store, p.identityAddress).catch(() => null);
      if (units !== null && isLowFunds(potCoversPnee(subs, units)))
        notifyLowFunds(p.identityAddress, p.name, potCoversPnee(subs, units));
      continue;
    }
    const bal = await potBalanceSats(e.store, p.identityAddress).catch(() => null);
    if (bal === null || !(bsvUsd > 0)) continue;
    const covers = potCovers(subs, bal, bsvUsd);
    if (isLowFunds(covers)) notifyLowFunds(p.identityAddress, p.name, covers);
  }
  await reschedulePotReminders();
  // No answer about the other devices: ask again while the wallet is open.
  if (env && paid.some((p) => !p.ok && p.reason === UNCHECKED)) schedule(RETRY_MS);
};
const RETRY_MS = 5 * 60_000;

const schedule = (ms: number) => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void tick(), ms);
};
const onVisible = () => {
  if (document.visibilityState === 'visible' && env) schedule(2_000);
};

export function startPots(next: Env) {
  const first = !env;
  env = next;
  if (!first) return;
  document.addEventListener('visibilitychange', onVisible);
  const note = () => void noteSubscribedSites(chrome.storage.local).catch(() => undefined);
  offChange = onPotsChange(note);
  note();
  if (Capacitor.isNativePlatform())
    void App.addListener('resume', () => env && schedule(2_000))
      .then((h) => (resumeSub = h))
      .catch(() => undefined);
  schedule(6_000);
}

/** True while the wallet is unlocked (the engine is started by NotifyEngine, which mounts only then). */
export const potsRunning = () => env !== null;

/** Run the charger shortly (a new app subscription's first month is due at once). No-op while locked. */
export function chargeSoon() {
  if (env) schedule(1_500);
}

/** The person's word that this one may be paid without an answer from their other devices. */
export function payAnyway(id: string) {
  const s = getSub(id);
  if (!s?.unchecked) return;
  saveSub({ ...s, unchecked: { ...s.unchecked, byHandAt: Date.now() } });
  chargeSoon();
}

/**
 * Two devices pay from this pot and the person said which one should. Here: the other stops when it next looks. The
 * other: this one stops. Throws when this device's word couldn't be kept: nothing is paid here then.
 */
export async function choosePayer(potId: string, here: boolean) {
  const live = () => listSubs(potId).filter((s) => s.status === 'active' || s.status === 'lowFunds');
  if (here) {
    if (!env) throw new Error('The wallet is locked'); // said on the card, not a tap that does nothing
    await runHere(env, [{ potId }, ...live().map((s) => ({ potId, subId: s.id }))]);
  } else {
    for (const s of live()) pauseSub(s.id);
    setAgentStopped(potId, true);
    // There is another one: no need to ask whether this is the only device.
    if (env) await answerOnly(env, false).catch(() => undefined);
  }
  for (const s of listSubs(potId)) if (s.which) saveSub({ ...s, which: undefined });
  if (here) chargeSoon();
}

/** The pot's own switch, back on: asks first (ResumeGuard.tsx) when another device has the pot or what it pays. */
export const startPot = (potId: string, ask: (payments: Payment[], go: () => void) => Promise<void>): void => {
  const live = listSubs(potId).filter((s) => s.status === 'active' || s.status === 'lowFunds');
  void ask([{ potId }, ...live.map((s) => ({ potId, subId: s.id }))], () => {
    setAgentStopped(potId, false);
    clearMoved(potId);
  });
};

export function stopPots() {
  env = null;
  if (timer) clearTimeout(timer);
  timer = null;
  document.removeEventListener('visibilitychange', onVisible);
  offChange?.();
  offChange = null;
  void resumeSub?.remove();
  resumeSub = null;
}
