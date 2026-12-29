/**
 * Protocols an outside app may use only from its own site (selective disclosure by default, 24 Oct 2026).
 *
 * BRC-42/43 keys do not depend on the calling app: any site the user approves for [2, 'bmintx archive'] with
 * counterparty 'self' derives the very keys that encrypt the user's private X archive, so it could decrypt every
 * post. For protocols that hold a user's private records we pin the protocol to its home origin(s): a call from
 * any other originator is refused before any permission sheet, the same way reserved protocols are
 * (services/reservedProtocols.ts). The home site still asks once (one protocol sheet), and the grant it gets is
 * stored per originator as usual.
 *
 * Originators are compared after normalizeOriginator (host[:port], lowercase, default port stripped).
 */

import { APP_NAME } from '../mobile/storeBuild';
import { provenPairing } from './provenPairing';
import { HUB_DEV_ORIGIN, HUB_ORIGIN, HUB_PROTOCOL, hubOrigins } from './signInBinding';

type Protocol = readonly [number, string];

export interface PinnedProtocol {
  protocolID: Protocol;
  /** Normalised originators allowed to use it. */
  origins: readonly string[];
  /** What the sheet says, in plain words. */
  label: string;
  description: string;
  /**
   * A paid action on this protocol that gets ONE sheet (services/pinnedMint.ts): "Mint 3 videos, locked to you on
   * bvideox.com". `countFrom` reads the item count from the createAction description the site sends.
   */
  mint?: { verb: string; noun: string; countFrom: RegExp };
  /**
   * Its sites may also use it through a paired phone (originKey.ts pairedOrigin), which is how their Mac apps reach the
   * wallet. One that only says it is ours (`claimed`; provenPairing.ts, none can prove it today) gets a line on the usual
   * card that is never ticked for the person. A proven one may still only ASK: a yes to a
   * public key there is not a yes to the key's use (keyOnlyGrants.ts), and no sheet is skipped (crossSiteSignGuard.ts).
   */
  paired?: true;
  /** What these keys open, for the wallet's note about a pairing's first one ("a document"). */
  opens?: string;
  /**
   * Another site may still ask, behind a full-page warning of its own (services/outsiderWarning.ts). Only for keys that
   * open a person's own documents: they were told those open without us, and the apps' code is public, so a copy at
   * another address must be able to open them if ours ever goes away (29 Dec 2026). Without this, every other site is
   * refused outright.
   */
  outsiders?: { app: string; can: string; covers: readonly Protocol[]; yours: string };
}

const SHEETS_KEYS: Protocol = [1, 'bsheetsx'];
const WRITER_KEYS: Protocol = [1, 'bitcoin writer'];
const WRITER_CHAIN: Protocol = [2, 'bitcoin writer chain'];
const OFFICE_TITLES: Protocol = [1, 'boffice titles'];
const OPEN_DOCUMENTS = {
  app: 'bWriterX',
  can: 'open every document you’ve saved, and add to their history as you',
  yours: 'your documents',
  covers: [WRITER_KEYS, WRITER_CHAIN, OFFICE_TITLES],
};

/** bSheetsX: the site, and the origin its Mac app runs under (bsheetsx desktop/main.js). */
const SHEETS = ['bsheetsx.com', 'www.bsheetsx.com', 'desktop.bsheetsx.com'];
/** bWriterX: the app, and the origin its Mac app runs under (bitcoin-writer desktop/main.js). */
const WRITER = ['app.bwriterx.com', 'desktop.bwriterx.com'];
/** bOfficeX lists what the others saved, by name. It never opens any of it. */
const OFFICE = ['bofficex.com', 'www.bofficex.com'];

export const PINNED_PROTOCOLS: readonly PinnedProtocol[] = [
  {
    protocolID: [2, 'bmintx archive'],
    origins: ['bmintx.com', 'www.bmintx.com'],
    label: 'Your private archive (bMintX)',
    description:
      'bMintX wants to lock your imported posts with your own keys before they go on chain. Only your 12 words can open them; nothing is made public unless you choose.',
  },
  {
    // bvideox.com mint step (24 Oct 2026): each video's record is encrypted with these keys (counterparty self).
    protocolID: [2, 'bvideox records'],
    origins: ['bvideox.com', 'www.bvideox.com'],
    label: 'Your video records (bVideoX)',
    description:
      'bVideoX wants to lock your video records with your own keys before they go on chain. Only your 12 words can open them; nothing is made public unless you choose.',
    // bvideox.com mint/records.js: description `bVideoX: 3 private video records`.
    mint: { verb: 'Mint', noun: 'video', countFrom: /(\d+) private video records?/i },
  },
  {
    // bjobsx.com (24 Oct 2026): imported LinkedIn profile sections, encrypted with these keys (counterparty self).
    // It also signs the profile the user publishes on chain (keyID 'public profile', counterparty 'anyone').
    protocolID: [2, 'bjobsx records'],
    origins: ['bjobsx.com', 'www.bjobsx.com'],
    label: 'Your work records (bJobsX)',
    description:
      'bJobsX wants to lock your profile records with your own keys before they go on chain, and to sign your public profile when you publish it. Only your 12 words can open them; nothing is made public unless you choose.',
    // bjobsx.com mint: description `bJobsX: 3 private profile records`.
    mint: { verb: 'Mint', noun: 'profile record', countFrom: /(\d+) private profile records?/i },
  },
  {
    // bdrivex.com (24 Oct 2026): records of the user's files (name, type, size, fingerprint), encrypted with these keys.
    protocolID: [2, 'bdrivex records'],
    origins: ['bdrivex.com', 'www.bdrivex.com'],
    label: 'Your file records (bDriveX)',
    description:
      'bDriveX wants to lock your file records with your own keys before they go on chain. Only your 12 words can open them; nothing is made public unless you choose.',
    // bdrivex.com mint: description `bDriveX: 3 private file records`.
    mint: { verb: 'Mint', noun: 'file record', countFrom: /(\d+) private file records?/i },
  },
  {
    // bcalx.com (24 Oct 2026): imported calendar events, encrypted with these keys (bx-starter-kit).
    protocolID: [2, 'bcalx records'],
    origins: ['bcalx.com', 'www.bcalx.com'],
    label: 'Your calendar records (bCalX)',
    description:
      'bCalX wants to lock your calendar records with your own keys before they go on chain. Only your 12 words can open them; nothing is made public unless you choose.',
    // bx-starter-kit mint: description `bCalX: 3 private calendar records`.
    mint: { verb: 'Mint', noun: 'calendar record', countFrom: /(\d+) private (?:calendar )?records?/i },
  },
  {
    // bChatX (15 Nov 2026): the backup of the key that opens the user's encrypted DMs is encrypted with these keys
    // (bit-sign lib/e2ee-chat-crypto.ts: keyID 'chat-key-v1', counterparty self). Unpinned, any site could ask for
    // it and, on one Allow, read every DM. The hosts are the ones that serve the bChatX room page; a new one needs
    // the owner's word.
    protocolID: [2, 'bchatx chat key'],
    origins: ['www.bchatx.com', 'bchatx.com', 'chat.bwalletx.com', 'scammerscartel.com', 'www.scammerscartel.com'],
    label: 'Your private messages (bChatX)',
    description:
      'bChatX wants to keep a locked copy of the key to your private messages, so you can read them on your other devices. Only your 12 words can open it.',
  },
  {
    // bChatX encrypted PRIVATE ROOMS (bit-sign docs/E2EE-PRIVATE-ROOMS.md, 4 Dec 2026): each sealed room message is signed
    // with this key (lib/e2ee-room-sig.ts). Unpinned, any site could sign room messages as the user (keyID '1', anyone).
    protocolID: [2, 'bchatx room sig'],
    origins: ['www.bchatx.com', 'bchatx.com', 'chat.bwalletx.com', 'scammerscartel.com', 'www.scammerscartel.com'],
    label: 'Your messages in encrypted rooms (bChatX)',
    description:
      'bChatX signs each message you send in an encrypted room, so members can tell it really came from you.',
  },
  {
    // bChatX encrypted rooms: the OWNER's signature that turns a room's encryption on, or deletes its readable history
    // (bit-sign lib/e2ee-room-owner.ts). Unpinned, any site could switch your rooms or delete their history.
    protocolID: [2, 'bchatx room owner'],
    origins: ['www.bchatx.com', 'bchatx.com', 'chat.bwalletx.com', 'scammerscartel.com', 'www.scammerscartel.com'],
    label: 'Your rooms’ encryption (bChatX)',
    description:
      'bChatX wants you to sign, as the room’s owner, to turn on encryption or to delete readable history from its server.',
  },
  {
    // bChatX / Bit-Sign documents: the key that opens the user's private documents is kept wrapped with this key
    // (bit-sign src/lib/e2e-key-envelopes.ts: keyID 'e2e-private-key-v1', counterparty self). The same app and the
    // same stored copy are served on both sites, so both are home; every other site is refused.
    protocolID: [2, 'bchat documents'],
    origins: ['www.bchatx.com', 'bchatx.com', 'chat.bwalletx.com', 'www.bit-sign.online', 'bit-sign.online'],
    label: 'Your private documents (bChatX)',
    description:
      'bChatX wants to open the key to your private documents with your wallet, so you can read them on any device. Only your 12 words can open it.',
  },
  {
    // scammerscartel.com Battle for BSV (CTO review of scammerscartel PR 244, 25 Nov 2026): each player's stake is locked to a 2-of-3
    // under a fresh key of this protocol (keyID = battle id), and the page signs payouts and refunds with it through
    // hashToDirectlySign (the site is on BLIND_HASH_SITES, so no sheet shows those digests). Unpinned, any site the
    // user gave this protocol to could sign with the same battle keys.
    protocolID: [2, 'scammers battle'],
    origins: ['scammerscartel.com', 'www.scammerscartel.com'],
    label: 'Your fight keys (Scammers Cartel)',
    description:
      'Scammers Cartel wants keys of yours for its fights: what you put into a fight is locked to one, and you sign with it to collect or to get it back. No other site can use these keys.',
  },
  {
    // scammerscartel.com player-to-player messages (CTO design, 1 Dec 2026): each conversation's key is wrapped with
    // these keys (keyID 'thread <id>', counterparty = the other player), and the messages are encrypted under it.
    // Unpinned, any site the user gave this protocol to could unwrap a leaked conversation key and read it.
    protocolID: [1, 'scam city dm'],
    origins: ['scammerscartel.com', 'www.scammerscartel.com'],
    label: 'Your private messages (Scam City)',
    description:
      'Scam City wants to lock your messages with other players using your own keys. Only you and the player you write to can read them; Scam City can’t, and no other site can use these keys.',
  },
  {
    // bSheetsX (29 Dec 2026): the key of each spreadsheet saved on chain is wrapped with these keys (counterparty
    // self), and the coin that marks a save is held under one. Unpinned, any site given it could open every
    // spreadsheet the person ever saved.
    protocolID: SHEETS_KEYS,
    origins: SHEETS,
    paired: true,
    opens: 'a spreadsheet',
    outsiders: {
      app: 'bSheetsX',
      can: 'open every spreadsheet you’ve saved',
      yours: 'your spreadsheets',
      covers: [SHEETS_KEYS, OFFICE_TITLES],
    },
    label: 'Your spreadsheets (bSheetsX)',
    description:
      'bSheetsX wants to lock the spreadsheets you save on chain with your own keys, and to open them again for you. Any other site gets a warning instead of this card.',
  },
  {
    // bWriterX (29 Dec 2026): the same for documents.
    protocolID: WRITER_KEYS,
    origins: WRITER,
    paired: true,
    opens: 'a document',
    outsiders: OPEN_DOCUMENTS,
    label: 'Your documents (bWriterX)',
    description:
      'bWriterX wants to lock the documents you save on chain with your own keys, and to open them again for you. Any other site gets a warning instead of this card.',
  },
  {
    // bWriterX: marks each save in the wallet and signs its link to the one before. Unpinned, any site given it could
    // add to a document's history as the person.
    protocolID: WRITER_CHAIN,
    origins: WRITER,
    paired: true,
    outsiders: OPEN_DOCUMENTS,
    label: 'Your document history (bWriterX)',
    description:
      'bWriterX wants to mark each save as yours and sign its link to the save before, so nobody else can add to a document’s history. Any other site gets a warning instead of this card.',
  },
  {
    // The names of both apps' saves, by themselves, so a list can show them without the right to open anything. The
    // wallet itself reads them as the wallet, which no pin stops.
    protocolID: OFFICE_TITLES,
    origins: [...SHEETS, ...WRITER, ...OFFICE],
    paired: true,
    outsiders: {
      app: 'one of our bOffice apps',
      can: 'read the names of every document and spreadsheet you’ve saved',
      yours: 'your document names',
      covers: [OFFICE_TITLES],
    },
    label: 'The names of your documents and spreadsheets (bOffice)',
    description:
      'This bOffice app wants to keep and read the names of the documents and spreadsheets you have saved, to list them. It can’t open them with this. Any other site gets a warning instead of this card.',
  },
  {
    // The b*X single sign-on hub (security review, 2 Nov 2026). Its sign-in signs every b*X site in, so only the hub
    // may ask for it: id.bwalletx.com (https only, checked on the full origin by signInBinding.ts), plus
    // localhost:3400 in dev builds. The signed text must be the hub's challenge for that origin, and the grant is
    // never stored (signInBinding.ts guardSignInProtocols).
    protocolID: HUB_PROTOCOL,
    origins: hubOrigins().map((o) => new URL(o).host),
    label: `Sign in to ${APP_NAME} ID (id.bwalletx.com)`,
    description: `Signs you in to the ${APP_NAME} sign-on hub at ${new URL(HUB_ORIGIN).host}${
      hubOrigins().includes(HUB_DEV_ORIGIN) ? ' (or the local dev hub)' : ''
    }, which then signs you in to b*X sites. It proves you hold this wallet; nothing is spent.`,
  },
];

const key = (p: Protocol) => `${p[0]}:${p[1].trim().toLowerCase()}`;
const BY_KEY = new Map(PINNED_PROTOCOLS.map((p) => [key(p.protocolID), p]));

const asProtocol = (p: unknown): Protocol | null =>
  Array.isArray(p) && p.length === 2 && typeof p[0] === 'number' && typeof p[1] === 'string' ? [p[0], p[1]] : null;

export const pinnedProtocol = (protocolID: unknown): PinnedProtocol | undefined => {
  const p = asProtocol(protocolID);
  return p ? BY_KEY.get(key(p)) : undefined;
};

/**
 * Advertised in getVersion's result so a site can check the wallet pins its protocol. Bumped whenever a protocol is
 * added: 1 = bmintx archive (bmintx.com checks >= 1), 2 = + bvideox records (bvideox.com checks >= 2),
 * 3 = + bjobsx, bdrivex, bcalx records (those sites check >= 3), 4 = + bchatx chat key, 5 = + scammers battle
 * (scammerscartel.com's battle page checks >= 5 before a stake), 6 = + scam city dm (scammerscartel.com checks >= 6
 * before it keeps a conversation), 7 = + bwalletx id sign in, origin-bound sign-in on every transport
 * (id.bwalletx.com checks >= 7), 8 = + bchatx room sig and bchatx room owner (encrypted rooms; bChatX checks >= 8
 * before offering them), 9 = + bchat documents,
 * 10 = + bsheetsx, bitcoin writer, bitcoin writer chain, boffice titles.
 */
export const PINNED_PROTOCOLS_VERSION = 10;

/** BRC-205 `base`: vendor "-" major.minor.patch, no leading zeroes, 7–30 ASCII bytes. */
const BRC205_BASE = /^[A-Za-z0-9][A-Za-z0-9._-]*-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** Older @bsv/sdk validators (result validation, the binary wire) still cap the whole string at 30 bytes. */
const SDK_MAX = 30;

/**
 * The getVersion string in BRC-205 form with the pin level as an attribute: `bwalletx-5.2.44; pin=3;`. Some
 * transports (e.g. the @bwalletx/connect binary wire) carry only `version`, so the pin level must live in the string
 * itself. Sites read it with pinLevelFromVersion (or /(?:\+p|; pin=)(\d+)\b/). When the attribute would push the
 * string past the SDK's 30 bytes, or the base isn't a BRC-205 base, only the base is sent (BRC-205: omit optional
 * attributes to stay within limits); the pin level still goes in the `pinnedProtocols` field.
 */
export const versionWithPins = (base: string): string => {
  const v = `${base}; pin=${PINNED_PROTOCOLS_VERSION};`;
  return BRC205_BASE.test(base) && base.length <= SDK_MAX && v.length <= SDK_MAX ? v : base;
};

/**
 * The pin level a version string advertises: the BRC-205 `pin` attribute (`…; pin=3;`) or the legacy `+p3` suffix
 * (wallets up to 5.2.44). 0 when there is none. Takes the larger of that and a `pinnedProtocols` field when given.
 */
export const pinLevelFromVersion = (
  v: { version?: unknown; pinnedProtocols?: unknown } | string | null | undefined,
) => {
  const o = typeof v === 'string' ? { version: v } : (v ?? {});
  const s = typeof o.version === 'string' && o.version.length <= 2048 ? o.version : '';
  const m = s.match(/(?:\+p|; pin=)(\d{1,6})(?=;|$|\b)/);
  const field = Number(o.pinnedProtocols);
  return Math.max(Number.isSafeInteger(field) && field > 0 ? field : 0, m ? Number(m[1]) : 0);
};

export const PINNED_REFUSAL = 'This protocol belongs to another site';

/** Methods whose args carry a protocolID that selects a derived key (same set as reservedProtocols.ts). */
const PROTOCOL_METHODS = new Set([
  'getPublicKey',
  'createSignature',
  'verifySignature',
  'encrypt',
  'decrypt',
  'createHmac',
  'verifyHmac',
  'revealSpecificKeyLinkage',
]);

/** "<host>.c<channel>.paired.invalid" → "<host>" (originKey.ts pairedOrigin). Null for anything else, a port included. */
const pairedHost = (originator: string): string | null =>
  /^(.+)\.c[0-9a-f]{44}\.paired\.invalid$/.exec(originator)?.[1] ?? null;

/** One of the pin's own sites, or a pairing that says it is. */
const namesHome = (pin: PinnedProtocol, originator: string): boolean => {
  if (pin.origins.includes(originator)) return true;
  const host = pin.paired ? pairedHost(originator) : null;
  return host !== null && pin.origins.includes(host);
};

/**
 * Who is asking for a pinned protocol. Kept as three answers, so a claim is never taken for proof:
 *   proven   one of its own sites, and known to be: the browser says so, or a pairing proved it
 *   claimed  a pairing that says it is one of them and hasn't proved it. Anybody can say so
 *   other    anybody else
 */
export type Standing = 'proven' | 'claimed' | 'other';
const mayUse = (pin: PinnedProtocol, originator: string | undefined): Standing => {
  if (!originator || !namesHome(pin, originator)) return 'other';
  return pin.origins.includes(originator) || provenPairing(originator) ? 'proven' : 'claimed';
};
/** Null: nobody's protocol. */
export const pinStanding = (protocolID: unknown, originator: string | undefined): Standing | null => {
  const pin = pinnedProtocol(protocolID);
  return pin ? mayUse(pin, originator) : null;
};

/** Another port of the pin's own site. The manager keeps permissions by host name, so it could not tell them apart. */
const otherPort = (pin: PinnedProtocol, originator: string): boolean =>
  /:\d+$/.test(originator) && namesHome(pin, originator.replace(/:\d+$/, ''));

/**
 * A pairing that says it is one of our own apps and hasn't proved it, asking for that app's own keys: which app it says
 * it is, and what a yes covers. That is everything the app keeps under its keys, so the card has one line for it.
 */
export const claimedApp = (protocolID: unknown, originator: string): PinnedProtocol['outsiders'] => {
  if (pinStanding(protocolID, originator) !== 'claimed') return undefined;
  const host = pairedHost(originator) ?? '';
  if (SHEETS.includes(host)) return pinnedProtocol(SHEETS_KEYS)?.outsiders;
  if (WRITER.includes(host)) return OPEN_DOCUMENTS;
  return { ...pinnedProtocol(OFFICE_TITLES)!.outsiders!, app: 'bOfficeX' };
};

/** The protocol belongs to this very site, and the browser says so: not a paired phone, whose site is only claimed. */
export const pinnedHome = (protocolID: unknown, originator: string | undefined): boolean =>
  !!originator && pinnedProtocol(protocolID)?.origins.includes(originator) === true;

/**
 * Why this outside originator's call must be refused, or null. `originator` must already be normalised (and
 * browser-derived, never page-supplied). Admin calls never reach here.
 */
export const pinnedProtocolRefusal = (method: string, args: unknown, originator: string | undefined): string | null => {
  if (!PROTOCOL_METHODS.has(method) || !args || typeof args !== 'object') return null;
  const pin = pinnedProtocol((args as { protocolID?: unknown }).protocolID);
  if (!pin) return null;
  if (mayUse(pin, originator) === 'proven') return null;
  // Asked about by the permissions manager: on a page of its own, or on a line ticked by hand (outsiderWarning.ts).
  // Showing somebody else which key belongs to a document is the app's own business: the manager asks about it under
  // another name, on an ordinary card, so it is refused here.
  if (pin.outsiders && originator && !otherPort(pin, originator) && method !== 'revealSpecificKeyLinkage') return null;
  return `${PINNED_REFUSAL}: "${pin.protocolID[1]}" (${pin.origins[0]})`;
};

/** May this originator be granted this protocol at all (permission sheets, grouped grants)? With `outsiders`, only by the warning. */
export const pinnedAllowed = (protocolID: unknown, originator: string | undefined): boolean => {
  const pin = pinnedProtocol(protocolID);
  if (!pin || mayUse(pin, originator) === 'proven') return true;
  return !!pin.outsiders && !!originator && !otherPort(pin, originator);
};
