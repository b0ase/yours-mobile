/**
 * Asset permission modules go through the wallet's spend gate (b-Aware D-L, Dony Dwi Prastiyo, 25 Oct 2026).
 *
 * BRC-111: a createAction label, or an output basket, starting "p <scheme> " hands the action to that scheme's
 * permission module (@1sat/permission-module: 1sat, bsv21, opns, lock; services/initWallet.ts). The module shows its
 * own sheet, built from the request before anything is funded, and then, in its createAction onResponse, finishes the
 * transaction ITSELF on the base wallet: it unlocks the inputs it resolved and calls signAction, which broadcasts. The
 * permissions manager reaches its spend check (ensureSpendingAuthorization: the pay sheet, envelopes, the month's spend
 * ledger, the labels line) and its output check only when the signable transaction comes back to it, and after a
 * module it never does. So one "p" label let a site skip every wallet-level spend guard, and
 * "p <scheme> input id <key>" had the module load and sign the wallet's own ordinals, tokens, names and locks.
 *
 * For every originator but the wallet's own:
 *  1. A site may not name wallet-held assets for a module to load ("p <scheme> input id <key>", exactly as the
 *     module's own parser reads it), nor hand the module resolved spends of its own (`__pendingResolvedSpends`: an
 *     outpoint plus a record naming the key to sign with). Refused before anything is built. A site sells the wallet's
 *     tokens only through the sell sheet in siteTokens.ts.
 *  2. Before a module finishes, the transaction it is about to sign gets the checks a site's payment gets without one:
 *     the requested outputs must be in it (the manager's verifyRequestedOutputsPresent), and what it takes from the
 *     wallet (outputs + fee - the inputs the site named itself: the manager's computeNetSpend) goes to
 *     ensureSpendingAuthorization as the instance has it, with every guard installed on it. Refused, or any check
 *     failing: the action is aborted on the base wallet and nothing is signed.
 * Buying from an outside listing ("p 1sat input <outpoint>") keeps working, behind the module's sheet and the pay sheet.
 *
 * An envelope payment taken at step 2 is held for the action (envelopes.ts ENVELOPE_HOLDS; review of rank 7, finding
 * 1): kept when the call finishes, given back when the action is confirmed aborted (a check after the envelope, or the
 * module's own finish, failed before anything was signed), and kept when the abort is refused (it may be on the
 * network). The module aborts some failures itself on the base wallet, so the gate watches the base wallet's aborts
 * of the actions it gated: a second abort would be refused and tell it nothing.
 *
 * The toolbox is pinned and patched (pnpm); this wraps the manager instance, as the other guards do, and leaves the
 * toolbox untouched. If the manager ever lacks a method the gate needs, every site action routed to a module is
 * refused instead of let through unchecked.
 */
import { P2PKH, PublicKey, Transaction } from '@bsv/sdk';
import { PERMISSION_SCHEME_IDS, parseOneInputLabel } from '@1sat/types';
import { noteModuleOutputs } from './spendRecipients';
import { APP_NAME } from '../mobile/storeBuild';
import { ENVELOPE_HOLDS, type EnvelopeHoldHooks } from './envelopes';

export const HELD_ASSET_REFUSAL = `A site can't name your wallet's own ordinals, tokens, names or locks for ${APP_NAME} to sign`;
export const MODULE_GATE_UNAVAILABLE = `${APP_NAME} couldn't check this payment, so it was refused`;

/** The asset schemes createAssetPermissionModules registers (1sat, opns, bsv21, lock): the modules that finish. */
const ASSET_SCHEMES = new Set<string>(PERMISSION_SCHEME_IDS);

/** @1sat/actions PENDING_RESOLVED_SPENDS_KEY (pipeline/spendTargets.js; not exported from the package root). */
const PENDING_RESOLVED_SPENDS = '__pendingResolvedSpends';

type Output = { lockingScript?: string; satoshis?: number; basket?: unknown; customInstructions?: unknown };
type CreateArgs = {
  labels?: unknown;
  inputs?: { outpoint?: unknown }[];
  outputs?: Output[];
  description?: unknown;
};
type ModuleRequest = { method: string; args: unknown; originator?: string };
type ModuleContext = { method: string; originator?: string };
type PModule = {
  onRequest(req: ModuleRequest): Promise<{ args: unknown }>;
  onResponse(res: unknown, ctx: ModuleContext): Promise<unknown>;
};
type SignableResult = { signableTransaction?: { tx?: number[]; reference?: string } };
type SpendArgs = { originator?: string; satoshis: number; lineItems?: unknown[]; reason?: string };
type Manager = {
  createAction?: (args: unknown, originator?: string) => Promise<unknown>;
  callCreateActionWithPModules?: (
    args: unknown,
    modules: Map<string, PModule>,
    originator?: string,
  ) => Promise<unknown>;
  verifyRequestedOutputsPresent?: (tx: Transaction, args: unknown) => Map<number, number>;
  computeNetSpend?: (
    tx: Transaction,
    args: unknown,
    inputDescriptions: Record<number, string>,
    outputDescriptions: Record<number, string>,
    resolved: Map<number, number>,
  ) => { netSpent: number; lineItems: unknown[] };
  ensureSpendingAuthorization?: (args: SpendArgs) => Promise<boolean>;
  maybeDecryptMetadata?: (ciphertext: string) => Promise<string>;
  underlying?: {
    abortAction?: (args: { reference: string }) => Promise<unknown>;
    getPublicKey?: (args: {
      protocolID: unknown;
      keyID: string;
      counterparty: string;
      forSelf: boolean;
    }) => Promise<{ publicKey: string }>;
  };
};

/** Pure: does a request name wallet-held assets for a module to load, or bring resolved spends of its own? */
export const namesHeldAssets = (args: unknown): boolean => {
  if (!args || typeof args !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(args, PENDING_RESOLVED_SPENDS)) return true;
  const labels = (args as CreateArgs).labels;
  return Array.isArray(labels) && labels.some((l) => typeof l === 'string' && parseOneInputLabel(l)?.kind === 'id');
};

/** Pure: would the manager hand this request to a permission module ("p " label or "p " output basket)? */
export const routesToModule = (args: unknown): boolean => {
  if (!args || typeof args !== 'object') return false;
  const a = args as CreateArgs;
  const labels = Array.isArray(a.labels) ? a.labels : [];
  const outputs = Array.isArray(a.outputs) ? a.outputs : [];
  return (
    labels.some((l) => typeof l === 'string' && l.startsWith('p ')) ||
    outputs.some((o) => typeof o?.basket === 'string' && o.basket.startsWith('p '))
  );
};

export function guardPModuleSpends<T extends object>(manager: T, deps: { adminOriginator: string }): T {
  const m = manager as T & Manager;
  const outside = (originator?: string) => originator !== deps.adminOriginator;
  const call = m.callCreateActionWithPModules;
  const able =
    typeof call === 'function' &&
    typeof m.verifyRequestedOutputsPresent === 'function' &&
    typeof m.computeNetSpend === 'function' &&
    typeof m.ensureSpendingAuthorization === 'function' &&
    typeof m.underlying?.abortAction === 'function';

  const create = m.createAction;
  if (typeof create === 'function')
    m.createAction = async (args: unknown, originator?: string) => {
      if (outside(originator)) {
        if (namesHeldAssets(args)) throw new Error(HELD_ASSET_REFUSAL);
        if (!able && routesToModule(args)) throw new Error(MODULE_GATE_UNAVAILABLE);
      }
      return create.call(manager, args, originator);
    };
  if (!able) return manager;

  // Aborts the base wallet confirms for actions this gate is watching (the module's own included).
  const watched = new Set<string>();
  const confirmedAborts = new Set<string>();
  const base = m.underlying!;
  const baseAbort = base.abortAction!;
  base.abortAction = async (args: { reference: string }) => {
    const r = await baseAbort.call(base, args);
    const reference = args?.reference;
    if ((r as { aborted?: unknown } | null)?.aborted === true && watched.has(reference)) confirmedAborts.add(reference);
    return r;
  };
  const envelopeHolds = () => (m as Record<symbol, unknown>)[ENVELOPE_HOLDS] as EnvelopeHoldHooks | undefined;
  /** The action failed after its payment was held: give it back only once the action is confirmed aborted. */
  const release = async (reference: string) => {
    const holds = envelopeHolds();
    if (!holds?.has(reference)) return;
    if (!confirmedAborts.has(reference)) await Promise.resolve(base.abortAction!({ reference })).catch(() => undefined);
    if (confirmedAborts.has(reference)) await holds.giveBack(reference);
    else holds.settle(reference);
  };

  const turn = inTurn();
  m.callCreateActionWithPModules = async (finalArgs: unknown, modules: Map<string, PModule>, originator?: string) =>
    modules instanceof Map && [...modules.keys()].some((k) => ASSET_SCHEMES.has(k))
      ? turn(String(originator), () => gatedCall(finalArgs, modules, originator))
      : call.call(manager, finalArgs, modules, originator);

  const gatedCall = async (finalArgs: unknown, modules: Map<string, PModule>, originator?: string) => {
    // Only the asset modules finish a transaction themselves. Others (the toolbox's own BRC-177 'nosend') hand the
    // signable transaction back to the manager's own spend check, so gating them would charge twice (review 16, F6).
    if (!outside(originator)) return call.call(manager, finalArgs, modules, originator);
    if (namesHeldAssets(finalArgs)) throw new Error(HELD_ASSET_REFUSAL);
    const asked = (finalArgs ?? {}) as CreateArgs;
    // The site's own request, copied NOW: the modules change `finalArgs` in place (review 16, F1: an OrdLock V2
    // purchase replaces its inputs with the wallet's front-funding coins first, which then counted as the site's money
    // and took the price off the pay sheet).
    const siteInputs = (Array.isArray(asked.inputs) ? asked.inputs : []).map((i) => ({ outpoint: i?.outpoint }));
    const siteOutputs = (Array.isArray(asked.outputs) ? asked.outputs : []).map((o) => outputKey(o));
    // What actually goes to the base wallet's createAction: the last module's transformed request.
    let sent: CreateArgs = asked;
    let gated = false;
    let held: string | undefined;

    const gate = async (res: SignableResult) => {
      const { tx: atomic, reference } = res.signableTransaction ?? {};
      try {
        if (!atomic || !reference) throw new Error(MODULE_GATE_UNAVAILABLE);
        const tx = Transaction.fromAtomicBEEF(Array.from(atomic));
        // Storage built what was asked for (the same check the manager makes without a module).
        const resolved = m.verifyRequestedOutputsPresent!(tx, sent);
        // Only inputs the site named itself count as its own money; anything a module added is the wallet's.
        const { netSpent: gross, lineItems } = m.computeNetSpend!(
          tx,
          { inputs: siteInputs, outputs: sent.outputs ?? [] },
          {},
          {},
          resolved,
        );
        // Less what a module adds that comes straight back to this wallet (an OrdLock purchase's funding cushion).
        const netSpent = gross - (await returnedToWallet(m, siteOutputs, sent.outputs ?? []));
        // The sheet lists what the module really sends (these are the line items below), not what the site asked
        // for (spendRecipients.ts; review of 0xrard, 6 Nov 2026).
        noteModuleOutputs(originator, sent.outputs ?? []);
        if (netSpent > 0) {
          const reason = await plainDescription(m, asked.description);
          // An envelope payment is held for this action. No await between binding it and the spend check.
          held = reference;
          watched.add(reference);
          envelopeHolds()?.bind(reference, String(originator ?? ''), sent.outputs ?? []);
          const ok = await m.ensureSpendingAuthorization!({ originator, satoshis: netSpent, lineItems, reason });
          if (!ok) throw new Error('This payment was not approved');
        }
      } catch (err) {
        if (reference) await Promise.resolve(m.underlying!.abortAction!({ reference })).catch(() => undefined);
        throw err;
      }
    };

    const gatedModules = new Map<string, PModule>();
    for (const [scheme, mod] of modules)
      gatedModules.set(
        scheme,
        !ASSET_SCHEMES.has(scheme)
          ? mod
          : {
              onRequest: async (req) => {
                const r = await mod.onRequest(req);
                if (req.method === 'createAction' && r?.args && typeof r.args === 'object') sent = r.args as CreateArgs;
                return r;
              },
              onResponse: async (res, ctx) => {
                // The first module to see the signable transaction is the one that would finish it: gate it there, once.
                if (ctx?.method === 'createAction' && !gated && (res as SignableResult)?.signableTransaction) {
                  gated = true;
                  await gate(res as SignableResult);
                }
                return mod.onResponse(res, ctx);
              },
            },
      );
    try {
      const r = await call.call(manager, finalArgs, gatedModules, originator);
      if (held) envelopeHolds()?.settle(held); // finished: the payment is made
      return r;
    } catch (e) {
      if (held) await release(held);
      throw e;
    } finally {
      if (held) {
        watched.delete(held);
        confirmedAborts.delete(held);
      }
    }
  };
  return manager;
}

/**
 * One at a time for each caller. The module remembers what it is about to sign by the caller's name alone
 * (@1sat/permission-module handlers.js pendingByOriginator), so a second action of the same site begun before the first
 * had finished would be signed with the first one's records, or the first with the second's. The site-action lock lets
 * go after a few minutes; this doesn't.
 */
const inTurn = () => {
  const tails = new Map<string, Promise<unknown>>();
  return <R>(who: string, run: () => Promise<R>): Promise<R> => {
    const mine = (tails.get(who) ?? Promise.resolve()).then(run);
    const tail = mine.catch(() => undefined).then(() => void (tails.get(who) === tail && tails.delete(who)));
    tails.set(who, tail);
    return mine;
  };
};

const outputKey = (o: Output | undefined) => `${String(o?.lockingScript ?? '').toLowerCase()}:${Number(o?.satoshis)}`;

/**
 * Satoshis in outputs a module ADDED (not in the site's own request) that pay the wallet itself: the output's record names
 * a key, and the base wallet derives exactly that P2PKH from it. Anything else (a site output a module re-sealed, an
 * output to someone else) stays counted as spent.
 */
async function returnedToWallet(m: Manager, siteOutputs: string[], sent: Output[]): Promise<number> {
  const unmatched = [...siteOutputs];
  let back = 0;
  for (const o of sent) {
    const at = unmatched.indexOf(outputKey(o));
    if (at !== -1) {
      unmatched.splice(at, 1);
      continue;
    }
    if (!o?.basket || typeof o.customInstructions !== 'string' || typeof m.underlying?.getPublicKey !== 'function')
      continue;
    try {
      const rec = JSON.parse(o.customInstructions) as { protocolID?: unknown; keyID?: unknown; counterparty?: unknown };
      if (!Array.isArray(rec.protocolID) || typeof rec.keyID !== 'string') continue;
      const { publicKey } = await m.underlying.getPublicKey({
        protocolID: rec.protocolID,
        keyID: rec.keyID,
        counterparty: typeof rec.counterparty === 'string' ? rec.counterparty : 'self',
        forSelf: true,
      });
      const mine = new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex();
      if (String(o.lockingScript ?? '').toLowerCase() === mine && Number.isSafeInteger(o.satoshis))
        back += o.satoshis as number;
    } catch {
      // not provably the wallet's: counted as spent
    }
  }
  return back;
}

/** The site's description for the sheet: the manager encrypts it in place before the modules run. */
async function plainDescription(m: Manager, description: unknown): Promise<string | undefined> {
  if (typeof description !== 'string') return undefined;
  if (typeof m.maybeDecryptMetadata !== 'function') return description;
  // The manager's own decrypt answers the input unchanged when it isn't its ciphertext.
  return m.maybeDecryptMetadata(description).catch(() => description);
}
