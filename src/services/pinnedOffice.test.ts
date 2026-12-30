/**
 * bSheetsX, bWriterX and bOfficeX keys (security review, 29 Dec 2026): any site could ask for them on an ordinary card
 * before, and one yes opened every document. Ours still get the card; another site gets the warning; a pairing that only
 * says it is ours gets a line on the card that counts only when the person ticked it (outsiderWarning.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { KeyDeriver, PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { OutsiderRequestPage } from '../pages/requests/OutsiderRequest';
import { typedSite } from '../pages/requests/typedSite';
import { startOpenedNotices } from '../mobile/notify/openedNotices';
import { clearItems, getItems, pushItems, readAll } from '../mobile/notify/store';
import { MAX_ITEMS } from '../mobile/notify/notify';
import { useNotifyItems } from '../mobile/notify/useNotifyItems';
import { ServiceContext } from '../contexts/ServiceContext';
import { handOverOpened, MOST_OPENED, noteOpened, OPENED_KEY, type Opened } from './openedNotice';
import { guardKeyOnlyGrants } from './keyOnlyGrants';
import { originatorForOrigin, pairedOrigin } from './originKey';
import { AllowedByHand, HAND_KEY } from './allowedByHand';
import { withoutSuffix } from './approvalKind';
import {
  byHand,
  CLAIMED_DAYS,
  guardOutsiders,
  setOpenedNotice,
  setOutsiderAsk,
  siteName,
  sweepOutsiderGrants,
  WARN_EVERY_MS,
} from './outsiderWarning';
import { buildSheetModel, sheetAnswer, sheetView, tickedByHand, type BundleRequest } from './permissionBundle';
import {
  claimedApp,
  pinnedAllowed,
  pinnedHome,
  pinnedProtocolRefusal,
  PINNED_REFUSAL,
  pinStanding,
} from './pinnedProtocols';
import { setProvenPairingCheck } from './provenPairing';
import { guardReservedProtocols } from './reservedProtocols';

type P = [1 | 2, string];
const SHEETS: P = [1, 'bsheetsx'];
const WRITER: P = [1, 'bitcoin writer'];
const CHAIN: P = [2, 'bitcoin writer chain'];
const TITLES: P = [1, 'boffice titles'];
const ALL = [SHEETS, WRITER, CHAIN, TITLES];
const sheets = ['https://bsheetsx.com', 'https://www.bsheetsx.com', 'https://desktop.bsheetsx.com'];
const writer = ['https://app.bwriterx.com', 'https://desktop.bwriterx.com'];
const office = ['https://bofficex.com', 'https://www.bofficex.com'];
const HOMES: [P, string[]][] = [
  [SHEETS, sheets],
  [WRITER, writer],
  [CHAIN, writer],
  [TITLES, [...sheets, ...writer, ...office]],
];
const CHANNEL = 'Q2hhbm5lbElkMTIzNDU2Nw';
const paired = (o: string) => new URL(pairedOrigin(o, CHANNEL)).host;
const key = (o: string) => originatorForOrigin(o).originator;
const ours = (p: P, o: string | undefined) => pinStanding(p, o) === 'proven' && pinnedAllowed(p, o);

/** Everything waiting for an account, taken as the screen takes it once it has stored it. */
const taken = async (area: Parameters<typeof handOverOpened>[0], account: string) => {
  let got: Opened[] = [];
  await handOverOpened(area, account, (all) => (got = all));
  return got;
};
// As the wallet has it today: no pairing can prove its site.
afterEach(() => setProvenPairingCheck(() => false));

describe('whose keys they are', () => {
  test('every real address is ours on the web; through a pairing only with proof', () => {
    for (const [p, homes] of HOMES)
      for (const o of homes) {
        setProvenPairingCheck(() => false);
        expect([o, pinStanding(p, key(o)), pinStanding(p, paired(o))]).toEqual([o, 'proven', 'claimed']);
        setProvenPairingCheck((x) => x === paired(o));
        expect([o, ours(p, paired(o))]).toEqual([o, true]);
      }
  });

  test('proof of another site, or another pairing’s proof, is no help', () => {
    const real = paired('https://app.bwriterx.com');
    const forged = new URL(pairedOrigin('https://app.bwriterx.com', 'Q2hhbm5lbElkMTIzNDU2OA')).host;
    const evil = paired('https://evil.example');
    setProvenPairingCheck((x) => x === real || x === evil);
    expect([real, forged, evil].map((o) => pinStanding(WRITER, o))).toEqual(['proven', 'claimed', 'other']);
    expect(claimedApp(WRITER, evil)).toBeUndefined();
    // Saying it is one of our apps says nothing about another one's keys.
    expect(pinStanding(SHEETS, forged)).toBe('other');
  });

  test('look-alikes and other sites are not; plain http never gets an originator', () => {
    setProvenPairingCheck(() => true);
    for (const [p, homes] of HOMES) {
      for (const h of homes.map((x) => new URL(x).host))
        for (const o of [`https://${h}.evil.example`, `https://x${h}`, `https://x.${h}`])
          expect([o, ours(p, key(o)), ours(p, paired(o))]).toEqual([o, false, false]);
      for (const h of homes) expect(key(h.replace('https', 'http'))).toBeUndefined();
    }
  });

  test('another port of our own address is refused outright: permissions can’t tell it from the real one', () => {
    for (const [p, homes] of HOMES)
      for (const h of homes) {
        const o = key(`${h}:8443`);
        expect(pinnedProtocolRefusal('decrypt', { protocolID: p, keyID: 'k' }, o)).toContain(PINNED_REFUSAL);
        expect(pinnedAllowed(p, o)).toBe(false);
      }
  });

  test('an address made to look like a pairing is not ours', () => {
    setProvenPairingCheck(() => true);
    const real = paired('https://bsheetsx.com');
    for (const o of ['bsheetsx.com.paired.invalid', 'bsheetsx.com.cabc.paired.invalid', `${real}.evil.example`])
      expect([o, ours(SHEETS, o)]).toEqual([o, false]);
  });

  test('each app keeps to its own: bOfficeX reads names and opens nothing', () => {
    for (const p of [SHEETS, WRITER, CHAIN]) expect(ours(p, 'bofficex.com')).toBe(false);
    expect(ours(WRITER, 'bsheetsx.com')).toBe(false);
    expect(ours(SHEETS, 'app.bwriterx.com')).toBe(false);
  });

  test('case and spacing of the name do not get round it', () => {
    for (const [level, name] of ALL) expect(ours([level, ` ${name.toUpperCase()} `], 'evil.example')).toBe(false);
  });

  test('the older private archives are still refused outright', () => {
    const a = { protocolID: [2, 'bmintx archive'], keyID: 'k' };
    expect(pinnedProtocolRefusal('decrypt', a, 'evil.example')).toContain(PINNED_REFUSAL);
    expect(pinnedProtocolRefusal('decrypt', a, paired('https://bmintx.com'))).toContain(PINNED_REFUSAL);
  });
});

const ADMIN = 'admin.bwalletx';
const EVIL = 'evil.example';
const as = (protocolID: P) => ({ protocolID, keyID: 'k', counterparty: 'self' as const });
const text = (r: { plaintext: number[] }) => Utils.toUTF8(r.plaintext);

const setup = (o: { say?: boolean; manifest?: object; tick?: boolean; expiry?: number } = {}) => {
  const proto = new ProtoWallet(new KeyDeriver(PrivateKey.fromRandom()) as never);
  const store = new InMemoryPermissionStore();
  const cards: string[] = [];
  const groups: unknown[] = [];
  const warnings: { originator: string; app: string; can: string }[] = [];
  const notices: string[] = [];
  setOpenedNotice(async (x) => void notices.push(`${x.app} ${x.what}`));
  /** Set, reading or writing the wallet's own record fails. */
  const broken = { read: false, write: false };
  const kept: Record<string, unknown> = {};
  const clock = { now: Date.now() };
  const area = {
    get: async (k: string) => {
      if (broken.read && k === HAND_KEY('A')) throw new Error('storage said no');
      return { [k]: structuredClone(kept[k]) };
    },
    set: async (i: Record<string, unknown>) => {
      if (broken.write && HAND_KEY('A') in i) throw new Error('storage said no');
      Object.assign(kept, structuredClone(i));
    },
  };
  const base = Object.assign(proto, { listOutputs: async () => ({ outputs: [], totalOutputs: 0 }) });
  const mgr = new LocalWalletPermissionsManager(base as never, ADMIN, {}, { store } as never);
  // No network in a test: the site's own manifest, or none.
  (mgr as unknown as { fetchManifestPermissions: unknown }).fetchManifestPermissions = async () => ({
    groupPermissions: o.manifest ?? null,
    counterpartyPermissions: null,
  });
  mgr.bindCallback('onProtocolPermissionRequested', (async (r: { requestID: string; originator: string }) => {
    cards.push(r.originator);
    const yes = () => mgr.grantPermission({ requestID: r.requestID, expiry: o.expiry ?? 0 } as never);
    setTimeout(() => void (o.tick ? byHand([r.requestID], yes) : yes()).catch(() => undefined), 0);
  }) as never);
  mgr.bindCallback('onGroupedPermissionRequested', (async (r: { requestID: string; permissions: object }) => {
    groups.push(r.permissions);
    setTimeout(() => void mgr.grantGroupedPermission({ requestID: r.requestID, granted: r.permissions } as never), 0);
  }) as never);
  guardOutsiders(mgr, {
    adminOriginator: ADMIN,
    account: 'A',
    store: store as never,
    area: () => area,
    expiry: () => 0,
    now: () => clock.now,
  });
  guardKeyOnlyGrants(mgr, { adminOriginator: ADMIN });
  /** The page can't come up: too many cards are waiting. */
  const full = { on: false };
  setOutsiderAsk(async (s, shown) => {
    if (full.on) throw new Error('Too many requests are waiting');
    warnings.push(s);
    shown();
    return o.say === true;
  });
  const sealed = async (p: P) => ({
    ...as(p),
    ciphertext: (await proto.encrypt({ ...as(p), plaintext: Utils.toArray('Rent', 'utf8') })).ciphertext,
  });
  const grants = async () => store.listGrants({ type: 'protocol' });
  return {
    wallet: guardReservedProtocols(mgr, ADMIN),
    mgr,
    store,
    cards,
    groups,
    warnings,
    full,
    notices,
    kept,
    broken,
    clock,
    area,
    sealed,
    grants,
  };
};

describe('the warning', () => {
  test('the wallet’s own title reads ask nothing; our app gets its usual card, once', async () => {
    const t = setup();
    expect(text(await t.wallet.decrypt(await t.sealed(TITLES), ADMIN))).toBe('Rent');
    expect(text(await t.wallet.decrypt(await t.sealed(SHEETS), 'bsheetsx.com'))).toBe('Rent');
    await t.wallet.decrypt(await t.sealed(SHEETS), 'bsheetsx.com');
    expect([t.cards, t.warnings]).toEqual([['bsheetsx.com'], []]);
  });

  test('no: refused, never on a card, and not asked again that day whatever it asks for', async () => {
    const t = setup();
    await expect(t.wallet.decrypt(await t.sealed(WRITER), EVIL)).rejects.toThrow('Permission denied');
    for (const p of ALL) await expect(t.wallet.decrypt(await t.sealed(p), EVIL)).rejects.toThrow('Permission denied');
    expect(t.cards).toEqual([]);
    expect(t.warnings).toHaveLength(1);
    expect(t.warnings[0]).toMatchObject({ originator: EVIL, app: 'bWriterX' });
    t.clock.now += WARN_EVERY_MS;
    await expect(t.wallet.decrypt(await t.sealed(WRITER), EVIL)).rejects.toThrow('Permission denied');
    expect(t.warnings).toHaveLength(2);
  });

  test('yes: that app’s keys open for that site only, and ending it in Permissions ends it', async () => {
    const t = setup({ say: true });
    for (const p of [WRITER, CHAIN, TITLES]) expect(text(await t.wallet.decrypt(await t.sealed(p), EVIL))).toBe('Rent');
    expect([t.warnings.length, t.cards]).toEqual([1, []]);
    // It was about documents: spreadsheets stay shut.
    await expect(t.wallet.decrypt(await t.sealed(SHEETS), EVIL)).rejects.toThrow('Permission denied');
    const mine = (await t.store.listGrants({ type: 'protocol' })).filter((g) => g.key.originator === EVIL);
    expect(mine).toHaveLength(3);
    for (const g of mine) await t.store.deleteGrant(g.key);
    await expect(t.wallet.decrypt(await t.sealed(WRITER), EVIL)).rejects.toThrow('Permission denied');
  });

  test('a warning that could not be shown is not the day’s one, and the site is told why', async () => {
    const t = setup({ say: true });
    t.full.on = true;
    await expect(t.wallet.decrypt(await t.sealed(WRITER), EVIL)).rejects.toThrow('Too many requests are waiting');
    t.full.on = false;
    expect(text(await t.wallet.decrypt(await t.sealed(WRITER), EVIL))).toBe('Rent');
    // Shown and never answered counts, though: the page says it is up, whatever happens next.
    const page = readFileSync(join(import.meta.dir, '../pages/requests/OutsiderRequest.tsx'), 'utf8');
    expect(page).toContain("sendMessage({ action: 'OUTSIDER_SHOWN', requestID: request.requestID })");
    const u = setup();
    setOutsiderAsk(async (s, shown) => (u.warnings.push(s), shown(), false));
    for (let i = 0; i < 2; i++) await expect(u.wallet.decrypt(await u.sealed(WRITER), EVIL)).rejects.toThrow();
    expect(u.warnings).toHaveLength(1);
  });

  describe('counting warnings that overlap', () => {
    const OTHER = 'other.example';
    /** Storage that takes its time, as the real one does, shared by every page of one wallet. */
    const slow = () => {
      const kept: Record<string, unknown> = {};
      const fail = { set: false };
      const wait = () => new Promise((r) => setTimeout(r, 5));
      const area = {
        get: async (k: string) => (await wait(), { [k]: structuredClone(kept[k]) }),
        set: async (i: Record<string, unknown>) => {
          await wait();
          if (fail.set) throw new Error('storage said no');
          Object.assign(kept, structuredClone(i));
        },
      };
      return { area, fail };
    };
    const page = (account: string, area: ReturnType<typeof slow>['area']) => {
      const store = new InMemoryPermissionStore();
      const base = Object.assign(new ProtoWallet(new KeyDeriver(PrivateKey.fromRandom()) as never), {
        listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
      });
      const mgr = new LocalWalletPermissionsManager(base as never, ADMIN, {}, { store } as never);
      (mgr as unknown as { fetchManifestPermissions: unknown }).fetchManifestPermissions = async () => ({});
      guardOutsiders(mgr, {
        adminOriginator: ADMIN,
        account,
        store: store as never,
        area: () => area,
        expiry: () => 0,
      });
      return (site: string) => mgr.getPublicKey(as(WRITER), site).then(() => 'yes', () => 'no'); // prettier-ignore
    };
    /** Every page comes up, and stays until `close`. */
    const screen = () => {
      const seen: string[] = [];
      let close = () => {};
      const closed = new Promise<void>((r) => (close = r));
      setOutsiderAsk(async ({ originator }, shown) => {
        seen.push(originator);
        shown();
        await closed;
        return false;
      });
      return { seen, close };
    };

    test('two sites at once: both are counted, in one page or two', async () => {
      for (const pages of [1, 2]) {
        const { area } = slow();
        const account = `overlap-${pages}`;
        const one = page(account, area);
        const two = pages === 2 ? page(account, area) : one;
        const s = screen();
        const asks = [one(EVIL), two(OTHER), two(EVIL)];
        await new Promise((r) => setTimeout(r, 60));
        s.close();
        expect(await Promise.all(asks)).toEqual(['no', 'no', 'no']);
        expect(s.seen.sort()).toEqual([EVIL, OTHER]);
        for (const site of [EVIL, OTHER]) for (const p of [one, two, page(account, area)]) await p(site);
        expect(s.seen).toHaveLength(2);
      }
    });

    test('when it can’t be written down, the site has still been asked about while the wallet is open', async () => {
      const { area, fail } = slow();
      const ask = page('unwritten', area);
      fail.set = true;
      const s = screen();
      s.close();
      for (let i = 0; i < 3; i++) expect(await ask(EVIL)).toBe('no');
      expect(await page('unwritten', area)(EVIL)).toBe('no');
      expect(s.seen).toEqual([EVIL]);
    });

    test('the wallet’s own record keeps every entry when two pages write at once', async () => {
      const { area } = slow();
      const [a, b] = [new AllowedByHand('two', () => area), new AllowedByHand('two', () => area)];
      await Promise.all([a.keep(['k1'], 1), b.keep(['k2'], 2), a.tell('p1', 3), b.tell('p2', 4)]);
      await Promise.all([a.drop((k) => k === 'k1'), b.keep(['k3'], 5)]);
      expect(await a.load()).toEqual({ k2: 2, k3: 5 });
      expect(await Promise.all([a.told('p1'), b.told('p2'), b.told('p3')])).toEqual([true, true, false]);
    });

    test('a note written while the list is being taken is not lost', async () => {
      const { area } = slow();
      const note = (originator: string) => noteOpened(area, { account: 'A', originator, app: 'a', what: 'b', at: 1 });
      await note('x');
      const [first] = await Promise.all([taken(area, 'A'), note('y')]);
      expect([...first, ...(await taken(area, 'A'))].map((o) => o.originator)).toEqual(['x', 'y']);
    });
  });

  test('which key belongs to a document is shown to nobody but the app itself', () => {
    for (const p of ALL)
      for (const o of [EVIL, paired('https://app.bwriterx.com'), paired('https://desktop.bsheetsx.com')])
        expect(pinnedProtocolRefusal('revealSpecificKeyLinkage', as(p), o)).toContain(PINNED_REFUSAL);
    expect(pinnedProtocolRefusal('revealSpecificKeyLinkage', as(WRITER), 'app.bwriterx.com')).toBeNull();
  });

  test('a site allowed through the warning can be allowed on a card that asks every time, and nothing is kept', async () => {
    const t = setup({ say: true });
    const raise = (originator: string) =>
      (t.mgr as unknown as { enqueueAndFireEvent: (r: object, k: string) => Promise<boolean> }).enqueueAndFireEvent(
        { type: 'protocol', originator, protocolID: WRITER, privileged: false, counterparty: 'self', usageType: 'signing' },
        `each-time-${originator}`,
      ); // prettier-ignore
    await t.wallet.decrypt(await t.sealed(WRITER), EVIL);
    const before = await t.grants();
    expect(await raise(EVIL)).toBe(true);
    expect([t.cards, await t.grants()]).toEqual([[EVIL], before]);
    // One the person said no to gets no card at all.
    const no = setup();
    await expect(
      (no.mgr as unknown as { enqueueAndFireEvent: (r: object, k: string) => Promise<boolean> }).enqueueAndFireEvent(
        { type: 'protocol', originator: EVIL, protocolID: WRITER, privileged: false, counterparty: 'self' },
        'k',
      ),
    ).rejects.toThrow('Permission denied');
    expect(no.cards).toEqual([]);
  });

  test('a yes to names only opens nothing', async () => {
    const t = setup({ say: true });
    await t.wallet.decrypt(await t.sealed(TITLES), EVIL);
    expect(t.warnings[0].can).toContain('names');
    await expect(t.wallet.decrypt(await t.sealed(WRITER), EVIL)).rejects.toThrow('Permission denied');
  });

  test('several calls at once share one warning', async () => {
    const t = setup({ say: true });
    const all = await Promise.all([WRITER, CHAIN, TITLES].map(async (p) => t.wallet.decrypt(await t.sealed(p), EVIL)));
    expect(all.map(text)).toEqual(['Rent', 'Rent', 'Rent']);
    expect(t.warnings).toHaveLength(1);
  });

  test('a quiet request is refused and shows nothing', async () => {
    const t = setup({ say: true });
    const quiet = { ...as(WRITER), seekPermission: false };
    await expect(t.wallet.getPublicKey(quiet, EVIL)).rejects.toThrow();
    expect([t.warnings, t.cards]).toEqual([[], []]);
  });

  test('a site’s connect card never carries these, so allowing it gives nothing away', async () => {
    const other: P = [1, 'evil notes'];
    const t = setup({
      manifest: {
        protocolPermissions: [other, WRITER, TITLES].map((protocolID) => ({ protocolID, description: 'x' })),
      },
    });
    await t.wallet.getPublicKey(as(other), EVIL);
    expect(t.groups).toMatchObject([{ protocolPermissions: [{ protocolID: other }] }]);
    expect(JSON.stringify(t.groups)).not.toContain('bitcoin writer');
    await expect(t.wallet.decrypt(await t.sealed(WRITER), EVIL)).rejects.toThrow('Permission denied');
    expect(t.warnings).toHaveLength(1);
  });

  test('pairing again does not bring a second warning', async () => {
    const t = setup();
    const again = new URL(pairedOrigin('https://evil.example', 'Q2hhbm5lbElkMTIzNDU2OA')).host;
    await expect(t.wallet.decrypt(await t.sealed(WRITER), paired('https://evil.example'))).rejects.toThrow();
    await expect(t.wallet.decrypt(await t.sealed(WRITER), again)).rejects.toThrow();
    expect(t.warnings).toHaveLength(1);
    expect(siteName(again)).toBe('evil.example');
  });

  test('a pairing that only says it is ours: an answer that isn’t the person’s own tick opens nothing', async () => {
    const t = setup();
    for (const o of writer)
      for (const p of [TITLES, WRITER, CHAIN])
        await expect(t.wallet.decrypt(await t.sealed(p), paired(o))).rejects.toThrow('Permission denied');
    expect([t.warnings, await t.grants()]).toEqual([[], []]);
  });

  test('ticked by hand: everything that app keeps, on one card, for that pairing only', async () => {
    const t = setup({ tick: true });
    const mac = paired('https://desktop.bwriterx.com');
    await t.wallet.getPublicKey(as(TITLES), mac);
    for (const p of [TITLES, WRITER, CHAIN]) expect(text(await t.wallet.decrypt(await t.sealed(p), mac))).toBe('Rent');
    expect([t.cards, t.warnings]).toEqual([[mac], []]);
    // Another pairing with the same name starts with nothing.
    const again = new URL(pairedOrigin('https://desktop.bwriterx.com', 'Q2hhbm5lbElkMTIzNDU2OA')).host;
    await t.wallet.decrypt(await t.sealed(WRITER), again);
    expect(t.cards).toEqual([mac, again]);
    // The other app's keys, which it doesn't even say are its own, are behind the warning.
    await expect(t.wallet.decrypt(await t.sealed(SHEETS), mac)).rejects.toThrow('Permission denied');
    expect(t.warnings).toMatchObject([{ app: 'bSheetsX' }]);
  });

  test('a tick is good for one permission, though request ids are used again', async () => {
    const t = setup();
    const mac = paired('https://desktop.bwriterx.com');
    const pending = (t.mgr as unknown as { pendingSingle: Map<string, unknown> }).pendingSingle;
    const r = { type: 'protocol', originator: mac, protocolID: WRITER, privileged: false, counterparty: 'self' };
    const grant = () => (
      pending.set('same-id', r),
      t.mgr.grantPermission({ requestID: 'same-id', expiry: 0 } as never)
    );
    const no = 'Permission denied';
    await byHand(['same-id'], async () => {
      // The manager itself has no such request open, so its own last step fails; what counts is what is kept.
      await grant().catch((e: Error) => expect(e.message).not.toContain(no));
      expect(await t.grants()).toHaveLength(3);
      for (const g of await t.grants()) await t.store.deleteGrant(g.key);
      await expect(grant()).rejects.toThrow(no);
    });
    await expect(grant()).rejects.toThrow(no);
    expect(await t.grants()).toEqual([]);
  });

  test('it lasts 7 days at most, an hour when that is what was asked, and ends with the pairing', async () => {
    const mac = paired('https://desktop.bwriterx.com');
    const s = Math.floor(Date.now() / 1000);
    for (const [expiry, want] of [
      [0, CLAIMED_DAYS * 86400],
      [s + 90 * 86400, CLAIMED_DAYS * 86400],
      [s + 3600, 3600],
    ]) {
      const t = setup({ tick: true, expiry });
      await t.wallet.decrypt(await t.sealed(WRITER), mac);
      for (const g of await t.grants()) expect(Math.abs(g.expiry - s - want)).toBeLessThan(5);
      await t.store.deleteAllForOriginator(mac);
      expect(t.kept[HAND_KEY('A')]).toMatchObject({ kept: {} });
      await t.wallet.decrypt(await t.sealed(WRITER), mac);
      expect(t.cards).toHaveLength(2);
    }
  });

  test('its first document is mentioned once; names, and our own site, never are', async () => {
    const t = setup({ tick: true });
    const mac = paired('https://desktop.bwriterx.com');
    await t.wallet.decrypt(await t.sealed(TITLES), mac);
    await t.wallet.decrypt(await t.sealed(WRITER), 'app.bwriterx.com');
    for (let i = 0; i < 3; i++) await t.wallet.decrypt(await t.sealed(WRITER), mac);
    await t.wallet.decrypt(await t.sealed(SHEETS), paired('https://bsheetsx.com'));
    await new Promise((r) => setTimeout(r, 10));
    expect(t.notices).toEqual(['bWriterX a document', 'bSheetsX a spreadsheet']);
  });

  test('a proven pairing gets the usual card; when its proof ends or changes, that permission ends too', async () => {
    const t = setup();
    const from = paired('https://desktop.bsheetsx.com');
    setProvenPairingCheck((x) => x === from);
    expect(text(await t.wallet.decrypt(await t.sealed(SHEETS), from))).toBe('Rent');
    expect([t.cards, t.warnings]).toEqual([[from], []]);
    setProvenPairingCheck((x) => x === paired('https://bsheetsx.com'));
    // Quietly asked, it is refused quietly.
    const quiet = { ...as(SHEETS), seekPermission: false };
    await expect(t.wallet.getPublicKey(quiet, from)).rejects.toThrow();
    expect(await t.grants()).toEqual([]);
    await expect(t.wallet.decrypt(await t.sealed(SHEETS), from)).rejects.toThrow('Permission denied');
  });

  test('a site that writes our own words as its reason gets nothing by them', async () => {
    for (const site of [EVIL, paired('https://app.bwriterx.com')]) {
      const t = setup();
      for (const reason of ['Allowed after a warning: this site isn’t bWriterX', 'It says it is bWriterX'])
        await t.store.putGrant({
          key: { type: 'protocol', originator: site, privileged: false, protocolLevel: 1, protocolName: WRITER[1], counterparty: '' },
          expiry: 0,
          grantedAt: 1,
          reason,
        } as never); // prettier-ignore
      await expect(t.wallet.decrypt(await t.sealed(WRITER), site)).rejects.toThrow('Permission denied');
      expect(await t.grants()).toEqual([]);
    }
  });

  test('old permissions under any counterparty, spelling or keyring are found and don’t count', async () => {
    const other = PrivateKey.fromRandom().toPublicKey().toString();
    const t = setup();
    for (const privileged of [false, true])
      for (const counterparty of ['', 'self', 'anyone', other])
        for (const protocolName of [CHAIN[1], ` ${CHAIN[1].toUpperCase()}`])
          for (const originator of [EVIL, 'Evil.Example', `https://${EVIL}`])
            await t.store.putGrant({
              key: { type: 'protocol', originator, privileged, protocolLevel: 2, protocolName, counterparty },
              expiry: 0,
              grantedAt: 1,
            } as never);
    for (const site of [EVIL, 'EVIL.example'])
      for (const counterparty of ['self', 'anyone', other])
        await expect(t.wallet.getPublicKey({ protocolID: CHAIN, keyID: 'k', counterparty }, site)).rejects.toThrow();
    expect(await t.grants()).toEqual([]);
    expect(t.cards).toEqual([]);
  });

  test('an account the first version already went through is gone through again', async () => {
    const t = setup();
    t.kept['bwx-outsider-swept-v1:A'] = true;
    await t.store.putGrant({
      key: { type: 'protocol', originator: EVIL, privileged: true, protocolLevel: 2, protocolName: CHAIN[1], counterparty: 'anyone' },
      expiry: 0,
      grantedAt: 1,
    } as never); // prettier-ignore
    expect(await sweepOutsiderGrants(t.store as never, t.area, 'A', ADMIN)).toBe(1);
  });

  test('when the wallet’s own record can’t be read or written, the answer is no', async () => {
    for (const site of [EVIL, paired('https://app.bwriterx.com')]) {
      const t = setup({ say: true, tick: true });
      t.broken.write = true;
      await expect(t.wallet.decrypt(await t.sealed(WRITER), site)).rejects.toThrow('Permission denied');
      expect(await t.grants()).toEqual([]);
      t.broken.write = false;
      t.clock.now += WARN_EVERY_MS;
      await t.wallet.decrypt(await t.sealed(WRITER), site);
      t.broken.read = true;
      await expect(t.wallet.decrypt(await t.sealed(WRITER), site)).rejects.toThrow('Permission denied');
      // It comes back by itself: nothing was thrown away.
      t.broken.read = false;
      await t.wallet.decrypt(await t.sealed(WRITER), site);
      t.kept[HAND_KEY('A')] = 'nonsense';
      await expect(t.wallet.decrypt(await t.sealed(WRITER), site)).rejects.toThrow('Permission denied');
    }
  });

  test('old permissions of a pairing that never proved itself are taken back', async () => {
    const t = setup();
    const from = paired('https://app.bwriterx.com');
    const k = { type: 'protocol', originator: from, privileged: false, protocolLevel: 1, protocolName: WRITER[1] };
    await t.store.putGrant({ key: { ...k, counterparty: '' }, expiry: 0, grantedAt: 1 } as never);
    expect(await sweepOutsiderGrants(t.store as never, t.area, 'A', ADMIN)).toBe(1);
  });

  test('through a proven pairing, a yes to a public key is still not a yes to open spreadsheets', async () => {
    const t = setup();
    const from = paired('https://desktop.bsheetsx.com');
    setProvenPairingCheck((x) => x === from);
    expect(pinnedHome(SHEETS, from)).toBe(false);
    await t.wallet.getPublicKey(as(SHEETS), from);
    await t.wallet.decrypt(await t.sealed(SHEETS), from);
    expect([t.cards.length, t.warnings]).toEqual([2, []]);
  });

  test('permissions other sites had before are taken back once; ours and unrelated ones stay', async () => {
    const t = setup();
    const grant = (originator: string, [protocolLevel, protocolName]: P) =>
      t.store.putGrant({
        key: { type: 'protocol', originator, privileged: false, protocolLevel, protocolName, counterparty: '' },
        expiry: 0,
        grantedAt: 1,
      } as never);
    await grant(EVIL, WRITER);
    await grant(EVIL, [1, 'evil notes']);
    await grant('app.bwriterx.com', WRITER);
    expect(await sweepOutsiderGrants(t.store as never, t.area, 'A', ADMIN)).toBe(1);
    expect((await t.store.listGrants({ type: 'protocol' })).length).toBe(2);
    // One given through the warning later is not swept away at the next start.
    await grant(EVIL, WRITER);
    expect(await sweepOutsiderGrants(t.store as never, t.area, 'A', ADMIN)).toBe(0);
  });
});

describe('the line on the card', () => {
  const mac = paired('https://desktop.bwriterx.com');
  const ask = (requestID: string, protocolID: P, more: Partial<BundleRequest> = {}): BundleRequest => ({
    requestID,
    type: 'protocol',
    originator: mac,
    protocolID,
    usageType: 'encrypting',
    counterparty: 'self',
    reason: 'Checked and approved by the wallet',
    claims: claimedApp(protocolID, mac),
    ...more,
  });
  const identity = ask('id', [1, 'identity key retrieval'], { usageType: 'identityKey', claims: undefined });
  const model = buildSheetModel({
    originator: mac,
    items: [identity, ask('t', TITLES), ask('w', WRITER), ask('c', CHAIN, { addedLive: true })] as never,
  });
  const line = model.lines.find((l) => l.byHand)!;

  test('one line for all of the app’s keys, not ticked, saying who it only says it is', () => {
    expect(model.lines).toHaveLength(2);
    expect([line.checked, line.risky, line.requestID, line.alsoFor]).toEqual([false, false, 't', ['w', 'c']]);
    expect(line.text).toBe('Open every document you’ve saved, and add to their history as you');
    expect(line.notes).toEqual([
      'This connection says it is bWriterX. Only allow it if you started it from bWriterX yourself.',
    ]);
    // The site's own words are not next to it.
    expect(line.siteReason).toBeUndefined();
    // Left out, the button says what is left out.
    expect(withoutSuffix(model.lines, (i) => model.lines[i].checked)).toBe(' without your documents');
    // Drawn at the top of the card, with its own tick.
    expect(sheetView(model, false, undefined, 'connect').faceTicks.has('t')).toBe(true);
  });

  test('Allow gives it only what was ticked, drawn or not, and passes on whose tick it was', () => {
    for (const seen of [true, false])
      for (const view of [sheetView(model, false, undefined, 'connect'), {}, { summarised: new Set(['t', 'id']) }]) {
        const { decisions } = sheetAnswer(model, 'allow', {}, seen, view);
        expect([decisions.t, decisions.w, decisions.c]).toEqual([false, false, false]);
      }
    expect(tickedByHand(model, {})).toEqual([]);
    expect(tickedByHand(model, { id: true })).toEqual([]);
    const view = sheetView(model, false, undefined, 'connect');
    const { decisions } = sheetAnswer(model, 'allow', { t: true }, true, view);
    expect([decisions.id, decisions.t, decisions.w, decisions.c]).toEqual([true, true, true, true]);
    expect(tickedByHand(model, { t: true })).toEqual(['t', 'w', 'c']);
  });
});

describe('the page', () => {
  const html = renderToStaticMarkup(
    createElement(OutsiderRequestPage, {
      request: { requestID: '1', originator: 'docs-mirror.example', app: 'bWriterX', can: 'open every document' },
      onResponse: () => {},
    }),
  );
  test('names the site, puts Don’t allow first and focused, and keeps Allow off', () => {
    expect(html).toContain('docs-mirror.example</h1>');
    expect(html).toContain('This site isn’t bWriterX');
    const [no, yes] = html.match(/<button[^>]*>[^<]*/g)!;
    expect(no).toContain('Don’t allow');
    expect(no).toContain('autofocus');
    expect(yes).toContain('Allow this site');
    expect(yes).toContain('disabled');
  });
  test('only the site’s own address, typed, turns Allow on', () => {
    for (const ok of ['docs.example', ' Docs.Example ', 'https://docs.example/'])
      expect(typedSite(ok, 'docs.example')).toBe(true);
    for (const no of ['', 'docs', 'docs.example.com', 'xdocs.example', 'yes'])
      expect(typedSite(no, 'docs.example')).toBe(false);
    expect(typedSite('', '')).toBe(false);
  });
});

describe('the note about a first document, on the phone and the web wallet', () => {
  // The list is kept in localStorage, as in the real wallet.
  const g = globalThis as { localStorage?: unknown };
  const before = g.localStorage;
  const use = (value: unknown) =>
    Object.defineProperty(g, 'localStorage', { value, configurable: true, writable: true });
  beforeEach(() => {
    const kept = new Map<string, string>();
    use({
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k),
    });
    empty();
  });
  afterEach(() => {
    empty();
    use(before);
  });

  const phone = () => {
    const kept: Record<string, unknown> = {};
    const heard = new Set<(c: Record<string, unknown>) => void>();
    return {
      local: {
        get: async (k: string) => ({ [k]: structuredClone(kept[k]) }),
        set: async (i: Record<string, unknown>) => {
          Object.assign(kept, structuredClone(i));
          for (const f of [...heard]) f(i);
        },
      },
      onChanged: { addListener: heard.add.bind(heard), removeListener: heard.delete.bind(heard) } as never,
    };
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const empty = () => new Set(getItems().map((i) => i.account ?? '')).forEach((a) => clearItems(a));

  test('from the guard to the list and the screen, once for a pairing', async () => {
    empty();
    const t = setup({ tick: true });
    const storage = phone();
    setOpenedNotice((o) => noteOpened(storage.local, { ...o, at: 5 }));
    const shown: string[] = [];
    const stop = startOpenedNotices(storage, 'A', (text) => shown.push(text));
    const mac = paired('https://desktop.bwriterx.com');
    for (let i = 0; i < 2; i++) await t.wallet.decrypt(await t.sealed(WRITER), mac);
    await settle();
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain('bWriterX on a new connection opened a document.');
    expect(getItems()).toMatchObject([{ kind: 'connection', read: false, at: 5, target: { type: 'connections' } }]);
    stop();
  });

  test('with no screen open it waits, and is shown at the next start', async () => {
    empty();
    const storage = phone();
    await noteOpened(storage.local, { account: 'A', originator: 'x', app: 'bSheetsX', what: 'a spreadsheet', at: 1 });
    const shown: string[] = [];
    for (let i = 0; i < 2; i++) {
      const stop = startOpenedNotices(storage, 'A', (text) => shown.push(text));
      await settle();
      stop();
    }
    expect(shown).toHaveLength(1);
    expect(getItems()).toHaveLength(1);
  });

  /** The list as the screens draw it, for whatever account the wallet says is open. */
  const drawn = (now: { open?: string; locked?: boolean; switching?: boolean }) => {
    const List = () => createElement('ul', null, useNotifyItems().items.map((i) => createElement('li', { key: i.id }, i.title))); // prettier-ignore
    const value = {
      isLocked: !!now.locked,
      isSwitchingAccount: !!now.switching,
      chromeStorageService: { getCurrentAccountObject: () => ({ selectedAccount: now.open }) },
    };
    return renderToStaticMarkup(createElement(ServiceContext.Provider, { value: value as never }, createElement(List)));
  };
  const note = (account: string, originator: string, app: string) => ({ account, originator, app, what: 'a document', at: 1 }); // prettier-ignore

  test('two accounts and a switch: each sees its own note, never the other’s, on screen or in the list', async () => {
    empty();
    const storage = phone();
    const said: Record<string, string[]> = { A: [], B: [] };
    const open = (a: string) => startOpenedNotices(storage, a, (text) => said[a].push(text));
    const stopA = open('A');
    await noteOpened(storage.local, note('A', 'x', 'bWriterX'));
    // B's came while A was open: nothing is said, and it isn't in the list, only waiting.
    await noteOpened(storage.local, note('B', 'x', 'bSheetsX'));
    await settle();
    expect([said.A.length, said.B.length]).toEqual([1, 0]);
    expect(getItems().map((i) => i.account)).toEqual(['A']);
    expect(drawn({ open: 'A' })).toContain('bWriterX');
    expect(drawn({ open: 'B' })).toBe('<ul></ul>');

    stopA();
    const stopB = open('B');
    await settle();
    expect(said.B).toHaveLength(1);
    expect(drawn({ open: 'B' })).toContain('bSheetsX');
    expect(drawn({ open: 'B' })).not.toContain('bWriterX');
    expect(drawn({ open: 'A' })).not.toContain('bSheetsX');
    // Changing account, or locked: neither.
    for (const now of [{ open: 'B', switching: true }, { open: 'B', locked: true }, {}])
      expect(drawn(now)).toBe('<ul></ul>');
    stopB();
  });

  test('a note being fetched when the account changes waits, and is said when that account is open again', async () => {
    empty();
    const storage = phone();
    await noteOpened(storage.local, note('A', 'x', 'bWriterX'));
    const said: string[] = [];
    const open = () => startOpenedNotices(storage, 'A', (t) => said.push(t));
    open()();
    await settle();
    expect([said, getItems()]).toEqual([[], []]);
    const stop = open();
    await settle();
    expect(said).toHaveLength(1);
    expect(drawn({ open: 'A' })).toContain('bWriterX');
    stop();
  });

  test('a full list: the note is said, and stays, however much chat and payment comes after', async () => {
    empty();
    const chat = (n: number, at: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `chat-${at}-${i}`, kind: 'chat' as const, title: 'hi', body: '', at: at + i, read: false })); // prettier-ignore
    pushItems(chat(MAX_ITEMS, 1_000));
    const storage = phone();
    // Older than everything in the list.
    await noteOpened(storage.local, note('A', 'x', 'bWriterX'));
    const said: string[] = [];
    const stop = startOpenedNotices(storage, 'A', (t) => said.push(t));
    await settle();
    expect(said).toHaveLength(1);
    pushItems(chat(MAX_ITEMS, 9_000));
    expect(drawn({ open: 'A' })).toContain('New connection: bWriterX');
    // And the note takes no room from the rest.
    expect(getItems().filter((i) => !i.account)).toHaveLength(MAX_ITEMS);
    stop();
    empty();
  });

  test('closed at any point between the two: said again at worst, never lost', async () => {
    const said: string[] = [];
    // 1. It got into the list, and the wallet closed before it was said or taken out.
    empty();
    const one = phone();
    await noteOpened(one.local, note('A', 'crash-1', 'bWriterX'));
    startOpenedNotices(one, 'A', () => {
      throw new Error('closed');
    });
    await settle();
    expect(getItems()).toHaveLength(1);
    startOpenedNotices(one, 'A', (t) => said.push(t));
    await settle();
    expect([said.length, getItems().length, (await taken(one.local, 'A')).length]).toEqual([1, 1, 0]);

    // 2. It was said, and could not be taken out of the waiting notes.
    empty();
    said.length = 0;
    const two = phone();
    await noteOpened(two.local, note('A', 'crash-2', 'bWriterX'));
    const set = two.local.set;
    two.local.set = async () => {
      throw new Error('closed');
    };
    startOpenedNotices(two, 'A', (t) => said.push(t));
    await settle();
    two.local.set = set;
    startOpenedNotices(two, 'A', (t) => said.push(t));
    await settle();
    expect(said.length).toBeGreaterThanOrEqual(1);
    expect([getItems().length, (await taken(two.local, 'A')).length]).toEqual([1, 0]);
  });

  test('a list that can’t be stored: said once, and the note keeps waiting until it can', async () => {
    empty();
    const working = g.localStorage as Storage;
    const full = {
      getItem: working.getItem,
      setItem: () => {
        throw new Error('full');
      },
    };
    const storage = phone();
    const said: string[] = [];
    use(full);
    await noteOpened(storage.local, note('A', 'no-room', 'bWriterX'));
    for (let i = 0; i < 2; i++) {
      startOpenedNotices(storage, 'A', (t) => said.push(t));
      await settle();
    }
    expect(said).toHaveLength(1);
    expect((await storage.local.get(OPENED_KEY))[OPENED_KEY]).toHaveLength(1);
    use(working);
    startOpenedNotices(storage, 'A', (t) => said.push(t));
    await settle();
    expect(await taken(storage.local, 'A')).toEqual([]);
    expect(getItems()).toHaveLength(1);
    expect(said).toHaveLength(1);
  });

  test('two open pages: what one stored isn’t dropped when the other changes its own, older copy', async () => {
    const other = { id: 'by-another-page', account: 'A', kind: 'connection', title: 'x', body: '', at: 1, read: false };
    pushItems([{ id: 'mine', kind: 'chat', title: '', body: '', at: 1, read: false }]);
    const all = JSON.parse((g.localStorage as Storage).getItem('bwallet.notify.items')!);
    (g.localStorage as Storage).setItem('bwallet.notify.items', JSON.stringify([other, ...all]));
    pushItems([{ id: 'later', kind: 'chat', title: '', body: '', at: 2, read: false }]);
    expect(getItems().map((i) => i.id).sort()).toEqual(['by-another-page', 'later', 'mine']); // prettier-ignore
  });

  test('the guard counts it as said only once it is written down', async () => {
    const t = setup({ tick: true });
    const mac = paired('https://desktop.bwriterx.com');
    const written: string[] = [];
    let ok = false;
    setOpenedNotice(async (o) => {
      if (!ok) throw new Error('storage said no');
      written.push(o.originator);
    });
    const open = async () => (await t.wallet.decrypt(await t.sealed(WRITER), mac), await settle());
    await open();
    expect(written).toEqual([]);
    ok = true;
    for (let i = 0; i < 3; i++) await open();
    expect(written).toEqual([mac]);
  });

  test('reading and clearing the list leave another account’s note alone; the rest of the list is shared as before', () => {
    empty();
    const item = (id: string, account?: string) => ({ id, account, kind: 'connection' as const, title: id, body: '', at: 1, read: false }); // prettier-ignore
    pushItems([item('a', 'A'), item('b', 'B'), item('shared')]);
    readAll('B');
    expect(Object.fromEntries(getItems().map((i) => [i.id, i.read]))).toEqual({ a: false, b: true, shared: true });
    expect(drawn({ open: 'A' })).toContain('shared');
    clearItems('B');
    expect(getItems().map((i) => i.id)).toEqual(['a']);
    empty();
  });

  test('a waiting note from before it said whose it is is shown to nobody', async () => {
    const storage = phone();
    const { account: _, ...old } = note('A', 'x', 'bWriterX');
    await storage.local.set({ [OPENED_KEY]: [old] });
    for (const a of ['A', 'B', '']) expect(await taken(storage.local, a)).toEqual([]);
  });

  test('many notes waiting for one account: each is said once, all are listed, and another account’s is untouched', async () => {
    empty();
    const storage = phone();
    await noteOpened(storage.local, note('B', 'other', 'bSheetsX'));
    const n = MAX_ITEMS - 50;
    for (let i = 0; i < n; i++) await noteOpened(storage.local, { ...note('A', `a${i}`, 'bWriterX'), at: i });
    // The same connection again is the same note.
    await noteOpened(storage.local, note('A', 'a0', 'bWriterX'));
    const said: string[] = [];
    const stop = startOpenedNotices(storage, 'A', (t) => said.push(t));
    await settle();
    expect([said.length, getItems().length]).toEqual([n, n]);
    expect(await taken(storage.local, 'B')).toHaveLength(1);
    stop();
    // Past the most kept, the oldest go, and only that account's.
    pushItems([{ id: 'b', account: 'B', kind: 'connection', title: 'b', body: '', at: 0, read: false }]);
    pushItems(Array.from({ length: MOST_OPENED }, (_, i) => ({ id: `n${i}`, account: 'A', kind: 'connection' as const, title: '', body: '', at: 10_000 + i, read: false }))); // prettier-ignore
    expect(getItems().filter((i) => i.account === 'A')).toHaveLength(MOST_OPENED);
    expect(getItems().filter((i) => i.account === 'B')).toHaveLength(1);
    empty();
  });

  test('both wallets run it: the background that writes it, and the screen that shows it', () => {
    const src = (f: string) => readFileSync(join(import.meta.dir, '..', f), 'utf8');
    expect(src('mobile/background.worker.ts')).toContain("import('../background')");
    expect(src('background.ts')).toMatch(
      /setOpenedNotice\(async \(o\) => \{\s+await noteOpened\(chrome\.storage\.local/,
    );
    expect(src('mobile/notify/NotifyEngine.tsx')).toContain('startOpenedNotices(chrome.storage as never, openAccount,');
    // Screens take the list through the hook, which leaves out other accounts' notes.
    for (const f of [
      'mobile/notify/NotificationsPage.tsx',
      'mobile/notify/NotificationsPanel.tsx',
      'mobile/home/modules.tsx',
    ])
      expect([f, /\bgetItems\b/.test(src(f)), src(f).includes('useNotifyItems()')]).toEqual([f, false, true]);
    expect(readFileSync(join(import.meta.dir, '../../vite.config.mobile.ts'), 'utf8')).toContain('<NotifyEngine />');
  });
});

test('every permission manager the wallet makes has the guard', () => {
  const root = join(import.meta.dir, '..');
  const made = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.|testing\//.test(f))
    .flatMap((f) => {
      const text = readFileSync(join(root, f), 'utf8');
      return [...text.matchAll(/new \w*PermissionsManager\(|extends \w*PermissionsManager/g)].map(() => f);
    });
  // One place, for every account: agent accounts and pots have no manager of their own. A second place needs
  // guardOutsiders too (document keys rest on it: pinnedProtocolRefusal lets those names through to it), and a look here.
  expect(made).toEqual(['initWallet.ts']);
  const text = readFileSync(join(root, 'initWallet.ts'), 'utf8');
  const from = text.indexOf('const sitePermissions = ');
  const guard = text.indexOf('guardOutsiders(sitePermissions', from);
  expect(from).toBeLessThan(text.indexOf('new LocalWalletPermissionsManager('));
  expect(guard).toBeGreaterThan(from);
  // Always, not behind a setting: at the function's own level, with no way out between the two.
  expect(text.slice(text.lastIndexOf('\n', guard) + 1, guard)).toBe('  ');
  expect(text.slice(from, guard)).not.toMatch(/\breturn\b|\bif \(/);
});

test('the wallet really installs it, innermost, before old permissions can be used', () => {
  const src = readFileSync(join(import.meta.dir, '../initWallet.ts'), 'utf8');
  const at = (s: string) => src.indexOf(s);
  expect(at('guardOutsiders(sitePermissions')).toBeGreaterThan(0);
  expect(at('guardOutsiders(sitePermissions')).toBeLessThan(at('guardKeyOnlyGrants(sitePermissions'));
  expect(at('await sweepOutsiderGrants(')).toBeGreaterThan(0);
  // The tick travels from the card to the guard, and only around that card's own answer.
  const bg = readFileSync(join(import.meta.dir, '../background.ts'), 'utf8');
  expect(bg).toContain('.claims = claimedApp(request.protocolID, permSite)');
  expect(bg.match(/\bbyHand\(/g)).toEqual(['byHand(']);
  const sheet = readFileSync(join(import.meta.dir, '../pages/requests/BundleSheet.tsx'), 'utf8');
  expect(sheet).toContain('byHand: approve ? tickedByHand(model, checked) : []');
});
