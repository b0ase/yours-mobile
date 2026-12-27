/**
 * The left-unticked record at work (leftUnticked.ts holds the rules): what a site's repeat request gets, what an answered
 * card adds, and how the person changes it. The background passes in its storage, clock and account.
 */
import { APP_NAME } from '../mobile/storeBuild';
import { buildSheetModel, type BundleRequest } from './permissionBundle';
import {
  SiteTaps,
  leftEntry,
  leftKey,
  leftList,
  noticed,
  refusedAgain,
  staysLeftOut,
  waitsAgain,
  withLeft,
  withoutLeft,
} from './leftUnticked';
import { PROMPT_EXPIRED_CODE } from './promptWatchdog';
import { isUserDenied } from './userDenied';

export type LeftStatus = 'none' | 'wait' | 'ask';

export interface LeftOutDeps {
  load: () => Promise<unknown>;
  save: (all: unknown) => Promise<void>;
  /** The open account's identity key, or ''. */
  account: () => string;
  now?: () => number;
  /** Shows the small wallet notice for one refused repeat. */
  notify?: (site: string, line: string) => void;
}

/** What the person answered on one card. */
export interface CardAnswer {
  /** Allow was tapped. */
  approved?: boolean;
  /** Not now, on a card whose every line started unticked and still was. */
  leftUnticked?: boolean;
  block?: boolean;
  /** The card changed under the tap, so nothing was answered. */
  stale?: boolean;
}

/** Most notices in any NOTICE_GAP_MS, all sites together. */
export const NOTICE_GAP_MS = 60_000;

/** The person closed the wallet's card or window: their No, like Not now. */
export const DISMISSED = 'User dismissed the request';
/**
 * Was this refusal the person's own No to a card they could see? Not an expiry: a card nobody answered may never have
 * been noticed, so it only starts the same wait over (cameBack below). Not a failure of the wallet's either
 * (never shown, queue full, pairing ended, account changed, card changed under the tap).
 */
export const personRefused = (error: unknown, onScreen: boolean): boolean =>
  isUserDenied(error) || (onScreen && error instanceof Error && error.message === DISMISSED);

export class LeftOut {
  readonly taps: SiteTaps;
  private writes: Promise<unknown> = Promise.resolve();
  private lastNotice = -Infinity;
  private readonly now: () => number;

  constructor(private readonly deps: LeftOutDeps) {
    this.now = deps.now ?? Date.now;
    this.taps = new SiteTaps(this.now);
  }

  private update(fn: (all: unknown) => unknown): Promise<void> {
    const run = this.writes.then(async () => this.deps.save(fn(await this.deps.load())));
    this.writes = run.catch((error: unknown) => console.warn('[leftOut] record not saved:', error));
    return run;
  }
  /** Every write so far is in the record. */
  settled = (): Promise<unknown> => this.writes;

  /** 'none': never left out. 'wait': refused without a card. 'ask': one card for it. An unreadable record asks. */
  async status(originator: string | undefined, key: string | undefined): Promise<LeftStatus> {
    if (!originator || !key) return 'none';
    try {
      await this.writes;
      const entry = leftEntry(await this.deps.load(), this.deps.account(), originator, key);
      if (!entry) return 'none';
      return staysLeftOut(entry, this.taps.recent(originator), this.now()) ? 'wait' : 'ask';
    } catch {
      return 'none';
    }
  }

  /**
   * A repeat was refused without a card: one notice says so and where to change it. One for each time a line was left
   * out, and never two close together, however often the site asks.
   */
  async refusedQuietly(originator: string, key: string): Promise<void> {
    const account = this.deps.account();
    const entry = leftEntry(await this.deps.load().catch(() => undefined), account, originator, key);
    if (!entry || entry.told === entry.times || this.now() - this.lastNotice < NOTICE_GAP_MS) return;
    this.lastNotice = this.now();
    this.deps.notify?.(originator, entry.text);
    await this.update((all) => noticed(all, account, originator, key)).catch(() => undefined);
  }

  /** One answered card: what it left out, and what it allowed that had been left out before. */
  answered(originator: string, answer: CardAnswer, denied: BundleRequest[], granted: BundleRequest[]): Promise<void> {
    const account = this.deps.account();
    if (!account || !originator || answer.block || answer.stale) return Promise.resolve();
    const left = answer.approved === true || answer.leftUnticked === true ? denied : [];
    // Read together, so two that say the same are told apart here as on the card; and without the "New: " of a line that
    // joined late.
    const kept = left.filter((r) => leftKey(r)).map((r) => ({ ...r, addedLive: undefined }));
    const drawn = kept.length ? buildSheetModel({ originator, items: kept }).lines : [];
    const lines = kept.flatMap((r) => {
      const key = leftKey(r);
      const line = drawn.find((l) => l.requestID === r.requestID);
      return key && line ? [{ key, text: line.tag ? `${line.text} (${line.tag})` : line.text }] : [];
    });
    const given = granted.map(leftKey).filter((k): k is string => !!k);
    if (lines.length === 0 && given.length === 0) return Promise.resolve();
    return this.update((all) =>
      withLeft(
        given.length ? withoutLeft(all, originator, account, given) : all,
        account,
        originator,
        lines,
        this.now(),
      ),
    ).catch(() => undefined);
  }

  /**
   * A card that came back for one line was settled with `error`. The person's own No makes the wait longer; a card left
   * to expire starts the same wait over, so one tap never brings card after card.
   */
  cameBack(originator: string, key: string, askedAt: number, error: unknown, onScreen: boolean): Promise<void> {
    const account = this.deps.account();
    if (!account) return Promise.resolve();
    if ((error as { code?: unknown } | undefined)?.code === PROMPT_EXPIRED_CODE)
      return this.update((all) => waitsAgain(all, account, originator, key, this.now())).catch(() => undefined);
    if (!personRefused(error, onScreen)) return Promise.resolve();
    return this.update((all) => refusedAgain(all, account, originator, key, askedAt, this.now())).catch(
      () => undefined,
    );
  }

  /** Settings: this account's record. */
  async list() {
    await this.writes;
    return leftList(await this.deps.load(), this.deps.account());
  }
  /** Settings › "Let it ask again". */
  letAskAgain = (site: string, key: string): Promise<void> =>
    this.update((all) => withoutLeft(all, site, this.deps.account(), [key]));
  /** Revoke all: for the open account, or for every account. */
  forget(originator: string, everyAccount: boolean): Promise<void> {
    const account = this.deps.account();
    if (!everyAccount && !account) return Promise.resolve();
    return this.update((all) => withoutLeft(all, originator, everyAccount ? undefined : account));
  }
}

/** The person's own earlier answer to this request, given again without a card: which one, or null to go on. */
export const earlierAnswer = (o: {
  blocked: boolean;
  left: LeftStatus;
  /** Refused earlier this browser session. */
  refusedBefore: boolean;
  /** "Share your identity" was unticked for this site. */
  identityDeclined: boolean;
}): 'left' | 'denied' | null => {
  // A blocked site gets the block's own answer.
  if (o.blocked) return o.left === 'none' && o.refusedBefore ? 'denied' : null;
  if (o.identityDeclined) return 'denied';
  if (o.left === 'wait') return 'left';
  return o.left === 'none' && o.refusedBefore ? 'denied' : null;
};

/** The notice's words. */
export const leftNotice = (site: string, line: string) => ({
  title: `${site} can't do something`,
  message: `You left this unticked: ${line}. To change it: Settings › Permissions › Left unticked in ${APP_NAME}.`,
});
