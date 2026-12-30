import { isSvg } from '../market/thumbs';
import { findMp4Cover } from '../media/videoCover';
import type { MintedItem, Small } from './types';

/**
 * The small picture on a row: made here from the file itself, in memory, and never as a link, a cached file or a
 * request. Rows show their icon until it is ready, and keep it when there is none.
 */
export const THUMB_PX = 120;
/** Opening a big file only to draw it 40 pixels wide would hold the page up, so bigger pictures keep the icon. */
export const THUMB_MAX_BYTES = 3_000_000;

/** What can be drawn: the picture itself, or the cover a video carries near its start. Never SVG, which is markup. */
export function drawable(item: MintedItem, bytes: number[] | Uint8Array, mime: string | undefined): Small | null {
  if (item.kind === 'picture')
    return /^image\//i.test(mime ?? '') && !isSvg(mime) ? { bytes: new Uint8Array(bytes), type: mime! } : null;
  if (item.kind !== 'video') return null;
  const cover = findMp4Cover(new Uint8Array(bytes));
  return cover && cover !== 'more' ? cover : null;
}

/** Cropped to a square and shrunk. Null when this browser can't read it. */
export async function drawSmall({ bytes, type }: Small): Promise<ImageBitmap | null> {
  try {
    const whole = await createImageBitmap(new Blob([bytes as BlobPart], { type }));
    const side = Math.min(whole.width, whole.height);
    try {
      return await createImageBitmap(whole, (whole.width - side) / 2, (whole.height - side) / 2, side, side, {
        resizeWidth: THUMB_PX,
        resizeHeight: THUMB_PX,
        resizeQuality: 'medium',
      });
    } finally {
      whole.close();
    }
  } catch {
    return null;
  }
}
