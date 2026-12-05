/**
 * Telling the room about a withdrawn private offer (bit-sign #846). The withdraw already happened on chain, so a failed
 * notice never undoes it; it waits on this device and goes again, with the same txid and signature.
 */
import { describe, expect, test } from 'bun:test';
import { BchatClient, ChatApiError, type Http } from './api';
import {
  WITHDRAW_NOTICE_MAX_AGE_MS,
  flushWithdrawNotices,
  notifyOfferWithdrawn,
  readNotices,
  type NoticeStore,
  type SendNotice,
} from './offerWithdrawNotice';
import { WITHDRAWN_ROOM_PENDING_LINE } from '../../services/swapAction';

const mem = (): NoticeStore & { v: string | null } => {
  const s = {
    v: null as string | null,
    get: () => s.v,
    set: (x: string) => void (s.v = x),
  };
  return s;
};
const TXID = 'ab'.repeat(32);
const SIG = '3044' + '0a'.repeat(30);
const N = { ticker: 'SCAM', ref: 'deal-1', txid: TXID, signature: SIG, account: 'acct-1' };
const NOW = 1_800_000_000_000;

describe('withdrawn offer notice', () => {
  test('the line when the room has not heard yet', () => {
    expect(WITHDRAWN_ROOM_PENDING_LINE).toBe('Withdrawn. The room will update shortly.');
  });

  test('a POST failure does not undo the withdraw: false, and the notice is kept for later', async () => {
    const store = mem();
    const send: SendNotice = async () => {
      throw new ChatApiError('Network error', 0);
    };
    expect(await notifyOfferWithdrawn(send, N, store, NOW)).toBe(false);
    expect(readNotices(store)).toEqual([{ ...N, at: NOW }]);
  });

  test('the retry on the next open sends the same txid and signature, then forgets it', async () => {
    const store = mem();
    await notifyOfferWithdrawn(
      async () => {
        throw new ChatApiError('bChat error 502', 502);
      },
      N,
      store,
      NOW,
    );
    const calls: unknown[] = [];
    const sent = await flushWithdrawNotices(async (t, n) => void calls.push([t, n]), 'acct-1', store, NOW + 60_000);
    expect(sent).toEqual(['deal-1']);
    expect(calls).toEqual([['SCAM', { ref: 'deal-1', txid: TXID, signature: SIG }]]);
    expect(readNotices(store)).toEqual([]);
  });

  test('sent at once: true, nothing left waiting', async () => {
    const store = mem();
    expect(await notifyOfferWithdrawn(async () => undefined, N, store, NOW)).toBe(true);
    expect(readNotices(store)).toEqual([]);
  });

  test('another account never sends it; refused for good (403) or a week old is dropped', async () => {
    const store = mem();
    await notifyOfferWithdrawn(async () => Promise.reject(new Error('down')), N, store, NOW);
    let called = 0;
    await flushWithdrawNotices(async () => void called++, 'acct-2', store, NOW);
    expect(called).toBe(0);
    expect(readNotices(store)).toHaveLength(1);
    await flushWithdrawNotices(
      async () => {
        throw new ChatApiError('not the seller', 403);
      },
      'acct-1',
      store,
      NOW,
    );
    expect(readNotices(store)).toEqual([]);
    await notifyOfferWithdrawn(async () => Promise.reject(new Error('down')), N, store, NOW);
    await flushWithdrawNotices(async () => void called++, 'acct-1', store, NOW + WITHDRAW_NOTICE_MAX_AGE_MS + 1);
    expect(called).toBe(0);
    expect(readNotices(store)).toEqual([]);
  });

  test('a malformed notice is never stored or sent', async () => {
    const store = mem();
    expect(await notifyOfferWithdrawn(async () => undefined, { ...N, txid: 'nothex' }, store, NOW)).toBe(false);
    expect(readNotices(store)).toEqual([]);
  });

  test('BchatClient.offerWithdrawn: POST prepare-doc {action:"withdrawn", ref, txid, signature} with the bearer', async () => {
    const seen: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];
    const http = (async (r: { method: string; url: string; headers: Record<string, string>; body: unknown }) => {
      seen.push(r);
      return { status: 200, data: { ok: true, withdrawn: true } };
    }) as unknown as Http;
    const client = new BchatClient(http, { token: 'T', handle: 'me', address: 'a' }, 'https://x.test');
    await client.offerWithdrawn('$SCAM', { ref: 'deal-1', txid: TXID, signature: SIG });
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('https://x.test/api/bitsign/rooms/SCAM/prepare-doc');
    expect(seen[0].headers.Authorization).toBe('Bearer T');
    expect(seen[0].body).toEqual({ action: 'withdrawn', ref: 'deal-1', txid: TXID, signature: SIG });
  });
});
