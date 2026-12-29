import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';

/**
 * The wallet opens every approval as a frame of its own page (src/mobile/overlays.ts, prompt.html). 'none' or DENY
 * blocks that too, and the person gets a blank sheet with nothing to approve. Anything wider than 'self' would let
 * another site put the wallet in a frame and trick somebody into tapping Allow.
 */
type Rule = { source: string; headers: { key: string; value: string }[] };
const rules = (JSON.parse(readFileSync(new URL('./vercel.json', import.meta.url), 'utf8')) as { headers: Rule[] })
  .headers;
const framing = rules.flatMap((r) =>
  r.headers.map((h) => ({ source: r.source, key: h.key.toLowerCase(), value: h.value })),
);

describe('who may frame the web wallet', () => {
  it('its own pages, so an approval sheet can open, and nobody else', () => {
    const everywhere = framing.filter((h) => h.source === '/(.*)');
    expect(everywhere.find((h) => h.key === 'x-frame-options')?.value).toBe('SAMEORIGIN');
    expect(everywhere.find((h) => h.key === 'content-security-policy')?.value).toMatch(
      /(^|; )frame-ancestors 'self'(;|$)/,
    );
  });
  it('no other rule says something different', () => {
    for (const h of framing) {
      if (h.key === 'x-frame-options') expect(h.value).toBe('SAMEORIGIN');
      for (const [, who] of h.key.startsWith('content-security-policy')
        ? h.value.matchAll(/frame-ancestors ([^;]*)/g)
        : [])
        expect(who.trim()).toBe("'self'");
    }
  });
});
