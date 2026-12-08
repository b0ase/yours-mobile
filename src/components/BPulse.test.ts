import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { BPulse, bPulseMotion } from './BPulse';
import { PageLoader } from './PageLoader';
import { theme } from '../theme';

const html = (props: Parameters<typeof BPulse>[0] = {}) => renderToStaticMarkup(createElement(BPulse, props));

describe('BPulse: the pulsing gold b is the loading sign (owner, 8 Dec 2026)', () => {
  test('announces itself: role="status", aria-label "Loading" by default, or the given label', () => {
    expect(html()).toContain('role="status"');
    expect(html()).toContain('aria-label="Loading"');
    expect(html({ label: 'Loading tickets' })).toContain('aria-label="Loading tickets"');
  });

  test('decorative: hidden from screen readers, no status role (its parent already announces)', () => {
    const out = html({ decorative: true });
    expect(out).not.toContain('role="status"');
    expect(out).not.toContain('aria-label=');
    expect(out).toContain('aria-hidden="true"');
  });

  test('size: a number is pixels, a string any CSS length', () => {
    expect(html({ size: 16 })).toMatch(/height:16px;width:16px/);
    expect(html({ size: '3.5rem' })).toMatch(/height:3.5rem;width:3.5rem/);
  });

  test('the b keeps its brand gold and paints no background', () => {
    const out = html();
    expect(out).toContain('#FFD24D');
    expect(out).toContain('#C98F00');
    expect(out).not.toMatch(/background/);
  });

  test('pulses gently: opacity and scale, 1.2 s ease-in-out, forever', () => {
    const m = bPulseMotion(false);
    expect(m.animate.opacity).toEqual([0.45, 1, 0.45]);
    expect(m.animate.scale).toEqual([0.9, 1.04, 0.9]);
    expect(m.transition).toEqual({ duration: 1.2, ease: 'easeInOut', repeat: Infinity });
  });

  test('reduced motion: still and dimmed, no repeat', () => {
    const m = bPulseMotion(true);
    expect(m.animate).toEqual({ opacity: 0.6, scale: 1 });
    expect(m.transition).toEqual({ duration: 0 });
    const out = html({ reduceMotion: true });
    expect(out).toContain('data-reduced="true"');
    expect(out).toContain('opacity:0.6');
    expect(html({ reduceMotion: false })).not.toContain('data-reduced');
  });

  test('each instance has its own gradient id (two on one screen must not share a <defs> id)', () => {
    const page = renderToStaticMarkup(
      createElement('div', null, createElement(BPulse, { key: 1 }), createElement(BPulse, { key: 2 })),
    );
    const ids = [...page.matchAll(/linearGradient id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('PageLoader and Loader use the pulsing b', () => {
  const page = (message?: string) => renderToStaticMarkup(createElement(PageLoader, { theme, message }));

  test('one pulsing b, no spinning ring', () => {
    const out = page();
    expect(out.match(/data-testid="b-pulse"/g)).toHaveLength(1);
    expect(out).not.toMatch(/rounded-full border-\[3px\]|animate-spin/);
    const src = readFileSync(new URL('./PageLoader.tsx', import.meta.url), 'utf8');
    expect(src).not.toMatch(/YoursIcon|rotate: 360|animate-spin/);
    expect(src).toMatch(/export const Loader = [^\n]*\n\s*<BPulse /);
  });

  test('a real message stays; a bare "Loading..." is only the screen-reader label', () => {
    expect(page('Restoring your wallet…')).toContain('>Restoring your wallet…</p>');
    for (const generic of ['Loading...', 'Loading…', 'Loading']) {
      const out = page(generic);
      expect(out).not.toContain('</p>');
      expect(out).toContain(`aria-label="${generic}"`);
    }
  });
});
