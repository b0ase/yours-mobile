import { PublicKey, Utils } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { BchatClient, ChatApiError, defaultHttp, needsHandle, saveSession, type Http } from '../chat/api';
import { isNative } from '../native';
import { identityKeyOf } from '../kyc/kycWallet';
import { walletSigner } from '../chat/signer';
import {
  collectPaymailInbox,
  deletePaymail,
  lookupPaymailState,
  paymailEnabled,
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
 * Server side, both signed by this account's identity key, in this order:
 *   1. bChat / bit-sign: POST /api/bitsign/account/delete with a BRC-3 signature over
 *      accountDeleteMessage (must match bit-sign src/lib/store-safety.ts). It is the only one that can refuse, so it is
 *      asked first: when it does, nothing else has been touched;
 *   2. the saved copy of the user's accounts, if this is the main account (accountSync/engine.ts);
 *   3. the paymail (pay.bwallet.space): inbox collected first, then alias + inbox deleted.
 * Every step can be run again: one that is done already has nothing left to do. Then this account's local data. Removing the account (or the whole wallet) from the device is
 * the caller's last step (DeleteAccountScreen).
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

export type DeleteStep = 'bchat' | 'copy' | 'paymail' | 'local';
export type DeleteResult = {
  paymail: string | null;
  bchatHandle: string | null;
  /** Server-side records kept or needing a person (bit-sign `retained`), for the summary. */
  notes: string[];
};

/**
 * "Choose your handle first" = this wallet has no bChat account: it never made one, or it is deleted already (Try again).
 * Nothing to delete there.
 */
const noBchatAccount = (e: unknown) =>
  !!needsHandle(e) || (e instanceof ChatApiError && e.status === 401 && /handle/i.test(e.message));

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

const sentence = (e: unknown) => {
  const m = (e instanceof Error ? e.message : String(e)).trim();
  return /[.!?]$/.test(m) ? m : `${m}.`;
};

/**
 * Ask bChat / bit-sign to delete this wallet's account there. Null: there is none. Throws MajorityHolderAsk, or
 * DeleteStopped with the server's own words.
 */
export const deleteOnServer = async (
  ctx: OneSatContext,
  identityKey: string,
  majorityOk: boolean,
  http: Http = defaultHttp(isNative),
): Promise<{ handle: string; note?: string } | null> => {
  // ⚠ Always a FRESH sign-in with this account's key, never the saved session: on a phone with several accounts the
  // saved session may be another account's, and the server deletes the handle the session names.
  // ⚠ Only who this wallet is: offering a name here would make a new account when the old one is already deleted.
  const { address, sign } = walletSigner(ctx);
  const client = new BchatClient(http, null);
  let asked = false;
  try {
    const session = await client.signIn({ address, sign });
    const handle = normHandle(session.handle ?? '');
    if (!handle) throw new Error('Not signed in to bChat.');
    const timestamp = new Date().toISOString();
    const { signature } = await ctx.wallet.createSignature({
      data: Utils.toArray(accountDeleteMessage(handle, identityKey, timestamp), 'utf8'),
      protocolID: ACCOUNT_DELETE_PROTOCOL,
      keyID: ACCOUNT_DELETE_KEY_ID,
      counterparty: 'anyone',
    });
    asked = true;
    const r = await client.deleteAccount({
      identity_key: identityKey,
      timestamp,
      signature: Utils.toHex(signature),
      confirm: 'DELETE',
      ...(majorityOk ? { majority_ok: true as const } : {}),
    });
    return { handle, ...(r.status === 'partial' && r.note ? { note: r.note } : {}) };
  } catch (e) {
    if (!asked) {
      if (noBchatAccount(e)) return null;
      throw new DeleteStopped(`${sentence(e)} Nothing was deleted.`);
    }
    const status = e instanceof ChatApiError ? e.status : 0;
    if (
      status === 409 &&
      (e as ChatApiError).data &&
      (e as { data: { code?: unknown } }).data.code === 'majority_holder'
    )
      throw new MajorityHolderAsk((e as Error).message);
    // 503 and every refusal say themselves that nothing (else) was deleted. No answer, or a crash, says nothing.
    if (status === 0 || (status >= 500 && status !== 503))
      throw new DeleteStopped(
        `bChat didn’t say whether your account there was deleted, so it may have been. ${sentence(e)} Your paymail hasn’t been touched.`,
        true,
      );
    throw new DeleteStopped(`${sentence(e)} Your paymail hasn’t been touched.`);
  }
};

/**
 * Delete this wallet's paymail: the name of it, or null when it had none. Safe to run again. Throws when it wasn't deleted.
 * Anything waiting in the inbox comes into the wallet first; if that can't be done the paymail stays, because deleting it
 * would strand the payment.
 */
export const removePaymail = async (d: {
  lookup: () => Promise<PaymailLookup>;
  collect: () => Promise<{ left: number }>;
  remove: () => Promise<{ alias: string | null }>;
}): Promise<string | null> => {
  const has = await d.lookup();
  // 'unknown' is asked for anyway: deleting nothing does no harm, and skipping it would call a paymail deleted that isn't.
  if (has.state === 'none') return null;
  const { left } = await d.collect().catch((e) => {
    throw new Error(`Payments waiting there couldn’t be collected first. ${sentence(e)}`);
  });
  if (left)
    throw new Error(
      left === 1
        ? 'A payment sent to it hasn’t reached this wallet yet.'
        : `${left} payments sent to it haven’t reached this wallet yet.`,
    );
  const { alias } = await d.remove();
  return has.state === 'name' ? has.paymail : alias;
};

/** The order, and what is said when it stops half way. The server is asked before anything is deleted. */
export const runDeleteSteps = async (d: {
  server: () => Promise<{ handle: string; note?: string } | null>;
  savedCopy?: () => Promise<unknown>;
  paymail: () => Promise<string | null>;
  onStep?: (s: DeleteStep) => void;
}): Promise<{ paymail: string | null; bchatHandle: string | null; note?: string }> => {
  d.onStep?.('bchat');
  const server = await d.server();
  const done = server ? 'Your bChat account is deleted, but ' : '';
  const then = async <T>(step: DeleteStep, what: string, run: () => Promise<T>): Promise<T> => {
    d.onStep?.(step);
    try {
      return await run();
    } catch (e) {
      const text = `${done}${what} ${sentence(e)}`;
      throw new DeleteStopped(text[0].toUpperCase() + text.slice(1));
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
    /** An earlier try stopped with DeleteStopped.unsure. */
    unsureBefore?: boolean;
  } = {},
): Promise<DeleteResult> => {
  const f: Fetch = opts.f ?? ((u, i) => fetch(u, i));
  const identityKey = await identityKeyOf(ctx);
  const { paymail, bchatHandle, note } = await runDeleteSteps({
    server: () => deleteOnServer(ctx, identityKey, opts.majorityOk === true, opts.http),
    savedCopy: opts.savedCopy,
    paymail: async () =>
      paymailEnabled()
        ? removePaymail({
            lookup: () => lookupPaymailState(f, identityKey),
            collect: () =>
              collectPaymailInbox(f, ctx.wallet, async (txid) =>
                ctx.services ? (await ctx.services.getBeefForTxid(txid)).toBinary() : undefined,
              ),
            remove: () => deletePaymail(f, ctx.wallet),
          })
        : null,
    onStep: opts.onStep,
  });
  const notes = note ? [note] : [];
  if (opts.unsureBefore && !bchatHandle)
    notes.push(
      `An earlier try got no clear answer from bChat. If anything of yours is still there, email ${SUPPORT_EMAIL}.`,
    );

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
