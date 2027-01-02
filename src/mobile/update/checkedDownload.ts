/**
 * Updating an extension by hand: the wallet fetches the new build itself, checks it is the file the release names
 * (size and SHA-256), and only then saves it. A file that was cut short or changed on the way is never offered.
 */
import { sha256Matches } from './directUpdate';
import type { Notice } from './updateNotice';

export const DOWNLOAD_NOT_RIGHT =
  "The download isn't the file this release names, so it wasn't saved. Try again later.";
const MAX_BYTES = 256 * 1024 * 1024;

export const fetchChecked = async (
  file: NonNullable<Notice['file']>,
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<Uint8Array<ArrayBuffer>> => {
  // Nothing from a page that sends the request on to somewhere else.
  const res = await fetcher(url, { cache: 'no-store', redirect: 'error', credentials: 'omit' });
  if (!res.ok) throw new Error(`The download didn't work (${res.status}). Try again.`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  if (bytes.length > MAX_BYTES || bytes.length !== file.size || !sha256Matches(hex, file.sha256))
    throw new Error(DOWNLOAD_NOT_RIGHT);
  return bytes;
};

export const saveFile = (bytes: Uint8Array<ArrayBuffer>, name: string): void => {
  const href = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
};
