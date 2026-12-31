/**
 * Wallet-internal BRC-43 protocols that no outside site or app may use (security audit 19 Oct 2026, C1).
 *
 * BRC-42 key derivation does not include the calling app: protocol [1, 'btrust'] with keyID 'owner' gives a
 * dApp exactly the key the wallet uses for the user's bTrust lock, so one approval would let a site sign the
 * lock's withdrawal. Level 0 is worse: the permissions manager asks nothing at all, so [0, 'onesat'] (the
 * wallet's funds, ordinals and Locks keys) was open to any connected site.
 *
 * Every protocol the wallet itself derives keys under is listed in reservedProtocolList.ts, and a call from any originator other
 * than the wallet's own is refused BEFORE any permission prompt, on every method that takes a protocolID.
 * src/services/reservedProtocols.test.ts scans src for protocol constants, so a new internal protocol fails
 * the tests until it is classified there.
 */

import { normalizeOriginator } from '@1sat/wallet';
import { pinnedAllowed, pinnedProtocolRefusal, PINNED_REFUSAL } from './pinnedProtocols';
import { APP_NAME } from '../mobile/storeBuild';

type Protocol = readonly [number, string];

const key = (p: Protocol) => `${p[0]}:${p[1].trim().toLowerCase()}`;
/**
 * FNV-1a (32-bit) of "level:name" for every reserved protocol in reservedProtocolList.ts. Hashes, not names, so
 * store builds don't carry store-hidden feature names. A collision could only over-refuse an outside app.
 */
const RESERVED_HASHES = new Set<number>(
  [
    0x96f7845f, 0x5c1efc8e, 0xec8cb43a, 0x989014a2, 0x3a98170a, 0xa392b7f4, 0x06a1d43a, 0xcd609e3f, 0x8b22ea1d,
    0xf7be44e7, 0xd59296c1, 0x8ef2a248, 0x3f7de0fa, 0x9220f557, 0x5e9de672, 0xd057f30f, 0x82eb9c44, 0xbd16812f,
    0xed10a363, 0x7dcea8b8, 0x94347fb5, 0xeb45ebe9, 0xb9a0b206, 0xcb1fe820, 0x7ce83ef7, 0x37432cf7, 0x4bb19af2,
    0xae00f773, 0x86730eac, 0x13a25b95, 0xaf904c6c, 0x82c6d7ec, 0xa3b7765b, 0x79245a8c, 0x844bd408, 0x814485bf,
    0xae8bba8a, 0xb9ae2015, 0xbebe2a11, 0x548f9b2e, 0x747206cb, 0x4a540b64, 0xbc940b0c, 0x0ba8ec58, 0xb11bb752,
    0xf51786d7, 0xd6ed2e24, 0xbae5c1fa, 0xd6d05686, 0x11a09f1c, 0x2ebfe4ce, 0xe6a7f989,
  ].map((h) => h >>> 0),
);

/** Shared protocols whose keys hold the user's money (BRC-29 payments): never sign a raw hash for an outside app. */
const NO_RAW_HASH: readonly Protocol[] = [[2, '3241645161d8']];

export const protocolHash = (p: Protocol): number => {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(key(p))) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h >>> 0;
};

const RAW_HASH_REFUSED = new Set(NO_RAW_HASH.map(key));

/**
 * Reserved at its own level only. BRC-77 signs messages under this name at level 2, a public standard any app
 * may ask for (on a sheet each time); the wallet's identity signatures use the same name at level 1.
 */
export const LEVEL_SPECIFIC = 'message signing';
const LEVELS = [0, 1, 2] as const;
/** One of the wallet's own names, whichever level it is asked at (the level is part of the key, not of whose it is). */
const isReservedName = (p: Protocol): boolean =>
  RESERVED_HASHES.has(protocolHash(p)) ||
  (p[1].trim().toLowerCase() !== LEVEL_SPECIFIC && LEVELS.some((l) => RESERVED_HASHES.has(protocolHash([l, p[1]]))));

const asProtocol = (p: unknown): Protocol | null =>
  Array.isArray(p) && p.length === 2 && typeof p[0] === 'number' && typeof p[1] === 'string' ? [p[0], p[1]] : null;

/**
 * Names the toolbox keeps for the wallet itself (WalletPermissionsManager isAdminProtocol: startsWith("admin")). The
 * toolbox compares the name as typed, but KeyDeriver derives from it trimmed and lower-cased, so "Admin metadata
 * encryption", " admin …" or "ADMIN …" passed its check and, after one sheet, gave a site the wallet's own admin keys
 * (5.2.62). Refused here in every case and spacing, at every level.
 */
export const isAdminProtocolName = (name: string): boolean => name.trim().toLowerCase().startsWith('admin');

export const isReservedProtocol = (protocolID: unknown): boolean => {
  const p = asProtocol(protocolID);
  return !!p && (isAdminProtocolName(p[1]) || isReservedName(p));
};

export const RESERVED_REFUSAL = `This protocol is reserved for ${APP_NAME} itself`;
/**
 * Codes sent with a refusal so a site can show its own message instead of parsing ours (owner, 28 Oct 2026).
 * A site that wants to sign a user in uses protocol [2, 'bwallet sign in'] (docs/SIGN-IN-WITH-BWALLETX.md).
 */
export const RESERVED_PROTOCOL_CODE = 'ERR_RESERVED_PROTOCOL';
export const PROTOCOL_REFUSED_CODE = 'ERR_PROTOCOL_REFUSED';
export const refusalCode = (refusal: string): string =>
  refusal.startsWith(RESERVED_REFUSAL) ? RESERVED_PROTOCOL_CODE : PROTOCOL_REFUSED_CODE;
export const LEVEL0_SIGN_REFUSAL = `Level-0 keys are shared by every app; ${APP_NAME} signs a message with them for an app after asking, never a raw hash`;
export const HISTORY_REFUSAL = `Name at least one label: ${APP_NAME} does not share your whole history with apps`;

/** BRC-114 time-range labels (toolbox parseBrc114ActionTimeLabels): they filter by time, not by label. */
const isTimeLabel = (l: unknown) =>
  typeof l === 'string' && (l.startsWith('action time from ') || l.startsWith('action time to '));

/** True when an outside app's listActions names no real label (the toolbox then checks nothing). */
export const listActionsNamesNoLabel = (args: unknown): boolean => {
  const labels = (args as { labels?: unknown } | null)?.labels;
  return !Array.isArray(labels) || labels.filter((l) => !isTimeLabel(l)).length === 0;
};

export const RAW_HASH_REFUSAL = `Signing a raw hash with these keys could move your money; ${APP_NAME} refuses it for apps`;
/**
 * b-Aware G2 (Hulk, 31 Oct 2026): a protocol name starting "p " is handed to the asset permission module before the
 * manager's protocol check, and the module passes key operations straight to the base wallet (no sheet, no grant).
 * Only createSignature keeps a check there (the module's commitment from an approved payment, or its own sheet).
 */
export const P_MODULE_PROTOCOL_REFUSAL = `${APP_NAME} does not use its asset-module keys for apps, except to sign a payment`;
/** Exactly the names the toolbox routes to a permission module (delegateToPModuleIfNeeded: startsWith("p ")). */
const routesToPModule = (name: string) => name.startsWith('p ');
/**
 * Names whose keys are a module's: the SDK derives from the name lowercased and trimmed (KeyDeriver
 * computeInvoiceNumber), so "P 1sat" and " p 1sat" are the same keys as "p 1sat" (review 16, F3).
 */
const modulesKeys = (name: string) => name.toLowerCase().trim().startsWith('p ');
/** The 1sat module probe (@1sat/types P1SAT_MODULE_PROTOCOL; @1sat/actions hasOneSatModule). */
const MODULE_PROBE_NAME = 'p 1sat probe';
/** Is this the 1sat dApps' "do you have the module?" probe? Answered with a fixed key, nothing derived (F8). */
export const isModuleProbe = (method: string, args: unknown): boolean => {
  if (method !== 'getPublicKey' || !args || typeof args !== 'object') return false;
  const p = asProtocol((args as { protocolID?: unknown }).protocolID);
  return !!p && p[0] === 0 && p[1].toLowerCase().trim() === MODULE_PROBE_NAME;
};
/**
 * Answer to the 1sat module probe: a point nobody has the private key for (review 16b, R7), never a key of this wallet.
 * Nothing up the sleeve: x = sha256("<MODULE_PROBE_LABEL>:0"), the first counter whose x is on secp256k1, even y.
 * hasOneSatModule throws the key away; a dApp that misused it as an address could not have its funds swept.
 */
export const MODULE_PROBE_LABEL = 'bWalletX 1sat module probe: a point with no known private key';
export const MODULE_PROBE_ANSWER = '0207113b266119c7ae2f6ca99552422f2ee1dade0bda401e82a4ae6729a37c33cf';

/** Wallet methods whose args carry a protocolID that selects a derived key. */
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

/**
 * Why an outside caller's wallet call must be refused, or null when it may go on to the normal permission
 * checks. Callers decide "outside": anything but the wallet's own admin originator.
 */
export const reservedProtocolRefusal = (method: string, args: unknown): string | null => {
  if (!PROTOCOL_METHODS.has(method) || !args || typeof args !== 'object') return null;
  const a = args as { protocolID?: unknown; hashToDirectlySign?: unknown };
  if (a.protocolID === undefined || a.protocolID === null) return null;
  const p = asProtocol(a.protocolID);
  if (!p) return 'Invalid protocolID';
  if (isAdminProtocolName(p[1]) || RESERVED_HASHES.has(protocolHash(p))) return `${RESERVED_REFUSAL}: "${p[1]}"`;
  // A module's keys: only createSignature under the exact name the toolbox hands to the module (which checks it), and
  // the module probe (answered without a key). Every other way in, any case or spacing, is refused (G2, review 16 F3).
  if (modulesKeys(p[1]) && !isModuleProbe(method, args)) {
    if (method !== 'createSignature' || !routesToPModule(p[1])) return P_MODULE_PROTOCOL_REFUSAL;
  }
  if (method === 'createSignature') {
    // Level-0 keys are shared by every app, and the permissions manager never asks for level 0 (b-Aware, 24 Oct
    // 2026: a promptless signing oracle). A site's level-0 message signature now asks every time instead, one sheet
    // per signature (sharedKeySigning.ts), so BRC-100 apps that sign in at level 0 work (LOW, bsvarcade.com, 30 Nov
    // 2026). A raw hash is still refused. The data path's sighash (data = sha256(preimage)) is refused by the
    // cross-site guard (32 bytes of data is a hash) and by pendingSighash.ts (no level-0 coins). The wallet's own
    // level-0 protocols ([0, 'onesat']...) are reserved above. BRC-29 keys receive the user's payments: no raw hash.
    // A level-0 module name ("p …") is refused outright (review of PR 571): it would skip the one-signature sheet and
    // go to the module, and level-0 'p 1sat' is the legacy 1Sat key space the wallet still holds coins under.
    if (p[0] === 0 && modulesKeys(p[1])) return P_MODULE_PROTOCOL_REFUSAL;
    if (p[0] === 0 && a.hashToDirectlySign !== undefined && a.hashToDirectlySign !== null) return LEVEL0_SIGN_REFUSAL;
    if (RAW_HASH_REFUSED.has(key(p))) return RAW_HASH_REFUSAL;
  }
  return null;
};

/** Grouped (BRC-73) protocol entries an outside app may be granted: reserved ones are dropped. */
export const withoutReservedProtocols = <T extends { protocolID?: unknown }>(items: T[] | undefined): T[] =>
  (items ?? []).filter((p) => !isReservedProtocol(p.protocolID));

type ProtocolGrantStore = {
  listGrants(filter?: {
    type?: 'protocol';
  }): Promise<{ key: { type: string; originator: string; protocolLevel?: number; protocolName?: string } }[]>;
  deleteGrant(key: never): Promise<void>;
};

/**
 * Remove every stored grant an outside originator holds for a reserved protocol (upgrade migration; safe to
 * run on every unlock). Returns how many were removed.
 */
export const revokeReservedProtocolGrants = async (store: ProtocolGrantStore, adminOriginator: string) => {
  const grants = await store.listGrants({ type: 'protocol' });
  let removed = 0;
  for (const g of grants) {
    const k = g.key;
    if (k.type !== 'protocol' || k.originator === adminOriginator) continue;
    if (!isReservedProtocol([k.protocolLevel, k.protocolName])) continue;
    await store.deleteGrant(k as never);
    removed++;
  }
  return removed;
};

/**
 * Defence in depth inside the permissions manager: refuse reserved protocols for outside originators before
 * ensureProtocolPermission can prompt, and on every protocol method, whatever path reached the manager.
 */
export function guardReservedProtocols<T extends object>(manager: T, adminOriginator: string): T {
  const m = manager as Record<string, unknown>;
  const isOutside = (originator: unknown) => originator !== adminOriginator;
  for (const method of PROTOCOL_METHODS) {
    const original = m[method];
    if (typeof original !== 'function') continue;
    m[method] = async (args: unknown, originator?: string) => {
      // The 1sat module probe: yes, with the well-known 'anyone' key. No key of this wallet is derived or shown.
      if (isOutside(originator) && isModuleProbe(method, args)) return { publicKey: MODULE_PROBE_ANSWER };
      if (isOutside(originator)) {
        const refusal =
          reservedProtocolRefusal(method, args) ??
          pinnedProtocolRefusal(method, args, normalizeOriginator(originator ?? ''));
        if (refusal) throw new Error(refusal);
      }
      return (original as (a: unknown, o?: string) => Promise<unknown>).call(manager, args, originator);
    };
  }
  // listActions with no labels returns the whole history without a prompt (b-Aware report, 24 Oct 2026).
  const listActions = m.listActions;
  if (typeof listActions === 'function') {
    m.listActions = async (args: unknown, originator?: string) => {
      if (isOutside(originator) && listActionsNamesNoLabel(args)) throw new Error(HISTORY_REFUSAL);
      return (listActions as (a: unknown, o?: string) => Promise<unknown>).call(manager, args, originator);
    };
  }
  const ensure = m.ensureProtocolPermission;
  if (typeof ensure === 'function') {
    m.ensureProtocolPermission = async (args: { originator?: string; protocolID?: unknown }) => {
      if (isOutside(args?.originator) && isReservedProtocol(args?.protocolID))
        throw new Error(`${RESERVED_REFUSAL}: "${String((args.protocolID as Protocol)[1])}"`);
      // Pinned protocols (pinnedProtocols.ts): only their home site may even be asked.
      if (isOutside(args?.originator) && !pinnedAllowed(args?.protocolID, normalizeOriginator(args?.originator ?? '')))
        throw new Error(`${PINNED_REFUSAL}: "${String((args.protocolID as Protocol)[1])}"`);
      return (ensure as (a: unknown) => Promise<boolean>).call(manager, args);
    };
  }
  const grouped = m.grantGroupedPermission;
  if (typeof grouped === 'function') {
    m.grantGroupedPermission = async (params: { granted?: { protocolPermissions?: { protocolID?: unknown }[] } }) => {
      if (params?.granted?.protocolPermissions)
        params = {
          ...params,
          granted: {
            ...params.granted,
            protocolPermissions: withoutReservedProtocols(params.granted.protocolPermissions),
          },
        };
      return (grouped as (p: unknown) => Promise<void>).call(manager, params);
    };
  }
  const pact = m.grantCounterpartyPermission;
  if (typeof pact === 'function') {
    m.grantCounterpartyPermission = async (params: {
      granted?: { protocols?: { protocolID?: unknown; protocolName?: string }[] };
    }) => {
      if (params?.granted?.protocols)
        params = {
          ...params,
          granted: {
            ...params.granted,
            protocols: params.granted.protocols.filter(
              (p) => !isReservedProtocol(p.protocolID ?? [2, String(p.protocolName ?? '')]),
            ),
          },
        };
      return (pact as (p: unknown) => Promise<void>).call(manager, params);
    };
  }
  return manager;
}
