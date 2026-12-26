import type { WalletInterface } from '@bsv/sdk';

/**
 * BRC-100 wallet discovery (tokenblaster.lol docs/wallet-connect.md §3), modelled on EIP-6963.
 * A site dispatches `brc100:requestWallet`; every wallet answers with `brc100:announceWallet`
 * carrying its own name, icon and rdns, so the site can list all of them instead of guessing
 * which one sits on window.CWI.
 */
export const REQUEST_WALLET = 'brc100:requestWallet';
export const ANNOUNCE_WALLET = 'brc100:announceWallet';

export type WalletKind = 'extension' | 'in-app' | 'web';

export type WalletInfo = {
  /** Random per page load: the site's dedupe key. */
  uuid: string;
  name: string;
  /** Square data URI, at least 96×96. */
  icon: string;
  /** Stable reverse-DNS id of a domain we own; sites remember the user's choice by it. */
  rdns: string;
  kind: WalletKind;
};

export type WalletAnnouncement = { info: WalletInfo; wallet: WalletInterface };

const uuid = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;

/** Announce now and in reply to every request. Returns a function that stops announcing. */
export function announceWallet(
  info: Omit<WalletInfo, 'uuid'>,
  wallet: WalletInterface,
  target: Pick<Window, 'addEventListener' | 'removeEventListener' | 'dispatchEvent'> = window,
): () => void {
  const detail: WalletAnnouncement = Object.freeze({ info: Object.freeze({ ...info, uuid: uuid() }), wallet });
  const announce = () => target.dispatchEvent(new CustomEvent(ANNOUNCE_WALLET, { detail }));
  target.addEventListener(REQUEST_WALLET, announce);
  announce();
  return () => target.removeEventListener(REQUEST_WALLET, announce);
}

type CwiWindow = { CWI?: WalletInterface };

/**
 * Keeps window.CWI ours while `take` is on, and remembers another wallet's so it can be handed back.
 *
 * `answersLegacy`: old pages send their calls as one page event that every Yours-based wallet hears for itself. With
 * another wallet in the page that wallet answers it, so we don't: one request must never reach two wallets.
 */
export function cwiHolder(wallet: WalletInterface, w: CwiWindow = window as unknown as CwiWindow) {
  let take = true;
  let other: WalletInterface | undefined;
  const look = () => {
    if (w.CWI && w.CWI !== wallet) other = w.CWI;
  };
  const assert = () => {
    look();
    if (take) w.CWI = wallet;
    else if (w.CWI === wallet && other) w.CWI = other;
  };
  return {
    assert,
    setTake: (on: boolean) => {
      take = on;
      assert();
    },
    answersLegacy: () => {
      look();
      return w.CWI === wallet && !other;
    },
  };
}

/** Set window.CWI only if no other wallet has (spec §3.2). True if this wallet now holds it. */
export function claimWindowCwi(wallet: WalletInterface, w: CwiWindow = window as unknown as CwiWindow): boolean {
  if (!w.CWI) w.CWI = wallet;
  return w.CWI === wallet;
}
