import { applyAip, type OneSatContext } from '@1sat/actions';
import type { CreateActionArgs, WalletInterface } from '@bsv/sdk';
import {
  inscriptionTicker,
  isInscriptionScript,
  issueMapScript,
  signableTicker,
  ISSUER_KEY_ID,
  ISSUER_PROTOCOL,
  scriptSha256,
  type IssueKind,
} from './issuer';

/** What the wrapper signed (set once the next createAction ran). */
export interface IssueRecord {
  /** Index of the token output in the createAction outputs (its vout unless outputs are randomised). */
  index: number;
  scriptSha256: string;
  ticker: string | null;
  identityKey: string;
}

/**
 * Context whose wallet adds a signed issuer statement (issuer.ts) to the NEXT createAction:
 * it finds the first 1-sat inscription output (the token / NFT), hashes it, signs
 * MAP issue … with the identity key's [2,'bwallet issuer'] child via @1sat/actions applyAip
 * (the same AIP path feed posts use), and appends it as a 0-sat OP_RETURN output.
 *
 * By default it never blocks a mint: if there is no inscription output, or signing fails, the
 * action goes ahead unsigned (the token then shows as "Unverified issuer").
 *
 * `required` (domain mints): the statement is what binds the token to this wallet on dns-dex.com, so an unsigned
 * domain token could never be listed. Then a missing inscription output or a failed signature throws
 * ISSUER_REQUIRED_MESSAGE BEFORE the inner createAction runs: nothing is signed, broadcast or paid.
 */
export const ISSUER_REQUIRED_MESSAGE = "Couldn't sign this token as yours, so it wasn't minted. Try again.";

/**
 * For a mint that requires the statement: sign a throwaway statement the same way (applyAip, [2,'bwallet issuer'])
 * before anything is spent, e.g. before the icon is inscribed. Throws ISSUER_REQUIRED_MESSAGE if the wallet can't.
 * withIssuerSignature's `required` check still guards the deploy itself.
 */
export async function checkIssuerSigning(ctx: OneSatContext): Promise<void> {
  try {
    const { publicKey: identityKey } = await ctx.wallet.getPublicKey({ identityKey: true });
    const probe = issueMapScript({ kind: 'bsv21', ticker: null, scriptSha256: '0'.repeat(64), identityKey });
    await applyAip(ctx, probe, ISSUER_PROTOCOL, ISSUER_KEY_ID, 'anyone');
  } catch (e) {
    console.warn('[issuer] issuer signing check failed:', e);
    throw new Error(ISSUER_REQUIRED_MESSAGE);
  }
}

export function withIssuerSignature(
  ctx: OneSatContext,
  kind: IssueKind,
  onSigned?: (r: IssueRecord) => void,
  opts: { required?: boolean } = {},
): OneSatContext {
  let done = false;
  const base = ctx.wallet as WalletInterface;
  const wallet = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'createAction' && !done) {
        return async (args: CreateActionArgs, originator?: string) => {
          done = true;
          const outs = args.outputs ?? [];
          const index = outs.findIndex((o) => o.satoshis === 1 && isInscriptionScript(o.lockingScript));
          if (index < 0) {
            if (opts.required) throw new Error(ISSUER_REQUIRED_MESSAGE);
            return target.createAction(args, originator);
          }
          let statementHex: string;
          try {
            const { publicKey: identityKey } = await target.getPublicKey({ identityKey: true });
            const tokenHex = outs[index].lockingScript;
            const rec: IssueRecord = {
              index,
              scriptSha256: scriptSha256(tokenHex),
              ticker: kind === 'bsv21' ? signableTicker(inscriptionTicker(tokenHex)) : null,
              identityKey,
            };
            const unsigned = issueMapScript({ kind, ticker: rec.ticker, scriptSha256: rec.scriptSha256, identityKey });
            const signed = await applyAip(
              { ...ctx, wallet: target } as OneSatContext,
              unsigned,
              ISSUER_PROTOCOL,
              ISSUER_KEY_ID,
              'anyone',
            );
            onSigned?.(rec);
            statementHex = signed.toHex();
          } catch (e) {
            if (opts.required) {
              // Before the inner createAction: nothing has been signed, broadcast or paid.
              console.warn('[issuer] could not sign issuer statement; not minting:', e);
              throw new Error(ISSUER_REQUIRED_MESSAGE);
            }
            console.warn('[issuer] could not sign issuer statement; minting unsigned:', e);
            return target.createAction(args, originator);
          }
          return target.createAction(
            {
              ...args,
              outputs: [
                ...outs,
                { lockingScript: statementHex, satoshis: 0, outputDescription: 'Issuer signature (MAP + AIP)' },
              ],
            },
            originator,
          );
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { ...ctx, wallet } as OneSatContext;
}
