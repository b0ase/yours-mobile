/**
 * A wallet page pays and signs only as the account it was opened for (extension only).
 *
 * The extension's pages share one background wallet. A switch made in one of them left the others' payments going out
 * from the account just opened: an airdrop begun by one account was finished with another's money (review, 30 Dec 2026).
 * So each page names its account on every call that pays or signs, and the background refuses the call when another
 * account is open: as it arrives (once the wallet is open), when the handler has its wallet, and on the wallet itself
 * right before it signs (`guardPagePayments`). A page that names none (the web wallet, the phones) is as before.
 *
 * Websites are not covered here: their calls carry no page account (services/forAccount.ts is theirs).
 */
export const ACCOUNT_CHANGED_CODE = 'ACCOUNT_CHANGED';
export const ACCOUNT_CHANGED_MESSAGE =
  'The account was switched, so this wasn’t paid or signed. Reload this page, then switch back to finish.';

/** The calls that pay or sign. */
export const PAYS_OR_SIGNS: ReadonlySet<string> = new Set(['createAction', 'signAction', 'createSignature']);

/** Many senders hand on only an error's words, so those count too. */
export const isAccountChanged = (e: unknown): boolean =>
  (e as { code?: unknown } | null)?.code === ACCOUNT_CHANGED_CODE ||
  String((e as { message?: unknown } | null)?.message ?? e ?? '').includes(ACCOUNT_CHANGED_MESSAGE);

export class AccountChangedError extends Error {
  readonly code = ACCOUNT_CHANGED_CODE;
  /** Nothing was signed, so nothing left the wallet (services/notSent.ts). */
  readonly notSent = true as const;
  constructor() {
    super(ACCOUNT_CHANGED_MESSAGE);
    this.name = 'AccountChangedError';
  }
}

/** The background's answer to a refused call. */
export const accountChangedReply = () => ({
  success: false as const,
  error: ACCOUNT_CHANGED_MESSAGE,
  code: ACCOUNT_CHANGED_CODE,
  notSent: true as const,
});

type Call = { action?: unknown; account?: unknown };
const named = (m: Call): string | undefined =>
  typeof m.account === 'string' && m.account && PAYS_OR_SIGNS.has(String(m.action)) ? m.account : undefined;

/** Our own pages' calls that named their account, while they run. */
export class PagePayments {
  private readonly running = new Map<string, number>();
  /** `open`: the account now open in the wallet, or undefined. */
  constructor(private readonly open: () => string | undefined) {}

  /** Throws when this call named another account than the open one. */
  check(message: object): void {
    const account = named(message as Call);
    if (account !== undefined && account !== this.open()) throw new AccountChangedError();
  }

  /** Notes a call that named its account, until the returned function is called. */
  begin(message: object): () => void {
    const account = named(message as Call);
    if (account === undefined) return () => undefined;
    this.running.set(account, (this.running.get(account) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.running.get(account) ?? 1) - 1;
      if (left) this.running.set(account, left);
      else this.running.delete(account);
    };
  }

  /** May a wallet that belongs to `account` still sign for our own pages? */
  mayStillSign(account: string | undefined): boolean {
    return !account || !this.running.has(account) || this.open() === account;
  }
}

type AnyFn = (...a: unknown[]) => Promise<unknown>;
/** The last check, on the base wallet itself, after every other wrapper's wait. A website's calls pass untouched. */
export function guardPagePayments<T extends object>(
  wallet: T,
  o: { pages: PagePayments; account: string | undefined; ownOriginator: string },
): T {
  const w = wallet as Record<string, unknown>;
  for (const method of ['createAction', 'signAction']) {
    const real = w[method] as AnyFn;
    w[method] = async (...a: unknown[]) => {
      const site = a[1] !== undefined && a[1] !== o.ownOriginator;
      if (!site && !o.pages.mayStillSign(o.account)) throw new AccountChangedError();
      return real.apply(wallet, a);
    };
  }
  return wallet;
}
