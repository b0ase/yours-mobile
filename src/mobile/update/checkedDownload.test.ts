import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { DOWNLOAD_NOT_RIGHT, fetchChecked } from './checkedDownload';
import { parseChannelReleases, planNotice } from './updateNotice';

const URL_ = 'https://bwalletx.com/download/bwalletx-extension-5.2.99.zip';
const build = new TextEncoder().encode('a made-up build');
const sha256 = createHash('sha256').update(build).digest('hex');
const answer = (body: Uint8Array, status = 200) =>
  (async () => new Response(body as BodyInit, { status })) as unknown as typeof fetch;

test('the named file is given; a changed, cut-short or missing one is not', async () => {
  const file = { sha256, size: build.length };
  expect(await fetchChecked(file, URL_, answer(build))).toEqual(build);
  const changed = build.slice();
  changed[0] ^= 1;
  await expect(fetchChecked(file, URL_, answer(changed))).rejects.toThrow(DOWNLOAD_NOT_RIGHT);
  await expect(fetchChecked(file, URL_, answer(build.slice(1)))).rejects.toThrow(DOWNLOAD_NOT_RIGHT);
  await expect(fetchChecked(file, URL_, answer(build, 404))).rejects.toThrow('404');
});

test('the release file says which file it is, and the update notice carries it', async () => {
  const at = (extension: object) =>
    planNotice({
      surface: 'extension',
      current: '5.2.1',
      releases: parseChannelReleases({ channels: { extension: { version: '5.2.99', url: URL_, ...extension } } }),
      dismissed: null,
      now: 1,
    });
  expect(at({ sha256: sha256.toUpperCase(), size: 15 })?.file).toEqual({ sha256, size: 15 });
  expect(at({ sha256: 'nope', size: 15 })?.file).toBeUndefined();
  expect(at({ sha256, size: 0 })?.file).toBeUndefined();
  const src = await Bun.file(new URL('./NewerBuildBanner.tsx', import.meta.url)).text();
  expect(src).toContain('fetchChecked(notice.file, notice.downloadUrl)');
});
