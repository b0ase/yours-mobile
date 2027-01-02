/**
 * What has to be taken from a site in an account that isn't open now, kept until that account opens (initWallet.ts):
 *  - `lists`: the site disconnected while the wallet was locked, so its leave to read lists couldn't be deleted;
 *  - `chain`: a pairing was ended for every account, and the on-chain permissions of the others can only be spent by them.
 */
import { keptOnDisconnect, revokeBasketGrantsForOriginator } from './reservedBaskets';
import { hostKey } from './permissionSite';

type Kv = { get: (k: string) => Promise<Record<string, unknown>>; set: (v: Record<string, unknown>) => Promise<void> };
type Kind = 'lists' | 'chain';
type Queue = Record<string, Partial<Record<Kind, string[]>>>;
export const REVOKE_LATER_KEY = 'bwxRevokeLater';
/** More sites than this waiting for one account: the oldest go (a site can make new names, not fill the device). */
const MAX = 200;

const read = async (kv: Kv): Promise<Queue> => {
  const q = (await kv.get(REVOKE_LATER_KEY))[REVOKE_LATER_KEY];
  return q && typeof q === 'object' && !Array.isArray(q) ? (q as Queue) : {};
};
// One change at a time: two at once would each write back what they read.
let busy: Promise<unknown> = Promise.resolve();
const change = <R>(run: () => Promise<R>): Promise<R> => {
  const mine = busy.then(run);
  busy = mine.catch(() => undefined);
  return mine;
};

export const revokeLater = (kv: Kv, accounts: readonly string[], kind: Kind, site: string): Promise<void> =>
  change(async () => {
    const q = await read(kv);
    for (const a of accounts)
      q[a] = { ...q[a], [kind]: [...(q[a]?.[kind] ?? []).filter((s) => s !== site), site].slice(-MAX) };
    if (accounts.length) await kv.set({ [REVOKE_LATER_KEY]: q });
  });

/** Does what waits for this account. What fails stays for the next time it opens. */
export async function revokeWaiting(
  kv: Kv,
  account: string,
  kind: Kind,
  revoke: (site: string) => Promise<unknown>,
): Promise<number> {
  const sites = (await read(kv))[account]?.[kind] ?? [];
  const done: string[] = [];
  for (const s of sites)
    await revoke(s).then(
      () => done.push(s),
      () => undefined,
    );
  if (done.length)
    await change(async () => {
      const q = await read(kv);
      const left = (q[account]?.[kind] ?? []).filter((s) => !done.includes(s));
      q[account] = { ...q[account], [kind]: left.length ? left : undefined };
      if (!q[account].lists && !q[account].chain) delete q[account];
      await kv.set({ [REVOKE_LATER_KEY]: q });
    });
  return done.length;
}

/** Disconnect: every list the site may read, and the read-only leaves. A block, and "don't ask again", stay. */
export const endListAccess = (store: Parameters<typeof revokeBasketGrantsForOriginator>[0], site: string) =>
  revokeBasketGrantsForOriginator(store, site, hostKey, keptOnDisconnect);
