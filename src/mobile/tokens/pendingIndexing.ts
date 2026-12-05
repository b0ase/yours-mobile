import { useEffect, useState } from 'react';
import type { OneSatContext } from '@1sat/actions';
import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { getPersonalLink } from '../names/personalToken';
import { getPaymail } from '../names/accountName';
import {
  OWN_TOKENS_EVENT,
  getFundRecord,
  listOwnTokens,
  needsIndexFunding,
  overlayLookup,
  withOwnToken,
  type OwnToken,
} from './indexFund';
import { cachedIssuerTokens, refreshIssuerTokens, registryHandles } from './issuerTokens';
import { ROOM_SETUP_DISMISSED_EVENT, withoutDismissed } from './roomSetup';

/**
 * Own tokens (minted on this device, the account's personal $NAME token, and every token bChatX's issuer registry
 * says this identity key issued, from any device: issuerTokens.ts) whose indexing fee is still unpaid. Shared by
 * the Wallet tab badge, the Wallet cards, the token-row chip (IndexChip) and the once-per-session reminder.
 * A token 1Sat hasn't seen yet (404 before it picks up the deploy) is pending too, marked `unseen`: its card says
 * "$X isn't indexed yet" until the indexer can price it. usePendingIndexing leaves out tokens whose card got
 * "Not now" (roomSetup.ts) unless asked not to (badges, row chips); ownTokens() lists every own token (Settings, Chat).
 */
export type PendingToken = OwnToken & { unseen?: boolean };
const EVENT = 'bwallet-pending-indexing';
let pending: PendingToken[] = [];
let checking: Promise<void> | null = null;
let checkedFor: string | null = null;
/** Asked again while a check ran (e.g. the registry added a token): run once more when it ends. */
let rerun: { ctx: OneSatContext; identityAddress?: string } | null = null;

export const ownTokens = (identityAddress?: string): OwnToken[] => {
  let list = listOwnTokens();
  for (const t of cachedIssuerTokens(identityAddress))
    if (!list.some((x) => sameId(x.tokenId, t.tokenId))) list = [...list, t];
  const link = getPersonalLink(identityAddress);
  if (link) list = withOwnToken(list, { tokenId: link.tokenId, ticker: link.ticker });
  return list;
};

const sameId = (a: string, b: string) => a.replace('.', '_').toLowerCase() === b.replace('.', '_').toLowerCase();

/** Handles this account is known by, for the issuer registry: its paymail name and its personal $NAME. */
const accountHandles = (identityAddress?: string) => () =>
  registryHandles(getPaymail(identityAddress), getPersonalLink(identityAddress)?.name);

const publish = (next: PendingToken[]) => {
  pending = next;
  window.dispatchEvent(new Event(EVENT));
};

export const recheckPendingIndexing = (ctx: OneSatContext, identityAddress?: string): Promise<void> => {
  if (checking) {
    rerun = { ctx, identityAddress };
    return checking;
  }
  checkedFor = identityAddress ?? '';
  checking = (async () => {
    const out: PendingToken[] = [];
    for (const t of ownTokens(identityAddress)) {
      if (getFundRecord(t.tokenId)) continue;
      const s = await overlayLookup(ctx, t.tokenId).catch(() => ({ state: 'error' as const }));
      if (s.state === 'unseen') out.push({ ...t, unseen: true });
      else if (s.state === 'known' && needsIndexFunding(s.status)) out.push(t);
    }
    publish(out);
  })().finally(() => {
    checking = null;
    const next = rerun;
    rerun = null;
    if (next) void recheckPendingIndexing(next.ctx, next.identityAddress);
  });
  return checking;
};

/** The last published list (every pending own token, "Not now" included). */
export const pendingIndexingNow = (): PendingToken[] => pending;

/** Drop a token right after its fee is paid (no wait for the indexer). */
export const markIndexingPaid = (tokenId: string) => publish(pending.filter((t) => t.tokenId !== tokenId));

/** The pending own token this id belongs to (the token-row chip shows for it), else undefined. */
export const pendingFor = (list: readonly PendingToken[], tokenId: string | undefined): PendingToken | undefined =>
  tokenId ? list.find((t) => sameId(t.tokenId, tokenId)) : undefined;

/**
 * Which pending tokens a surface shows: the Wallet cards and the session reminder leave out "Not now" tokens; the
 * Wallet badge and the token-row chip keep them (includeDismissed), so a token can't drop out of sight entirely.
 */
export const visiblePending = (list: PendingToken[], includeDismissed: boolean): PendingToken[] =>
  includeDismissed ? list : withoutDismissed(list);

export const usePendingIndexing = (
  ctx: OneSatContext | undefined,
  identityAddress?: string,
  /** true: keep tokens whose Wallet card got "Not now" (the Wallet badge and the token-row chip still show them). */
  { includeDismissed = false }: { includeDismissed?: boolean } = {},
): PendingToken[] => {
  const pick = () => visiblePending(pending, includeDismissed);
  const [list, setList] = useState(pick);
  useEffect(() => {
    const on = () => setList(pick());
    on();
    window.addEventListener(EVENT, on);
    window.addEventListener(ROOM_SETUP_DISMISSED_EVENT, on);
    return () => {
      window.removeEventListener(EVENT, on);
      window.removeEventListener(ROOM_SETUP_DISMISSED_EVENT, on);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includeDismissed]);
  useEffect(() => {
    if (!ctx) return;
    if (checkedFor !== (identityAddress ?? '')) void recheckPendingIndexing(ctx, identityAddress);
    // Tokens issued from another device (web, extension, phone): never waited on; a change rechecks (OWN_TOKENS_EVENT).
    void refreshIssuerTokens(ctx, identityAddress, accountHandles(identityAddress));
    const again = () => void recheckPendingIndexing(ctx, identityAddress);
    window.addEventListener(OWN_TOKENS_EVENT, again);
    return () => window.removeEventListener(OWN_TOKENS_EVENT, again);
  }, [ctx, identityAddress]);
  return list;
};

let remindedThisSession = false;
/** Once per app session: true the first time it's asked while something is pending. */
export const takeSessionReminder = (count: number): boolean => {
  if (remindedThisSession || count < 1) return false;
  remindedThisSession = true;
  return true;
};

/** Local notification only if permission was already granted (never prompts for this). */
export const notifyIfPermitted = async (title: string, body: string) => {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const { display } = await LocalNotifications.checkPermissions();
    if (display !== 'granted') return;
    await LocalNotifications.schedule({
      notifications: [{ id: 41_000 + Math.floor(Math.random() * 1000), title, body, isExactNotification: false }],
    });
  } catch {
    /* notifications unavailable */
  }
};
