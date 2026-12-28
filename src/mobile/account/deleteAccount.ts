import { PublicKey, Utils } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { BchatClient, ChatApiError, defaultHttp, saveSession, type ChatSession, type Http } from '../chat/api';
import { leaveSignInPause, pauseSignIn } from '../chat/signInPause';
import { isNative } from '../native';
import { identityKeyOf } from '../kyc/kycWallet';
import { walletSigner } from '../chat/signer';
import {
  collectPaymailInbox,
  deletePaymail,
  lookupPaymailState,
  paymailEnabled,
  PaymailUnsure,
  PaymailWaiting,
  type AgreedLoss,
  type PaymailLookup,
} from '../names/paymail';
import type { Fetch } from '../names/names';
import { clearConsents } from '../agent/consent';
import { clearUgcLocal, normHandle, SUPPORT_EMAIL } from '../ugc/ugc';
import { clearHelpDeskUnpin } from '../chat/helpDeskPin';
import { bsvLockScanKeys } from '../locks/lockFinder';
import { vouchersKey } from '../vouchers/api';
import { settleWithin, within } from '../../utils/settleWithin';
import { CLOSE_FOR_RELOAD_CAP_MS } from './closeForReload';

/**
 * Settings › Delete account (Apple 5.1.1(v); Google Play account deletion).
 *
 * Signed by this account's identity key, in this order:
 *   1. payments waiting at the paymail are collected, until the inbox is empty. One that can't be stops everything
 *      (PaymentsWaiting) unless the owner says to go on without it;
 *   2. bChat / bit-sign: POST /api/bitsign/account/delete with a BRC-3 signature over accountDeleteMessage (must match
 *      bit-sign src/lib/store-safety.ts). It can refuse, so nothing is deleted before it is asked;
 *   3. the saved copy of the user's accounts, if this is the main account (accountSync/engine.ts);
 *   4. the paymail (pay.bwallet.space): collected once more, then its names and inbox deleted. ⚠ Always after bChat: an
 *      account bChat knows only through this paymail can't be found once the paymail is gone.
 * Every step can be run again: one that is done already has nothing left to do. Then this account's local data. Removing
 * the account (or the whole wallet) from the device is the caller's last step (DeleteAccountScreen).
 *
 * bChat sign-in is paused from the start (chat/signInPause.ts); the caller says when the owner leaves (leaveDelete).
 *
 * On-chain data (transactions, tokens, inscriptions, posts) cannot be deleted by anyone.
 */

export const ACCOUNT_DELETE_PROTOCOL: [2, string] = [2, 'bitsign account delete'];
export const ACCOUNT_DELETE_KEY_ID = '1';

export const accountDeleteMessage = (handle: string, identityKey: string, timestamp: string) =>
  `bit-sign delete account\nhandle:${handle}\nidentity_key:${identityKey}\ntimestamp:${timestamp}`;

/** What the user must type to confirm: their $handle, or DELETE. Case and `$` are ignored. */
export const confirmMatches = (typed: string, handle: string | null) => {
  const t = typed.trim();
  if (t === 'DELETE') return true;
  return !!handle && normHandle(t) === normHandle(handle) && normHandle(t) !== '';
};

export type DeleteStep = 'payments' | 'bchat' | 'copy' | 'paymail' | 'local';
export type DeleteResult = {
  paymail: string | null;
  bchatHandle: string | null;
  /** Server-side records kept or needing a person (bit-sign `retained`), for the summary. */
  notes: string[];
};

/** How far an earlier try got: bChat's part is done, or it gave no clear answer. Kept here, so closing the app loses neither. */
export type DeleteProgress = 'done' | 'unsure' | null;
const progressKey = (identityKey: string) => `bwallet.delete.progress.${identityKey}`;
export const deleteProgress = (identityKey: string): DeleteProgress => {
  try {
    const p = localStorage.getItem(progressKey(identityKey));
    return p === 'done' || p === 'unsure' ? p : null;
  } catch {
    return null;
  }
};
const saveProgress = (identityKey: string, p: DeleteProgress) => {
  try {
    if (p) localStorage.setItem(progressKey(identityKey), p);
    else localStorage.removeItem(progressKey(identityKey));
  } catch {
    /* storage unavailable */
  }
};
/** What to say when a try stops before it deleted anything itself. */
const nothing = (p: DeleteProgress) => (p ? 'Nothing more was deleted.' : 'Nothing was deleted.');

/** It stopped. The message says what was deleted before that and what wasn't. */
export class DeleteStopped extends Error {
  constructor(
    message: string,
    /** The server gave no clear answer, so the bChat account may be gone. */
    readonly unsure = false,
  ) {
    super(message);
  }
}
/**
 * The server wants a plain yes first: this account holds more than half of the shares on a company's register. The
 * message is the server's own. Nothing was deleted. Ask, and call again with `majorityOk` only if they agree.
 */
export class MajorityHolderAsk extends Error {}
/**
 * Payments sent to this wallet haven't reached it. Try again later, or call again with `lose: agree` only if the owner
 * says to delete anyway: they may lose what the message shows them, and nothing else.
 */
export class PaymentsWaiting extends Error {
  constructor(
    message: string,
    readonly count: number,
    /** Null: too many to agree to; there is only trying again. */
    readonly agree: AgreedLoss | null,
  ) {
    super(message);
  }
}
/** A step that can't tell whether it was done. */
class StepUnsure extends Error {}

const bsv = (satoshis: number) => `${(satoshis / 1e8).toFixed(8).replace(/\.?0+$/, '')} BSV`;
const waitingText = (waiting: number, satoshis: number) =>
  `${
    waiting === 1
      ? `A payment of ${bsv(satoshis)} hasn’t reached this wallet yet.`
      : `${waiting} payments, ${bsv(satoshis)} in all, haven’t reached this wallet yet.`
  } Try again in a few minutes.`;

const sentence = (e: unknown) => {
  const m = (e instanceof Error ? e.message : String(e)).trim();
  return /[.!?]$/.test(m) ? m : `${m}.`;
};

/** The session of a try that stopped part way: bChat may have ended this wallet's sign-in already. In memory only. */
const kept = new Map<string, ChatSession>();

/**
 * Ask bChat / bit-sign to delete this wallet's account there. Null: there is none this wallet can open. Throws MajorityHolderAsk, or
 * DeleteStopped with the server's own words.
 */
export const deleteOnServer = async (
  ctx: OneSatContext,
  identityKey: string,
  o: {
    majorityOk?: boolean;
    progress?: DeleteProgress;
    http?: Http;
    /** Called right before the request goes: from then on, only a clear answer says what happened. */
    beforeAsking?: () => void;
  } = {},
): Promise<{ handle: string; note?: string } | null> => {
  const http = o.http ?? defaultHttp(isNative);
  const ask = async (session: ChatSession) => {
    const client = new BchatClient(http, session);
    const handle = normHandle(session.handle ?? '');
    const timestamp = new Date().toISOString();
    const { signature } = await ctx.wallet.createSignature({
      data: Utils.toArray(accountDeleteMessage(handle, identityKey, timestamp), 'utf8'),
      protocolID: ACCOUNT_DELETE_PROTOCOL,
      keyID: ACCOUNT_DELETE_KEY_ID,
      counterparty: 'anyone',
    });
    o.beforeAsking?.();
    const r = await client.deleteAccount({
      identity_key: identityKey,
      timestamp,
      signature: Utils.toHex(signature),
      confirm: 'DELETE',
      ...(o.majorityOk ? { majority_ok: true as const } : {}),
    });
    return { handle, ...(r.status === 'partial' && r.note ? { note: r.note } : {}) };
  };
  const refused = (e: unknown): Error => {
    const { status, data } = e instanceof ChatApiError ? e : { status: 0, data: null };
    const code = (data as { code?: unknown } | null)?.code;
    if (status === 409 && code === 'majority_holder') return new MajorityHolderAsk((e as Error).message);
    // A refusal, or a register that couldn't be updated: nothing was deleted, and the server says so itself. A crash, no
    // answer or any other 503 may have come part of the way through.
    if (status === 0 || (status >= 500 && code !== 'register_not_updated'))
      return new DeleteStopped(
        `bChat didn’t say whether your account there was deleted, so it may have been. ${sentence(e)} Your paymail hasn’t been touched.`,
        true,
      );
    return new DeleteStopped(`${sentence(e)} Your paymail hasn’t been touched.`);
  };

  const stopped = (e: unknown, session: ChatSession) => {
    const error = refused(e);
    if (error instanceof DeleteStopped && error.unsure) kept.set(identityKey, session);
    return error;
  };

  const before = kept.get(identityKey);
  kept.delete(identityKey);
  if (before) {
    try {
      return await ask(before);
    } catch (e) {
      // Ended since: find out below whether there is still an account.
      if (!(e instanceof ChatApiError && e.status === 401)) throw stopped(e, before);
    }
  }
  // ⚠ Always a FRESH sign-in with this account's key, never the saved session: on a phone with several accounts the
  // saved session may be another account's, and the server deletes the handle the session names.
  let session: ChatSession | null;
  try {
    const { address, sign, identityProof } = walletSigner(ctx);
    session = await new BchatClient(http, null).signInExisting({ address, sign, identityProof: identityProof! });
  } catch (e) {
    throw new DeleteStopped(`${sentence(e)} ${nothing(o.progress ?? null)}`);
  }
  if (!session) return null;
  try {
    return await ask(session);
  } catch (e) {
    throw stopped(e, session);
  }
};

type Collected = { collected: number; left: string[]; leftSatoshis: number };

/** Collect until the inbox is empty (it lists 50 at a time). What is left is what couldn't be taken in. */
export const collectAll = async (
  collect: () => Promise<Collected>,
): Promise<{ references: string[]; satoshis: number }> => {
  for (let round = 0; round < 100; round++) {
    const r = await collect();
    if (!r.collected) return { references: r.left, satoshis: r.leftSatoshis };
  }
  throw new Error('Payments are still coming in.');
};

/** This wallet's paymail, as the steps use it. */
export type PaymailDeps = {
  lookup: () => Promise<PaymailLookup>;
  collect: () => Promise<Collected>;
  remove: (agreed?: AgreedLoss) => Promise<{ alias: string | null }>;
};

/**
 * Bring in everything waiting at the paymail. Throws PaymentsWaiting for what can't be, unless every one of those is a
 * payment the owner agreed to give up. Resolves what the look-up said; only a definite "none" is skipped.
 */
export const collectPayments = async (d: PaymailDeps, lose?: AgreedLoss): Promise<PaymailLookup> => {
  const has = await d.lookup();
  if (has.state === 'none') return has;
  const { references, satoshis } = await collectAll(d.collect).catch((e) => {
    throw new Error(`Payments waiting for you couldn’t be collected. ${sentence(e)}`);
  });
  if (references.some((r) => !lose?.references.includes(r))) {
    const text = waitingText(references.length, satoshis);
    throw new PaymentsWaiting(text, references.length, { satoshis, references });
  }
  return has;
};

/**
 * Delete this wallet's paymail: the name of it, or null when it had none. Safe to run again. Throws when it wasn't
 * deleted: PaymentsWaiting when it is because of payments, StepUnsure when nobody can tell.
 */
export const removePaymail = async (d: PaymailDeps, lose?: AgreedLoss): Promise<string | null> => {
  const has = await collectPayments(d, lose);
  if (has.state === 'none') return null;
  try {
    const { alias } = await d.remove(lose);
    return has.state === 'name' ? has.paymail : alias;
  } catch (e) {
    if (e instanceof PaymailUnsure) throw new StepUnsure(e.message);
    if (!(e instanceof PaymailWaiting)) throw e;
    throw new PaymentsWaiting(waitingText(e.waiting, e.satoshis), e.waiting, e.agree);
  }
};

/** The order, and what is said when it stops half way. Nothing is deleted before the server is asked. */
export const runDeleteSteps = async (d: {
  /** What an earlier try did. */
  progress?: DeleteProgress;
  payments: () => Promise<unknown>;
  server: () => Promise<{ handle: string; note?: string } | null>;
  savedCopy?: () => Promise<unknown>;
  paymail: () => Promise<string | null>;
  onStep?: (s: DeleteStep) => void;
}): Promise<{ paymail: string | null; bchatHandle: string | null; note?: string }> => {
  d.onStep?.('payments');
  try {
    await d.payments();
  } catch (e) {
    const text = `${sentence(e)} ${nothing(d.progress ?? null)}`;
    throw e instanceof PaymentsWaiting ? new PaymentsWaiting(text, e.count, e.agree) : new DeleteStopped(text);
  }
  d.onStep?.('bchat');
  const server = await d.server();
  const gone = !!server || d.progress === 'done';
  const then = async <T>(step: DeleteStep, isnt: string, run: () => Promise<T>): Promise<T> => {
    d.onStep?.(step);
    try {
      return await run();
    } catch (e) {
      const what = e instanceof StepUnsure ? 'your paymail may not be.' : isnt;
      const text = `${gone ? 'Your bChat account is deleted, but ' : ''}${what} ${sentence(e)}`;
      const full = text[0].toUpperCase() + text.slice(1);
      throw e instanceof PaymentsWaiting ? new PaymentsWaiting(full, e.count, e.agree) : new DeleteStopped(full);
    }
  };
  if (d.savedCopy) await then('copy', 'the saved copy of your accounts and your paymail aren’t yet.', d.savedCopy);
  const paymail = await then('paymail', 'your paymail isn’t yet.', d.paymail);
  return { paymail, bchatHandle: server?.handle ?? null, note: server?.note };
};

/** The account's identity address (what the lock-scan flags are keyed by), or '' for a malformed key. */
const addressOf = (identityKey: string) => {
  try {
    return PublicKey.fromString(identityKey).toAddress();
  } catch {
    return '';
  }
};

/**
 * Local keys this module clears for the account (the session, KYC copies, consents, blocks), and the lock-scan flags:
 * importing the same 12 words again must scan for its locks again (review 21 L3).
 */
export const localKeysFor = (identityKey: string) => {
  const address = addressOf(identityKey);
  return [
    `bwallet.kyc.summary.${identityKey}`,
    `bwallet.kyc.investor.${identityKey}`,
    `bwallet.kyc.audit.${identityKey}`,
    ...(address ? [...bsvLockScanKeys(address), `bwx.tokenLocks.scanned.${address}`, vouchersKey(address)] : []),
  ];
};

export const deleteAccount = async (
  ctx: OneSatContext,
  opts: {
    f?: Fetch;
    http?: Http;
    onStep?: (s: DeleteStep) => void;
    /** Delete the saved copy of the user's accounts, if this account keeps one. Its errors are shown as they are. */
    savedCopy?: () => Promise<unknown>;
    /** They were asked (MajorityHolderAsk) and agreed. */
    majorityOk?: boolean;
    /** They were shown these payments (PaymentsWaiting.agree) and said to delete anyway. */
    lose?: AgreedLoss;
  } = {},
): Promise<DeleteResult> => {
  const f: Fetch = opts.f ?? ((u, i) => fetch(u, i));
  const identityKey = await identityKeyOf(ctx);
  const address = addressOf(identityKey);
  const progress = deleteProgress(identityKey);
  pauseSignIn(address, progress === 'done');
  const paymailDeps: PaymailDeps = {
    lookup: async () => (paymailEnabled() ? lookupPaymailState(f, identityKey) : { state: 'none' }),
    collect: () =>
      collectPaymailInbox(f, ctx.wallet, async (txid) =>
        ctx.services ? (await ctx.services.getBeefForTxid(txid)).toBinary() : undefined,
      ),
    remove: (agreed) => deletePaymail(f, ctx.wallet, agreed),
  };
  const { paymail, bchatHandle, note } = await runDeleteSteps({
    progress,
    payments: () => collectPayments(paymailDeps, opts.lose),
    server: async () => {
      try {
        const r = await deleteOnServer(ctx, identityKey, {
          majorityOk: opts.majorityOk,
          progress,
          http: opts.http,
          // Saved before it is sent, so closing the app at that moment doesn't lose it.
          beforeAsking: () => saveProgress(identityKey, 'unsure'),
        });
        if (r) {
          pauseSignIn(address, true); // now, not when the screen is left: the app may be closed before that
          saveProgress(identityKey, 'done');
        }
        return r;
      } catch (e) {
        // Only a clear refusal takes it back.
        if (!(e instanceof DeleteStopped && e.unsure)) saveProgress(identityKey, progress);
        throw e;
      }
    },
    savedCopy: opts.savedCopy,
    paymail: () => removePaymail(paymailDeps, opts.lose),
    onStep: opts.onStep,
  });
  const notes = note ? [note] : [];
  if (!bchatHandle && !progress)
    notes.push('bChat has no account this wallet can open, so there was nothing to delete there.');
  if (deleteProgress(identityKey) === 'unsure')
    notes.push(
      `An earlier try got no clear answer from bChat. If anything of yours is still there, email ${SUPPORT_EMAIL}.`,
    );
  saveProgress(identityKey, null);
  pauseSignIn(address);

  // This account's local data.
  opts.onStep?.('local');
  saveSession(null);
  clearConsents();
  clearUgcLocal();
  clearHelpDeskUnpin();
  for (const k of localKeysFor(identityKey)) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* storage unavailable */
    }
  }
  return { paymail, bchatHandle, notes };
};

/**
 * The owner left the delete screen. bChat sign-in works again, unless the bChat account is gone and the paymail isn't: a
 * sign-in then would make a new account under its name.
 */
export const leaveDelete = (identityKey: string | null) =>
  leaveSignInPause(identityKey && addressOf(identityKey), !!identityKey && deleteProgress(identityKey) === 'done');

/** Longest each step of "Remove it from this phone" may take before the screen shows an error and Try again. */
export const REMOVE_STEP_CAP_MS = 15_000;

/**
 * Which account Delete account removes, and the one the phone switches to: pinned once, when the server-side delete
 * succeeds, and never re-derived from the selection (key-wipe review of 04f9513b, H1: after the switch to B, a Try
 * again that re-read "current" would have switched back to A and forgotten B, or wiped the whole wallet).
 */
export type RemoveTarget = { deleted?: string; next?: string };

/** Identity addresses of the real accounts in a fresh read of storage.local `accounts` (isRealAccount's test). */
const realAccounts = (accounts: Record<string, unknown>) =>
  Object.entries(accounts)
    .filter(([, a]) => !!(a as { addresses?: { identityAddress?: string } } | null)?.addresses?.identityAddress)
    .map(([id]) => id);

/**
 * The last step of Delete account: take the pinned account off the phone, or the whole wallet when a fresh read shows
 * no other real account, then start again from the reload. Safe to run again (Try again): each step checks storage
 * first. Switch and forget are capped; the wipe has no outer cap, since its own steps are capped (forgot/wipe.ts
 * WIPE_CAPS) and an outer one shorter than their sum would abandon a slow wipe that a Try again then runs twice (M2).
 * Every failure is thrown, so the button ends in the reload or an error with Try again (5.2.61 build 155: it did
 * nothing).
 */
export const removeFromDevice = async (d: {
  target: RemoveTarget;
  /** A fresh read of storage.local `accounts` (not the page's cached copy). */
  readAccounts: () => Promise<Record<string, unknown>>;
  /** Select `address` for the reload. */
  select: (address: string) => Promise<void>;
  /** Close the wallet in this page, so no background writer saves the account back after it is forgotten (M1). */
  closeWallet?: () => unknown;
  /** Remove the account (its encrypted keys) from storage. */
  forget: (address: string) => Promise<void>;
  /** Best effort: the account's local caches. */
  dropCaches?: (address: string) => void;
  /** The whole wallet off this device (forgot/wipe.ts); throws if any key may remain. */
  wipeWallet: () => Promise<void>;
  /** Close the wallet and reload (the welcome screen, or the other account). */
  reload: () => unknown;
  capMs?: number;
}) => {
  const cap = d.capMs ?? REMOVE_STEP_CAP_MS;
  const { deleted } = d.target;
  const read = () => within(d.readAccounts, cap, 'Reading the accounts on this phone');
  const accounts = await read();
  const others = realAccounts(accounts).filter((id) => id !== deleted);
  if (others.length === 0) {
    await d.wipeWallet();
    return void (await d.reload());
  }
  if (!deleted) throw new Error("Couldn't tell which account to remove, so nothing was removed.");
  const next = d.target.next && others.includes(d.target.next) ? d.target.next : others[0];
  await within(() => d.select(next), cap, 'Switching to your other account');
  if (deleted in accounts) {
    if (d.closeWallet) await settleWithin(d.closeWallet, CLOSE_FOR_RELOAD_CAP_MS);
    await within(() => d.forget(deleted), cap, 'Removing this account');
    if (deleted in (await read())) throw new Error('This account is still on this phone.');
  }
  try {
    d.dropCaches?.(deleted);
  } catch {
    /* best effort */
  }
  await d.reload();
};
