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

/** The approved seal's signature. Throws when `data` is not the record the person approved. */
export const signApprovedSeal = async (
  wallet: Pick<SealSigner, 'createSignature'>,
  seal: Pick<SealSign, 'nonce' | 'recordHash'>,
  data: unknown,
): Promise<{ signature: number[] }> => {
  const bytes = Array.from((data ?? []) as ArrayLike<number>);
  if (Utils.toHex(Hash.sha256(bytes)) !== seal.recordHash)
    throw new Error('The document record changed after it was approved. Nothing was signed.');
  return wallet.createSignature({
    protocolID: [SEAL_PROTOCOL[0] as 2, SEAL_PROTOCOL[1]],
    keyID: seal.nonce,
    counterparty: 'anyone',
    data: bytes,
  });
};
