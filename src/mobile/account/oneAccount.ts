import type { OneSatContext } from '@1sat/actions';
import { AccountChangedError, PAYS_OR_SIGNS } from '../../services/pageAccount';
import { accountWatch } from './accountWatch';

/**
 * For work made of several payments: a context that pays and signs only while this page is still about the account the
 * work began with. After a switch the first part that is refused is the last one tried, even if the wallet was locked
 * and opened again in between. Make it once, before the first part.
 */
export function forOneAccount<C extends Pick<OneSatContext, 'wallet'>>(ctx: C, watch = accountWatch): C {
  const began = watch.pageAccount();
  let stopped = false;
  const wallet = new Proxy(ctx.wallet, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v !== 'function') return v;
      if (!PAYS_OR_SIGNS.has(String(prop))) return v.bind(target);
      return async (...args: unknown[]) => {
        stopped ||= watch.pageAccount() !== began || watch.mustReload();
        if (stopped) throw new AccountChangedError();
        return v.apply(target, args) as unknown;
      };
    },
  });
  return { ...ctx, wallet };
}

/** "1 to 3 and 5" for [0, 1, 2, 4]: the numbers of parts as a person counts them. */
export const partNumbers = (indexes: readonly number[]): string => {
  const runs: [number, number][] = [];
  for (const i of [...indexes].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1];
    if (last && i === last[1] + 1) last[1] = i;
    else runs.push([i, i]);
  }
  const words = runs.map(([a, b]) => (a === b ? `${a + 1}` : `${a + 1} to ${b + 1}`));
  return words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
};

/** What a job stopped by an account switch says: which parts went out, which didn't, and how to finish. */
export const stoppedBySwitch = (part: string, sent: readonly number[], unsent: readonly number[]): string =>
  `The account was switched, so this stopped. ${
    sent.length ? `${part} ${partNumbers(sent)} went out. ` : 'Nothing went out. '
  }${part} ${partNumbers(unsent)} ${unsent.length === 1 ? 'was' : 'were'} not sent. Switch back to that account and open this again to finish: nothing is paid for twice.`;
