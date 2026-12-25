/**
 * Revoke and Block reach signing (CTO audit, 16 Dec 2026).
 *
 * A site may build an action with signAndProcess:false and sign it later. The toolbox only checks, at signAction, that
 * the same site built it, so an action built BEFORE Revoke All, Block or Coin return could still be signed after it.
 *
 * Each site has a revoke generation: a number kept in chrome.storage.local (one key per site, so two tabs bumping two
 * sites never overwrite each other) that only goes up. Revoke All, Block and Coin return bump it FIRST. Every action a
 * site builds unsigned is noted with the generation it was built under; its signAction is refused when:
 * - the generation has changed since (the site was revoked, blocked or its envelope returned meanwhile);
 * - the site is blocked;
 * - either of those can't be read (fail closed);
 * - the wallet has no note of the action (built before this worker started, or by another path).
 * Then the revoke aborts the site's actions still waiting to be signed (abortPending).
 */
import { internalRefusal } from './refusalCodes';
import { runEveryStep, type Step } from './everyStep';

export const REVOKE_GEN_PREFIX = 'bwxRevokeGen:';

/** Where the generations live: one value per site key (chrome.storage.local in the wallet, a Map in tests). */
export type RevokeGenBackend = {
  load(key: string): Promise<unknown>;
  save(key: string, value: number): Promise<void>;
};

/** A stored generation: a whole number ≥ 0, or nothing yet (0). Anything else can't be trusted: unreadable. */
const parseGen = (raw: unknown): number => {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  throw new Error('the revoke record for this site is damaged');
};

/** Per-site revoke generations. `get` and `bump` reject when storage can't be read or written. */
export class RevokeGenerations {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly backend: RevokeGenBackend,
    private readonly now: () => number = Date.now,
  ) {}

  async get(site: string): Promise<number> {
    if (!site) throw new Error('no site');
    return parseGen(await this.backend.load(REVOKE_GEN_PREFIX + site));
  }

  /**
   * Move the site's generation on. Never back to a value it had: at least one more than before, and at least the time
   * now, so a damaged record that is replaced can't land on a number an old action was noted with.
   */
  bump(site: string): Promise<number> {
    const run = async () => {
      if (!site) throw new Error('no site');
      const key = REVOKE_GEN_PREFIX + site;
      let cur = 0;
      try {
        cur = parseGen(await this.backend.load(key));
      } catch (e) {
        // A damaged record is replaced; a store that can't be read at all fails the save below too.
        if (!(e instanceof Error && /damaged/.test(e.message))) throw e;
      }
      const next = Math.max(cur + 1, this.now());
      await this.backend.save(key, next);
      return next;
    };
    const job = this.queue.then(run, run);
    this.queue = job.catch(() => undefined);
    return job;
  }
}

/** The wallet's generations: chrome.storage.local, device-wide (a revoke on any account reaches every account). */
export const chromeRevokeGenBackend = (): RevokeGenBackend => ({
  load: (key) =>
    new Promise((resolve, reject) =>
      chrome.storage.local.get(key, (v) => {
        const err = chrome.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve((v ?? {})[key]);
      }),
    ),
  save: (key, value) =>
    new Promise<void>((resolve, reject) =>
      chrome.storage.local.set({ [key]: value }, () => {
        const err = chrome.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve();
      }),
    ),
});

export const REVOKED_REASON =
  'permissions for this site were withdrawn after this request was prepared, so nothing was signed or paid. Ask the site to start again.';
export const REVOKE_UNKNOWN_REASON =
  "this site's permissions could not be checked, so nothing was signed or paid. Try again.";
export const NOT_NOTED_REASON =
  'this request is no longer open in the wallet, so nothing was signed or paid. Ask the site to start again.';

/** The action's site was revoked, blocked or its envelope returned after it was built. Nothing was signed. */
export const revokedRefusal = () => internalRefusal(REVOKED_REASON);
/** The generation or the block could not be read. Nothing was signed. */
export const revokeUnknownRefusal = () => internalRefusal(REVOKE_UNKNOWN_REASON);

type AnyFn = (...a: unknown[]) => Promise<unknown>;
type Noted = { site: string; gen: number; at: number };

/** Most unsigned site actions noted at once; past this the oldest note is dropped (that action can't be signed). */
export const MAX_NOTED = 1000;

export type RevokeGuardDeps = {
  generations: Pick<RevokeGenerations, 'get'>;
  /** Is the site blocked? Rejects when the block can't be read. `site` is as the call named it (port kept). */
  blocked: (site: string) => Promise<boolean>;
  /** Thrown for a blocked site (the wallet's usual "You blocked this site" refusal). */
  blockedError: () => Error;
  adminOriginator: string;
  normalize: (o: string) => string;
  log?: (m: string) => void;
  now?: () => number;
};

export type RevokeGuard = {
  /**
   * Abort every action this site built and has not signed (the wallet's own abort, as admin). Resolves to how many
   * were aborted. A failed abort is logged; its note is dropped anyway, so it can never be signed through here.
   */
  abortPending(site: string): Promise<number>;
  /** The references noted for a site (tests and logs). */
  pendingFor(site: string): string[];
};

/**
 * Install the revoke check on the wallet every site call goes through (mutates it, like the other guards). Site
 * createAction: the generation and the block are read first (unreadable or blocked → refused); an action handed back
 * unsigned is noted with that generation, and aborted at once if the generation moved while it was built. Site
 * signAction: refused unless the note exists and the generation and block still read the same.
 */
export function guardRevokedSites<T extends object>(wallet: T, deps: RevokeGuardDeps): RevokeGuard {
  const w = wallet as Record<string, unknown>;
  const create = w.createAction as AnyFn | undefined;
  const sign = w.signAction as AnyFn | undefined;
  const abort = w.abortAction as AnyFn | undefined;
  if (typeof create !== 'function' || typeof sign !== 'function' || typeof abort !== 'function')
    throw new Error('guardRevokedSites: wallet is missing createAction/signAction/abortAction');
  const log = deps.log ?? console.warn;
  const now = deps.now ?? Date.now;
  const noted = new Map<string, Noted>();

  const siteOf = (originator: unknown): string | undefined =>
    typeof originator === 'string' && originator && originator !== deps.adminOriginator
      ? deps.normalize(originator)
      : undefined;
  const genOf = async (site: string): Promise<number> => {
    try {
      return await deps.generations.get(site);
    } catch (e) {
      log(`[revoke] generation for ${site} could not be read: ${String(e)}`);
      throw revokeUnknownRefusal();
    }
  };
  const assertNotBlocked = async (site: string, asked: string) => {
    let blocked: boolean;
    try {
      blocked = await deps.blocked(asked);
    } catch (e) {
      log(`[revoke] block for ${site} could not be read: ${String(e)}`);
      throw revokeUnknownRefusal();
    }
    if (blocked) throw deps.blockedError();
  };
  const abortOne = async (reference: string): Promise<boolean> => {
    noted.delete(reference);
    try {
      const r = (await abort.call(wallet, { reference }, deps.adminOriginator)) as { aborted?: unknown } | undefined;
      return r?.aborted === true;
    } catch (e) {
      log(`[revoke] could not abort ${reference}: ${String(e)}`);
      return false;
    }
  };
  const note = (reference: string, n: Noted) => {
    noted.set(reference, n);
    while (noted.size > MAX_NOTED) noted.delete(noted.keys().next().value as string);
  };

  w.createAction = async (...a: unknown[]) => {
    const site = siteOf(a[1]);
    if (!site) return create.apply(wallet, a);
    // Read before the action is built: a revoke while it is being built moves the generation past this one.
    const gen = await genOf(site);
    await assertNotBlocked(site, a[1] as string);
    const r = await create.apply(wallet, a);
    const reference = (r as { signableTransaction?: { reference?: unknown } } | null)?.signableTransaction?.reference;
    if (typeof reference === 'string') {
      note(reference, { site, gen, at: now() });
      let after: number | undefined;
      try {
        after = await deps.generations.get(site);
      } catch {
        after = undefined;
      }
      if (after !== gen) {
        await abortOne(reference);
        throw after === undefined ? revokeUnknownRefusal() : revokedRefusal();
      }
    }
    return r;
  };

  w.signAction = async (...a: unknown[]) => {
    const site = siteOf(a[1]);
    if (!site) return sign.apply(wallet, a);
    const reference = String((a[0] as { reference?: unknown } | null)?.reference ?? '');
    const n = noted.get(reference);
    if (!n || n.site !== site) throw internalRefusal(NOT_NOTED_REASON);
    if ((await genOf(site)) !== n.gen) {
      await abortOne(reference);
      throw revokedRefusal();
    }
    let blocked: boolean;
    try {
      blocked = await deps.blocked(a[1] as string);
    } catch (e) {
      // Unreadable: refused, and left for the site to retry or abort (or the revoke that follows to abort).
      log(`[revoke] block for ${site} could not be read: ${String(e)}`);
      throw revokeUnknownRefusal();
    }
    if (blocked) {
      await abortOne(reference);
      throw deps.blockedError();
    }
    try {
      return await sign.apply(wallet, a);
    } finally {
      noted.delete(reference);
    }
  };

  w.abortAction = async (...a: unknown[]) => {
    const r = await abort.apply(wallet, a);
    const reference = (a[0] as { reference?: unknown } | null)?.reference;
    if ((r as { aborted?: unknown } | null)?.aborted === true && typeof reference === 'string') noted.delete(reference);
    return r;
  };

  return {
    abortPending: async (site: string) => {
      const key = deps.normalize(site);
      let n = 0;
      for (const [reference, v] of [...noted]) if (v.site === key && (await abortOne(reference))) n++;
      return n;
    },
    pendingFor: (site: string) => {
      const key = deps.normalize(site);
      return [...noted].filter(([, v]) => v.site === key).map(([r]) => r);
    },
  };
}

export type RevokeKind = 'revokeAll' | 'block' | 'coinReturn';
/** One revoke as logged: when it was asked for, and when it took effect (after the generation and the aborts). */
export type RevokeRecord = {
  kind: RevokeKind;
  requestedAt: number;
  /** Absent when the generation (or, for Block, the block itself) could not be written: signing was not cut off. */
  effectiveAt?: number;
  /** Steps that failed, if any. */
  failed?: string[];
};

/**
 * Run a revoke in the order that makes it reach signing: the generation bump, then `first` (Block: the block itself),
 * then the other steps (grants, envelope…), then the site's unsigned actions are aborted. Every step runs whatever the
 * others do (runEveryStep); the failures are returned. The request and effective times are logged with `record`.
 */
export async function runSiteRevoke(opts: {
  kind: RevokeKind;
  bump: () => Promise<unknown>;
  first?: readonly Step[];
  steps: readonly Step[];
  abortPending: () => Promise<unknown>;
  record: (r: RevokeRecord) => Promise<unknown> | void;
  now?: () => number;
  requestedAt?: number;
  log?: (m: string) => void;
}): Promise<string[]> {
  const now = opts.now ?? Date.now;
  const requestedAt = opts.requestedAt ?? now();
  const firstLabels = ['revoke generation', ...(opts.first ?? []).map(([l]) => l)];
  const failed = await runEveryStep(
    [['revoke generation', opts.bump], ...(opts.first ?? []), ...opts.steps, ['pending actions', opts.abortPending]],
    opts.log,
  );
  const cutOff = !failed.some((f) => firstLabels.some((l) => f.startsWith(`${l}:`)));
  const rec: RevokeRecord = {
    kind: opts.kind,
    requestedAt,
    ...(cutOff ? { effectiveAt: now() } : {}),
    ...(failed.length ? { failed } : {}),
  };
  try {
    await opts.record(rec);
  } catch {
    /* the log never stops a revoke */
  }
  return failed;
}
