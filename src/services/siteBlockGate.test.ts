import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  blockGateOriginator,
  PROVE_GRANT_PREFIX,
  proveGrantKey,
  sameSite,
  siteHoldsGrant,
  siteKey,
  withoutSite,
} from './siteBlockGate';
import { MAX_PENDING_SHEETS_PER_SITE, pendingSheetsFor, sheetQueueFullReason } from './promptQueue';
import { BLOCK_SITE_BASKET } from './reservedBaskets';
import { loginSitesPatch } from '../mobile/twetch/twetchLink';

(globalThis as Record<string, unknown>).__MINT_FEE_ADDRESS__ = '';
const mintSite = await import('./mintPrivateSite');

const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
const ADMIN = 'admin.local';

/** The body of the runtime listener (from its first line to the listener's closing). */
const listener = (() => {
  const start = bg.indexOf('chrome.runtime.onMessage.addListener(function onRuntimeMessage(');
  return bg.slice(start, bg.indexOf('\n  });\n', start));
})();
const at = (needle: string) => {
  const i = listener.indexOf(needle);
  if (i < 0) throw new Error(`not in onRuntimeMessage: ${needle}`);
  return i;
};

describe('Block this site: one gate for every site call', () => {
  test('applies to site messages only, never to the wallet itself or its own pages', () => {
    expect(blockGateOriginator(false, 'evil.example', ADMIN)).toBe('evil.example');
    expect(blockGateOriginator(true, 'evil.example', ADMIN)).toBeNull();
    expect(blockGateOriginator(false, ADMIN, ADMIN)).toBeNull();
    expect(blockGateOriginator(false, '', ADMIN)).toBeNull();
    expect(blockGateOriginator(false, undefined, ADMIN)).toBeNull();
    expect(blockGateOriginator(false, { host: 'x' }, ADMIN)).toBeNull();
  });

  const gate = () => at('blockGateOriginator(isFromExtension, message?.originator, ADMIN_ORIGINATOR)');

  test('the gate sits after the origin checks and the reserved-protocol refusal', () => {
    expect(gate()).toBeGreaterThan(
      at("sendResponse({ type: message.action, success: false, error: 'Origin mismatch', code: ORIGIN_CODE })"),
    );
    expect(gate()).toBeGreaterThan(at('reservedProtocolRefusal('));
    expect(gate()).toBeGreaterThan(at('siteKeyRefusal('));
  });

  test('the listener-level messages answered before it are unchanged (they come first)', () => {
    for (const early of [
      "message?.action === 'bwxFrameCheck'",
      "message?.action === 'bwxSiteTheme'",
      'message?.action === ROOM_PLAYING_ACTION',
      'message?.action === ROOM_QUERY_ACTION',
      "message?.action === 'bwxSiteDisconnect'",
    ])
      expect(at(early)).toBeLessThan(gate());
  });

  test('it runs before every per-action handler a site can reach', () => {
    for (const handler of [
      'isSpendingAuthAction(message?.action)',
      'isMintPrivateAction(message?.action)',
      'isTwetchAction(message?.action)',
      'isProveHoldingsAction(message?.action)',
      'isSwapAction(message?.action)',
      'isThemeOfferAction(message?.action)',
      "message.action.startsWith('ENVELOPE')",
      "message.action.startsWith('STREAM_GRANT')",
      'noAuthRequired.includes(message.action)',
      'message?.action === BALANCE_SUMMARY_ACTION',
      'walletForSiteRequest(message.originator)',
    ])
      expect(at(handler)).toBeGreaterThan(gate());
  });

  test('blocked: refused with the block code; otherwise the message re-enters the listener once', () => {
    const body = listener.slice(gate(), at('// Streaming spending grants (services/streamGrants.ts). A site'));
    expect(body).toContain('!siteBlockPassed.has(message)');
    expect(body).toContain('void siteBlockState(blockSite)');
    expect(body).toContain("if (state === 'open') return pass();");
    expect(body).toContain("if (state === 'blocked') return refuse(siteBlockedError());");
    expect(body).toContain('code: err.code');
    expect(body).toContain('siteBlockPassed.add(message);');
    expect(body).toContain('onRuntimeMessage(message, sender, answer);');
    expect(body).toContain('return true;');
    expect(bg).toContain('const siteBlockPassed = new WeakSet<object>();');
  });

  test('a framed blocked site gets no pair sheet either', () => {
    const pair = listener.slice(at('framePairs'), at('framePairPassed.add(message);'));
    expect(pair).toContain('if (await siteBlocked(originator)) throw siteBlockedError();');
  });

  test('the per-handler checks stay, and the wallet-owned sheets check again after unlock', () => {
    expect(bg).toContain("return refuseRequest({ ...request, type: 'grouped' }, siteBlockedError());");
    expect(bg).toContain("return refuseRequest({ ...request, type: 'counterparty' }, siteBlockedError());");
    const open = bg.slice(bg.indexOf('const openSiteSheet = async'), bg.indexOf('const siteTrustedFor'));
    expect(open).toContain('if (await siteBlocked(originator)) throw siteBlockedError();');
    expect(open).toContain('const full = sheetRoomError(originator);');
  });
});

describe('Revoke All clears every per-site store', () => {
  test('sites compare under any spelling', () => {
    expect(siteKey('https://www.bchatx.com')).toBe('www.bchatx.com');
    expect(sameSite('https://www.bchatx.com', 'www.bchatx.com')).toBe(true);
    expect(sameSite('https://www.bchatx.com:443', 'https://WWW.bchatx.com')).toBe(true);
    expect(sameSite('https://bit-sign.online', 'www.bchatx.com')).toBe(false);
    expect(sameSite(undefined, 'www.bchatx.com')).toBe(false);
  });

  test('proveHoldings allow-list: the site goes, the others stay', () => {
    const list = ['https://www.bchatx.com', 'https://bit-sign.online'];
    expect(withoutSite(list, 'www.bchatx.com')).toEqual(['https://bit-sign.online']);
    expect(withoutSite(list, 'other.example')).toBe(list);
    expect(proveGrantKey('02ab')).toBe(`${PROVE_GRANT_PREFIX}02ab`);
    expect(proveGrantKey(undefined)).toBe('bwxProveGrant.default');
    // background.ts reads and writes the allow-list under the same key.
    expect(bg).toContain(
      'proveGrantKeyFor(chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey)',
    );
  });

  test('mintPrivate sequences: the site’s approvals go (one account, or all), others stay', async () => {
    const approval = (originator: string, identityKey: string) => ({
      originator,
      identityKey,
      id: 's1',
      total: 3,
      remainingSats: 100,
      used: [0],
      expiresAt: Date.now() + 60_000,
    });
    const state = {
      a: approval('www.bchatx.com', 'k1'),
      b: approval('www.bchatx.com', 'k2'),
      c: approval('bit-sign.online', 'k1'),
    };
    const isSite = (o: string) => sameSite(o, 'https://www.bchatx.com');
    expect(Object.keys(mintSite.withoutSiteSequences(state, isSite, ['k1']))).toEqual(['b', 'c']);
    expect(Object.keys(mintSite.withoutSiteSequences(state, isSite))).toEqual(['c']);
    expect(mintSite.withoutSiteSequences(state, (o) => sameSite(o, 'none.example'))).toBe(state);

    const m = new Map<string, unknown>([[mintSite.MINT_SEQUENCES_KEY, state]]);
    const kv = { get: async (k: string) => m.get(k), set: async (k: string, v: unknown) => void m.set(k, v) };
    await mintSite.forgetSiteSequences(kv, isSite);
    expect(Object.keys(m.get(mintSite.MINT_SEQUENCES_KEY) as object)).toEqual(['c']);
  });

  test('Twetch sign-ins: only the accounts that change are patched, only loginSites', () => {
    const patch = loginSitesPatch(
      [
        { id: 'acct1', settings: { twetch: { loginSites: ['https://www.bchatx.com', 'https://bit-sign.online'] } } },
        { id: 'acct2', settings: { twetch: { loginSites: ['https://bit-sign.online'] } } },
        { id: 'acct3', settings: {} },
        { settings: { twetch: { loginSites: ['https://www.bchatx.com'] } } },
      ],
      (o) => sameSite(o, 'www.bchatx.com'),
    );
    expect(patch).toEqual({ acct1: { settings: { twetch: { loginSites: ['https://bit-sign.online'] } } } });
  });

  const revokeAll = bg.slice(
    bg.indexOf('const processPermissionsRevokeAll = async ('),
    bg.indexOf('// PERMISSION RESPONSE HANDLER'),
  );
  // The steps of Revoke All: runSiteRevoke's `steps` list (services/revokeGeneration.ts), up to the end of that call.
  const steps = revokeAll.slice(revokeAll.indexOf('steps: ['), revokeAll.indexOf('\n      });'));

  test.each([
    ['address-proof sites', 'forgetProveGrantsFor(message.originator, !!message.allAccounts)'],
    ['private-mint runs', 'forgetSiteSequences('],
    ['Twetch sign-ins', 'forgetTwetchLoginSites(message.originator, !!message.allAccounts)'],
    ['seal pass', 'sealPasses?.drop(permissionSite(message.originator))'],
    ['read-only answers', 'balanceMemory.forget(site);'],
  ])('Revoke All runs the "%s" step', (label, call) => {
    expect(steps).toContain(`'${label}'`);
    expect(steps).toContain(call);
  });

  test('the device-wide variant clears every account (allAccounts)', () => {
    const prove = bg.slice(
      bg.indexOf('const forgetProveGrantsFor = async'),
      bg.indexOf('const forgetTwetchLoginSites'),
    );
    expect(prove).toContain('chromeStorageService.getAllAccounts()');
    expect(steps).toContain('message.allAccounts ? undefined : [unlockedIdentityKey()]');
    const twetch = bg.slice(
      bg.indexOf('const forgetTwetchLoginSites = async'),
      bg.indexOf('const processPermissionsRevokeAll'),
    );
    expect(twetch).toContain('allAccounts ||');
  });

  test('open swap and theme-offer sheets of the site are closed too', () => {
    const deny = bg.slice(bg.indexOf('denyPendingPromptsFor = (originator: string) => {'));
    const body = deny.slice(0, deny.indexOf('\n  };'));
    expect(body).toContain('takePendingFor(pendingSwapRequests, originator)');
    expect(body).toContain('takePendingFor(pendingThemeOffers, originator)');
  });
});

describe('pending sheets are capped per site', () => {
  const entry = (originator: string) => ({ request: { originator } });
  test('counts a site’s sheets across every map, under any spelling', () => {
    const a = new Map([
      ['1', entry('https://www.bchatx.com')],
      ['2', entry('bit-sign.online')],
    ]);
    const b = new Map([['3', entry('www.bchatx.com')]]);
    expect(pendingSheetsFor([a, b], 'www.bchatx.com', sameSite)).toBe(2);
    expect(pendingSheetsFor([a, b], 'none.example', sameSite)).toBe(0);
  });

  test('refused from the cap on, with a plain reason', () => {
    expect(MAX_PENDING_SHEETS_PER_SITE).toBe(20);
    expect(sheetQueueFullReason(19, 'x.example', 'bWalletX')).toBeNull();
    expect(sheetQueueFullReason(20, 'x.example', 'bWalletX')).toContain('x.example already has 20 requests waiting');
  });

  test('every sheet map counts toward the cap', () => {
    const fn = bg.slice(bg.indexOf('const sheetRoomError = '), bg.indexOf('let popupWindowId'));
    for (const map of [
      'pendingPermissionRequests',
      'pendingGroupedPermissionRequests',
      'pendingCounterpartyPermissionRequests',
      'pendingStreamGrantRequests',
      'pendingMintPrivateRequests',
      'pendingTwetchRequests',
      'pendingProveHoldings',
      'pendingSwapRequests',
      'pendingThemeOffers',
    ])
      expect(fn).toContain(`      ${map},`);
  });

  test('every site sheet checks the cap right before it is added', () => {
    // Wallet-owned sheets open through openSiteSheet.
    for (const kind of ['mintPrivate', 'themeOffer', 'proveHoldings', 'swap', 'twetch']) {
      const show = bg.indexOf(`showPromptUi('${kind}', requestID, call);`);
      expect(show).toBeGreaterThan(0);
      expect(bg.slice(show - 900, show)).toContain('openSiteSheet(');
    }
    // The manager's sheets: grouped, counterparty and the bundled sheet.
    for (const fn of ['const showGroupedPermissionPrompt', 'const showCounterpartyPermissionPrompt']) {
      const body = bg.slice(bg.indexOf(fn), bg.indexOf('showPromptUi(', bg.indexOf(fn)));
      expect(body).toContain('sheetRoomError(request.originator)');
    }
    const add = bg.indexOf('bundle = permissionBundler.add(request as BundledRequest & BundleRequest);');
    expect(bg.slice(add - 300, add)).toContain('const full = sheetRoomError(request.originator);');
    // Envelope and streaming sheets.
    expect(bg.match(/const full = sheetRoomError\((key|site)\);/g)?.length).toBe(2);
  });

  test('a site’s mints wait at most MAX_WAITING_MINTS_PER_SITE deep; more are refused at once', async () => {
    let release = () => undefined as void;
    const held = new Promise<void>((r) => (release = r));
    const kv = { get: async () => undefined, set: async () => undefined };
    const call = (originator: string) =>
      mintSite.runSiteMintPrivate({
        ctx: {} as never,
        originator,
        identityKey: 'k1',
        satsPerKb: 1,
        params: { requestId: Math.random() },
        kv,
        ask: async () => true,
        mint: (async () => {
          await held;
          return { ok: true };
        }) as never,
      });
    const waiting = Array.from({ length: mintSite.MAX_WAITING_MINTS_PER_SITE }, () => call('flood.example'));
    const refused = await call('flood.example');
    expect(refused.success).toBe(false);
    expect(!refused.success && refused.error).toContain('mints waiting');
    // Another site is not held back by the flood's cap.
    const other = call('calm.example');
    release();
    expect((await Promise.all(waiting)).every((r) => r.success)).toBe(true);
    expect((await other).success).toBe(true);
    // Drained: the site may mint again.
    expect((await call('flood.example')).success).toBe(true);
  });
});

test('a site is let in while it holds a grant; its block record alone is not one', async () => {
  const store = (keys: object[]) => ({ listGrants: async () => keys.map((key) => ({ key })) as never });
  const basket = (originator: string, name: string) => ({ type: 'basket', originator, basket: name });
  expect(await siteHoldsGrant(store([]), 'https://site.example')).toBe(false);
  expect(await siteHoldsGrant(store([basket('other.example', 'posts')]), 'https://site.example')).toBe(false);
  expect(await siteHoldsGrant(store([basket('site.example', BLOCK_SITE_BASKET)]), 'https://site.example')).toBe(false);
  expect(await siteHoldsGrant(store([{ type: 'protocol', originator: 'site.example' }]), 'https://site.example')).toBe(
    true,
  );
});
