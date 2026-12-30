/**
 * Payments the wallet answered as pending: signed and kept, but not known to have reached the network (services/
 * repeatGuard.ts). The answer reaches a send screen as a plain transaction id, so what the wallet said of it is kept
 * here, for this page: no screen may say "Sent!" for one of these.
 */
const said = new Map<string, string>();

type Answer = { txid?: unknown; pending?: unknown; message?: unknown } | null | undefined;

/** The page's way to the wallet, noting each payment answered as pending. */
export const notePending =
  <A extends unknown[]>(call: (...a: A) => Promise<unknown>) =>
  async (...a: A): Promise<unknown> => {
    const r = await call(...a);
    const x = r as Answer;
    if (x && typeof x === 'object' && x.pending === true && typeof x.txid === 'string' && typeof x.message === 'string')
      said.set(x.txid.toLowerCase(), x.message);
    return r;
  };

/** What the wallet said of a payment it hasn't sent yet, or undefined. */
export const notYetSent = (txid: string): string | undefined => said.get(txid.toLowerCase());
