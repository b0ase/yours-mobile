/**
 * A paired site's payment for one named account, good until a named time: `createActionFor` and `signActionFor`.
 *
 * They travel over a phone pairing only (pair/protocol.ts), with the same params as createAction and signAction plus
 * `forAccount` and `until` beside them. A wallet that doesn't know the names refuses them, so a site can't be paid from
 * the wrong account by an older wallet.
 *
 * ⚠ The two names exist in this file only. The pairing (mobile/pair/sessions.ts) turns them into the plain name before
 * anything else reads the action, so every guard, permission, sheet, limit, log and payment step sees an ordinary
 * createAction or signAction and none can miss them (forAccount.test.ts walks the source for this).
 *
 * The account and the time are checked when the request arrives, once the wallet is open and before any sheet
 * (background.ts), and by the wallet itself right before it signs (guardAccountAsks): the person may switch account, or
 * take their time, while the sheet is up.
 */
import { PublicKey } from '@bsv/sdk';
import { INVALID_REQUEST, INVALID_REQUEST_CODE, UNAVAILABLE_CHECK, type FailureFields } from './failureClass';

export const ANOTHER_WALLET_CODE = 'ANOTHER_WALLET';
export const ANOTHER_WALLET_MESSAGE =
  'Another account is open in the wallet, so nothing was signed or paid. Switch account there, or connect again.';
export const EXPIRED_CODE = 'EXPIRED';
export const EXPIRED_MESSAGE = 'This request ran out before it was approved, so nothing was signed or paid. Ask again.';
export const ACCOUNT_ASK_INVALID_MESSAGE =
  'This request needs forAccount (an identity key: 66 lowercase hex characters) and until (unix time in seconds, at most an hour from now). Nothing was signed or paid.';

const PLAIN: Readonly<Record<string, 'createAction' | 'signAction'>> = {
  createActionFor: 'createAction',
  signActionFor: 'signAction',
};
/** createAction or signAction for the two names above, else undefined. */
export const plainActionOf = (action: unknown): 'createAction' | 'signAction' | undefined =>
  typeof action === 'string' && Object.hasOwn(PLAIN, action) ? PLAIN[action] : undefined;

/** The account a payment is for, and when it runs out (unix seconds). */
export type AccountAsk = { forAccount: string; until: number };

/** Clocks differ: a request runs out this long after its `until`. */
export const UNTIL_GRACE_S = 60;
/** No site can leave a payment open for longer than this (milliseconds sent as seconds are refused by it too). */
export const UNTIL_MAX_AHEAD_S = 60 * 60;

/** The address of an identity key as getPublicKey writes it, or null when it isn't one. */
const addressOf = (key: unknown): string | null => {
  if (typeof key !== 'string' || !/^0[23][0-9a-f]{64}$/.test(key)) return null;
  try {
    const point = PublicKey.fromString(key);
    return point.validate() && point.toString() === key ? point.toAddress() : null; // no such key: null
  } catch {
    return null;
  }
};
const isUntil = (t: unknown, now: number): t is number =>
  Number.isSafeInteger(t) && (t as number) > 0 && (t as number) <= now / 1000 + UNTIL_MAX_AHEAD_S;
const ranOut = (until: number, now: number) => now / 1000 > until + UNTIL_GRACE_S;

export type AccountRefusal = { success: false; error: string; code: string } & FailureFields;

const refusal = (code: string, error: string): AccountRefusal => ({
  success: false,
  error,
  code,
  ...UNAVAILABLE_CHECK,
});
export const anotherWallet = () => refusal(ANOTHER_WALLET_CODE, ANOTHER_WALLET_MESSAGE);
const expired = () => refusal(EXPIRED_CODE, EXPIRED_MESSAGE);

/**
 * Why a payment for one account can't go on, or null. `open` is the open account: its identity key, its identity
 * address, or nothing when it isn't known (refused, unless the caller says a later check will decide).
 */
export function accountAskRefusal(
  ask: { forAccount?: unknown; until?: unknown } | undefined,
  open: { key?: string; address?: string },
  o: { unknownIsFine?: boolean; now?: number } = {},
): AccountRefusal | null {
  const now = o.now ?? Date.now();
  const address = addressOf(ask?.forAccount);
  if (!ask || !address || !isUntil(ask.until, now))
    return { success: false, error: ACCOUNT_ASK_INVALID_MESSAGE, code: INVALID_REQUEST_CODE, ...INVALID_REQUEST };
  const same = open.key ? open.key === ask.forAccount : open.address ? open.address === address : !!o.unknownIsFine;
  if (!same) return anotherWallet();
  return ranOut(ask.until, now) ? expired() : null;
}

class AccountAskError extends Error {
  constructor(readonly reply: AccountRefusal) {
    super(reply.error);
    this.name = reply.code;
  }
}
/** The answer for a payment the wallet stopped right before signing (guardAccountAsks), or null for any other error. */
export const accountAskReply = (e: unknown): AccountRefusal | null => (e instanceof AccountAskError ? e.reply : null);

type Running = AccountAsk & { originator: string; references: Set<string> };

const listsOf = (args: unknown): object[] => {
  const { outputs, inputs } = (args ?? {}) as { outputs?: unknown; inputs?: unknown };
  return [outputs, inputs].filter((l): l is object => Array.isArray(l));
};

/**
 * The payments running now that named an account. Each is tied to the actions built for it, so another payment the same
 * site asks for meanwhile is left alone. One not tied to an action yet stands for everything its site signs.
 */
export class AccountAsks {
  private readonly running = new Set<Running>();
  /**
   * A payment by its own list of outputs or inputs: the permissions manager copies the args (`{ ...args }`) but hands
   * those lists on, so the wallet can tell which payment it is building. (The args take no extra field.)
   */
  private readonly lists = new WeakMap<object, Running>();

  /** Note a call until the returned function is called. `params` are the call's own args. */
  begin(originator: string, ask: AccountAsk, params?: unknown): () => void {
    const entry: Running = { forAccount: ask.forAccount, until: ask.until, originator, references: new Set() };
    if (params && typeof params === 'object') {
      const { reference } = params as { reference?: unknown };
      if (typeof reference === 'string') entry.references.add(reference);
      else for (const list of listsOf(params)) this.lists.set(list, entry);
    }
    this.running.add(entry);
    return () => void this.running.delete(entry);
  }

  /** The payments that building with these args may be for; `own` is the one these args belong to. */
  building(args: unknown, originator: unknown): { own?: Running; asks: Running[] } {
    const own = listsOf(args)
      .map((l) => this.lists.get(l))
      .find(Boolean);
    return own ? { own, asks: [own] } : { asks: this.loose(originator) };
  }

  /** The payments that signing this action may be for. */
  signing(reference: string, originator: unknown): Running[] {
    return [...[...this.running].filter((r) => r.references.has(reference)), ...this.loose(originator)];
  }

  private loose(originator: unknown): Running[] {
    return [...this.running].filter((r) => !r.references.size && r.originator === originator);
  }
}

type AnyFn = (...a: unknown[]) => Promise<unknown>;

/**
 * The last check, on the base wallet itself: a payment that named an account is signed only while that account is the
 * one this wallet belongs to and the one that is open, and only in time. Installed before every other wrapper, so it
 * runs after all of their waits. An action built for such a payment is remembered by its reference, so its account is
 * checked whoever finishes it, and whenever (`until` was for building it).
 */
export function guardAccountAsks<T extends object>(
  wallet: T,
  deps: { asks: AccountAsks; ownKey: string; openKey: () => string; now?: () => number },
): T {
  const w = wallet as Record<string, unknown>;
  const create = w.createAction as AnyFn;
  const sign = w.signAction as AnyFn;
  const abort = w.abortAction as AnyFn | undefined;
  /** Reference → the account it was built for. */
  const built = new Map<string, string>();
  const check = (asks: readonly AccountAsk[], account?: string) => {
    const accounts = asks.map((a) => a.forAccount);
    if (account) accounts.push(account);
    if (accounts.some((k) => k !== deps.ownKey || k !== deps.openKey())) throw new AccountAskError(anotherWallet());
    const now = deps.now?.() ?? Date.now();
    if (asks.some((a) => ranOut(a.until, now))) throw new AccountAskError(expired());
  };
  const refOf = (a: unknown) => String((a as { reference?: unknown } | null)?.reference ?? '');
  w.createAction = async (...a: unknown[]) => {
    const { own, asks } = deps.asks.building(a[0], a[1]);
    check(asks);
    const r = await create.apply(wallet, a);
    const reference = (r as { signableTransaction?: { reference?: unknown } } | null)?.signableTransaction?.reference;
    if (own && typeof reference === 'string') {
      own.references.add(reference);
      built.set(reference, own.forAccount);
      if (built.size > 500) built.delete(built.keys().next().value as string);
    }
    return r;
  };
  w.signAction = async (...a: unknown[]) => {
    const reference = refOf(a[0]);
    check(deps.asks.signing(reference, a[1]), built.get(reference));
    const r = await sign.apply(wallet, a);
    built.delete(reference);
    return r;
  };
  if (typeof abort === 'function')
    w.abortAction = async (...a: unknown[]) => {
      const r = await abort.apply(wallet, a);
      built.delete(refOf(a[0]));
      return r;
    };
  return wallet;
}
