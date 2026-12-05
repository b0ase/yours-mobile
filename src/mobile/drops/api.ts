/**
 * Network side of Scam City drops (contract §2a, §3, §5). `fetch` and the wallet are passed in so tests run offline.
 * The only signatures made here are the BRC-43 request signatures that prove "this is my identity key" to the game;
 * no transaction is built or signed in this file.
 */
import { Utils, type WalletInterface } from '@bsv/sdk';
import { checkOrdProof } from '../names/names';
import {
  DROPS_API,
  DROPS_KEY_ID,
  DROPS_PROTOCOL,
  listMessage,
  paidMessage,
  parseListResponse,
  sortedIds,
  type ListResponse,
} from './voucher';

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type Signer = Pick<WalletInterface, 'createSignature'>;

/** The picker address lookup named in contract §2a. */
export const ORD_LOOKUP = 'https://pay.bwallet.space/api/paymail/ord';
export const ORD_DOMAIN = 'bwalletx.com';

const sign = async (wallet: Signer, message: string) => {
  const { signature } = await wallet.createSignature({
    data: Utils.toArray(message, 'utf8'),
    protocolID: DROPS_PROTOCOL,
    keyID: DROPS_KEY_ID,
    counterparty: 'anyone',
  });
  return Utils.toHex(signature);
};

/** Pending vouchers and their drops for `idKey` (contract §3). Throws on a network or HTTP failure. */
export const fetchPending = async (
  f: Fetch,
  wallet: Signer,
  idKey: string,
  now = Date.now(),
): Promise<ListResponse> => {
  const sig = await sign(wallet, listMessage(idKey, now));
  const q = new URLSearchParams({ key: idKey, t: String(now), sig });
  const r = await f(`${DROPS_API}/vouchers?${q.toString()}`, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`The game answered ${r.status}.`);
  return parseListResponse(await r.json());
};

/**
 * Tell the game a batch is paid (contract §5). True when it is recorded (200, including "already recorded"); false
 * means try again later. Never throws.
 */
export const reportPaid = async (
  f: Fetch,
  wallet: Signer,
  idKey: string,
  txid: string,
  voucherIds: readonly string[],
  now = Date.now(),
): Promise<boolean> => {
  try {
    const vouchers = sortedIds(voucherIds);
    const sig = await sign(wallet, paidMessage(idKey, now, txid, vouchers));
    const r = await f(`${DROPS_API}/vouchers/paid`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: idKey, t: now, txid, vouchers, sig }),
    });
    return r.status === 200;
  } catch {
    return false;
  }
};

/** Attempts per report within one run; whatever is still unrecorded waits for the next run. */
export const REPORT_TRIES = 3;

/** reportPaid, tried up to REPORT_TRIES times back to back (with `pause` between tries). */
export const reportWithRetry = async (
  send: () => Promise<boolean>,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ ok: boolean; tries: number }> => {
  for (let i = 1; i <= REPORT_TRIES; i++) {
    if (await send()) return { ok: true, tries: i };
    if (i < REPORT_TRIES) await pause(1000 * i);
  }
  return { ok: false, tries: REPORT_TRIES };
};

export type Recheck = 'ok' | 'changed' | 'unproven' | 'unreachable';

/**
 * Re-resolve the picker's ordinals address and check its owner signature (contract §2a). 'ok' only when the host's
 * address equals the voucher's pickerAddress AND carries a proof by pickerKey. 'unreachable' (network, 5xx) skips
 * the voucher this run; 'changed' and 'unproven' refuse it.
 */
export const recheckPickerAddress = async (
  f: Fetch,
  alias: string,
  pickerKey: string,
  pickerAddress: string,
  base = ORD_LOOKUP,
  domain = ORD_DOMAIN,
): Promise<Recheck> => {
  let r: Response;
  try {
    r = await f(`${base}/${encodeURIComponent(alias)}@${domain}`, { headers: { accept: 'application/json' } });
  } catch {
    return 'unreachable';
  }
  if (r.status >= 500 || r.status === 429) return 'unreachable';
  if (!r.ok) return 'changed';
  const j = (await r.json().catch(() => null)) as { address?: unknown; ordProof?: unknown } | null;
  if (!j || j.address !== pickerAddress) return 'changed';
  return (await checkOrdProof(pickerKey, pickerAddress, j.ordProof)) === 'ok' ? 'ok' : 'unproven';
};
