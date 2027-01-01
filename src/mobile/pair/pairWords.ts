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
 * says so and nothing proves it, so it has the same steps as any other. `cameraOdd`: the camera read a code like that.
 */
export type PairFrom = PairSource | 'returnLink' | 'cameraOdd';

/**
 * `plan` is planReturn's: a return to exactly the origin the relay saw. A camera can't read its own screen, so a scanned
 * code is always another computer's, whatever it asks for.
 */
export const pairFrom = (source: PairSource, link: Pick<PairLink, 'ret' | 'rid'>, plan: ReturnPlan): PairFrom => {
  if (source === 'link') return plan ? 'returnLink' : 'link';
  if (source === 'camera') return link.ret || link.rid ? 'cameraOdd' : 'camera';
  return source;
};

export type PairWords = {
  /** Drawn in red instead of amber. Only for the unusual: red on every ordinary scan would stop meaning anything. */
  strong: boolean;
  title: string;
  body: string;
  /** Only for a code the camera here didn't read, or one that says something the camera can't have seen. */
  extra?: string;
  yes: string;
  stop: string;
  /** Beside the number pad, when the card has one. */
  digits?: string;
  /** A box to tick before `yes` works. */
  tick?: string;
};

const EXTRA: Partial<Record<PairFrom, string>> = {
  cameraOdd: 'This code says it is for this phone, but it was read from somewhere else. If in doubt, tap Stop.',
  paste: "This code was pasted, not scanned here. If you didn't get it from that computer's screen, tap Stop.",
};
/** The same where the card also has a number pad or the CLI's choices on it, and everything has to fit. */
const SHORT: typeof EXTRA = {
  link: 'It came from a link, not the camera here.',
  cameraOdd: 'It says it is for this phone, but it was read from somewhere else.',
  paste: 'It was pasted, not scanned here.',
};

const NO_NUMBER = "There's no number in front of me";
const IN_FRONT = 'That computer is in front of me';

export type PairCard = {
  /** The wallet runs as the phone app. */
  phone: boolean;
  /** This approval signs in; otherwise it only connects. */
  signIn: boolean;
  cli?: boolean;
  /** The page's two digits are typed on this card, or were when the pairing was made. */
  number?: boolean;
  /** The page's address is a developer's own computer (isOwnComputer), so it is no site anyone could know. */
  local?: boolean;
  /** A sign-in for a pairing that already went through its own card. */
  later?: boolean;
};

/**
 * A link: opened by a page here, or by another app. Nothing in it proves which, so asking for a return changes the colour
 * and one phrase, never the steps.
 */
const linkWords = (from: 'returnLink' | 'link', o: PairCard): PairWords => {
  const here = o.phone ? 'on this phone' : 'on this device';
  const where = from === 'returnLink' ? here : `${here} or on a computer in front of you`;
  return {
    strong: from === 'link',
    title: 'This link may sign in another computer as you.',
    body: `Only go on if you just pressed Connect ${where}. If someone sent you this link, stop.`,
    yes: o.signIn ? 'Yes, sign in' : 'Yes, connect',
    stop: 'Stop',
    ...(!o.later && { tick: 'I just pressed Connect myself' }),
  };
};

/**
 * localhost and the like: every computer has one, so the address says nothing about whose page it is. `URL` writes every
 * spelling of a number address one way, so these are all there are: 127.x.x.x, 0.0.0.0, and both again as IPv6.
 */
export const isOwnComputer = (origin: string): boolean => {
  try {
    const h = new URL(origin).hostname.replace(/\.$/, '');
    return (
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      ['0.0.0.0', '[::]', '[::1]', '[::ffff:0:0]'].includes(h) ||
      /^127(\.\d{1,3}){3}$/.test(h) ||
      /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(h)
    );
  } catch {
    return false;
  }
};
const LOCAL = "It's a test page on a computer, not a website.";

export const pairWords = (from: PairFrom, o: PairCard): PairWords => {
  const w = wordsFor(from, o);
  return o.local ? { ...w, strong: true, extra: LOCAL } : w;
};

const wordsFor = (from: PairFrom, o: PairCard): PairWords => {
  const typing = !!o.number && !o.later;
  if (from === 'returnLink' || (from === 'link' && !o.cli && !typing)) return linkWords(from, o);
  const extra = (o.cli || o.number ? SHORT : EXTRA)[from];
  const tick = !o.number && !o.later;
  return {
    strong: !!extra || from === 'link',
    title: 'This signs in another computer as you.',
    body: o.cli
      ? 'Only go on if you just ran bwalletx login on it. If someone sent you this code, stop.'
      : from === 'link'
        ? `It came from a link. Only type the number on that computer's screen, in front of you. If someone sent you this link, told you a number, or a web page on this ${o.phone ? 'phone' : 'device'} is showing you one, stop.`
        : 'Only go on if that computer is in front of you. If someone sent you this code, stop.',
    ...(extra && !o.later && (o.cli || from !== 'link') && { extra }),
    // Typing or ticking has said that it is in front of them; then the button says what it does.
    yes: tick && o.cli ? 'Yes, pair it' : typing || tick ? 'Yes, sign it in' : "Yes, it's in front of me",
    stop: typing ? NO_NUMBER : 'Stop',
    ...(typing && { digits: "Type the two digits on that computer's screen" }),
    ...(tick && { tick: IN_FRONT }),
  };
};

/** The bWalletX in Chrome or on a desktop pairs a program on its own computer: "another computer" would be wrong. */
export const cliHereWords = (from: PairFrom): PairWords => ({
  strong: from === 'link',
  title: 'This lets a program on a computer act for you.',
  body: 'Only go on if you just ran bwalletx login on a computer in front of you. If someone sent you this link, stop.',
  yes: 'Yes, pair it',
  stop: 'Stop',
  tick: IN_FRONT,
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
