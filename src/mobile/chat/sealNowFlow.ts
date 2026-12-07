/**
 * "Seal it now": seal the viewer's own record from this wallet (rules and WHY: sealNow.ts). Every outside effect is
 * injected (sealNowFlow.test.ts), as nativeSeal.ts does.
 *
 * The order is bit-sign seal-now-client.ts sealWithOwnWallet's, on the same route (signatures/[id]/reinscribe):
 *   1. GET reinscribe: the server hands out the payload BEFORE any money moves, and refuses there when the record may
 *      not be sealed. No payload → stop; nothing is sent;
 *   2. the wallet's own payment approval sheet, then Face ID / passcode or the wallet password (sealApproval.ts);
 *   3. ⚠ THE MONEY MOVES HERE, and only here: the wallet's own createAction, one 0-sat OP_FALSE OP_RETURN output
 *      carrying the payload (brc100-inscribe), acceptDelayedBroadcast false, so the wallet broadcasts itself;
 *   4. POST reinscribe {txid, beefHex}: the server checks the transaction carries the document's hash and records it.
 *
 * ⚠ ONCE THE MONEY MAY HAVE MOVED, NEVER A SECOND PRESS. A failure at 4, an unclear failure at 3, or a record the server
 * couldn't update is HELD for that record on this phone (`hold`): the card then says so and offers no button for it.
 * HandCash is never involved: the POST always carries the txid this wallet produced, so the route's HandCash branch
 * (taken only when no txid is sent) can't run.
 */
import { provablyNotPaid } from './nativeSeal';
import { sealScriptFee } from './sealFee';
import {
  SEAL_NOW_FAILED,
  SEAL_NOW_UNRECORDED_WARNING,
  SEAL_NOW_UNSURE,
  sealNowLockingScriptHex,
  sealPayloadOf,
  sentNotRecordedText,
} from './sealNow';
import { NOT_SIGNED_PREFIX } from './roomDocState';

const HEX64 = /^[0-9a-f]{64}$/;

/** The description this seal's createAction carries (bit-sign brc100-inscribe's own). */
export const SEAL_NOW_ACTION_DESCRIPTION = 'bit-sign: seal a document on chain';

export type SealNowApproval = 'approved' | 'declined' | 'device_auth_failed' | 'password_failed';

export type SealNowCreateAction = (args: {
  description: string;
  outputs: { satoshis: number; lockingScript: string; outputDescription: string }[];
  options: { acceptDelayedBroadcast: boolean };
}) => Promise<{ txid?: string; tx?: number[] }>;

/** A seal this phone sent (or may have sent) for a record, that the server has not recorded. */
export type HeldSealNow = { txid: string | null; at: number };

export interface SealNowDeps {
  /** GET /api/bitsign/signatures/{sigId}/reinscribe → its body (throws on a failed call). */
  plan: (sigId: string) => Promise<unknown>;
  /** The approval sheet, then Face ID / passcode or the wallet password. Only 'approved' seals. */
  approve: (a: { documentHash: string; feeSats: number }) => Promise<SealNowApproval>;
  /** The wallet's own createAction (it funds, signs and broadcasts). */
  createAction: SealNowCreateAction;
  /** POST /api/bitsign/signatures/{sigId}/reinscribe {txid, beefHex} → its body (throws on a failed call). */
  record: (sigId: string, body: { txid: string; beefHex?: string }) => Promise<unknown>;
  /** The wallet's fee rate (sat/kB), for the sheet's amount. */
  satsPerKb: number;
  hold: { get: (sigId: string) => HeldSealNow | null; set: (sigId: string, h: HeldSealNow) => void };
  now?: () => number;
  log?: (msg: string, detail?: unknown) => void;
}

export type SealNowOutcome =
  /** On chain and recorded (or on chain with `warning` when the record didn't update). */
  | { k: 'sealed'; txid: string; warning: string | null }
  /** Nothing went out: the button may be pressed again. */
  | { k: 'not_sent'; text: string }
  /** Sent (or maybe sent) and not recorded: held, never offered again. */
  | { k: 'held'; text: string; txid: string | null };

/** The card's line for a held record. */
export const heldText = (h: HeldSealNow): string => (h.txid ? sentNotRecordedText(h.txid) : SEAL_NOW_UNSURE);

const approvalText = (a: SealNowApproval): string =>
  a === 'device_auth_failed'
    ? `${NOT_SIGNED_PREFIX} Face ID didn't complete. Nothing was sent.`
    : a === 'password_failed'
      ? `${NOT_SIGNED_PREFIX} The wallet password wasn't confirmed. Nothing was sent.`
      : SEAL_NOW_FAILED;

const errText = (e: unknown) => (e instanceof Error ? e.message : typeof e === 'string' ? e : '');
const txidOf = (v: unknown): string => {
  const t = (v as { txid?: unknown } | null)?.txid;
  return typeof t === 'string' && HEX64.test(t.trim().toLowerCase()) ? t.trim().toLowerCase() : '';
};
const toHex = (bytes: number[]) => bytes.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join('');

export async function sealNow(sigId: string, deps: SealNowDeps): Promise<SealNowOutcome> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m, d) => console.warn(`[sealNow] ${m}`, d ?? ''));
  const held = deps.hold.get(sigId);
  if (held) return { k: 'held', text: heldText(held), txid: held.txid };

  // 1. The payload, from the server, before any money.
  let payload: Record<string, unknown> | null;
  let refusal = '';
  try {
    const body = await deps.plan(sigId);
    payload = sealPayloadOf(body);
    const b = (body ?? {}) as { message?: unknown; error?: unknown };
    refusal = typeof b.message === 'string' ? b.message : typeof b.error === 'string' ? b.error : '';
  } catch (e) {
    log('plan failed', errText(e));
    return { k: 'not_sent', text: SEAL_NOW_FAILED };
  }
  if (!payload) return { k: 'not_sent', text: refusal ? `${SEAL_NOW_FAILED} ${refusal}` : SEAL_NOW_FAILED };

  const lockingScript = sealNowLockingScriptHex(payload);
  const documentHash = String(payload.documentHash).toLowerCase();

  // 2. The sheet, then the phone's prompt. Anything but 'approved' sends nothing.
  let approval: SealNowApproval;
  try {
    approval = await deps.approve({ documentHash, feeSats: sealScriptFee(lockingScript, deps.satsPerKb) });
  } catch {
    approval = 'device_auth_failed';
  }
  if (approval !== 'approved') return { k: 'not_sent', text: approvalText(approval) };

  // 3. ⚠ THE MONEY MOVES HERE.
  let paid: { txid?: string; tx?: number[] };
  try {
    paid = await deps.createAction({
      description: SEAL_NOW_ACTION_DESCRIPTION,
      outputs: [{ satoshis: 0, lockingScript, outputDescription: 'Document seal (OP_RETURN)' }],
      options: { acceptDelayedBroadcast: false },
    });
  } catch (e) {
    const t = txidOf(e);
    if (!t && provablyNotPaid(e)) {
      log('wallet refused', errText(e));
      return { k: 'not_sent', text: SEAL_NOW_FAILED };
    }
    if (!t) {
      // It may have gone out: held, never a second press.
      log('createAction unclear', errText(e));
      deps.hold.set(sigId, { txid: null, at: now() });
      return { k: 'held', text: SEAL_NOW_UNSURE, txid: null };
    }
    paid = { txid: t };
  }
  const txid = txidOf(paid);
  if (!txid) {
    log('createAction answered no txid');
    deps.hold.set(sigId, { txid: null, at: now() });
    return { k: 'held', text: SEAL_NOW_UNSURE, txid: null };
  }
  const beefHex = Array.isArray(paid.tx) && paid.tx.length ? toHex(paid.tx) : undefined;

  // 4. Recorded by the server, which checks the transaction carries the document's hash.
  let res: { ok?: unknown; txid?: unknown; recorded?: unknown; warning?: unknown };
  try {
    res = ((await deps.record(sigId, beefHex ? { txid, beefHex } : { txid })) ?? {}) as typeof res;
  } catch (e) {
    log(`sent ${txid} but not recorded`, errText(e));
    deps.hold.set(sigId, { txid, at: now() });
    return { k: 'held', text: sentNotRecordedText(txid), txid };
  }
  if (res.ok !== true) {
    log(`sent ${txid} but not recorded`, res);
    deps.hold.set(sigId, { txid, at: now() });
    return { k: 'held', text: sentNotRecordedText(txid), txid };
  }
  const out = txidOf(res) || txid;
  if (res.recorded === false) {
    // On chain, but the record didn't update: a later lookup could offer it again, so it is held too.
    deps.hold.set(sigId, { txid: out, at: now() });
    return { k: 'sealed', txid: out, warning: SEAL_NOW_UNRECORDED_WARNING };
  }
  return { k: 'sealed', txid: out, warning: null };
}

// ─── The hold, on this phone ───────────────────────────────────────────────────────────────────────────────────────

export const SEAL_NOW_HOLD_KEY = 'bwx.sealNow.held.v1';

type KV = { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void };

/** The hold kept in storage (localStorage on the phone). A store that can't be read or written holds in memory. */
export const sealNowHold = (kv: () => KV | null) => {
  const mem = new Map<string, HeldSealNow>();
  const read = (): Record<string, HeldSealNow> => {
    try {
      const raw = kv()?.getItem(SEAL_NOW_HOLD_KEY);
      const v = raw ? (JSON.parse(raw) as unknown) : null;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, HeldSealNow>) : {};
    } catch {
      return {};
    }
  };
  return {
    get: (sigId: string): HeldSealNow | null => {
      const h = mem.get(sigId) ?? read()[sigId];
      return h && typeof h === 'object'
        ? { txid: typeof h.txid === 'string' ? h.txid : null, at: Number(h.at) || 0 }
        : null;
    },
    set: (sigId: string, h: HeldSealNow) => {
      mem.set(sigId, h);
      try {
        const all = read();
        all[sigId] = h;
        kv()?.setItem(SEAL_NOW_HOLD_KEY, JSON.stringify(all));
      } catch {
        /* kept in memory for this session */
      }
    },
  };
};
