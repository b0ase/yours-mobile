/**
 * Sending tokens into a script of our own (partnership shares, a commission escrow, a Sell listing).
 *
 * @1sat/actions sendBsv21 puts the token wrapper (the BSV-21 transfer inscription) around whatever script it is told
 * to send to. Our lock scripts are kept whole, wrapper included, because that is what is on chain and what every
 * reader compares with. So a send names the part inside the wrapper (tokenRecipient), and the wallet is asked to sign
 * only when the transaction really has the whole script as an output (withExactOutputs): anything else stops while
 * nothing has moved yet.
 */
import { BSV21 } from '@1sat/templates';
import { LockingScript } from '@bsv/sdk';

export type ExactOutput = { lockingScript: string; satoshis: number; count?: number };

/** The sendBsv21 recipient whose output will be exactly `script` (a whole token script for this id and amount). */
export function tokenRecipient(
  tokenId: string,
  amt: bigint,
  script: LockingScript,
): { amount: string; destination: { lockingScript: string } } {
  const wrapper = BSV21.transfer(tokenId, amt).lock(new LockingScript([])).toHex();
  const whole = script.toHex();
  if (!whole.startsWith(wrapper) || whole.length === wrapper.length)
    throw new Error("This lock doesn't carry the tokens it should. Nothing was sent.");
  return { amount: amt.toString(), destination: { lockingScript: whole.slice(wrapper.length) } };
}

type CreateArgs = { outputs?: readonly { lockingScript: string; satoshis: number }[] };

/** `wallet`, refusing to build a transaction that doesn't have each of these outputs, exactly, `count` times. */
export const withExactOutputs = <W extends object>(wallet: W, want: readonly ExactOutput[]): W =>
  new Proxy(wallet, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function') return v;
      if (prop !== 'createAction') return (v as (...a: unknown[]) => unknown).bind(target);
      return async (args: CreateArgs, ...rest: unknown[]) => {
        for (const w of want) {
          const same = (args.outputs ?? []).filter((o) => o.lockingScript === w.lockingScript);
          if (same.length !== (w.count ?? 1) || same.some((o) => o.satoshis !== w.satoshis))
            throw new Error("The transaction wasn't built as it should be. Nothing was sent.");
        }
        return (v as (...a: unknown[]) => unknown).call(target, args, ...rest);
      };
    },
  });
