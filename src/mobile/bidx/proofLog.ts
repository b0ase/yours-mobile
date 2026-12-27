/**
 * bIDX › "Who you've shown it to": each certificate an outside site was shown, on this device only.
 *
 * Written from one place, the wallet every site call goes through (initWallet.ts recordProofs), so the extension, the
 * in-app browser, framed bApps and paired sites are all covered. Kept per account under PROOF_LOG_KEY in
 * chrome.storage.local: when, the site's host and which details in plain words. Never a value, never sent anywhere.
 * A refused or failed request is not a share, so it isn't here. Removed with the account
 * (accountSync/engine.ts removeAccountHere) and with the wallet (forgot/wipe.ts clears chrome.storage.local).
 */
import { certFieldName, isKnownCertType } from '../../services/certificateWords';
import { PAIRED_SUFFIX } from '../../services/originKey';

export const PROOF_LOG_KEY = 'bwxProofLog';
/** Newest kept per account. */
export const MAX_PROOFS = 200;
const MAX_FIELDS = 20;

export type ProofEntry = {
  at: number;
  /** The site's host. */
  site: string;
  /** Plain names of the details shown ("Over 18"), never their values. */
  fields: string[];
  /** A certificate other than the ID check. */
  other?: true;
  /** The site was linked by QR code, so its address is what it said it was. */
  linked?: true;
};
export type ProofLog = Record<string, ProofEntry[]>;

/** The host an originator names; a paired site's key ("<host>.c<channel>.paired.invalid") gives the host it claimed. */
export const proofSite = (originator: string): Pick<ProofEntry, 'site' | 'linked'> => {
  const host = originator
    .replace(/^[a-z][a-z\d+.-]*:\/\//i, '')
    .split(/[/?#]/)[0]
    .slice(0, 400);
  const at = host.toLowerCase().indexOf(PAIRED_SUFFIX);
  if (at < 0) return { site: host.slice(0, 253) };
  return { site: host.slice(0, at).replace(/\.c[0-9a-f]{44}$/i, ''), linked: true };
};

/** One entry for a successful proof. Pure. */
export const proofEntry = (
  originator: string,
  type: string | undefined,
  fields: readonly string[],
  at: number,
): ProofEntry => ({
  at,
  ...proofSite(originator),
  fields: fields.slice(0, MAX_FIELDS).map((f) => certFieldName(type, String(f)).slice(0, 60)),
  ...(isKnownCertType(type) ? {} : { other: true as const }),
});

/** Newest first, capped, the other accounts untouched. Pure. */
export const addProof = (log: ProofLog, account: string, e: ProofEntry): ProofLog => ({
  ...log,
  [account]: [e, ...(log[account] ?? [])].slice(0, MAX_PROOFS),
});

type Area = {
  get: (k: string[]) => Promise<Record<string, unknown>>;
  set: (v: Record<string, unknown>) => Promise<void>;
};
const area = (): Area | null =>
  (globalThis as { chrome?: { storage?: { local?: Area } } }).chrome?.storage?.local ?? null;

const asLog = (v: unknown): ProofLog => (v && typeof v === 'object' && !Array.isArray(v) ? (v as ProofLog) : {});

// One write at a time, across the background and the wallet's pages where the browser has locks.
let chain: Promise<unknown> = Promise.resolve();
const update = (fn: (log: ProofLog, accounts: unknown) => ProofLog | null): Promise<void> => {
  const run = async () => {
    const a = area();
    if (!a) return;
    const got = await a.get([PROOF_LOG_KEY, 'accounts']);
    const next = fn(asLog(got[PROOF_LOG_KEY]), got.accounts);
    if (next) await a.set({ [PROOF_LOG_KEY]: next });
  };
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  const done = chain.then(() => (locks ? locks.request(PROOF_LOG_KEY, run) : run()) as Promise<void>);
  chain = done.catch(() => undefined);
  return done;
};

export const loadProofs = async (account: string): Promise<ProofEntry[]> => {
  const a = area();
  if (!a || !account) return [];
  const list = asLog((await a.get([PROOF_LOG_KEY]))[PROOF_LOG_KEY])[account];
  return Array.isArray(list) ? list : [];
};

/** Keep one share. An account that is no longer on this device gets none (a proof still running as it was removed). */
export const recordProof = (account: string, e: ProofEntry): Promise<void> =>
  update((log, accounts) =>
    accounts && typeof accounts === 'object' && !Object.hasOwn(accounts, account) ? null : addProof(log, account, e),
  );

/** Clear, and the account's removal. */
export const forgetProofs = (account: string): Promise<void> =>
  update((log) => {
    if (!Object.hasOwn(log, account)) return null;
    const { [account]: _gone, ...rest } = log;
    return rest;
  });

type Prove = (args: unknown, originator?: string) => Promise<unknown>;

/**
 * Wrap the wallet's proveCertificate so each one an outside site got is recorded. After the permission check and the
 * proof itself, so nothing refused or failed is kept. The record never holds up or fails the site's answer.
 */
export function recordProofs<T extends object>(
  wallet: T,
  deps: {
    adminOriginator: string;
    account: string;
    now?: () => number;
    record?: (account: string, e: ProofEntry) => Promise<void>;
  },
): T {
  const w = wallet as { proveCertificate?: Prove };
  const original = w.proveCertificate;
  if (typeof original !== 'function') throw new Error('recordProofs: the wallet has no proveCertificate');
  const record = deps.record ?? recordProof;
  w.proveCertificate = async (args, originator) => {
    const result = await original.call(wallet, args, originator);
    if (originator && originator !== deps.adminOriginator && deps.account) {
      try {
        const type = (args as { certificate?: { type?: string } }).certificate?.type;
        const shown = Object.keys((result as { keyringForVerifier?: object } | null)?.keyringForVerifier ?? {});
        void record(deps.account, proofEntry(originator, type, shown, (deps.now ?? Date.now)())).catch((e: unknown) =>
          console.warn('[bIDX] could not record a share:', e),
        );
      } catch (e) {
        console.warn('[bIDX] could not record a share:', e);
      }
    }
    return result;
  };
  return wallet;
}
