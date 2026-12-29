/**
 * bSheetsX, bWriterX and bOfficeX keys (security review, 29 Dec 2026): any site could ask for them on an ordinary card
 * before, and one yes opened every document. Ours still get the card; another site gets the warning
 * (outsiderWarning.ts). The Mac apps reach the wallet through a pairing, so a paired session of the same app is ours.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { KeyDeriver, PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { OutsiderRequestPage } from '../pages/requests/OutsiderRequest';
import { typedSite } from '../pages/requests/typedSite';
import { guardKeyOnlyGrants } from './keyOnlyGrants';
import { originatorForOrigin, pairedOrigin } from './originKey';
import { guardOutsiders, setOutsiderAsk, siteName, sweepOutsiderGrants, WARN_EVERY_MS } from './outsiderWarning';
import { outsiderPin, pinnedAllowed, pinnedHome, pinnedProtocolRefusal, PINNED_REFUSAL } from './pinnedProtocols';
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
const ours = (p: P, o: string | undefined) => !outsiderPin(p, o) && pinnedAllowed(p, o);

// As the wallet has it today: no pairing can prove its site.
afterEach(() => setProvenPairingCheck(() => false));

describe('whose keys they are', () => {
  test('every real address is ours on the web; through a pairing only with proof', () => {
    for (const [p, homes] of HOMES)
      for (const o of homes) {
        setProvenPairingCheck(() => false);
        expect([o, ours(p, key(o)), ours(p, paired(o))]).toEqual([o, true, false]);
        setProvenPairingCheck((x) => x === paired(o));
        expect([o, ours(p, paired(o))]).toEqual([o, true]);
      }
  });

  test('proof of another site, or another pairing’s proof, is no help', () => {
    const real = paired('https://app.bwriterx.com');
    const forged = new URL(pairedOrigin('https://app.bwriterx.com', 'Q2hhbm5lbElkMTIzNDU2OA')).host;
    const evil = paired('https://evil.example');
    setProvenPairingCheck((x) => x === real || x === evil);
    expect([ours(WRITER, real), ours(WRITER, forged), ours(WRITER, evil)]).toEqual([true, false, false]);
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

const setup = (o: { say?: boolean; manifest?: object } = {}) => {
  const proto = new ProtoWallet(new KeyDeriver(PrivateKey.fromRandom()) as never);
  const store = new InMemoryPermissionStore();
  const cards: string[] = [];
  const groups: unknown[] = [];
  const warnings: { originator: string; app: string; can: string; claims?: true }[] = [];
  const kept: Record<string, unknown> = {};
  const clock = { now: Date.now() };
  const area = {
    get: async (k: string) => ({ [k]: kept[k] }),
    set: async (i: Record<string, unknown>) => void Object.assign(kept, i),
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
    setTimeout(() => void mgr.grantPermission({ requestID: r.requestID, expiry: 0 } as never), 0);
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
  setOutsiderAsk(async (s) => {
    warnings.push(s);
    return o.say === true;
  });
  const sealed = async (p: P) => ({
    ...as(p),
    ciphertext: (await proto.encrypt({ ...as(p), plaintext: Utils.toArray('Rent', 'utf8') })).ciphertext,
  });
  return { wallet: guardReservedProtocols(mgr, ADMIN), store, cards, groups, warnings, clock, area, sealed };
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

  test('a pairing that only says it is ours: warned, never carded; no means no', async () => {
    const t = setup();
    for (const o of writer)
      for (const p of [TITLES, WRITER, CHAIN])
        await expect(t.wallet.decrypt(await t.sealed(p), paired(o))).rejects.toThrow('Permission denied');
    expect(t.cards).toEqual([]);
    expect(t.warnings.map((w) => [w.originator, w.app, w.claims])).toEqual(
      writer.map((o) => [paired(o), 'bWriterX', true]),
    );
  });

  test('a yes covers everything that app keeps, whichever it asks for first, and only for that pairing', async () => {
    const t = setup({ say: true });
    const mac = paired('https://desktop.bwriterx.com');
    for (const p of [TITLES, WRITER, CHAIN]) expect(text(await t.wallet.decrypt(await t.sealed(p), mac))).toBe('Rent');
    expect(t.warnings).toHaveLength(1);
    expect(t.warnings[0].can).toContain('document');
    // The other app's keys, which it doesn't even say it is, are another question.
    await t.wallet.decrypt(await t.sealed(SHEETS), mac);
    expect(t.warnings[1]).toMatchObject({ app: 'bSheetsX' });
    expect(t.warnings[1].claims).toBeUndefined();
    // Pairing again, the same day: asked again, not shut out by the pairing before (or by one that used our name).
    const again = new URL(pairedOrigin('https://desktop.bwriterx.com', 'Q2hhbm5lbElkMTIzNDU2OA')).host;
    const before = t.warnings.length;
    expect(text(await t.wallet.decrypt(await t.sealed(WRITER), again))).toBe('Rent');
    expect(t.warnings.length).toBe(before + 1);
    expect(t.cards).toEqual([]);
  });

  test('a proven pairing gets the usual card; when its proof ends or changes, that permission ends too', async () => {
    const t = setup();
    const from = paired('https://desktop.bsheetsx.com');
    setProvenPairingCheck((x) => x === from);
    expect(text(await t.wallet.decrypt(await t.sealed(SHEETS), from))).toBe('Rent');
    expect([t.cards, t.warnings]).toEqual([[from], []]);
    setProvenPairingCheck((x) => x === paired('https://bsheetsx.com'));
    await expect(t.wallet.decrypt(await t.sealed(SHEETS), from)).rejects.toThrow('Permission denied');
    expect(t.warnings).toMatchObject([{ originator: from, app: 'bSheetsX', claims: true }]);
    expect(await t.store.listGrants({ type: 'protocol' })).toEqual([]);
    // Quietly asked, it is refused quietly.
    const quiet = { ...as(SHEETS), seekPermission: false };
    await expect(t.wallet.getPublicKey(quiet, from)).rejects.toThrow();
    expect([t.cards.length, t.warnings.length]).toEqual([1, 1]);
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
  test('a pairing that says it is ours is told as it is, and asks for the app’s name', () => {
    const own = renderToStaticMarkup(
      createElement(OutsiderRequestPage, {
        request: {
          requestID: '1',
          originator: paired('https://desktop.bwriterx.com'),
          app: 'bWriterX',
          can: 'open every document',
          claims: true,
        },
        onResponse: () => {},
      }),
    );
    expect(own).toContain('This connection says it is</p>');
    expect(own).toContain('bWriterX</h1>');
    expect(own).toContain('We can’t check that');
    expect(own).toContain('type <b>bWriterX</b>');
    expect(own).not.toContain('isn’t bWriterX');
    expect(typedSite('bwriterx', 'bWriterX')).toBe(true);
    expect(typedSite('desktop.bwriterx.com', 'bWriterX')).toBe(false);
  });
  test('only the site’s own address, typed, turns Allow on', () => {
    for (const ok of ['docs.example', ' Docs.Example ', 'https://docs.example/'])
      expect(typedSite(ok, 'docs.example')).toBe(true);
    for (const no of ['', 'docs', 'docs.example.com', 'xdocs.example', 'yes'])
      expect(typedSite(no, 'docs.example')).toBe(false);
    expect(typedSite('', '')).toBe(false);
  });
});

test('the wallet really installs it, innermost, before old permissions can be used', () => {
  const src = readFileSync(join(import.meta.dir, '../initWallet.ts'), 'utf8');
  const at = (s: string) => src.indexOf(s);
  expect(at('guardOutsiders(sitePermissions')).toBeGreaterThan(0);
  expect(at('guardOutsiders(sitePermissions')).toBeLessThan(at('guardKeyOnlyGrants(sitePermissions'));
  expect(at('await sweepOutsiderGrants(')).toBeGreaterThan(0);
});
