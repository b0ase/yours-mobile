import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { decideBMailX, standsAlone } from './appMode';
import { ONBOARDING, toPublic, toRouter } from './url/publicUrl';
import { isReservedProtocol } from '../services/reservedProtocols';

const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const store = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};

describe('bMailX, the mailbox as an app of its own', () => {
  test('/bmailx turns it on, and a reload, an unlock or another page of the wallet keeps it', () => {
    const s = store();
    expect(decideBMailX('/bmail', 'navigate', s)).toBe(false);
    expect(decideBMailX('/bmailx', 'navigate', s)).toBe(true);
    expect(decideBMailX('/bmailx/', 'reload', s)).toBe(true);
    expect(decideBMailX('/', 'reload', s)).toBe(true);
    expect(decideBMailX('/wallet', 'reload', s)).toBe(true);
  });
  test("opening the wallet's front page ends it", () => {
    const s = store();
    decideBMailX('/bmailx', 'navigate', s);
    expect(decideBMailX('/', 'navigate', s)).toBe(false);
    expect(decideBMailX('/bmail', 'navigate', s)).toBe(false);
  });
  test('with storage blocked it still opens', () => {
    const no = () => {
      throw new Error('blocked');
    };
    const s = { getItem: no, setItem: no, removeItem: no };
    expect(decideBMailX('/bmailx', 'navigate', s)).toBe(true);
    expect(decideBMailX('/', 'navigate', s)).toBe(false);
    expect(decideBMailX('/bmailx', 'navigate', null)).toBe(true);
  });
  test('addresses', () => {
    expect(toRouter('/bmailx', '')).toBe('/m/bmail');
    expect(toRouter('/bmailx/', '?tab=requests')).toBe('/m/bmail?tab=requests');
    expect(toPublic('/m/bmail', '', true)).toBe('/bmailx');
    expect(toPublic('/m/bmail', '', false)).toBe('/bmail');
    expect(toPublic('/bsv-wallet', '', true)).toBe('/wallet');
  });
  test('no website can use the mail keys: they stay the wallet’s own', () => {
    expect(isReservedProtocol([2, 'bmail'])).toBe(true);
  });
  test('both hosts serve its page, before the catch-all', () => {
    const { rewrites } = JSON.parse(src('../web/vercel.json')) as { rewrites: { source: string }[] };
    const at = rewrites.findIndex((r) => r.source === '/bmailx');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(rewrites.length - 1);
  });
  test('only the mail, unlock and set-up stand alone: a page opened or reloaded by itself has its bars', () => {
    for (const p of ['/', '/m/bmail', '/create-wallet', '/restore-wallet'])
      expect(standsAlone(p, ONBOARDING)).toBe(true);
    for (const p of ['/bsv-wallet', '/settings', '/m/bmail/older-agreements', '/m/chat', '/m/bmail/offers'])
      expect(standsAlone(p, ONBOARDING)).toBe(false);
    expect(src('./url/UrlSync.tsx')).toContain('showAlone(standsAlone(location.pathname, ONBOARDING))');
  });
  test('store builds name the app by APP_NAME', () => {
    expect(src('../pages/onboarding/Start.tsx')).not.toMatch(/mailbox in bWalletX/);
  });
  test('red mail has amber errors; a colour somebody picked keeps its own error colour', () => {
    const css = src('./mobile.css');
    expect(css).toMatch(
      /html\[data-bw-app='bmailx'\]:not\(\[data-bw-theme\]\) \.bw-mail-err \{\s*color: var\(--bw-mail-warn\)/,
    );
    expect(src('./bmail/BMailScreen.tsx')).toContain("const ERR = 'bw-mail-err text-[#F97066]';");
  });
});
