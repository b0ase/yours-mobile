/**
 * End-to-end: real relay + TokenBlaster's site side (vendored: relay/e2e/fixtures/site/site.ts)
 * + bWallet's phone side (src/mobile/pair/sessions.ts), with the wallet call stubbed.
 * Run from the bwallet repo: bun test relay/e2e
 */
import { afterAll, expect, mock, test } from 'bun:test';
import http from 'node:http';
import { createRelay } from '../relay.mjs';

const SITE_ORIGIN = 'http://localhost:3000';
const calls: unknown[] = [];

// This test installs browser-ish globals; put the originals back so later test files see a clean runtime.
const g = globalThis as Record<string, unknown>;
const savedGlobals = Object.fromEntries(
  ['location', 'sessionStorage', 'localStorage', 'document', 'WebSocket'].map((k) => [k, g[k]]),
);
// Module mocks outlive this file in bun's single process too; put the real modules back the same way.
const dappBrowserPath = new URL('../../src/mobile/dappBrowser.ts', import.meta.url).pathname;
const storeBuildPath = new URL('../../src/mobile/storeBuild.ts', import.meta.url).pathname;
const realDappBrowser = { ...(await import(dappBrowserPath)) };
const realStoreBuild = { ...(await import(storeBuildPath)) };
afterAll(() => {
  mock.module(dappBrowserPath, () => realDappBrowser);
  mock.module(storeBuildPath, () => realStoreBuild);
  for (const [k, v] of Object.entries(savedGlobals)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});

test('QR → scan → same code → connect → request reaches the wallet and the answer comes back', async () => {
  // Answers /health as relay/server.mjs does: a refused join makes the phone ask whether the relay is up, and a server
  // with no request handler left that question hanging until its 4 s timeout.
  const server = http.createServer((req, res) => void res.writeHead(req.url === '/health' ? 200 : 404).end());
  // The vendored site predates site claims; keep the compatibility path open whatever today's date is.
  const relay = createRelay({ server, legacyUntil: Infinity });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  process.env.NEXT_PUBLIC_PAIR_RELAY = `localhost:${port}`;

  // Browser-ish globals. Pages get the Origin header from the browser; add it for the site socket.
  const mem = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    };
  };
  Object.assign(globalThis, { location: { origin: SITE_ORIGIN }, sessionStorage: mem(), localStorage: mem() });
  (globalThis as { document?: unknown }).document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  };
  const Native = globalThis.WebSocket;
  (globalThis as { WebSocket: unknown }).WebSocket = class extends Native {
    constructor(url: string) {
      super(url, url.includes('role=site') ? ({ headers: { Origin: SITE_ORIGIN } } as never) : undefined);
    }
  };

  mock.module(dappBrowserPath, () => ({
    ...realDappBrowser,
    handleSiteCall: async (origin: string, _url: string, type: string, params: unknown, paired?: boolean) => {
      expect(paired).toBe(true);
      calls.push({ origin, type, params });
      return { success: true, data: { publicKey: '02' + 'ab'.repeat(32) } };
    },
  }));
  // Keep every real export (other modules import more than appNameFor) and pin only the default app name.
  mock.module(storeBuildPath, () => ({
    ...realStoreBuild,
    appNameFor: (store = false) => realStoreBuild.appNameFor(store),
  }));

  const site = await import('./fixtures/site/site.ts');
  const phone = await import('../../src/mobile/pair/sessions.ts');

  const states: { k: string; [x: string]: unknown }[] = [];
  const stop = site.startPairing((s: { k: string }) => states.push(s));
  const until = async (f: () => unknown, ms = 5000) => {
    const t = Date.now();
    while (!f()) {
      if (Date.now() - t > ms) throw new Error('timeout ' + JSON.stringify(states.map((s) => s.k)));
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await until(() => states.find((s) => s.k === 'qr'));
  const link = (states.find((s) => s.k === 'qr') as { link: string }).link;
  expect(link).toStartWith('https://www.bwallet.space/pair?v=1&r=localhost');

  const pending = await phone.beginPairing(link);
  expect(pending.origin).toBe(SITE_ORIGIN);
  await until(() => states.find((s) => s.k === 'code'));
  expect((states.find((s) => s.k === 'code') as { code: string }).code).toBe(pending.code);

  pending.confirm();
  await until(() => states.find((s) => s.k === 'ready'));
  const wallet = (states.find((s) => s.k === 'ready') as { wallet: { getPublicKey: (a: unknown) => Promise<unknown> } })
    .wallet;
  const r = await wallet.getPublicKey({ identityKey: true });
  expect(r).toEqual({ publicKey: '02' + 'ab'.repeat(32) });
  // Audit H1: the call runs under the paired key, not the site's own originator (no inherited grants), and the key
  // names this pairing's channel (b-Aware 24 Oct 2026), so no other pairing claiming the origin shares it.
  const [{ c: ch }] = phone.pairedSites() as { c: string }[];
  const label = 'c' + [...ch].map((x) => x.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  expect(calls).toEqual([
    { origin: `https://localhost.${label}.paired.invalid:3000`, type: 'getPublicKey', params: { identityKey: true } },
  ]);
  expect(phone.pairedSites().map((s: { origin: string }) => s.origin)).toEqual([SITE_ORIGIN]);

  // Wallet claim v2: the relay bound the wallet role to the phone's session claim, so the QR claim (which anyone who
  // saw the QR can compute) no longer admits anyone, and the phone keeps the session claim for rejoins.
  const proto = await import('../../src/pair/protocol.ts');
  const [stored] = JSON.parse(localStorage.getItem('bwallet.pair.sessions') ?? '[]') as {
    c: string;
    claim: string;
    wcv?: number;
    phoneKey: string;
    sitePub: string;
  }[];
  expect(stored.wcv).toBe(2);
  expect(stored.claim).toBe(
    proto.sessionWalletClaim((await import('@bsv/sdk')).PrivateKey.fromHex(stored.phoneKey), stored.sitePub, stored.c),
  );
  const refused = await new Promise<boolean>((res) => {
    const w = new Native(
      proto.relaySocketUrl(
        `localhost:${port}`,
        stored.c,
        'wallet',
        undefined,
        proto.walletClaimFor(stored.c, stored.sitePub),
      ),
    );
    w.onopen = () => (w.close(), res(false));
    w.onerror = () => res(true);
  });
  expect(refused).toBe(true);

  // A QR claiming another origin is refused by the phone (relay reports the real one).
  const forged = link.replace(encodeURIComponent(SITE_ORIGIN), encodeURIComponent('https://tokenblaster.lol'));
  const stop2 = site.startPairing(() => {});
  await expect(phone.beginPairing(forged)).rejects.toThrow();
  stop2();

  stop();
  // stop() leaves a handed-over channel open, and its socket reconnects 2 s after the relay drops it, through
  // whatever WebSocket is global by then: a later test file's fake. Close it for good first.
  site.disconnectPhone();
  // Close the phone's live sessions before the relay goes, so no reconnect timer outlives the test.
  for (const s of phone.pairedSites() as { c: string }[]) phone.forget(s.c, false);
  relay.close();
  server.closeAllConnections?.();
  server.close();
}, 20000);

// Review 13 Nov 2026 (B1): pairing after the compatibility window. A site that sends its claim and `wc` pairs as
// before; one that sends neither (TokenBlaster's site.ts, bit-sign's phone-wallet.ts today) can't open a channel.
test('after the window: a site with claim + wc pairs; one without is refused', async () => {
  const server = http.createServer();
  const relay = createRelay({ server, legacyUntil: 0 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const relayHost = `localhost:${(server.address() as { port: number }).port}`;
  const site = await import('./fixtures/site/site.ts');
  const phone = await import('../../src/mobile/pair/sessions.ts');
  const proto = await import('../../src/pair/protocol.ts');
  const until = async (f: () => unknown, ms = 5000) => {
    const t = Date.now();
    while (!f()) {
      if (Date.now() - t > ms) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  // No claim, no wc: the relay answers 403 and the site says pairing is unreachable.
  const old: { k: string }[] = [];
  const stopOld = site.startPairing((s: { k: string }) => old.push(s), { relay: relayHost });
  await until(() => old.find((s) => s.k === 'error'));
  expect(old.find((s) => s.k === 'qr')).toBeUndefined();
  stopOld();

  // With the site claim and wc (as @bwalletx/connect >= 0.5.4 sends on a first pairing): the full flow works.
  const states: { k: string; [x: string]: unknown }[] = [];
  const stop = site.startPairing((s: { k: string }) => states.push(s), {
    relay: relayHost,
    siteClaims: async (c: string, sitePub: string) => ({
      claim: proto.newClaim(),
      wc: await proto.claimDigest(proto.walletClaimFor(c, sitePub)),
    }),
  });
  await until(() => states.find((s) => s.k === 'qr'));
  const link = (states.find((s) => s.k === 'qr') as { link: string }).link;
  const pending = await phone.beginPairing(link);
  await until(() => states.find((s) => s.k === 'code'));
  pending.confirm();
  await until(() => states.find((s) => s.k === 'ready'));
  const wallet = (states.find((s) => s.k === 'ready') as { wallet: { getPublicKey: (a: unknown) => Promise<unknown> } })
    .wallet;
  expect(await wallet.getPublicKey({ identityKey: true })).toEqual({ publicKey: '02' + 'ab'.repeat(32) });

  stop();
  site.disconnectPhone();
  for (const s of phone.pairedSites() as { c: string }[]) phone.forget(s.c, false);
  relay.close();
  server.closeAllConnections?.();
  server.close();
}, 20000);

// One code, one phone (31 Dec 2026): whoever scans it second is told it was used, whatever the first one did with it.
test('a second phone gets "already used": while the card is up, after Stop, once connected and after a reconnect', async () => {
  const server = http.createServer((req, res) => void res.writeHead(req.url === '/health' ? 200 : 404).end());
  const relay = createRelay({ server, legacyUntil: 0 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const relayHost = `localhost:${(server.address() as { port: number }).port}`;
  const site = await import('./fixtures/site/site.ts');
  const phone = await import('../../src/mobile/pair/sessions.ts');
  const proto = await import('../../src/pair/protocol.ts');
  const until = async (f: () => unknown, ms = 5000) => {
    const t = Date.now();
    while (!f()) {
      if (Date.now() - t > ms) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const used = (link: string) => expect(phone.beginPairing(link)).rejects.toThrow(phone.PAIR_CODE_USED_MESSAGE);
  const show = async () => {
    const states: { k: string; [x: string]: unknown }[] = [];
    const stop = site.startPairing((s: { k: string }) => states.push(s), {
      relay: relayHost,
      siteClaims: async (c: string, sitePub: string) => ({
        claim: proto.newClaim(),
        wc: await proto.claimDigest(proto.walletClaimFor(c, sitePub)),
      }),
    });
    await until(() => states.find((s) => s.k === 'qr'));
    return { states, stop, link: (states.find((s) => s.k === 'qr') as { link: string }).link };
  };

  // Stop: the site hears it, nothing is stored, and the code stays used.
  const a = await show();
  const first = await phone.beginPairing(a.link, { source: 'camera' });
  await used(a.link);
  await until(() => a.states.find((s) => s.k === 'code'));
  first.cancel();
  await until(() => a.states.find((s) => s.k === 'error'));
  expect(a.states.at(-1)).toMatchObject({ k: 'error', message: 'Cancelled on the phone.' });
  expect(phone.pairedSites()).toEqual([]);
  await used(a.link);
  a.stop();

  // A wrong number: ended on both sides, and the relay refuses the code to everyone from then on.
  const w = await show();
  const typed = await phone.beginPairing(`${w.link}&nm=1`, { source: 'camera' });
  await until(() => w.states.find((s) => s.k === 'code'));
  if (typed.enterNumber('00')) expect(typed.enterNumber('01')).toBe(false); // "00" is right 1 time in 100
  await until(() => w.states.find((s) => s.k === 'error'));
  expect(phone.pairedSites()).toEqual([]);
  await used(w.link);
  phone.__resetPairingForTests(); // the wallet's own memory of it gone: the relay still refuses
  await used(w.link);
  w.stop();

  // Yes: the code stays used, also once the first phone has dropped off and come back with its stored key.
  const b = await show();
  const second = await phone.beginPairing(b.link, { source: 'camera' });
  await until(() => b.states.find((s) => s.k === 'code'));
  await second.confirm();
  await until(() => b.states.find((s) => s.k === 'ready'));
  await used(b.link);
  const now = Date.now;
  const doc = globalThis.document as unknown as { visibilityState: string };
  try {
    doc.visibilityState = 'hidden';
    phone.onPairVisibility();
    Date.now = () => now() + phone.WAKE_MS + 1000;
    doc.visibilityState = 'visible';
    phone.setAgentPairDeps({ ctx: undefined, currentId: 'account', accountCount: 1 });
    phone.onPairVisibility(); // every socket replaced, as after a sleep
  } finally {
    Date.now = now;
  }
  const wallet = (
    b.states.find((s) => s.k === 'ready') as { wallet: { getPublicKey: (a: unknown) => Promise<unknown> } }
  ).wallet;
  expect(await wallet.getPublicKey({ identityKey: true })).toEqual({ publicKey: '02' + 'ab'.repeat(32) });
  await used(b.link);

  b.stop();
  site.disconnectPhone();
  for (const s of phone.pairedSites() as { c: string }[]) phone.forget(s.c, false);
  phone.__resetPairingForTests();
  relay.close();
  server.closeAllConnections?.();
  server.close();
}, 30000);
