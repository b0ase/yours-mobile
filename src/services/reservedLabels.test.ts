import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { guardLabelsOnSpend } from './labelsOnSpend';
import { guardReservedBaskets, isReservedBasket } from './reservedBaskets';
import {
  guardReservedLabels,
  isReservedLabel,
  isReservedLabelProtocol,
  isSpecOpName,
  RESERVED_NAME_REFUSAL,
  TAG_METHODS,
  LABEL_METHODS,
  RESERVED_LABEL_PREFIXES,
  RESERVED_LABEL_REFUSAL,
  RESERVED_LABELS_VERSION,
  reservedLabelRefusal,
  revokeReservedLabelGrants,
  withoutReservedLabels,
} from './reservedLabels';
import { guardReservedProtocols } from './reservedProtocols';
import { guardSiteTokens } from './siteTokens';
import { guardSpendRecipients } from './spendRecipients';
import { stampLabel, usedLabel } from '../mobile/bmail/client';

const ADMIN = 'admin.bwalletx';
const SITE = 'site.example';
const TXID = 'ab'.repeat(32);
const STAMP = `bmail stamp ${TXID}.0`;
const PAID = `bmail paid ${TXID}.0 ${'cd'.repeat(20)}`;

describe('reserved action labels', () => {
  // Changing the list is a security decision: bump RESERVED_LABELS_VERSION and this test together.
  test('the list is pinned', () => {
    expect(RESERVED_LABELS_VERSION).toBe(6);
    // v2: special-operation names (any 64-hex label or tag) and names that are not printable ASCII.
    // v3: 'bwx notice', the wallet's own "payment didn't go through" notices (#385 fifth review, M2).
    // v4: the toolbox's own 'admin…' labels in any case and spacing (5.2.62, admin-name case bypass).
    // v5: module labels ('p nosend …') in any spelling but the exact one the toolbox checks (review of #557, M3).
    expect(TAG_METHODS).toEqual(['listOutputs', 'createAction', 'internalizeAction']);
    // v6: every label only the wallet writes (review of #558: label 'paymail' once, then list every received payment).
    expect(RESERVED_LABEL_PREFIXES).toEqual([
      'bmail',
      'bwx notice',
      'paymail',
      'recovered',
      'bshares',
      'bwx-partnership',
      'btrust',
      'bmintx',
      'bchat reveal',
      'bsv21-index-fund',
      'bwalletx-biz-agent',
      'memepool',
      'bmusic-stream',
    ]);
    expect(LABEL_METHODS).toEqual(['createAction', 'internalizeAction', 'listActions']);
  });

  test('a label is reserved as the wallet stores it: trimmed, lower-cased, any white space after the word', () => {
    for (const l of [STAMP, PAID, 'bmail', 'bmail x', '  BMAIL Paid Letter UPPER ', 'BMail\tstamp', 'bmail x'])
      expect(isReservedLabel(l)).toBe(true);
    for (const l of ['bmailer', 'my bmail', 'b mail stamp', 'tokenblaster', '', undefined, 7, ['bmail x']])
      expect(isReservedLabel(l)).toBe(false);
  });

  test("the wallet's own labels can't be applied or listed by a site (review of #558, M1)", () => {
    for (const l of [
      'paymail',
      ' PayMail ',
      'recovered',
      'bshares',
      'bwx-partnership',
      'btrust',
      'bmintx media',
      'bmintx batch k1',
      'bchat reveal',
      'bsv21-index-fund',
      'bwalletx-biz-agent',
      'memepool',
      'bmusic-stream',
    ])
      expect(isReservedLabel(l)).toBe(true);
    // As the permissions manager asks for them: refused before any sheet.
    expect(isReservedLabelProtocol([1, 'action label paymail'])).toBe(true);
    expect(isReservedLabelProtocol([1, 'action label bmintx archive'])).toBe(true);
    for (const l of [
      'paymails',
      'my paymail',
      'bchat',
      'bchat room',
      'scam-order-1',
      'tokenblaster',
      'metanet payment',
    ])
      expect(isReservedLabel(l)).toBe(false);
  });

  test("the wallet's payment notices can't be set by a site (#385 fifth review, M2)", () => {
    for (const l of ['bwx notice payment respent', 'bwx notice payment parent failed', ' BWX Notice x', 'bwx notice'])
      expect(isReservedLabel(l)).toBe(true);
    for (const l of ['bwx', 'bwx noticeboard', 'my bwx notice']) expect(isReservedLabel(l)).toBe(false);
  });

  test("the toolbox's admin labels can't be named by a site in any case or spacing (5.2.62)", async () => {
    const ADMIN_LABELS = [
      'Admin month 2026-11',
      ' admin originator good.example',
      'ADMIN BRC177 FUNDING',
      '\tAdmin month 2026-11 ',
      'admin month 2026-11',
      'admin',
    ];
    for (const l of ADMIN_LABELS) {
      expect(isReservedLabel(l)).toBe(true);
      for (const method of LABEL_METHODS) expect(reservedLabelRefusal(method, { labels: [l] })).toContain('reserved');
      expect(isReservedLabelProtocol([1, `action label ${l}`])).toBe(true);
    }
    for (const l of ['my admin notes', 'ad min', 'tokenblaster']) expect(isReservedLabel(l)).toBe(false);
    // With the real manager: refused before anything reaches the wallet or a sheet; the wallet still lists by them.
    const reached: string[] = [];
    const pm = new WalletPermissionsManager(
      { listActions: async () => (reached.push('listActions'), { actions: [], totalActions: 0 }) } as never,
      ADMIN,
      { encryptWalletMetadata: false },
    );
    const asked: unknown[] = [];
    // A sheet, should one be raised, is denied at once: a regression fails here instead of waiting forever.
    pm.bindCallback('onProtocolPermissionRequested', async (r: { requestID: string }) => {
      asked.push(r);
      await pm.denyPermission(r.requestID);
    });
    const w = guardReservedLabels(pm, ADMIN) as unknown as Record<string, (a: unknown, o?: string) => Promise<unknown>>;
    for (const l of ['Admin month 2026-11', ' admin month 2026-11', 'ADMIN MONTH 2026-11'])
      await expect(w.listActions({ labels: [l] }, SITE)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    expect(reached).toEqual([]);
    expect(asked).toEqual([]);
    await w.listActions({ labels: ['admin month 2026-11'] }, ADMIN);
    expect(reached).toEqual(['listActions']);
  });

  test("the wallet's module labels ('p nosend …') can't be named in another spelling (review of #557, M3)", async () => {
    for (const l of [
      'P nosend expiry seconds 3600',
      ' p nosend expiry seconds 3600',
      'P NOSEND x',
      '\tp 1sat',
      'P 1sat',
    ])
      expect(isReservedLabel(l)).toBe(true);
    // The exact spelling goes on to the toolbox (it refuses it, or hands it to its module); other words stay open.
    for (const l of ['p nosend expiry seconds 3600', 'p 1sat', 'pnosend', 'P', 'Pay day', 'pp nosend'])
      expect(isReservedLabel(l)).toBe(false);
    expect(reservedLabelRefusal('listActions', { labels: ['P nosend expiry seconds 3600'] })).toContain('reserved');
    expect(reservedLabelRefusal('listOutputs', { tags: ['P nosend'] })).toContain('reserved');
    // The request side gets the name lower-cased: the exact 'p …' form there is not a disguised label (N5). A
    // disguised spelling never gets this far: it is refused on the label methods and in ensureLabelAccess.
    expect(isReservedLabelProtocol([1, 'action label p nosend mandala'])).toBe(false);
    expect(isReservedLabelProtocol([1, 'action label  p nosend mandala '])).toBe(false);
    expect(isReservedLabelProtocol([1, 'action label Admin month 2026-11'])).toBe(true);
    // The production manager (as initWallet.ts builds it), a sheet that says yes: before, one Allow listed the
    // wallet's own held sends ("p nosend expiry …", stored lower-cased) for a site.
    const reached: unknown[] = [];
    const store = new InMemoryPermissionStore();
    const pm = new LocalWalletPermissionsManager(
      {
        listActions: async (a: unknown) => (reached.push(a), { actions: [], totalActions: 0 }),
        listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
      } as never,
      ADMIN,
      {},
      { store },
    );
    const asked: unknown[] = [];
    pm.bindCallback('onProtocolPermissionRequested', (async (r: { requestID: string }) => {
      asked.push(r);
      await pm.grantPermission({ requestID: r.requestID, expiry: 0 });
    }) as never);
    const w = guardLabelsOnSpend(guardReservedLabels(pm, ADMIN), { adminOriginator: ADMIN }) as unknown as Record<
      string,
      (a: unknown, o?: string) => Promise<unknown>
    >;
    for (const l of ['P nosend expiry seconds 3600', ' p nosend expiry seconds 3600', 'P NOSEND EXPIRY SECONDS 3600'])
      await expect(w.listActions({ labels: [l] }, SITE)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    expect(reached).toEqual([]);
    expect(asked).toEqual([]);
    // The exact spelling is BRC-177's own door: the toolbox hands it to its nosend module, which asks first.
    await w.listActions({ labels: ['p nosend expiry seconds 3600'] }, SITE);
    expect(asked.length).toBe(1);
    // The wallet itself still lists by them, with no sheet.
    await w.listActions({ labels: ['p nosend expiry seconds 3600'] }, ADMIN);
    expect(asked.length).toBe(1);
    expect(reached.length).toBe(2);
  });

  test("bMail's own record labels are reserved, whatever the letter", () => {
    const p = { txid: TXID, outputIndex: 3 };
    expect(isReservedLabel(stampLabel(p))).toBe(true);
    expect(isReservedLabel(usedLabel(p, '02' + 'ee'.repeat(32), 'letter 00ff'))).toBe(true);
  });

  test('the permission request for one is recognised, in any case and spacing', () => {
    for (const name of [
      `action label ${STAMP}`,
      'Action Label BMAIL paid x',
      ' action label  bmail x',
      'action label bmail',
    ])
      expect(isReservedLabelProtocol([1, name])).toBe(true);
    for (const name of ['action label tokenblaster', 'bmail', 'action labels bmail x', 'action label bmailer'])
      expect(isReservedLabelProtocol([1, name])).toBe(false);
    expect(isReservedLabelProtocol(undefined)).toBe(false);
    expect(withoutReservedLabels([{ protocolID: [1, `action label ${PAID}`] }, { protocolID: [1, 'x'] }])).toEqual([
      { protocolID: [1, 'x'] },
    ]);
  });

  test('refusal by method: only the three that take labels, and only a reserved one', () => {
    for (const method of LABEL_METHODS) {
      expect(reservedLabelRefusal(method, { labels: ['fine', ` ${PAID.toUpperCase()}`] })).toContain(
        RESERVED_LABEL_REFUSAL,
      );
      expect(reservedLabelRefusal(method, { labels: ['fine'] })).toBeNull();
      expect(reservedLabelRefusal(method, { labels: 'bmail x' })).toBeNull();
      expect(reservedLabelRefusal(method, {})).toBeNull();
    }
    expect(reservedLabelRefusal('signAction', { labels: [PAID] })).toBeNull();
  });

  const mock = () => {
    const calls: string[] = [];
    const granted: unknown[] = [];
    const m = {
      createAction: async (_a: unknown, o?: string) => (calls.push(`createAction:${o}`), { txid: 'x' }),
      internalizeAction: async (_a: unknown, o?: string) => (calls.push(`internalizeAction:${o}`), { accepted: true }),
      listActions: async (_a: unknown, o?: string) => (calls.push(`listActions:${o}`), { actions: [] }),
      ensureLabelAccess: async (a: { originator?: string }) => (calls.push(`label:${a.originator}`), true),
      ensureProtocolPermission: async (a: { originator?: string }) => (calls.push(`protocol:${a.originator}`), true),
      ensureSpendingAuthorization: async () => true,
      ensureBasketAccess: async () => true,
      listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
      grantGroupedPermission: async (p: unknown) => void granted.push(p),
    };
    return { m, calls, granted };
  };
  type Wallet = Record<string, (a: unknown, o?: string) => Promise<unknown>>;

  test('the guard refuses a site on every label method, before the wallet is reached; the wallet itself goes through', async () => {
    const { m, calls, granted } = mock();
    const w = guardReservedLabels(m, ADMIN) as unknown as Wallet;
    for (const method of LABEL_METHODS) {
      for (const originator of [SITE, undefined, '', 'ADMIN.BWALLETX'])
        await expect(w[method]({ labels: ['ok', PAID] }, originator)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      expect(calls).toEqual([]);
      await w[method]({ labels: [STAMP, PAID] }, ADMIN);
      await w[method]({ labels: ['tokenblaster'] }, SITE);
      expect(calls.splice(0)).toEqual([`${method}:${ADMIN}`, `${method}:${SITE}`]);
    }
    await expect(w.ensureLabelAccess({ originator: SITE, label: ` ${STAMP.toUpperCase()}` })).rejects.toThrow(
      RESERVED_LABEL_REFUSAL,
    );
    await expect(
      w.ensureProtocolPermission({ originator: SITE, protocolID: [1, `action label ${PAID}`] }),
    ).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    expect(calls).toEqual([]);
    expect(await w.ensureLabelAccess({ originator: ADMIN, label: STAMP })).toBe(true);
    expect(await w.ensureLabelAccess({ originator: SITE, label: 'tokenblaster' })).toBe(true);
    await w.grantGroupedPermission({
      granted: { protocolPermissions: [{ protocolID: [1, `action label ${PAID}`] }, { protocolID: [1, 'posts'] }] },
    });
    expect(granted).toEqual([{ granted: { protocolPermissions: [{ protocolID: [1, 'posts'] }] } }]);
  });

  test('inside the whole chain of guards, as initWallet builds it: no outer guard lets a reserved label by', async () => {
    const { m, calls } = mock();
    const deps = { adminOriginator: ADMIN, normalize: (o: string) => o };
    const w = guardSiteTokens(
      guardSpendRecipients(
        guardLabelsOnSpend(
          guardReservedBaskets(guardReservedLabels(guardReservedProtocols(m, ADMIN), ADMIN), ADMIN),
          deps,
        ),
        deps,
      ),
      { ...deps, prompt: async () => true },
    ) as unknown as Wallet;
    const pay = { outputs: [{ lockingScript: '51', satoshis: 1000 }], description: 'x' };
    await expect(w.createAction({ ...pay, labels: ['game', PAID] }, SITE)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    await expect(
      w.internalizeAction({ tx: [1], outputs: [], description: 'x', labels: [STAMP, PAID] }, SITE),
    ).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    await expect(w.listActions({ labels: [STAMP], includeLabels: true }, SITE)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    expect(calls.filter((c) => !c.startsWith('label') && !c.startsWith('protocol'))).toEqual([]);
    await w.listActions({ labels: [STAMP], includeLabels: true }, ADMIN);
    expect(calls).toContain(`listActions:${ADMIN}`);
  });

  test('with the real permissions manager: a site is refused with no permission request raised', async () => {
    const reached: string[] = [];
    const pm = new WalletPermissionsManager(
      {
        createAction: async () => (reached.push('createAction'), { txid: 'x' }),
        internalizeAction: async () => (reached.push('internalizeAction'), { accepted: true }),
        listActions: async () => (reached.push('listActions'), { actions: [], totalActions: 0 }),
      } as never,
      ADMIN,
      { encryptWalletMetadata: false },
    );
    const asked: unknown[] = [];
    // A sheet, should one be raised, is denied at once: a regression fails here instead of waiting forever.
    pm.bindCallback('onProtocolPermissionRequested', async (r: { requestID: string }) => {
      asked.push(r);
      await pm.denyPermission(r.requestID);
    });
    const w = guardReservedLabels(pm, ADMIN) as unknown as Wallet;
    await expect(w.createAction({ description: 'a site call', outputs: [], labels: [PAID] }, SITE)).rejects.toThrow(
      RESERVED_LABEL_REFUSAL,
    );
    await expect(
      w.internalizeAction({ tx: [1], outputs: [], description: 'a site call', labels: [PAID] }, SITE),
    ).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    await expect(w.listActions({ labels: [STAMP] }, SITE)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    // The manager's own check, should a call reach it another way: refused there too, nothing asked.
    await expect(
      (pm as unknown as { ensureLabelAccess: (a: unknown) => Promise<boolean> }).ensureLabelAccess({
        originator: SITE,
        label: PAID,
        usageType: 'apply',
      }),
    ).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    expect(reached).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("a stored grant for a reserved label is removed; other grants and the wallet's own stay", async () => {
    const key = (originator: string, protocolName: string) => ({
      type: 'protocol',
      originator,
      protocolLevel: 1,
      protocolName,
    });
    let grants = [
      { key: key(SITE, `action label ${PAID}`) },
      { key: key(SITE, 'action label tokenblaster') },
      { key: key(ADMIN, `action label ${PAID}`) },
      { key: { type: 'basket', originator: SITE } },
    ];
    const store = {
      listGrants: async (f?: { type?: string }) => grants.filter((g) => !f?.type || g.key.type === f.type),
      deleteGrant: async (k: never) => void (grants = grants.filter((g) => g.key !== (k as unknown))),
    };
    expect(await revokeReservedLabelGrants(store as never, ADMIN)).toBe(1);
    expect(grants.length).toBe(3);
    expect(await revokeReservedLabelGrants(store as never, ADMIN)).toBe(0);
  });

  // The toolbox reads some 64-hex names as commands, not names (its "special operations"): on listActions the label
  // ac6b… with 'abort' aborts every held (noSend) action, the wallet's own included; 97d4… with 'unfail' requeues
  // failed ones; on listOutputs a 64-hex tag or basket rewrites the query. No site may send one.
  describe('special-operation names and names that are not plain ASCII', () => {
    const NOSEND = 'ac6b20a3bb320adafecd637b25c84b792ad828d3aa510d05dc841481f664277d';
    const FAILED = '97d4eb1e49215e3374cc2c1939a7c43a55e95c7427bf2d45ed63e3b4e0c88153';
    const REVIEW = 'a496e747fc3ad5fabdd4ae8f91184e71f87539bd3d962aa2548942faaaf0047a';
    const BALANCE = '893b7646de0e1c9f741bd6e9169b76a8847ae34adef7bef1e6a285371206d2e8';

    test("the toolbox's own special-operation names are all 64-hex names, and every one is refused", async () => {
      const { sdk } = await import('@bsv/wallet-toolbox-client');
      const names = Object.entries(sdk as unknown as Record<string, unknown>)
        .filter(([k, v]) => k.startsWith('specOp') && typeof v === 'string')
        .map(([, v]) => v as string);
      expect(names.length).toBeGreaterThanOrEqual(7);
      for (const n of [...names, NOSEND, FAILED, REVIEW, BALANCE]) {
        expect(isSpecOpName(n)).toBe(true);
        expect(isSpecOpName(` ${n.toUpperCase()} `)).toBe(true);
        expect(isReservedLabel(n)).toBe(true);
        expect(isReservedLabelProtocol([1, `action label ${n}`])).toBe(true);
      }
      expect(isSpecOpName('ab'.repeat(31))).toBe(false);
      expect(isSpecOpName(`${NOSEND}0`)).toBe(false);
    });

    test('abort-all and its kin: refused on every label method, and as a tag', () => {
      expect(reservedLabelRefusal('listActions', { labels: [NOSEND, 'abort'] })).toContain(RESERVED_LABEL_REFUSAL);
      expect(reservedLabelRefusal('listActions', { labels: [FAILED.toUpperCase(), 'unfail'] })).toContain(
        RESERVED_LABEL_REFUSAL,
      );
      expect(reservedLabelRefusal('createAction', { labels: [REVIEW] })).toContain(RESERVED_LABEL_REFUSAL);
      expect(reservedLabelRefusal('internalizeAction', { labels: [NOSEND] })).toContain(RESERVED_LABEL_REFUSAL);
      expect(reservedLabelRefusal('listOutputs', { basket: 'my app', tags: [BALANCE] })).toContain(
        RESERVED_LABEL_REFUSAL,
      );
      expect(reservedLabelRefusal('createAction', { outputs: [{ tags: ['ok'] }, { tags: [BALANCE] }] })).toContain(
        RESERVED_LABEL_REFUSAL,
      );
      expect(
        reservedLabelRefusal('internalizeAction', {
          outputs: [{ insertionRemittance: { basket: 'b', tags: [BALANCE] } }],
        }),
      ).toContain(RESERVED_LABEL_REFUSAL);
      // The control words alone are ordinary labels: they do nothing without the special-operation name.
      expect(reservedLabelRefusal('listActions', { labels: ['abort', 'unfail'] })).toBeNull();
      expect(reservedLabelRefusal('listOutputs', { basket: 'my app', tags: ['release', 'all'] })).toBeNull();
    });

    test('a label or tag that is not printable ASCII is refused (it could fold onto a reserved name in a database)', () => {
      for (const odd of ['bmáil stamp x', 'ｂmail x', 'tok​ens', 'a\tb', 'emoji 🙂', 'défault'])
        for (const args of [{ labels: [odd] }, { outputs: [{ tags: [odd] }] }])
          expect(reservedLabelRefusal('createAction', args)).toContain(RESERVED_NAME_REFUSAL);
      expect(reservedLabelRefusal('listOutputs', { basket: 'x', tags: ['défault'] })).toContain(RESERVED_NAME_REFUSAL);
      expect(isReservedLabelProtocol([1, 'action label défault'])).toBe(true);
      for (const fine of ['tokenblaster', 'Game Round #12 (final)', 'a_b-c.d:e/f', 'action time from 1763000000000'])
        expect(reservedLabelRefusal('createAction', { labels: [fine], outputs: [{ tags: [fine] }] })).toBeNull();
    });

    test('a basket that is not printable ASCII is reserved, as a special-operation basket already is', () => {
      for (const b of ['défault', 'ｄefault', '1sat​', 'bsv21\t']) expect(isReservedBasket(b)).toBe(true);
      expect(isReservedBasket(BALANCE)).toBe(true);
      expect(isReservedBasket('my app basket')).toBe(false);
    });

    test('the guard: a site is refused before the wallet is reached; the wallet itself is not', async () => {
      const { m, calls } = mock();
      const w = guardReservedLabels(m, ADMIN) as unknown as Wallet;
      await expect(w.listActions({ labels: [NOSEND, 'abort'] }, SITE)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      await expect(w.createAction({ labels: [REVIEW] }, SITE)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      await expect(w.createAction({ outputs: [{ tags: [BALANCE] }] }, undefined)).rejects.toThrow(
        RESERVED_LABEL_REFUSAL,
      );
      await expect(w.listOutputs({ basket: 'my app', tags: [BALANCE] }, SITE)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      await expect(w.listOutputs({ basket: 'my app', tags: ['défault'] }, SITE)).rejects.toThrow(RESERVED_NAME_REFUSAL);
      await expect(w.ensureLabelAccess({ originator: SITE, label: NOSEND })).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      await expect(
        w.ensureProtocolPermission({ originator: SITE, protocolID: [1, `action label ${NOSEND}`] }),
      ).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      expect(calls).toEqual([]);
      await w.listActions({ labels: [NOSEND] }, ADMIN);
      await w.listOutputs({ basket: 'my app', tags: ['fine'] }, SITE);
      expect(calls.length).toBe(1);
    });

    test('labelsOnSpend never puts one on a payment sheet: it is refused', async () => {
      const { m } = mock();
      const deps = { adminOriginator: ADMIN, normalize: (o: string) => o };
      const w = guardLabelsOnSpend(guardReservedLabels(m, ADMIN), deps) as unknown as Wallet;
      await expect(w.ensureLabelAccess({ originator: SITE, label: NOSEND, usageType: 'apply' })).rejects.toThrow(
        RESERVED_LABEL_REFUSAL,
      );
    });
  });

  // Where the guard sits. Every outside caller (the extension's content script, the phone's in-app browser, bApp
  // frames, paired sites) comes in through background.ts's router and lands on the wallet initWallet builds.
  describe('wiring', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const bg = read('../background.ts');
    const init = read('../initWallet.ts');
    test('the router refuses a reserved label from any outside sender, before any wallet or sheet', () => {
      const router = bg.indexOf('if (!isFromExtension && message?.originator !== ADMIN_ORIGINATOR) {');
      const check = bg.indexOf("reservedLabelRefusal(String(message?.action ?? ''), message?.params)");
      const dispatch = bg.indexOf('runDappRequest(processCWIListActions(message, sendResponse))');
      expect(router).toBeGreaterThan(0);
      expect(check).toBeGreaterThan(router);
      expect(dispatch).toBeGreaterThan(check);
    });
    test('the router names the three label methods as the wallet does', async () => {
      const { CWIEventName } = await import('@1sat/wallet-browser');
      expect([CWIEventName.CREATE_ACTION, CWIEventName.INTERNALIZE_ACTION, CWIEventName.LIST_ACTIONS]).toEqual([
        ...LABEL_METHODS,
      ] as never);
    });
    test('no sheet is ever raised for one, and a grouped grant drops it', () => {
      expect(bg).toContain('isReservedLabelProtocol(request.protocolID) &&');
      // Refused with its own code (services/refusalCodes.ts), never the person's ERR_PERMISSION_DENIED.
      expect(bg).toContain('return refuseRequest(request, internalRefusal(RESERVED_LABEL_REFUSAL));');
      expect(bg).toContain('protocolPermissions: withoutReservedLabels(');
      // The refusal comes before the sheetless answers (pinned mint, stream passes) in showPermissionPrompt.
      expect(bg.indexOf('internalRefusal(RESERVED_LABEL_REFUSAL)')).toBeLessThan(
        bg.indexOf('answerWithoutSheet(request as'),
      );
    });
    test('the wallet chain has the guard inside every outer guard, and stored grants are removed at unlock', () => {
      expect(init).toMatch(/guardReservedBaskets\(\s*guardReservedLabels\(\s*guardReservedProtocols\(/);
      expect(init).toContain('revokeReservedLabelGrants(permissionStore, ADMIN_ORIGINATOR)');
    });
    test('the wallet builds these labels in one place only: bMail', () => {
      // A label starting with a reserved word, written anywhere else in src, would be a second writer of the record.
      const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
      const src = new URL('..', import.meta.url).pathname;
      const hits = execFileSync(
        'grep',
        ['-rlE', '[`\'"]bmail (stamp|paid|note) ', src, '--include=*.ts', '--include=*.tsx'],
        {
          encoding: 'utf8',
        },
      )
        .split('\n')
        .filter((f) => f && !/\.test\.tsx?$/.test(f))
        .map((f) => f.slice(src.length));
      expect(hits.sort()).toEqual(['mobile/bmail/client.ts']);
      // greps all of src: over bun's 5 s default on a slow or busy disk.
    }, 60_000);
  });
});
