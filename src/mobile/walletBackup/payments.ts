/**
 * Pots and subscriptions in the backup: what they are, never how far they have got. They always come back STOPPED: a pot
 * as a stopped pot, a subscription as paused, and only for an account that is on this device. One already here is never
 * changed by the backup, with one exception in the safe direction: cancelled on another device is cancelled here.
 *
 * Which device runs it is saved beside it (RUN). Resume asks when that is another device (ResumeGuard.tsx), and the one it
 * was taken from stops when it next reads the backup.
 *
 * Progress (periods paid, claims, signed payments on their way) stays on the device that pays. Resuming works out the
 * next date from the calendar, so nothing that fell due before then is paid (pots.ts resumeIndex).
 */
import {
  addSyncedAgentAccount,
  DEFAULT_AGENT_DAILY_CAP_USD,
  getAgentAccount,
  isPotAccount,
  setAgentStopped,
} from '../agents/agentAccounts';
import {
  addSyncedPot,
  getPot,
  getSub,
  isPayingPot,
  listSubs,
  markMoved,
  pauseSub,
  saveSub,
  type Pot,
  type Subscription,
} from '../pots/pots';
import { notifyPot } from '../pots/notifyPots';
import { RUN } from './records';
import { movedText } from './status';
import { isObject, type Ctx, type Items, type Source } from './sources';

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

const isRun = (item: string) => item.endsWith(RUN);
const me = (ctx: Ctx) => ({ dev: ctx.dev, name: ctx.device });
/** Another device took it over: this one had it running, and the backup now says someone else does. */
const takenOver = (item: string, v: unknown, ctx: Ctx) => isObject(v) && v.dev !== ctx.dev && ctx.news(item);

/** Stopped here because another device pays now. If that one is never opened again nobody would, so the person is told. */
const tellMoved = (subs: Subscription[], v: unknown) => {
  const name = (isObject(v) && typeof v.name === 'string' && v.name.slice(0, 40)) || 'another device';
  const news = markMoved(subs, name);
  if (!news.length) return;
  const who = news.length === 1 ? news[0].payee.name : `${news.length} payees`;
  void notifyPot(`Payments to ${who} moved`, movedText(name));
};
export const POTS = 'bwallet.pots';
export const SUBS = 'bwallet.subs';

export const potSource: Source = {
  key: POTS,
  also: 'bwallet.agentAccounts', // stopped or running
  kind: 'payments',
  shared: true,
  gone: (item) => !isRun(item),
  claims: isRun,
  read: (raw, a, ctx) => {
    const pots = all(raw);
    if (!pots || !a) return null;
    const p = pots[a.id];
    if (!isObject(p)) return new Map();
    const agent = getAgentAccount(a.id);
    return new Map<string, unknown>([
      ...(agent && !agent.stopped ? [[RUN, me(ctx)] as const] : []),
      [
        '',
        { ...pick(p, ['name', 'emoji', 'unit', 'createdAt']), ...(agent ? { dailyCapUsd: agent.dailyCapUsd } : {}) },
      ],
    ]);
  },
  apply: (changes, a, ctx) => {
    if (takenOver(RUN, changes.get(RUN), ctx)) {
      setAgentStopped(a.id, true);
      tellMoved(
        listSubs(a.id).filter((s) => s.status === 'active' || s.status === 'lowFunds'),
        changes.get(RUN),
      );
    }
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
  key: SUBS,
  kind: 'payments',
  shared: true,
  // Moved to another pot: gone from this one for good.
  gone: (item) => !isRun(item) && !getSub(item),
  claims: isRun,
  read: (raw, a, ctx) => {
    const subs = all(raw);
    if (!subs || !a) return null;
    const out: Items = new Map();
    const potRuns = getAgentAccount(a.id)?.stopped === false;
    for (const [id, s] of Object.entries(subs)) {
      if (!isObject(s) || s.potId !== a.id) continue;
      out.set(id, { ...pick(s, SUB), ...over(s as Partial<Subscription>) });
      if (potRuns && (s.status === 'active' || s.status === 'lowFunds')) out.set(id + RUN, me(ctx));
    }
    return out;
  },
  apply: (changes, a, ctx) => {
    for (const [id, v] of changes) {
      if (isRun(id)) {
        const s = takenOver(id, v, ctx) ? getSub(id.slice(0, -RUN.length)) : null;
        if (s && (s.status === 'active' || s.status === 'lowFunds')) {
          pauseSub(s.id);
          tellMoved([getSub(s.id)!], v);
        }
        continue;
      }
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
