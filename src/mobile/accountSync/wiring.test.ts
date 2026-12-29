/** Where account syncing is plugged in, the words it shows, and that no site can use its keys. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PrivateKey } from '@bsv/sdk';
import { RESERVED_PROTOCOLS } from '../../services/reservedProtocolList';
import { guardReservedProtocols, isReservedProtocol, reservedProtocolRefusal } from '../../services/reservedProtocols';
import { signedRequest } from './client';
import { accountSyncAvailable } from './engine';
import { ACCOUNT_SYNC_ENABLED } from './flag';
import { ACCOUNT_SYNC_PROTOCOL, MAX_BUNDLE_CHARS, requestMessage, SIGN_KEY_ID } from './protocol';
import { emptyState } from './state';
import { problemText, statusLine, USB_OFF_REASON } from './status';

const server = createRequire(import.meta.url)('../../../site/lib/accountSync.js');
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

describe('reserved for the wallet', () => {
  test('no site or paired app can sign with it, derive with it, or be granted it', async () => {
    expect(RESERVED_PROTOCOLS).toContainEqual(ACCOUNT_SYNC_PROTOCOL);
    expect(isReservedProtocol(ACCOUNT_SYNC_PROTOCOL)).toBe(true);
    for (const method of [
      'getPublicKey',
      'createSignature',
      'encrypt',
      'decrypt',
      'createHmac',
      'revealSpecificKeyLinkage',
    ])
      for (const name of [ACCOUNT_SYNC_PROTOCOL[1], ` ${ACCOUNT_SYNC_PROTOCOL[1].toUpperCase()} `])
        expect(
          reservedProtocolRefusal(method, { protocolID: [2, name], keyID: 'seal 1', counterparty: 'self' }),
        ).toMatch(/reserved/);
    const reached: string[] = [];
    const m = guardReservedProtocols(
      { decrypt: async (_a: unknown, o?: string) => void reached.push(String(o)) },
      'wallet-admin',
    );
    await expect(m.decrypt({ protocolID: ACCOUNT_SYNC_PROTOCOL }, 'evil.example')).rejects.toThrow(/reserved/);
    expect(reached).toEqual([]);
  });
});

describe('client and server agree', () => {
  test('protocol, key, size limit and the signed text are the same on both sides', async () => {
    expect(server.PROTOCOL).toEqual(ACCOUNT_SYNC_PROTOCOL);
    expect(server.KEY_ID).toBe(SIGN_KEY_ID);
    expect(server.MAX_BUNDLE).toBe(MAX_BUNDLE_CHARS);
    const r = {
      origin: 'https://a.test',
      op: 'put' as const,
      identityKey: '02ab',
      timestamp: 5,
      nonce: 'n',
      payloadHash: 'h',
    };
    expect(server.requestMessage(r)).toBe(requestMessage(r));
    const q = await signedRequest(PrivateKey.fromRandom(), 'https://a.test', 'get', {}, 5);
    expect(Object.keys(q).sort()).toEqual(['identityKey', 'nonce', 'op', 'payload', 'signature', 'timestamp']);
  });
});

describe('off until switched on', () => {
  test('this build has the flag off, and every screen and the background run check it', () => {
    expect(ACCOUNT_SYNC_ENABLED).toBe(false);
    expect(accountSyncAvailable()).toBe(false);
    expect(read('./start.ts')).toContain('if (!accountSyncAvailable()) return;');
    expect(read('./AccountSync.tsx')).toContain('if (!accountSyncAvailable()) return null;');
  });

  test('turning the USB key on deletes the copy first, and deleting the main account deletes it once the server agreed', () => {
    const usb = read('../../pages/usb/EnrollFlow.tsx');
    expect(usb.indexOf('await deleteSavedCopyIfAny(')).toBeGreaterThan(0);
    expect(usb.indexOf('await deleteSavedCopyIfAny(')).toBeLessThan(usb.indexOf("action: 'USB_REKEY'"));
    const del = read('../account/DeleteAccountScreen.tsx');
    // It is handed to deleteAccount, which runs it after the server and before the account leaves this device
    // (account/deleteAccount.test.ts).
    expect(del.indexOf('savedCopy: deleted')).toBeGreaterThan(del.indexOf('await deleteAccount(apiContext'));
    expect(del.split('deleteSavedCopyIfAny({').length).toBe(2);
  });
});

describe('the status line is truthful', () => {
  const on = { ...emptyState(), on: true };
  test('says when it last worked and what is wrong now', () => {
    expect(statusLine(emptyState(), 0)).toBe('Off. Accounts you add stay on this device.');
    expect(statusLine(on, 0)).toBe('Not synced yet.');
    expect(statusLine({ ...on, lastSyncedAt: 1 }, 1 + 3 * 60_000)).toBe('Accounts last synced 3 min ago.');
    expect(statusLine({ ...on, lastSyncedAt: 1, problem: 'offline' }, 1 + 7_200_000)).toBe(
      "Accounts last synced 2 hours ago. Couldn't reach the server. Your accounts here haven't changed.",
    );
    expect(statusLine({ ...on, lastSyncedAt: 1 }, 2, true)).toBe(USB_OFF_REASON);
    expect(statusLine({ ...emptyState(), offBecause: 'deleted' }, 0)).toMatch(/deleted from another device/);
    expect(problemText('newer')).not.toContain('undefined');
  });
});
