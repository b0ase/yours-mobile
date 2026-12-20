/**
 * Errors over the bApp frame bridge, read by the real @bsv/sdk client a framed site uses. The current SDK ignores an
 * error whose code is a string, so the caller never got an answer to a denial (found 20 Dec 2026, docs/BRC-100.md).
 */
import { describe, expect, test } from 'bun:test';
import { WalletClient } from '@bsv/sdk';
import XDMSubstrate from '@bsv/sdk/wallet/substrates/XDM';
import { keepGlobals } from '../../testing/stubGlobals';
import { withFailureFields } from '../../services/siteError';
import { toXdmResponse, xdmMessages } from './frameBridge';

keepGlobals('window');

/** One getPublicKey from the SDK; `answer` gives the messages the wallet posts back for its id. */
const ask = async (answer: (id: string) => object[]) => {
  const listeners = new Set<(e: unknown) => void>();
  const parent = {
    postMessage: (m: { id: string }) => {
      for (const data of answer(m.id)) for (const l of [...listeners]) l({ isTrusted: true, source: parent, data });
    },
  };
  (globalThis as Record<string, unknown>).window = {
    parent,
    postMessage: () => undefined,
    addEventListener: (_: string, l: (e: unknown) => void) => listeners.add(l),
    removeEventListener: (_: string, l: (e: unknown) => void) => listeners.delete(l),
  };
  const client = new WalletClient(new XDMSubstrate('*', 200) as never);
  return client.getPublicKey({ identityKey: true }).then(
    () => undefined,
    (e: Error & { code?: unknown }) => e,
  );
};
const failed = (call: string, error: string, code?: string) => withFailureFields(call, { success: false, error, code });

describe('xdmMessages', () => {
  test('the SDK settles on a coded failure; with the string code alone it timed out', async () => {
    const reply = failed('createAction', 'Insufficient funds', 'WERR_INSUFFICIENT_FUNDS');
    expect((await ask((id) => [toXdmResponse(id, reply)]))?.message).toContain('timed out');
    const e = await ask((id) => xdmMessages(id, reply));
    expect(e?.message).toBe('Insufficient funds');
    expect(e?.code as number).toBe(7);
  });

  test('a denial and a locked wallet settle too (the SDK has no number for them, so it words them itself)', async () => {
    for (const reply of [failed('getPublicKey', 'Permission denied.'), failed('getPublicKey', 'Wallet is locked')]) {
      const e = await ask((id) => xdmMessages(id, reply));
      expect(e?.message).toBe('Wallet operation failed');
      expect(e?.code as number).toBe(1);
    }
  });

  test('first the string code, then the number with the string beside it; both carry the class', () => {
    const [first, second, ...rest] = xdmMessages('9', failed('createAction', 'Wallet is locked')) as never[];
    expect(rest).toEqual([]);
    const fields = { id: '9', status: 'error', class: 'locked', fault: 'none', retry: 'safe' };
    expect(first).toMatchObject({ ...fields, code: 'LOCKED' } as never);
    expect(second).toMatchObject({ ...fields, code: 1, errorCode: 'LOCKED' } as never);
  });

  test("the SDK's numbers", () => {
    const num = (call: string, error: string, code?: string) =>
      (xdmMessages('1', failed(call, error, code)).at(-1) as { code: unknown }).code;
    expect(num('createAction', 'boom')).toBe(5);
    expect(num('listOutputs', 'bad', 'WERR_INVALID_PARAMETER')).toBe(6);
    expect(num('verifyHmac', 'bad', 'ERR_INVALID_HMAC')).toBe(3);
    expect(num('verifySignature', 'bad', 'ERR_INVALID_SIGNATURE')).toBe(4);
    expect(num('abortAction', 'too late', 'ERR_ABORT_REFUSED')).toBe(8);
    expect(num('nope', 'bad', 'ERR_UNSUPPORTED_REQUEST')).toBe(2);
  });

  test('a success is one message, and a very long sentence still reaches the SDK', async () => {
    expect(xdmMessages('1', { success: true, data: 1 })).toHaveLength(1);
    const e = await ask((id) => xdmMessages(id, failed('createAction', 'x'.repeat(9000))));
    expect(e?.message).not.toContain('timed out');
  });
});
