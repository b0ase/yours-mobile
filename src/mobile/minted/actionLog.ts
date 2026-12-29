import { NOT_ON_CHAIN, PENDING_ON_CHAIN } from '../media/unbroadcast';
import type { ActionLog, LoggedAction, MintedItem, ReadWallet } from './types';

const PAGE = 500;
const MAX = 50_000;
/** BRC-114: asks the wallet for every action's own time, as an extra label `action time <ms>`. */
export const WITH_TIMES = 'action time from 0';

export const timeOf = (labels: string[] | undefined): number => {
  for (const l of labels ?? []) {
    const m = /^action time (\d{1,15})$/.exec(l);
    if (m) return Number(m[1]);
  }
  return 0;
};

/** Pages through one kind of action, oldest first (the wallet's order). */
export async function listAll(wallet: ReadWallet, labels: string[]) {
  const out: Awaited<ReturnType<ReadWallet['listActions']>>['actions'] = [];
  for (let offset = 0; offset < MAX; offset += PAGE) {
    const r = await wallet.listActions({ labels: [...labels, WITH_TIMES], includeLabels: true, limit: PAGE, offset });
    out.push(...r.actions);
    if (r.actions.length < PAGE || offset + PAGE >= r.totalActions) break;
  }
  return out;
}

export const offChain = (status: string | undefined) => NOT_ON_CHAIN.has(String(status));
export const stillGoing = (status: string | undefined) => PENDING_ON_CHAIN.has(String(status));

/** Leaves out what never reached the network, and marks what is still on its way. Without the log, everything stays. */
export const withStatus = (items: MintedItem[], known: Map<string, LoggedAction> | null | undefined): MintedItem[] =>
  known
    ? items.flatMap((i) => {
        const status = known.get(i.txid)?.status;
        return offChain(status) ? [] : [stillGoing(status) ? { ...i, pending: true } : i];
      })
    : items;

export function createActionLog(wallet: ReadWallet): ActionLog {
  let listed: Promise<Map<string, LoggedAction>> | undefined;
  const all = () =>
    (listed ??= listAll(wallet, []).then((actions) => {
      const m = new Map<string, LoggedAction>();
      actions.forEach((a, index) => {
        if (a.txid)
          m.set(a.txid, { index, at: timeOf(a.labels), status: String(a.status), made: a.isOutgoing === true });
      });
      return m;
    }));
  return {
    all,
    scripts: async (txid) => {
      const at = (await all()).get(txid);
      if (!at) return null;
      const { actions } = await wallet.listActions({
        labels: [],
        includeOutputs: true,
        includeOutputLockingScripts: true,
        limit: 1,
        offset: at.index,
      });
      // The list moved on since it was read (a transaction failed, say): no answer beats somebody else's.
      if (actions[0]?.txid !== txid) return null;
      return (actions[0].outputs ?? []).flatMap((o) =>
        o.lockingScript ? [{ vout: o.outputIndex, hex: o.lockingScript }] : [],
      );
    },
  };
}
