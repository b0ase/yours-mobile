/**
 * What the pairing cards say about where a code came from (PairSheet, CliPairConfirm, PairLoginHost). One place, so
 * the Connect card and the sign-in sheet that may follow it always agree.
 */
import type { PairLink } from '../../pair/protocol';
import type { ReturnPlan } from '../../pair/returnTo';

/** How the code reached the wallet: read by the camera here, opened as a link (or by another app), or pasted. */
export type PairSource = 'camera' | 'link' | 'paste';
/**
 * What the card is told. `returnLink`: a link that asks to be returned to, as a page on this same device makes. The link
 * says so, nothing proves it, so its words are true either way. `cameraOdd`: the camera read a code like that.
 */
export type PairFrom = PairSource | 'returnLink' | 'cameraOdd';

/**
 * `plan` is planReturn's: a return to exactly the origin the relay saw. A camera can't read its own screen, so a scanned
 * code is always another computer's, whatever it asks for. A page shows a number (`nm`) only for another screen.
 */
export const pairFrom = (
  source: PairSource,
  link: Pick<PairLink, 'ret' | 'rid' | 'nm'>,
  plan: ReturnPlan,
): PairFrom => {
  if (source === 'link') return plan && !link.nm ? 'returnLink' : 'link';
  if (source === 'camera') return link.ret || link.rid ? 'cameraOdd' : 'camera';
  return source;
};

export type PairWords = {
  /** Drawn in red instead of amber: a code nothing here can check, or one that didn't come through the camera. */
  strong: boolean;
  title: string;
  body: string;
  /** Only for a code the camera here didn't read, or one that says something the camera can't have seen. */
  extra?: string;
  yes: string;
  stop: string;
  /** A box to tick before `yes` works. */
  tick?: string;
};

const EXTRA: Partial<Record<PairFrom, string>> = {
  link: "This code came from a link, not the camera here. If you didn't get it from that computer's screen, tap Stop.",
  cameraOdd: 'This code says it is for this phone, but it was read from somewhere else. If in doubt, tap Stop.',
  paste: "This code was pasted, not scanned here. If you didn't get it from that computer's screen, tap Stop.",
};

/** The same where the card also has a number pad or the CLI's choices on it, and everything has to fit. */
const SHORT: typeof EXTRA = {
  link: 'It came from a link, not the camera here.',
  cameraOdd: 'It says it is for this phone, but it was read from somewhere else.',
  paste: 'It was pasted, not scanned here.',
};

export type PairCard = {
  /** The wallet runs as the phone app. */
  phone: boolean;
  /** This approval signs in; otherwise it only connects. */
  signIn: boolean;
  cli?: boolean;
  /** The page's two digits are typed on this card, or were when the pairing was made. */
  number?: boolean;
  /** A sign-in for a pairing that already went through its own card. */
  later?: boolean;
};

/** A link: opened by a page here, or by another app that read it. The words hold for both. */
const linkWords = (from: 'returnLink' | 'link', o: PairCard): PairWords => {
  const here = o.phone ? 'on this phone' : 'on this device';
  const yes = o.signIn ? 'Yes, sign in' : 'Yes, connect';
  if (o.later)
    return {
      strong: from === 'link',
      title: 'This signs in the page you connected.',
      body: 'Only go on if you just started this sign-in yourself. If someone sent you a link, stop.',
      yes,
      stop: 'Stop',
    };
  if (from === 'returnLink')
    return {
      strong: false,
      title: o.signIn ? 'This link asks to sign you in.' : 'This link asks to connect your wallet.',
      body: `Only go on if you just pressed Connect ${here}. If someone sent you this link, stop.`,
      yes,
      stop: 'Stop',
    };
  return {
    strong: true,
    title: 'This link may sign in another computer as you.',
    body: `Only go on if you just pressed Connect ${here} or on a computer in front of you. If someone sent you this link, stop.`,
    yes,
    stop: 'Stop',
    tick: 'I just pressed Connect myself',
  };
};

export const pairWords = (from: PairFrom, o: PairCard): PairWords => {
  if (from === 'returnLink' || (from === 'link' && !o.number && !o.cli)) return linkWords(from, o);
  const extra = EXTRA[from];
  const typing = !!o.number && !o.later;
  const tick = !o.number && !o.cli && !o.later;
  return {
    strong: !!extra || !o.number,
    title: 'This signs in another computer as you.',
    body: o.cli
      ? 'Only go on if that computer is in front of you and you just ran bwalletx login on it. If someone sent you this code, stop.'
      : 'Only go on if that computer is in front of you. If someone sent you this code, stop.',
    ...(extra && !o.later && { extra: o.cli || o.number ? SHORT[from] : extra }),
    // Typing or ticking has said that it is in front of them; then the button says what it does.
    yes: typing || tick ? 'Yes, sign it in' : "Yes, it's in front of me",
    stop: typing ? "There's no number in front of me" : 'Stop',
    ...(tick && { tick: 'That computer is in front of me' }),
  };
};

/** The bWalletX in Chrome or on a desktop pairs a program on its own computer: "another computer" would be wrong. */
export const cliHereWords = (from: PairFrom): PairWords => ({
  strong: from === 'link',
  title: 'This lets a program on a computer act for you.',
  body: 'Only go on if you just ran bwalletx login on a computer in front of you. If someone sent you this link, stop.',
  yes: "Yes, it's in front of me",
  stop: 'Stop',
});

/** A long address keeps its END, the part that says whose site it is, and never pushes the card's words off screen. */
export const shownHost = (host: string, max = 48) => (host.length > max ? `…${host.slice(1 - max)}` : host);

/** A name as people say it: no "$" in front. */
export const plainName = (name: string) => name.trim().replace(/^\$+/, '');

const NUMBER_LENGTH = 2;
/** The next text after a key: digits up to two, or one less. */
export const typeDigit = (now: string, key: string) =>
  key === 'Backspace' ? now.slice(0, -1) : /^\d$/.test(key) && now.length < NUMBER_LENGTH ? now + key : now;
export const isWholeNumber = (typed: string) => typed.length === NUMBER_LENGTH;
