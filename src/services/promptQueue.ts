/**
 * One approval at a time (10 Oct 2026, bChatX first sign-in): a site asked for two signatures at once, the second
 * request's SHOW_PROMPT replaced the first prompt mid-answer, and the side panel was left on a spinning Allow.
 * The prompt UI (side panel, in-page sheet or window) now keeps the prompt it is showing until it is answered;
 * later requests wait in the background's queue and the UI picks them up in turn (prompt-tab advance →
 * GET_NEXT_PROMPT).
 */
export type ShownPrompt = { kind: string; requestID?: string };

/**
 * Should a newly queued prompt be pushed into an already-open prompt UI now?
 * No while that UI is still showing a different request that is still pending; yes when it is idle (nothing
 * shown, or what it showed has been answered) or when the incoming request is the one it is showing (a refresh).
 */
export const shouldPushPrompt = (
  shown: ShownPrompt | undefined,
  shownStillPending: boolean,
  incoming: ShownPrompt,
): boolean => {
  if (!shown || !shownStillPending) return true;
  return shown.kind === incoming.kind && shown.requestID === incoming.requestID;
};

/**
 * A wallet call is waiting for the wallet to unlock. With the side panel open the panel must show its unlock
 * screen, and any prompt overlay still up there (its request gone) must be cleared first, or nothing appears and
 * the site's waitForAuthentication never resolves. Messages for the panel port, in order.
 */
export const panelUnlockMessages = () => [{ action: 'HIDE_PROMPT_PANEL' }, { action: 'SHOW_UNLOCK_PANEL' }] as const;

/**
 * Most sheets one site may have waiting at once (b-Aware, 15 Dec 2026). The permission manager's sheets were already
 * capped (permissionBundle.ts MAX_QUEUED_PER_SITE), but the wallet's own sheets (manifest, counterparty, envelope and
 * streaming, mintPrivate, Twetch, proveHoldings, swaps, theme offers) each had their own map with no limit, so a site
 * could queue sheets without end. Beyond this many, a new one is refused with a plain error and no sheet opens.
 */
export const MAX_PENDING_SHEETS_PER_SITE = 20;

type PendingSheet = { request: { originator?: string } };

/** How many sheets in `maps` belong to the site, its originator compared with `same`. */
export const pendingSheetsFor = (
  maps: Iterable<Map<string, PendingSheet>>,
  originator: string,
  same: (entry: string, site: string) => boolean,
): number => {
  let n = 0;
  for (const map of maps)
    for (const { request } of map.values()) if (request.originator && same(request.originator, originator)) n++;
  return n;
};

/** The refusal's reason when the site already has `count` sheets waiting, else null. */
export const sheetQueueFullReason = (count: number, host: string, walletName: string): string | null =>
  count >= MAX_PENDING_SHEETS_PER_SITE
    ? `${host} already has ${count} requests waiting for an answer. Answer or close them in ${walletName}, then try again.`
    : null;
