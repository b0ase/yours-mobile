/**
 * `forAccount`: a site paired with a phone may say which account a createAction or signAction is for. It travels beside
 * the call's params in the sealed request (pair/protocol.ts), never inside the BRC-100 args. When another account is
 * open the wallet asks nothing, signs nothing and answers ANOTHER_WALLET.
 *
 * It is checked when the request arrives (mobile/pair/sessions.ts), when the wallet is open and before any sheet
 * (background.ts), and by the wallet itself right before it signs (guardAccountAsks), because the person may switch
 * account while the sheet is up. A call without the field behaves as it always did.
 */
import { PublicKey } from '@bsv/sdk';
import { INVALID_REQUEST, INVALID_REQUEST_CODE, UNAVAILABLE_CHECK, type FailureFields } from './failureClass';

export const ANOTHER_WALLET_CODE = 'ANOTHER_WALLET';
export const ANOTHER_WALLET_MESSAGE =
  'Another account is open in the wallet, so nothing was signed or paid. Switch account there, or connect again.';
export const FOR_ACCOUNT_INVALID_MESSAGE =
  'forAccount must be an identity key: 66 lowercase hex characters, as getPublicKey returns it. Nothing was signed or paid.';

/** The calls that may carry it. On any other call the field is ignored. */
export const takesForAccount = (action: unknown): boolean => action === 'createAction' || action === 'signAction';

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

export type AccountRefusal = { success: false; error: string; code: string } & FailureFields;

export const anotherWallet = (): AccountRefusal => ({
  success: false,
  error: ANOTHER_WALLET_MESSAGE,
  code: ANOTHER_WALLET_CODE,
  ...UNAVAILABLE_CHECK,
});

/**
 * Why a call naming `forAccount` can't go on, or null. `open` is the open account: its identity key, its identity
 * address, or nothing when it isn't known (refused, unless the caller says a later check will decide).
 */
export function forAccountRefusal(
  forAccount: unknown,
  open: { key?: string; address?: string },
  unknownIsFine = false,
): AccountRefusal | null {
  if (forAccount === undefined) return null;
  const address = addressOf(forAccount);
  if (!address)
    return { success: false, error: FOR_ACCOUNT_INVALID_MESSAGE, code: INVALID_REQUEST_CODE, ...INVALID_REQUEST };
  if (open.key) return open.key === forAccount ? null : anotherWallet();
  if (open.address) return open.address === address ? null : anotherWallet();
  return unknownIsFine ? null : anotherWallet();
}

const anotherWalletError = () =>
  Object.assign(new Error(ANOTHER_WALLET_MESSAGE), { code: ANOTHER_WALLET_CODE, name: ANOTHER_WALLET_CODE });
export const isAnotherWallet = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === ANOTHER_WALLET_CODE;

/** The calls running now that named an account, by who asked. */
export class AccountAsks {
  private readonly running = new Map<string, string[]>();

  /** Note a call until the returned function is called. */
  begin(originator: string, forAccount: string): () => void {
    const list = this.running.get(originator) ?? [];
    list.push(forAccount);
    this.running.set(originator, list);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      list.splice(list.indexOf(forAccount), 1);
      if (!list.length) this.running.delete(originator);
    };
  }

  /** The accounts this caller's running calls named. */
  named(originator: unknown): readonly string[] {
    return (typeof originator === 'string' && this.running.get(originator)) || [];
  }
}

type AnyFn = (...a: unknown[]) => Promise<unknown>;

/**
 * The last check, on the base wallet itself: a payment of a caller whose running call named an account is signed only
 * while that account is the one this wallet belongs to and the one that is open. Installed before every other wrapper,
 * so it runs after all of their waits. An action built for such a call is remembered by its reference, so it is checked
 * whoever finishes it.
 */
export function guardAccountAsks<T extends object>(
  wallet: T,
  deps: { asks: Pick<AccountAsks, 'named'>; ownKey: string; openKey: () => string },
): T {
  const w = wallet as Record<string, unknown>;
  const create = w.createAction as AnyFn;
  const sign = w.signAction as AnyFn;
  const abort = w.abortAction as AnyFn | undefined;
  const built = new Map<string, readonly string[]>();
  const check = (named: readonly string[]) => {
    if (named.some((k) => k !== deps.ownKey || k !== deps.openKey())) throw anotherWalletError();
  };
  w.createAction = async (...a: unknown[]) => {
    const named = [...deps.asks.named(a[1])];
    check(named);
    const r = await create.apply(wallet, a);
    const reference = (r as { signableTransaction?: { reference?: unknown } } | null)?.signableTransaction?.reference;
    if (named.length && typeof reference === 'string') {
      built.set(reference, named);
      if (built.size > 500) built.delete(built.keys().next().value as string);
    }
    return r;
  };
  w.signAction = async (...a: unknown[]) => {
    const reference = String((a[0] as { reference?: unknown } | null)?.reference ?? '');
    check([...deps.asks.named(a[1]), ...(built.get(reference) ?? [])]);
    const r = await sign.apply(wallet, a);
    built.delete(reference);
    return r;
  };
  if (typeof abort === 'function')
    w.abortAction = async (...a: unknown[]) => {
      const r = await abort.apply(wallet, a);
      built.delete(String((a[0] as { reference?: unknown } | null)?.reference ?? ''));
      return r;
    };
  return wallet;
}
