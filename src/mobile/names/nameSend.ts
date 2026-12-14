import type { WalletInterface } from '@bsv/sdk';
import { parseRecipient, resolveRecipient, type Fetch } from './names';
import { acceptHandover, cancelRelease, listPaymails, releaseName, type Handover } from './paymail';
import { handoverKey } from '../settings/handoverKey';
import { shortKey } from './pubkeyRecipient';
import { announceNamesChanged, forgetSent, keyLabel, rememberSent, type KV } from './nameOffers';
import { APP_NAME } from '../storeBuild';

/**
 * Send, cancel and accept a name (docs/NAME-BINDINGS.md "Handovers"): the one place the names list, Settings ›
 * Identity and the accept sheet go through, so the wallet's memory (nameOffers.ts) always follows what was signed.
 */

type Signer = Pick<WalletInterface, 'getPublicKey' | 'createSignature'>;

/** One of this device's other accounts (the "Your other accounts" chips). */
export type OwnAccount = { name: string; key: string };
/** Who a name goes to: their identity key and how they are shown (their paymail when it can be found). */
export type SendTarget = { key: string; label: string };

type AccountLike = {
  name?: string;
  addresses?: { identityAddress?: string };
  pubKeys?: { identityPubKey?: string };
};

/** This device's accounts other than the open one, so moving a name between your own accounts needs no pasted key. */
export const otherAccounts = (all: readonly AccountLike[], currentIdentityAddress?: string): OwnAccount[] =>
  all
    .filter((a) => a?.addresses?.identityAddress !== currentIdentityAddress && a?.pubKeys?.identityPubKey)
    .map((a) => {
      const key = String(a.pubKeys?.identityPubKey).toLowerCase();
      return { name: a.name || shortKey(key), key };
    });

const KEY_RE = /^0[23][0-9a-f]{64}$/i;

// The store edition is called bWallet: name the app from APP_NAME (store-bundle-check refuses a literal bWalletX).
export const NOT_BWALLETX = `Names can only be sent to a ${APP_NAME} wallet. Enter their $name or identity key.`;
export const NOT_TO_SELF = 'That is this wallet. Choose another wallet.';

/**
 * Resolve what the sender typed ($name, name@domain or an identity key, or a tapped account chip) to a wallet key and
 * a label for the confirm step. Outside paymails are refused: only a bWalletX wallet can sign to accept a name.
 */
export const sendTarget = async (
  f: Fetch,
  input: string,
  me: string,
  accounts: readonly OwnAccount[] = [],
): Promise<SendTarget> => {
  const s = input.trim();
  let key: string;
  let typed: string | undefined;
  if (KEY_RE.test(s)) key = s.toLowerCase();
  else {
    const r = await resolveRecipient(f, parseRecipient(s));
    if (r.external) throw new Error(NOT_BWALLETX);
    key = handoverKey(r).toLowerCase();
    if (r.targetKind === 'paymail') typed = r.target;
  }
  if (key === me.toLowerCase()) throw new Error(NOT_TO_SELF);
  const account = accounts.find((a) => a.key.toLowerCase() === key)?.name;
  if (typed) return { key, label: typed };
  const names = await listPaymails(f, key).catch(() => null);
  return { key, label: keyLabel(key, { names, account }) };
};

/** The paymail server's refusals, in plain words (no "handover", "release" or "seq" on screen). */
const PLAIN: [RegExp, string][] = [
  [/no handover of that name/i, 'This name is no longer on offer. The sender may have cancelled.'],
  [/changed hands since the release/i, 'This name has moved since it was sent.'],
  [/only the wallet the name points to/i, 'Only the wallet that holds this name can send it.'],
  [/seq must go up/i, 'This name changed a moment ago. Try again.'],
];
export const plainNameError = (e: unknown): Error => {
  const m = e instanceof Error ? e.message : String(e ?? '');
  const hit = PLAIN.find(([re]) => re.test(m));
  return new Error(hit ? hit[1] : m || 'That did not work. Try again.');
};
const plainly = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (e) {
    throw plainNameError(e);
  }
};

/** Sign the release and remember the send, so the name shows "waiting for them to accept" with Cancel. */
export const sendName = async (
  f: Fetch,
  wallet: Signer,
  me: string,
  alias: string,
  to: SendTarget,
  kv?: KV | null,
): Promise<number> => {
  const seq = await plainly(releaseName(f, wallet, alias, to.key));
  rememberSent(me, { alias, to: to.key, label: to.label, seq, at: Date.now() }, kv);
  announceNamesChanged();
  return seq;
};

/** Take a send back before it is accepted. Already gone (accepted, or cancelled elsewhere) counts as done. */
export const cancelSend = async (f: Fetch, wallet: Signer, me: string, alias: string, kv?: KV | null) => {
  try {
    await cancelRelease(f, wallet, alias);
  } catch (e) {
    if (!(e instanceof Error && /no handover to cancel/i.test(e.message))) throw plainNameError(e);
  }
  forgetSent(me, alias, kv);
  announceNamesChanged();
};

/** Accept: this wallet signs the name to its own key. The name moves now. */
export const acceptName = async (
  f: Fetch,
  wallet: Signer,
  h: Handover,
  social?: { ticket: string; secret: string },
) => {
  await plainly(acceptHandover(f, wallet, h, social));
  announceNamesChanged();
};
