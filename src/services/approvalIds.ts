/**
 * The page's side of "one approval pays once" (approvedOnce.ts): which approval a payment belongs to, sent along with
 * it. A payment a screen starts without an approval sheet has none, and goes as before.
 */
const ids = new WeakMap<object, string>();
/** The id to send with a createAction / signAction call, found by its very arguments (resilientChromeTransport.ts). */
export const approvalIdOf = (params: unknown): string | undefined =>
  typeof params === 'object' && params !== null ? ids.get(params) : undefined;

/** One for each opened approval sheet. Random: two payments that look alike never share one. */
export const newApproval = (): string => crypto.randomUUID();

/** What a screen is paying for now. `n` counts the payments made under it: a mint can make several. */
export type Paying = { approval?: string; n: number };

type Args = { options?: { signAndProcess?: boolean } };
const COUNTED = new Set(['createAction', 'signAction', 'createSignature']);
const counts = (call: string, args: Args, before: number) =>
  call === 'createSignature' ? before === 0 : call !== 'createAction' || args.options?.signAndProcess !== false;

/**
 * A context whose payments carry the approval in `paying`. The count starts over for each run, so the first payment of
 * a second run is, to the background, the first payment of the first run. Only calls that can send are counted: a
 * createAction that only builds is not. MNEE is sent by its own server, so the wallet only signs: there the first
 * signature of the run counts, and a second run stops at it.
 */
export const withApproval = <C extends { wallet: object }>(ctx: C, paying: Paying): C => {
  const wallet = new Proxy(ctx.wallet, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function' || !COUNTED.has(String(prop))) return v;
      return (args: Args, ...rest: unknown[]) => {
        let own = args;
        if (paying.approval && counts(String(prop), args, paying.n)) {
          own = { ...args };
          ids.set(own, `${paying.approval}#${++paying.n}`);
        }
        return (v as (...a: unknown[]) => unknown).call(target, own, ...rest);
      };
    },
  });
  return { ...ctx, wallet };
};
