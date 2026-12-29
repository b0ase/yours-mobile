/**
 * Pots and subscriptions in the backup: what they are, never how far they have got. They always come back STOPPED: a pot
 * as a stopped pot, a subscription as paused, and only for an account that is on this device. One already here is never
 * changed by the backup, with one exception in the safe direction: cancelled on another device is cancelled here.
 *
 * Progress (periods paid, claims, signed payments on their way) stays on the device that pays. Resuming works out the
 * next date from the calendar, so nothing that fell due before then is paid (pots.ts resumeIndex).
 */
import {
  addSyncedAgentAccount,
  DEFAULT_AGENT_DAILY_CAP_USD,
  getAgentAccount,
  isPotAccount,
} from '../agents/agentAccounts';
import { addSyncedPot, getPot, getSub, isPayingPot, saveSub, type Pot, type Subscription } from '../pots/pots';
import { isObject, type Items, type Source } from './sources';

const all = (raw: string | null): Record<string, unknown> | null => {
  try {
    const j: unknown = JSON.parse(raw ?? 'null');
    return isObject(j) ? j : null;
  } catch {
    return null;
  }
};
const pick = (o: object, names: readonly string[]) =>
  Object.fromEntries(
    names
      .filter((n) => (o as Record<string, unknown>)[n] !== undefined)
      .map((n) => [n, (o as Record<string, unknown>)[n]]),
  );

export const potSource: Source = {
  key: 'bwallet.pots',
  kind: 'payments',
  shared: true,
  gone: 'keep',
  read: (raw, a) => {
    const pots = all(raw);
    if (!pots || !a) return null;
    const p = pots[a.id];
    if (!isObject(p)) return new Map();
    const agent = getAgentAccount(a.id);
    return new Map([
      [
        '',
        { ...pick(p, ['name', 'emoji', 'unit', 'createdAt']), ...(agent ? { dailyCapUsd: agent.dailyCapUsd } : {}) },
      ],
    ]);
  },
  apply: (changes, a) => {
    const v = changes.get('');
    if (!isObject(v) || getPot(a.id)) return;
    const agent = getAgentAccount(a.id);
    // An agent account by the same key is something the person made here: it doesn't become a pot by itself.
    if (agent && !isPotAccount(agent)) return;
    const createdAt = typeof v.createdAt === 'number' ? v.createdAt : 0;
    const cap = v.dailyCapUsd;
    // Stopped, whatever the copy says. Before the pot's record is written, so it is never a pot that could pay.
    addSyncedAgentAccount({
      identityAddress: a.id,
      labels: [],
      stopped: true,
      dailyCapUsd: cap === null || (typeof cap === 'number' && cap > 0) ? cap : DEFAULT_AGENT_DAILY_CAP_USD,
      createdAt,
      kind: 'pot',
    });
    addSyncedPot({
      identityAddress: a.id,
      name: (typeof v.name === 'string' && v.name.slice(0, 32)) || 'Pot',
      ...(typeof v.emoji === 'string' ? { emoji: v.emoji } : {}),
      unit: v.unit === 'PNEE' ? 'PNEE' : 'BSV',
      createdAt,
    } satisfies Pot);
  },
};

const SUB = [
  'payee',
  'amount',
  'period',
  'start',
  'maxCount',
  'requestId',
  'billing',
  'memo',
  'catchUp',
  'description',
  'cancelledAt',
] as const;
const over = (s: Partial<Subscription>) => (s.status === 'cancelled' || s.status === 'ended' ? { over: s.status } : {});

export const subscriptionSource: Source = {
  key: 'bwallet.subs',
  kind: 'payments',
  shared: true,
  gone: 'keep',
  read: (raw, a) => {
    const subs = all(raw);
    if (!subs || !a) return null;
    const out: Items = new Map();
    for (const [id, s] of Object.entries(subs))
      if (isObject(s) && s.potId === a.id) out.set(id, { ...pick(s, SUB), ...over(s as Partial<Subscription>) });
    return out;
  },
  apply: (changes, a) => {
    for (const [id, v] of changes) {
      if (!isObject(v)) continue;
      const here = getSub(id);
      if (here) {
        if (v.over === 'cancelled' && here.potId === a.id && here.status !== 'cancelled')
          saveSub({ ...here, status: 'cancelled', cancelledAt: Number(v.cancelledAt) || Date.now() });
        continue;
      }
      const s = v as unknown as Subscription;
      const okay = isObject(v.payee) && isObject(v.amount) && Number.isFinite(v.start) && !!v.period;
      if (!okay || !isPayingPot(a.id)) continue;
      saveSub({
        ...(pick(s, SUB) as Pick<Subscription, 'payee' | 'amount' | 'period' | 'start' | 'maxCount'>),
        id,
        potId: a.id,
        maxCount: typeof v.maxCount === 'number' ? v.maxCount : null,
        paidCount: 0,
        periodIndex: 0,
        nextDue: s.start,
        status: v.over === 'cancelled' || v.over === 'ended' ? v.over : 'paused',
        mode: 'onOpen',
      });
    }
  },
};
