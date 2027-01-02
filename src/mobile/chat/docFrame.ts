/**
 * A document somebody else wrote, drawn in a frame: it may not fetch anything. A picture, a font or a style kept on
 * another website would tell that site when it was opened, and roughly from where. What the document carries inside
 * itself (data: pictures, its own styles) is drawn.
 */

/** A constant, before the document's own text: it fetches, frames and sends nothing. */
export const FETCH_NOTHING =
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; form-action \'none\'; base-uri \'none\'"><meta http-equiv="x-dns-prefetch-control" content="off">';

/** For display only: FETCH_NOTHING first, and no <link> (looking a site's name up, or connecting ahead, isn't "fetching"). */
export const fetchNothing = (html: string): string =>
  FETCH_NOTHING + html.replace(/<link(?=[\s/>])/gi, '<meta data-link');

const REMOTE = String.raw`["']?\s*(?:https?:)?\/\/`;
const OUTSIDE = new RegExp(
  String.raw`<(?:img|image|link|source|video|audio|input)\b[^>]*?\b(?:src|href|srcset|poster)\s*=\s*${REMOTE}|(?:url\(|@import)\s*${REMOTE}`,
  'i',
);
/** Does the document point at pictures or styles kept elsewhere? They aren't loaded, and the screen says so. */
export const hasOutsideParts = (html: string): boolean => OUTSIDE.test(html);
export const OUTSIDE_PARTS_LINE =
  "This document has pictures or styles kept on another website. They aren't loaded, so that site can't see you open it.";
