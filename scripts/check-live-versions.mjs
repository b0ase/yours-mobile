#!/usr/bin/env node
/**
 * Is every public channel on the same version? Read-only: it only fetches public pages. Run after each release
 * (release-bwallet skill step 9), so no edition falls behind quietly (the Mac app sat at 5.2.32 for two months).
 *
 *   node scripts/check-live-versions.mjs [version] [--hash]
 *
 * version defaults to latest.json's own. Exit 1 on any mismatch, missing channel or failed fetch. --hash also downloads
 * the APK, extension zip and Mac dmg and compares each SHA-256. App Store, Google Play and Chrome Web Store are not
 * covered: they trail while a review is open.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SITE = 'https://bwalletx.com';
const WEB = { 'web wallet': 'https://web.bwalletx.com', 'desktop web': 'https://desktop.bwalletx.com' };

/** The version a web build reports: the manifest shim in its main-*.js. Null when not found. */
export const bundleVersion = (js) => /rootUrl:[^,]{1,80},version:"(\d+(?:\.\d+)+)"/.exec(js)?.[1] ?? null;

/** Rows of { name, got, ok } for latest.json's channels, the web builds and the Mac download page. */
export const compare = ({ want, latest, web, desktopPage }) => {
  const c = latest?.channels ?? {};
  const got = {
    'latest.json': latest?.version,
    extension: c.extension?.version,
    'android-direct': c['android-direct']?.version,
    'ios-private': c['ios-private']?.version,
    'Mac app': c.desktop?.version,
    'web (latest.json)': c.web?.version,
    ...web,
  };
  const pages = [...new Set([...String(desktopPage).matchAll(/bwalletx-desktop-([\d.]+)-mac\.dmg/g)].map((m) => m[1]))];
  got['Mac download page'] = pages.join(', ');
  return Object.entries(got).map(([name, v]) => ({ name, got: v || 'missing', ok: v === want }));
};

const get = async (url) => {
  const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r;
};
const text = async (url) => (await get(url)).text();

const main = async (argv) => {
  const hash = argv.includes('--hash');
  const latest = JSON.parse(await text(`${SITE}/download/latest.json`));
  const want = argv.find((a) => /^\d/.test(a)) ?? latest.version;
  const web = {};
  for (const [name, origin] of Object.entries(WEB)) {
    const src = /assets\/main-[\w-]+\.js/.exec(await text(origin))?.[0];
    web[name] = src ? bundleVersion(await text(`${origin}/${src}`)) : null;
  }
  const rows = compare({ want, latest, web, desktopPage: await text(`${SITE}/desktop`) });
  const c = latest.channels ?? {};
  for (const [name, f] of [
    ['APK file', { url: latest.apk, sha256: latest.sha256, size: latest.size }],
    ['extension file', c.extension],
    ['Mac dmg file', c.desktop],
  ]) {
    if (!f?.url) {
      rows.push({ name, got: 'missing', ok: false });
      continue;
    }
    const r = await fetch(f.url, { method: hash ? 'GET' : 'HEAD', redirect: 'manual', cache: 'no-store' });
    if (hash && r.ok) {
      const sum = createHash('sha256')
        .update(Buffer.from(await r.arrayBuffer()))
        .digest('hex');
      rows.push({ name, got: `sha256 ${sum}`, ok: sum === f.sha256 });
    } else {
      const size = Number(r.headers.get('content-length'));
      rows.push({ name, got: `HTTP ${r.status}, ${size} bytes`, ok: r.status === 200 && size === f.size });
    }
  }
  console.log(`Expected ${want}`);
  for (const r of rows) console.log(`${r.ok ? 'ok      ' : 'MISMATCH'}  ${r.name.padEnd(20)} ${r.got}`);
  const bad = rows.filter((r) => !r.ok).length;
  console.log(bad ? `${bad} channel(s) out of step.` : 'Every channel is in step.');
  process.exitCode = bad ? 1 : 0;
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`check-live-versions: ${e.message}`);
    process.exit(1);
  });
}
