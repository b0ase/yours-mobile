/**
 * What one synced account is, and how its keys are rebuilt and checked. Pure (no storage, no network).
 *
 * An entry carries exactly what is needed to rebuild `Keys` (utils/keys.ts), plus names and labels. It never carries
 * a password, the unlock key, a salt, USB data, site permissions, spend logs, pairings, strategies or subscriptions.
 */
import { getKeys, getKeysFromWifs, type Keys } from '../../utils/keys';
import { ACCOUNT_NAME_MAX, cleanAccountName } from '../../utils/accountNameRules';
import { cleanLabels, DEFAULT_AGENT_DAILY_CAP_USD, GHOST_COLORS } from '../agents/agentAccounts';

export type SyncedKeys =
  | { mnemonic: string; wallet: string; ord: string; identity: string }
  | { walletWif: string; ordWif: string; identityWif: string };

export type AgentMeta = {
  kind: 'agent' | 'pot';
  labels: string[];
  /** Stopped by the user on a device. An account that merely arrived somewhere stopped doesn't set this (merge.ts). */
  stopped: boolean;
  dailyCapUsd: number | null;
  createdAt: number;
  ghostColor?: string;
};
export type PotMeta = { name: string; emoji?: string; unit: 'BSV' | 'PNEE'; createdAt: number };
/** The parts of an account that follow it between devices and may change. */
export type Meta = { name: string; icon: string; agent: AgentMeta | null; pot: PotMeta | null };

export type Entry = {
  keys: SyncedKeys;
  /** What the keys must give; checked before anything is written. */
  addresses: { identity: string; wallet: string; ord: string };
  /** Order they were first synced in: arrivals are added in it. */
  order: number;
  meta: Meta;
};

export const BUNDLE_CONTENT_VERSION = 1;
/** `out`: accounts the user took out of the copy, so a device that still has one doesn't send it back. */
export type Bundle = { v: 1; accounts: Record<string, Entry>; out?: Record<string, true> };
export const emptyBundle = (): Bundle => ({ v: BUNDLE_CONTENT_VERSION, accounts: {} });

const str = (v: unknown): v is string => typeof v === 'string';
const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A picture that is just a link. One held in the account itself (data:) stays on its device: '' = not shared. */
export const shareableIcon = (icon: unknown): string =>
  str(icon) && icon.length <= 512 && !/^\s*(data|blob|javascript|file):/i.test(icon) ? icon : '';

const cleanAgent = (v: unknown): AgentMeta | null => {
  if (!obj(v)) return null;
  const cap = v.dailyCapUsd;
  return {
    kind: v.kind === 'pot' ? 'pot' : 'agent',
    labels: cleanLabels(Array.isArray(v.labels) ? v.labels.filter(str) : []),
    // Anything unreadable fails towards "stopped" and "capped".
    stopped: v.stopped !== false,
    dailyCapUsd:
      cap === null
        ? null
        : typeof cap === 'number' && Number.isFinite(cap) && cap > 0
          ? cap
          : DEFAULT_AGENT_DAILY_CAP_USD,
    createdAt: typeof v.createdAt === 'number' && Number.isFinite(v.createdAt) ? v.createdAt : 0,
    ...(str(v.ghostColor) && GHOST_COLORS.includes(v.ghostColor) ? { ghostColor: v.ghostColor } : {}),
  };
};

const cleanPot = (v: unknown): PotMeta | null =>
  obj(v)
    ? {
        name: (str(v.name) ? v.name.trim().slice(0, 32) : '') || 'Pot',
        ...(str(v.emoji) && v.emoji ? { emoji: v.emoji.slice(0, 16) } : {}),
        unit: v.unit === 'PNEE' ? 'PNEE' : 'BSV',
        createdAt: typeof v.createdAt === 'number' && Number.isFinite(v.createdAt) ? v.createdAt : 0,
      }
    : null;

export const cleanMeta = (v: unknown): Meta => {
  const m = obj(v) ? v : {};
  const agent = cleanAgent(m.agent);
  return {
    name: (str(m.name) ? cleanAccountName(m.name).slice(0, ACCOUNT_NAME_MAX) : '') || 'Account',
    icon: shareableIcon(m.icon),
    agent,
    pot: agent?.kind === 'pot' ? cleanPot(m.pot) : null,
  };
};

/** The opened copy's text as a Bundle, or null when it isn't one this version understands. */
export const parseBundle = (text: string): Bundle | 'newer' | null => {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj(j)) return null;
  if (typeof j.v === 'number' && j.v > BUNDLE_CONTENT_VERSION) return 'newer';
  if (j.v !== BUNDLE_CONTENT_VERSION || !obj(j.accounts)) return null;
  const accounts: Record<string, Entry> = {};
  for (const [id, e] of Object.entries(j.accounts)) {
    // One bad entry makes the whole copy unreadable rather than quietly dropping an account from it.
    if (!obj(e) || !obj(e.keys) || !obj(e.addresses) || e.addresses.identity !== id) return null;
    accounts[id] = {
      keys: e.keys as SyncedKeys,
      addresses: e.addresses as Entry['addresses'],
      order: typeof e.order === 'number' && Number.isFinite(e.order) ? e.order : 0,
      meta: cleanMeta(e.meta),
    };
  }
  const out = obj(j.out) ? Object.keys(j.out).filter((id) => !accounts[id]) : [];
  return {
    v: BUNDLE_CONTENT_VERSION,
    accounts,
    ...(out.length ? { out: Object.fromEntries(out.map((id) => [id, true as const])) } : {}),
  };
};

/** Rebuild an account's keys from an entry. Throws when they don't give the addresses the entry names. */
export const rebuildKeys = (id: string, e: Pick<Entry, 'keys' | 'addresses'>): Keys => {
  const k = e.keys as Record<string, unknown>;
  let keys: Partial<Keys>;
  if (str(k.mnemonic)) {
    if (!k.mnemonic || !str(k.wallet) || !k.wallet || !str(k.ord) || !k.ord || !str(k.identity) || !k.identity)
      throw new Error('Incomplete keys');
    keys = getKeys(k.mnemonic, k.wallet, k.ord, k.identity);
  } else {
    if (!str(k.walletWif) || !str(k.ordWif) || !str(k.identityWif) || !k.identityWif)
      throw new Error('Incomplete keys');
    keys = getKeysFromWifs({ payPk: k.walletWif, ordPk: k.ordWif, identityPk: k.identityWif });
  }
  if (
    keys.identityAddress !== id ||
    keys.identityAddress !== e.addresses.identity ||
    keys.walletAddress !== e.addresses.wallet ||
    keys.ordAddress !== e.addresses.ord
  )
    throw new Error('The keys do not match the account');
  return keys as Keys;
};

/**
 * An account's stored keys as an entry carries them. Null when they can't be rebuilt exactly (very old key records
 * without an identity key or paths), so an account that would come back different is never sent.
 */
export const packKeys = (id: string, stored: Partial<Keys>): Pick<Entry, 'keys' | 'addresses'> | null => {
  const { walletWif, ordWif, identityWif, walletAddress, ordAddress } = stored;
  if (!walletWif || !ordWif || !identityWif || !walletAddress || !ordAddress) return null;
  const addresses = { identity: id, wallet: walletAddress, ord: ordAddress };
  const { mnemonic, walletDerivationPath: wallet, ordDerivationPath: ord, identityDerivationPath: identity } = stored;
  const keys: SyncedKeys =
    mnemonic && wallet && ord && identity ? { mnemonic, wallet, ord, identity } : { walletWif, ordWif, identityWif };
  // Words without their paths: sending only the WIFs would lose the words without saying so.
  if (mnemonic && !('mnemonic' in keys)) return null;
  try {
    const r = rebuildKeys(id, { keys, addresses });
    return r.walletWif === walletWif && r.ordWif === ordWif && r.identityWif === identityWif
      ? { keys, addresses }
      : null;
  } catch {
    return null;
  }
};
