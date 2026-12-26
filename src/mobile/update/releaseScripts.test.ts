import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error plain .mjs release script, no type declarations
import { buildLatest, sumFor } from '../../../scripts/write-latest-json.mjs';
// @ts-expect-error plain .mjs release script, no type declarations
import { bundleVersion, compare } from '../../../scripts/check-live-versions.mjs';
import { parseLatest } from './directUpdate';
import { parseChannelReleases, planNotice } from './updateNotice';

const H = (c: string) => c.repeat(64);
const files = { apk: { sha256: H('a'), size: 24_000_000 }, zip: { sha256: H('b'), size: 15_000_000 } };

describe('scripts/write-latest-json.mjs', () => {
  test('keeps the Android updater fields and adds channels the banner reads', () => {
    const j = buildLatest({ version: '5.2.56', versionCode: 145, ...files, iosPrivate: true });
    // The Android direct updater (directUpdate.ts) still parses it unchanged.
    expect(parseLatest(j)).toEqual({
      version: '5.2.56',
      versionCode: 145,
      apk: 'https://bwalletx.com/download/bwalletx-android-5.2.56.apk',
      sha256: H('a'),
      size: 24_000_000,
      notes_url: 'https://bwalletx.com/releases#v5.2.56',
    });
    const r = parseChannelReleases(JSON.parse(JSON.stringify(j)));
    expect(r.extension?.url).toBe('https://bwalletx.com/download/bwalletx-extension-5.2.56.zip');
    expect(r['ios-private']?.version).toBe('5.2.56');
    expect(j.channels.web.version).toBe('5.2.56');
    expect(j.channels['android-direct'].versionCode).toBe(145);
    expect(j.channels['ios-store']).toBeUndefined();
    expect(j.channels['android-play']).toBeUndefined();
    // End to end: the owner's 5.2.51 extension would now see the banner.
    expect(planNotice({ surface: 'extension', current: '5.2.51', releases: r, dismissed: null, now: 0 })?.version).toBe(
      '5.2.56',
    );
  });
  test('ios-private is listed only when asked; otherwise the previous entry stays (blocked iOS build)', () => {
    const fresh = buildLatest({ version: '5.2.56', versionCode: 145, ...files });
    expect(fresh.channels['ios-private']).toBeUndefined();
    expect(parseChannelReleases(fresh)['ios-private']).toBeUndefined();
    const prev = { versionCode: 144, channels: { 'ios-private': { version: '5.2.54' } } };
    const kept = buildLatest({ version: '5.2.56', versionCode: 145, ...files, prev });
    expect(kept.channels['ios-private']).toEqual({ version: '5.2.54' });
  });
  test('carries over other channels from the previous file, never store ones', () => {
    const prev = {
      versionCode: 144,
      channels: {
        desktop: { version: '5.2.50' },
        'ios-store': { version: '5.2.54' },
        extension: { version: '5.2.55' },
      },
    };
    const j = buildLatest({ version: '5.2.56', versionCode: 145, ...files, prev });
    expect(j.channels.desktop).toEqual({ version: '5.2.50' });
    expect(j.channels['ios-store']).toBeUndefined();
    expect(j.channels.extension.version).toBe('5.2.56');
  });
  test('refuses bad input so a broken file is never published', () => {
    expect(() => buildLatest({ version: '5.2', versionCode: 0, ...files })).toThrow(/versionCode/);
    expect(() => buildLatest({ version: 'latest', versionCode: 145, ...files })).toThrow(/version/);
    expect(() => buildLatest({ version: '5.2.56', versionCode: 145, ...files, zip: { sha256: 'x', size: 1 } })).toThrow(
      /zip/,
    );
    expect(() => buildLatest({ version: '5.2.56', versionCode: 140, ...files, prev: { versionCode: 143 } })).toThrow(
      /lower/,
    );
  });
  test('reads the direct APK line from SHA256SUMS', () => {
    const sums = `${H('C')}  bwallet-5.2.56-direct.apk\n${H('d')} *bwallet-5.2.56-direct.aab\n`;
    expect(sumFor(sums, '5.2.56')).toBe(H('c'));
    expect(sumFor(sums, '5.2.55')).toBeNull();
  });
});

describe('the Mac app keeps pace', () => {
  const SCRIPT = resolve(import.meta.dir, '../../../scripts/write-latest-json.mjs');
  const V = '5.2.81';
  const DMG = `bwalletx-desktop-${V}-mac.dmg`;
  const site = (withDmg = true) => {
    const root = mkdtempSync(join(tmpdir(), 'bwx-site-'));
    const dl = join(root, 'download');
    mkdirSync(dl);
    writeFileSync(join(dl, `bwalletx-android-${V}.apk`), 'apk');
    writeFileSync(join(dl, `bwalletx-extension-${V}.zip`), 'zip');
    if (withDmg) writeFileSync(join(dl, DMG), 'dmg');
    const sums = join(root, 'SHA256SUMS-desktop');
    writeFileSync(sums, `${createHash('sha256').update('dmg').digest('hex')}  ${DMG}\n`);
    return { root, sums, out: join(dl, 'latest.json') };
  };
  const run = (root: string, ...args: string[]) => {
    const r = spawnSync('node', [SCRIPT, V, '170', '--site', root, ...args]);
    return { status: r.status, err: r.stderr.toString() };
  };

  test('lists the dmg, and an older Mac app then sees the banner', () => {
    const { root, sums, out } = site();
    expect(run(root, '--desktop-sums', sums).status).toBe(0);
    const j = JSON.parse(readFileSync(out, 'utf8'));
    expect(j.channels.desktop).toEqual({
      version: V,
      url: `https://bwalletx.com/download/${DMG}`,
      sha256: createHash('sha256').update('dmg').digest('hex'),
      size: 3,
      notes_url: `https://bwalletx.com/releases#v${V}`,
    });
    const releases = parseChannelReleases(j);
    const n = planNotice({ surface: 'desktop', current: '5.2.80', releases, dismissed: null, now: 0 });
    expect(n?.downloadUrl).toBe(j.channels.desktop.url);
  });
  test('writes nothing when the dmg is missing, its hash is unknown or its hash differs', () => {
    const missing = site(false);
    expect(run(missing.root, '--desktop-sums', missing.sums)).toMatchObject({ status: 1 });
    expect(existsSync(missing.out)).toBe(false);
    const s = site();
    expect(run(s.root).err).toContain('--desktop-sums is required');
    writeFileSync(s.sums, `${H('0')}  ${DMG}\n`);
    expect(run(s.root, '--desktop-sums', s.sums).err).toContain('SHA-256 mismatch');
    expect(existsSync(s.out)).toBe(false);
  });
  test('--skip-desktop warns loudly and keeps the old entry', () => {
    const { root, out } = site(false);
    writeFileSync(out, JSON.stringify({ versionCode: 169, channels: { desktop: { version: '5.2.80' } } }));
    const r = run(root, '--skip-desktop');
    expect(r.status).toBe(0);
    expect(r.err).toContain('MAC APP SKIPPED');
    expect(JSON.parse(readFileSync(out, 'utf8')).channels.desktop).toEqual({ version: '5.2.80' });
  });
  test('check-live-versions flags any channel that is behind or missing', () => {
    expect(bundleVersion('rootUrl:Z,version:"5.2.81",timers')).toBe(V);
    expect(bundleVersion('version:"1.0.0"')).toBeNull();
    const v = { version: V };
    const channels = { extension: v, 'android-direct': v, 'ios-private': v, web: v, desktop: v };
    const live = {
      want: V,
      latest: { version: V, channels },
      web: { 'web wallet': V, 'desktop web': V },
      desktopPage: `<a href="/download/${DMG}">`,
    };
    const bad = (x: object) =>
      compare({ ...live, ...x })
        .filter((r: { ok: boolean }) => !r.ok)
        .map((r: { name: string }) => r.name);
    expect(bad({})).toEqual([]);
    expect(bad({ latest: { version: V, channels: { ...channels, desktop: undefined } } })).toEqual(['Mac app']);
    expect(bad({ web: { 'web wallet': V, 'desktop web': '5.2.80' } })).toEqual(['desktop web']);
    expect(bad({ desktopPage: 'bwalletx-desktop-5.2.32-mac.dmg' })).toEqual(['Mac download page']);
  });
});

describe('scripts/check-owner-builds.sh', () => {
  const SCRIPT = resolve(import.meta.dir, '../../../scripts/check-owner-builds.sh');
  const fixture = (unpackedVersion: string, folderName = 'bwalletx-extension-5.2.46') => {
    const root = mkdtempSync(join(tmpdir(), 'bwx-chrome-'));
    const chrome = join(root, 'Chrome');
    const folder = join(root, folderName);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ name: 'bWalletX', version: unpackedVersion }));
    const prof = (dir: string, settings: unknown) => {
      mkdirSync(join(chrome, dir), { recursive: true });
      writeFileSync(join(chrome, dir, 'Secure Preferences'), JSON.stringify({ extensions: { settings } }));
    };
    mkdirSync(chrome, { recursive: true });
    writeFileSync(
      join(chrome, 'Local State'),
      JSON.stringify({ profile: { info_cache: { Default: { name: 'b0ase' }, 'Profile 2': { name: 'Store' } } } }),
    );
    prof('Default', { bombmmcjghjdlbmcclnhjodgcelnehgl: { location: 4, path: folder } });
    // A Web Store install that trails: listed, never fails the check.
    prof('Profile 2', {
      choopkcgggoaehffickjojkohmpbladd: {
        location: 1,
        from_webstore: true,
        path: 'choopkcgggoaehffickjojkohmpbladd/5.2.41_0',
        manifest: { name: 'bWalletX', version: '5.2.41' },
      },
    });
    // An unpacked folder that was deleted: Chrome loads nothing, so not a stale build.
    prof('Profile 3', { bombmmcjghjdlbmcclnhjodgcelnehgl: { location: 4, path: join(root, 'gone') } });
    return { chrome, folder };
  };
  const run = (chrome: string, release: string) =>
    spawnSync('bash', [SCRIPT, release], { env: { ...process.env, CHROME_DIR: chrome, NO_NETWORK: '1' } });

  test("fails on the owner's case (folder named 5.2.46 holding 5.2.51) and prints the in-place copy", () => {
    const { chrome, folder } = fixture('5.2.51');
    const r = run(chrome, '5.2.56');
    const out = r.stdout.toString();
    expect(r.status).toBe(1);
    expect(out).toContain(folder);
    expect(out).toContain('5.2.51  ->  OLD');
    expect(out).toContain('old (Chrome updates it)');
    expect(out).toContain('FOLDER GONE');
    expect(out).toContain('NEEDS ATTENTION: 1 profile(s)');
    expect(out).toContain('Load unpacked');
    expect(out).toContain(`cp -R dist/bwalletx-extension-5.2.56/. ${folder}/`);
    expect(out).toContain('press Reload in EACH profile');
    expect(out).toContain('NEVER press Remove');
  });
  test('folder paths with spaces or quotes are shell-quoted in the printed lines', () => {
    const { chrome, folder } = fixture('5.2.51', "it's mine $HOME");
    const out = run(chrome, '5.2.56').stdout.toString();
    expect(out).toContain(`cp -R dist/bwalletx-extension-5.2.56/. '${folder.replace(/'/g, "'\"'\"'")}/'`);
  });
  test('an unreadable Preferences file is reported, not skipped silently', () => {
    const { chrome } = fixture('5.2.56');
    writeFileSync(join(chrome, 'Default', 'Preferences'), '{"extensions": {');
    const out = run(chrome, '5.2.56').stdout.toString();
    expect(out).toMatch(/WARNING: could not read .*Default\/Preferences/);
  });
  test('passes when every unpacked build is current', () => {
    const { chrome } = fixture('5.2.56');
    const r = run(chrome, '5.2.56');
    expect(r.status).toBe(0);
    const out = r.stdout.toString();
    // A gone folder warns but never fails the check.
    expect(out).toContain('NEEDS ATTENTION');
    expect(out).toContain('All unpacked bWalletX builds on disk are current.');
  });
});
