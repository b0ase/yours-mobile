import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import {
  BILLS_UNREAD_TITLE,
  BILLS_UNREAD_WHY,
  formatAmount,
  listPots,
  listSubs,
  nextDue,
  type Subscription,
} from './pots';

/**
 * Pot notifications (POTS-SUBSCRIPTIONS-PLAN.md §6): a local reminder before each standing order is due (a day ahead,
 * or half a period ahead for orders of a day or less), re-scheduled on every change and every app open (fires with the
 * app closed, no server), plus "pot running low" and "payment failed" notices. Never prompts for permission here;
 * only posts if it was already granted.
 */
const BASE = 43_000;
const SPAN = 5_000;
const HOUR = 3600_000;
const REMIND_BEFORE = 24 * HOUR;
/** When the usual reminder time has passed but the payment is still ahead: remind this long before it instead. */
const LATE_REMIND_BEFORE = 15 * 60_000;
const LOW_KEY = 'bwallet.potLowNotified';

/** A stable notification id for a subscription's reminder (BASE..BASE+SPAN). */
export const reminderId = (subId: string) => {
  let h = 0;
  for (const ch of subId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return BASE + (h % SPAN);
};

const PERIOD_MS: Record<'day' | 'week' | 'month' | 'year', number> = {
  day: 24 * HOUR,
  week: 7 * 24 * HOUR,
  month: 28 * 24 * HOUR,
  year: 365 * 24 * HOUR,
};
/** How long before a payment its reminder fires: a day, or half the period for an order of a day or less. */
const remindBefore = (s: Subscription) =>
  Math.min(REMIND_BEFORE, (typeof s.period === 'object' ? s.period.seconds * 1000 : PERIOD_MS[s.period]) / 2);

/** "tomorrow", "in 12 hours", "in 30 minutes": how far the payment is when the reminder fires. */
const ahead = (ms: number) =>
  ms >= 20 * HOUR
    ? 'tomorrow'
    : ms >= 1.5 * HOUR
      ? `in ${Math.round(ms / HOUR)} hours`
      : `in ${Math.max(1, Math.round(ms / 60_000))} minutes`;

/**
 * The reminders to schedule at `now`: one per active order, before its next payment. Daily and hourly orders are
 * reminded half a period ahead, since a day ahead is always past for them (b-Aware row 268, 12 Nov 2026); when the
 * usual time has passed but the payment is still ahead, the reminder comes 15 minutes before it instead.
 */
export const plannedReminders = (subs: Subscription[], potName: (id: string) => string, now: number) =>
  subs
    .filter((s) => s.status === 'active' || s.status === 'lowFunds')
    .map((s) => ({ s, due: nextDue(s) }))
    .filter((x): x is { s: Subscription; due: number } => x.due !== null)
    .map(({ s, due }) => {
      const usual = due - remindBefore(s);
      return { s, due, at: usual > now ? usual : due - LATE_REMIND_BEFORE };
    })
    .filter((x) => x.at > now)
    .map(({ s, due, at }) => ({
      id: reminderId(s.id),
      at,
      title: `${s.payee.name}: ${formatAmount(s.amount)} ${ahead(due - at)}`,
      body: `Paid from your ${potName(s.potId)} pot when you open the app.`,
    }));

const granted = async () => {
  if (!Capacitor.isNativePlatform()) return false;
  try {
    return (await LocalNotifications.checkPermissions()).display === 'granted';
  } catch {
    return false;
  }
};

/** Replace every pot reminder with the current set. */
export const reschedulePotReminders = async (now = Date.now()) => {
  if (!(await granted())) return;
  try {
    const { notifications } = await LocalNotifications.getPending();
    const old = notifications.filter((n) => n.id >= BASE && n.id < BASE + SPAN).map((n) => ({ id: n.id }));
    if (old.length) await LocalNotifications.cancel({ notifications: old });
    const names = new Map(listPots().map((p) => [p.identityAddress, p.name]));
    const next = plannedReminders(listSubs(), (id) => names.get(id) ?? 'pot', now);
    if (next.length)
      await LocalNotifications.schedule({
        notifications: next.map((n) => ({
          id: n.id,
          title: n.title,
          body: n.body,
          schedule: { at: new Date(n.at) },
          isExactNotification: false,
        })),
      });
  } catch {
    /* notifications unavailable */
  }
};

/** Post a notice now (payment failed, pot low). */
export const notifyPot = async (title: string, body: string) => {
  if (!(await granted())) return;
  try {
    await LocalNotifications.schedule({
      notifications: [{ id: BASE + SPAN + Math.floor(Math.random() * 1000), title, body, isExactNotification: false }],
    });
  } catch {
    /* notifications unavailable */
  }
};

const told = new Set<string>();
/**
 * The notices of one run. A run that only tries again, by itself, doesn't repeat what was said since the wallet was last
 * opened.
 */
export const noticesOf = (
  again: boolean,
  post: (title: string, body: string) => void = (t, b) => void notifyPot(t, b),
) => {
  if (!again) told.clear();
  return (title: string, body: string) => {
    if (again && told.has(title)) return;
    told.add(title);
    post(title, body);
  };
};

/** The list of paid bills can't be used: one notice, taken away again when it can. */
export const notifyBillsUnread = async (unread: boolean) => {
  if (!(await granted())) return;
  const n = { id: BASE + SPAN + 1000, title: BILLS_UNREAD_TITLE, body: BILLS_UNREAD_WHY };
  try {
    if (unread) await LocalNotifications.schedule({ notifications: [{ ...n, isExactNotification: false }] });
    else await LocalNotifications.removeDeliveredNotifications({ notifications: [n] });
  } catch {
    /* notifications unavailable */
  }
};

/** "Pot running low", at most once a day per pot. */
export const notifyLowFunds = (potId: string, potName: string, covers: number, now = Date.now()) => {
  let seen: Record<string, number> = {};
  try {
    seen = JSON.parse(localStorage.getItem(LOW_KEY) || '{}') as Record<string, number>;
  } catch {
    /* fresh */
  }
  if (now - (seen[potId] ?? 0) < 24 * 3600_000) return;
  try {
    localStorage.setItem(LOW_KEY, JSON.stringify({ ...seen, [potId]: now }));
  } catch {
    /* storage unavailable */
  }
  void notifyPot(
    `${potName} pot is running low`,
    covers === 0
      ? 'It can’t cover the next payment. Top it up to keep it going.'
      : 'It covers only the next payment. Top it up.',
  );
};
