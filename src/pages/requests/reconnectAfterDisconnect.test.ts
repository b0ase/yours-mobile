/**
 * A site that holds everything its manifest asked for, "who you are" included, and that the person then disconnected:
 * its next connect shows "Reconnect to <site>?", and a no gives it no key. The real permissions manager holds the grant,
 * so without the question it would answer by itself. background.ts sends each getPublicKey through throughReconnect.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { readFileSync } from 'node:fs';
import { createElement as h, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { BottomMenuContext } from '../../contexts/BottomMenuContext';
import { ServiceContext } from '../../contexts/ServiceContext';
import { SnackbarContext } from '../../contexts/SnackbarContext';
import type { BundleRequest } from '../../services/permissionBundle';
import {
  emptyReconnectState,
  gatesConnect,
  needsReconnect,
  noteCall,
  noteDisconnect,
  noteReconnected,
  reconnectRequest,
  throughReconnect,
} from '../../services/reconnectGate';
import { BundleSheet } from './BundleSheet';

const SITE = 'shop.example.com';
const CONNECT = { identityKey: true };
const account = { name: 'sam', settings: {}, pubKeys: { identityPubKey: `02${'ab'.repeat(32)}` } };
const draw = (item: BundleRequest) => {
  const noop = () => undefined;
  const wrap = (C: { Provider: unknown }, value: unknown, child: ReactNode) =>
    h(C.Provider as ComponentType<{ value: unknown; children?: ReactNode }>, { value }, child);
  const menu = { selected: null, query: '', handleSelect: noop, clearSelection: noop, showMenu: noop, hideMenu: noop };
  const service = { chromeStorageService: { getCurrentAccountObject: () => ({ account }) } };
  const sheet = h(BundleSheet, { request: { bundleID: 'b', originator: SITE, items: [item] }, onResponse: noop });
  const snack = { addSnackbar: noop, clearSnackbar: noop };
  return renderToStaticMarkup(
    h(
      MemoryRouter,
      null,
      wrap(ServiceContext, service, wrap(SnackbarContext, snack, wrap(BottomMenuContext, menu, sheet))),
    ),
  );
};
const words = (html: string) => html.replace(/<[^>]+>/g, '');

let quiet: { mockRestore: () => void };
beforeAll(() => {
  quiet = spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => quiet.mockRestore());

/** The site, connected by one tap on its manifest's card. */
const connected = async () => {
  const keys = new ProtoWallet(PrivateKey.fromRandom());
  let reads = 0;
  const under = {
    getPublicKey: async (a: never) => (reads++, keys.getPublicKey(a)),
    waitForAuthentication: async () => ({ authenticated: true }),
  };
  const store = new InMemoryPermissionStore();
  const m = new LocalWalletPermissionsManager(under as never, 'admin.bwalletx.invalid', {}, { store });
  const asked: string[] = [];
  const groupPermissions = {
    description: 'Sign in',
    protocolPermissions: [
      { protocolID: [1, 'identity key retrieval'], counterparty: 'self', description: 'Who you are' },
    ],
  };
  (m as unknown as Record<string, unknown>).fetchManifestPermissions = async () => ({
    groupPermissions,
    counterpartyPermissions: null,
  });
  m.bindCallback('onGroupedPermissionRequested', (async (r: { requestID: string; permissions: never }) => {
    asked.push('manifest');
    await m.grantGroupedPermission({ requestID: r.requestID, granted: r.permissions, expiry: 0 });
  }) as never);
  m.bindCallback('onProtocolPermissionRequested', (async (r: { requestID: string }) => {
    asked.push('protocol');
    await m.denyPermission(r.requestID);
  }) as never);
  await m.waitForAuthentication({}, SITE);
  let state = noteCall(emptyReconnectState(), SITE, Date.now());
  const sheets: string[] = [];
  const connect = (yes: boolean) => {
    const must = gatesConnect('getPublicKey', CONNECT) && needsReconnect(state, SITE, Date.now());
    return throughReconnect<{ publicKey?: string; error?: string }>(Promise.resolve(must), {
      ask: async () => {
        sheets.push(words(draw(reconnectRequest(SITE, 'reconnect-1') as BundleRequest)));
        if (!yes) throw new Error('no');
        state = noteReconnected(state, SITE, Date.now());
      },
      refuse: () => ({ error: 'refused' }),
      answer: () => m.getPublicKey(CONNECT as never, SITE),
    });
  };
  return {
    connect,
    asked,
    sheets,
    reads: () => reads,
    disconnect: () => (state = noteDisconnect(state, SITE, Date.now())),
  };
};

describe('a manifest grant, then Disconnect', () => {
  test('connected, the grant answers by itself', async () => {
    const s = await connected();
    expect(s.asked).toEqual(['manifest']);
    expect((await s.connect(false)).publicKey).toMatch(/^0[23]/);
    expect(s.sheets).toEqual([]);
    expect(s.asked).toEqual(['manifest']);
  });

  test('disconnected, it asks "Reconnect to <site>?", and a no gives no key, every time', async () => {
    const s = await connected();
    s.disconnect();
    for (let i = 1; i <= 2; i++) {
      expect(await s.connect(false)).toEqual({ error: 'refused' });
      expect(s.sheets).toHaveLength(i);
      expect(s.sheets[i - 1]).toContain(`Reconnect to ${SITE}?`);
    }
    expect(s.reads()).toBe(0); // the wallet's key was never read
  });

  test('a yes gives the key, and it is connected again', async () => {
    const s = await connected();
    s.disconnect();
    expect((await s.connect(true)).publicKey).toMatch(/^0[23]/);
    expect((await s.connect(false)).publicKey).toMatch(/^0[23]/);
    expect(s.sheets).toHaveLength(1);
  });

  test('background.ts answers a site’s getPublicKey only through it', () => {
    const bg = readFileSync(new URL('../../background.ts', import.meta.url), 'utf8');
    const at = bg.indexOf('case CWIEventName.GET_PUBLIC_KEY:\n            runDappRequest(');
    const body = bg.slice(at, bg.indexOf('case CWIEventName.LIST_ACTIONS:', at));
    expect(at).toBeGreaterThan(0);
    expect(body).toContain('throughReconnect<unknown>(gateAsk ?? Promise.resolve(false), {');
    // The question is the site's own: every outside call sets it, before the answer is worked out.
    const ask = bg.lastIndexOf('gateAsk = reconnectGate(origin, String(message.action), message.params);', at);
    expect(ask).toBeGreaterThan(0);
    expect(body.indexOf('refuse:')).toBeLessThan(body.indexOf('processCWIGetPublicKey(message'));
    expect(bg.split('processCWIGetPublicKey(message').length).toBe(2); // called from nowhere else
  });
});
