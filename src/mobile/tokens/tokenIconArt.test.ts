import { describe, expect, test } from 'bun:test';
import { blendFor, bavatarSeed, variantSeed } from '../bavatar/bavatar';
import { MAX_ICON_BYTES } from '../tickets/tickets';
import {
  MAX_MADE_ICON_BYTES,
  TOKEN_ICON_TYPE,
  artDesign,
  cleanDesign,
  iconLetters,
  letterSize,
  tokenIconDataUrl,
  tokenIconFile,
  tokenIconSvg,
} from './tokenIconArt';

const TICKERS = ['MINTY', 'VEX', 'X', 'WWWW', 'B0ASE', 'A_B-1', '$doge', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'];

describe('Make one for me: gold token icons', () => {
  test('same ticker and design, same bytes; another design or ticker, another picture', () => {
    expect(tokenIconSvg('MINTY', 0)).toBe(tokenIconSvg('MINTY', 0));
    expect(tokenIconSvg('$minty', 3)).toBe(tokenIconSvg('MINTY', 3));
    const designs = new Set([0, 1, 2, 3, 4].map((d) => tokenIconSvg('MINTY', d)));
    expect(designs.size).toBe(5);
    expect(tokenIconSvg('MINTY', 0)).not.toBe(tokenIconSvg('MINTZ', 0));
  });

  test('square SVG, gold on black, small enough to inscribe', () => {
    for (const t of TICKERS)
      for (let d = 0; d < 6; d++) {
        const svg = tokenIconSvg(t, d);
        expect(
          svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"'),
        ).toBe(true);
        expect(svg.endsWith('</svg>')).toBe(true);
        expect(svg).toContain('fill="#0b0a08"');
        expect(svg).toContain('stop-color="#f2c230"');
        const bytes = new TextEncoder().encode(svg).length;
        expect(bytes).toBeLessThanOrEqual(MAX_MADE_ICON_BYTES);
        expect(bytes).toBeLessThanOrEqual(MAX_ICON_BYTES);
        // Nothing active: no script, no links out, no event handlers.
        expect(svg).not.toMatch(/<script|href=|xlink|on\w+=|<foreignObject|https?:\/\/(?!www\.w3\.org\/2000\/svg)/i);
      }
  });

  test('the file is what the mint inscribes', async () => {
    const f = tokenIconFile('VEX', 1);
    expect(f.type).toBe(TOKEN_ICON_TYPE);
    expect(f.name).toBe('icon.svg');
    expect(await f.text()).toBe(tokenIconSvg('VEX', 1));
    expect(tokenIconDataUrl('VEX', 1)).toBe(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(tokenIconSvg('VEX', 1))}`,
    );
  });

  test('letters: the ticker up to 4 characters, else its first one, and always inside the coin', () => {
    expect(iconLetters('VEX')).toBe('VEX');
    expect(iconLetters('$doge')).toBe('DOGE');
    expect(iconLetters('MINTY')).toBe('M');
    expect(tokenIconSvg('MINTY')).toContain('>M</text>');
    expect(tokenIconSvg('A&B')).not.toContain('&B<');
    expect(letterSize('WWWW', 134)).toBeLessThan(letterSize('IIII', 134));
    expect(letterSize('X', 134)).toBe(100);
    expect(letterSize('WWWW', 134) * 4).toBeLessThanOrEqual(134);
  });

  test('designs never use the Orbit rings', () => {
    for (const t of TICKERS)
      for (let d = 0; d < 8; d++) {
        const v = artDesign(t, d);
        const name = `token.${t.replace(/^\$/, '').toUpperCase().toLowerCase()}`;
        expect(blendFor(variantSeed(bavatarSeed(name), v)).layers).not.toContain('orbit');
        if (d > 0) expect(v).toBeGreaterThan(artDesign(t, d - 1));
      }
  });

  test('saved design numbers are cleaned', () => {
    expect(cleanDesign(3)).toBe(3);
    for (const bad of [-1, 1.5, '2', null, undefined, NaN, 10_000]) expect(cleanDesign(bad)).toBe(0);
  });
});
