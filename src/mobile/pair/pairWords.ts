/**
 * What the pairing cards say about where a code came from (PairSheet, CliPairConfirm, PairLoginHost). One place, so
 * the Connect card and the sign-in sheet that may follow it always agree.
 */
import type { PairLink } from '../../pair/protocol';
import type { ReturnPlan } from '../../pair/returnTo';

/** How the code reached the wallet: read by the camera here, opened as a link (or by another app), or pasted. */
export type PairSource = 'camera' | 'link' | 'paste';
/**
 * What the card is told. `thisDevice`: the site is open in a browser on the device the wallet is on. `cameraOdd`: the
 * camera read a code that says it is for this same device.
 */
export type PairFrom = PairSource | 'thisDevice' | 'cameraOdd';

/**
 * A page on the wallet's own device opens the wallet by link and asks to be returned to (`ret` + `rid`, both checked by
 * planReturn: exactly the origin the relay saw). Nothing else counts: a camera can't read its own screen, so a scanned
 * code is always another computer's, and one that asks for a return gets the careful words.
 */
export const pairFrom = (source: PairSource, link: Pick<PairLink, 'ret' | 'rid'>, plan: ReturnPlan): PairFrom => {
  if (source === 'link') return plan ? 'thisDevice' : 'link';
  if (source === 'camera') return link.ret || link.rid ? 'cameraOdd' : 'camera';
  return source;
};

export const isAnotherComputer = (from: PairFrom) => from !== 'thisDevice';

export type PairWords = {
  /** Drawn in red instead of amber. */
  strong: boolean;
  title: string;
  body: string;
  /** Only for a code the camera here didn't read, or one that says something the camera can't have seen. */
  extra?: string;
  yes: string;
  stop: string;
};

const EXTRA: Partial<Record<PairFrom, string>> = {
  link: "This code came from a link, not the camera here. If you didn't get it from that computer's screen, tap Stop.",
  cameraOdd: 'This code says it is for this phone, but it was read from somewhere else. If in doubt, tap Stop.',
  paste: "This code was pasted, not scanned here. If you didn't get it from that computer's screen, tap Stop.",
};

/** `phone`: the wallet runs as the phone app. `signIn`: this approval signs in; otherwise it only connects. */
export const pairWords = (from: PairFrom, o: { phone: boolean; signIn: boolean; cli?: boolean }): PairWords => {
  if (from === 'thisDevice') {
    const here = o.phone ? 'on this phone' : 'on this device';
    return {
      strong: false,
      title: o.signIn ? `This signs you in ${here}.` : `This connects a site ${here}.`,
      body: 'Only go on if you just opened that site yourself. If someone sent you this link, stop.',
      yes: o.signIn ? 'Yes, sign in' : 'Yes, connect',
      stop: 'Stop',
    };
  }
  const extra = EXTRA[from];
  return {
    strong: !!extra,
    title: 'This signs in another computer as you.',
    body: o.cli
      ? 'Only go on if that computer is in front of you and you just ran bwalletx login on it. If someone sent you this code, stop.'
      : 'Only go on if that computer is in front of you. If someone sent you this code, stop.',
    ...(extra && { extra }),
    yes: "Yes, it's in front of me",
    stop: 'Stop',
  };
};

/** The bWalletX in Chrome or on a desktop pairs a program on its own computer: "another computer" would be wrong. */
export const cliHereWords = (from: PairFrom): PairWords => ({
  strong: false,
  title: 'This lets a program on a computer act for you.',
  body: 'Only go on if you just ran bwalletx login on a computer in front of you. If someone sent you this link, stop.',
  ...(from === 'link' && { extra: 'If you did not open this link yourself, tap Stop.', strong: true }),
  yes: "Yes, it's in front of me",
  stop: 'Stop',
});

/** A long address keeps its END, the part that says whose site it is, and never pushes the card's words off screen. */
export const shownHost = (host: string, max = 48) => (host.length > max ? `…${host.slice(1 - max)}` : host);

/** A name as people say it: no "$" in front. */
export const plainName = (name: string) => name.trim().replace(/^\$+/, '');
