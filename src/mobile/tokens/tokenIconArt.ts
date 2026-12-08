import { MAX_VARIANT, bavatarSeed, bavatarSvg, blendFor, seedFrom, variantSeed } from '../bavatar/bavatar';

/**
 * "Make one for me" (owner, 8 Dec 2026, in Ask b: "Can you make an icon for me?"): a gold token icon drawn on the
 * device from the ticker, no server and no image AI. Gold by default: the art is the bAvatar blend (bavatar.ts,
 * unchanged) seeded by the ticker, with a black coin in the middle carrying the ticker's letters in gold. Same
 * ticker + design number, same bytes, so a preview is exactly what gets inscribed.
 *
 *   - Designs: "Another" pages through the bAvatar designs whose blend has no Orbit rings (owner, 8 Nov 2026: Orbit
 *     reads Apple-Watch-like; the Sigil seal sits under the coin, so it never shows).
 *   - Letters: a ticker of up to 4 characters is drawn whole; a longer one by its first character, as a mark.
 *   - Size: a 256×256 SVG, about 5–12 KB, far under the icon limit (tickets.ts MAX_ICON_BYTES), so it adds one small
 *     inscription to the mint (tokens/token.ts tokenCost counts its bytes like an uploaded icon).
 *
 * Pure: no DOM, no network. Tested in tokenIconArt.test.ts.
 */

export const TOKEN_ICON_SIZE = 256;
/** What a made icon may weigh (the generator stays far below; the test holds it there). */
export const MAX_MADE_ICON_BYTES = 24 * 1024;
export const TOKEN_ICON_TYPE = 'image/svg+xml';

const INK = '#0b0a08';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const cleanTicker = (t: string) =>
  String(t)
    .replace(/^\$/, '')
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 32) || 'B';

/** The letters on the coin: the whole ticker up to 4 characters, else its first one. */
export const iconLetters = (ticker: string): string => {
  const t = cleanTicker(ticker);
  return t.length <= 4 ? t : t[0]!;
};

const artName = (ticker: string) => `token.${cleanTicker(ticker).toLowerCase()}`;

/** The bAvatar design number behind icon design `n` (0, 1, 2…): the n-th design with no Orbit rings. */
export const artDesign = (ticker: string, n: number): number => {
  const want = Number.isInteger(n) && n >= 0 ? n : 0;
  const seed = bavatarSeed(artName(ticker));
  let seen = -1;
  for (let v = 0; v <= MAX_VARIANT; v++) {
    if (blendFor(variantSeed(seed, v)).layers.includes('orbit')) continue;
    if (++seen === want) return v;
  }
  return 0;
};

/** A clean design number from saved state (anything odd is design 0). */
export const cleanDesign = (n: unknown): number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 999 ? n : 0;

const FONT = [100, 72, 54, 42];
/** Rough bold-serif advance widths (em), so wide letters (WWWW) still fit inside the coin. */
const em = (ch: string) =>
  /[WM]/.test(ch) ? 1 : /[I1]/.test(ch) ? 0.45 : /[-_]/.test(ch) ? 0.4 : /\d/.test(ch) ? 0.62 : 0.74;
/** The letters' font size: as big as the count allows, and never wider than the coin's inside. */
export const letterSize = (letters: string, room: number): number => {
  const width = [...letters].reduce((w, ch) => w + em(ch), 0) || 1;
  return Math.min(FONT[letters.length - 1] ?? FONT[3]!, Math.floor(room / width));
};

/** The icon for `ticker`, design `design` (0 = the first), as an SVG string. */
export function tokenIconSvg(ticker: string, design = 0): string {
  const S = TOKEN_ICON_SIZE,
    c = S / 2,
    t = cleanTicker(ticker),
    d = cleanDesign(design),
    letters = iconLetters(t);
  const art = bavatarSvg(artName(t), { size: S, variant: artDesign(t, d), label: `$${t}` });
  const r = seedFrom(`token-icon:${t}#${d}`);
  const id = 'ti' + ((r() * 1e9) >>> 0).toString(36);
  const R = S * 0.31;
  const size = letterSize(letters, (R - 12) * 2);
  // A thin inner ring on some designs, none on others: the coin reads slightly differently from one to the next.
  const inner =
    r() < 0.5
      ? `<circle cx="${c}" cy="${c}" r="${R - 9}" fill="none" stroke="#f2c230" stroke-opacity=".55" stroke-width="1.5"/>`
      : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" width="${S}" height="${S}" role="img" aria-label="$${esc(t)}">` +
    `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">` +
    '<stop offset="0" stop-color="#fff0b8"/><stop offset=".5" stop-color="#f2c230"/><stop offset="1" stop-color="#c58b12"/>' +
    '</linearGradient></defs>' +
    art +
    `<circle cx="${c}" cy="${c}" r="${R}" fill="${INK}"/>` +
    `<circle cx="${c}" cy="${c}" r="${R}" fill="none" stroke="url(#${id})" stroke-width="5"/>` +
    inner +
    // A baseline offset rather than dominant-baseline, which some viewers ignore.
    `<text x="${c}" y="${(c + size * 0.35).toFixed(1)}" font-size="${size}" font-weight="700" font-family="Georgia,'Times New Roman',serif" text-anchor="middle" fill="url(#${id})">${esc(letters)}</text>` +
    '</svg>'
  );
}

/** The icon as the file the mint inscribes (the same path as an uploaded icon: tickets/mintTicket.ts inscribeIcon). */
export const tokenIconFile = (ticker: string, design = 0): File =>
  new File([tokenIconSvg(ticker, design)], 'icon.svg', { type: TOKEN_ICON_TYPE });

/** For an <img> preview. */
export const tokenIconDataUrl = (ticker: string, design = 0): string =>
  `data:${TOKEN_ICON_TYPE};charset=utf-8,${encodeURIComponent(tokenIconSvg(ticker, design))}`;
