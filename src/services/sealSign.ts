/**
 * Making an approved seal's signature (owner's phone, 28 Dec 2026: approved, then "Waiting for request…" and no
 * signature in 90 s, twice).
 *
 * After the one Seal sheet was approved, the signature still went through the permissions manager: it looked for a stored
 * grant in the wallet's database, whose reads queue behind a running account sync, and then fetched the site's
 * manifest.json. With a big account, just switched to, that took longer than bit-sign waits. None of it could change the
 * answer: the person had just approved that exact record.
 *
 * So the approved record is signed on the account's own key at once (a derivation, no database). Only what
 * readSealSign (sealPass.ts) read and the sheet showed is signed: the call is rebuilt from the approved seal, never
 * passed through as the site sent it.
 *
 * And because the seal's payment does need the database, the wallet checks BEFORE the sheet that the database answers. If
 * it doesn't, the site gets ERR_WALLET_NOT_READY (which it retries): nobody approves a seal the wallet can't finish.
 */
import { Hash, Utils } from '@bsv/sdk';
import { SEAL_PROTOCOL, type SealSign } from './sealPass';
import { walletNotReadyError } from './preApprovalTimeout';

/** How long the database may take to answer before the site is told the wallet is still busy. */
export const SEAL_READY_MS = 20_000;

type SignArgs = { protocolID: [2, string]; keyID: string; counterparty: 'anyone'; data: number[] };
export type SealSigner = {
  createSignature: (args: SignArgs) => Promise<{ signature: number[] }>;
  getPublicKey: (args: { identityKey: true }) => Promise<{ publicKey: string }>;
  listOutputs: (args: { basket: string; limit: number }) => Promise<unknown>;
};

/** Resolves once a database read has gone through; rejects with ERR_WALLET_NOT_READY after `ms`. */
export const sealStorageReady = async (
  wallet: Pick<SealSigner, 'listOutputs'>,
  ms = SEAL_READY_MS,
  timers: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void } = {
    set: (fn, m) => setTimeout(fn, m),
    clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  },
): Promise<void> => {
  let h: unknown;
  try {
    await Promise.race([
      wallet.listOutputs({ basket: 'default', limit: 1 }),
      new Promise<never>((_, reject) => {
        h = timers.set(() => reject(walletNotReadyError()), ms);
      }),
    ]);
  } finally {
    timers.clear(h);
  }
};

/** Throws unless this wallet is the account the record names. A key derivation, no database. */
export const assertSealAccount = async (
  wallet: Pick<SealSigner, 'getPublicKey'>,
  seal: Pick<SealSign, 'key'>,
): Promise<void> => {
  const { publicKey } = await wallet.getPublicKey({ identityKey: true });
  if (publicKey.toLowerCase() !== seal.key.toLowerCase())
    throw new Error('This document is for another account in this wallet. Nothing was signed.');
};

export type SealSteps = {
  /** A running sync steps aside until the returned function is called (services/sealFirst.ts). */
  hold: () => () => void;
  /** Rejects while the wallet couldn't pay for the seal (its payment hold). */
  canPay: () => Promise<void>;
  /** The Seal sheet: resolves only when the person approves it. */
  ask: () => Promise<void>;
  /** Approved: opens the pass for this signature and its one payment. */
  approved: () => void;
  /** The USB key, when the person set one up. May wait for minutes. */
  usb: () => Promise<void>;
  /** Throws when the site is blocked or its pairing has ended. */
  stillAllowed: () => Promise<void>;
  /** Throws when this approval was revoked or ran out, or another account was opened. Never waits: it is checked last. */
  stillApproved: () => void;
  /** It failed after the approval: closes the pass. */
  failed: () => void;
};

/**
 * Ready → sheet → approved → every check again → signed. What is signed is the record as it was read before the sheet
 * (`data` is copied, the rest comes from `seal`); nothing the site changes meanwhile is used. Nothing is awaited between
 * the last check and the signing call.
 */
export const runSeal = async (
  wallet: SealSigner,
  seal: Pick<SealSign, 'nonce' | 'recordHash' | 'key'>,
  siteData: unknown,
  steps: SealSteps,
  readyMs = SEAL_READY_MS,
): Promise<{ signature: number[] }> => {
  const data = Array.from((siteData ?? []) as ArrayLike<number>);
  if (Utils.toHex(Hash.sha256(data)) !== seal.recordHash)
    throw new Error('The document record is not the one that was read. Nothing was signed.');
  await assertSealAccount(wallet, seal);
  const letGo = steps.hold();
  try {
    await steps.canPay();
    await sealStorageReady(wallet, readyMs);
  } finally {
    letGo(); // not while a person reads the sheet
  }
  await steps.ask();
  steps.approved();
  try {
    await steps.usb();
    await assertSealAccount(wallet, seal);
    await steps.stillAllowed();
    steps.stillApproved();
    return await wallet.createSignature({
      protocolID: [SEAL_PROTOCOL[0] as 2, SEAL_PROTOCOL[1]],
      keyID: seal.nonce,
      counterparty: 'anyone',
      data,
    });
  } catch (error) {
    steps.failed();
    throw error;
  }
};
