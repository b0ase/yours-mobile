import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import { CARD } from '../../components/approval/cardTheme';

const root = `${import.meta.dir}/../../..`;
const css = (await Bun.file(`${root}/src/themes.css`).text()).replace(/\/\*[\s\S]*?\*\//g, '');
/** Each rule as [selector, body]. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]] as const);
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;

// Light themes turn a sheet's panel light, so every word on it needs a dark ink: people agree, sign and pay there.
test('every text colour of the approval card has an ink on light themes', () => {
  const card = rules.filter(([s]) => s.includes("[data-bw-pack='light']") && s.includes('[data-approval-scroll]'));
  const ink = (hex: string) => card.find(([s]) => s.includes(`color: ${rgb(hex)}`))?.[1] ?? '';
  for (const c of [CARD.gold, CARD.ink, CARD.redInk]) expect(ink(c)).toContain('var(--bw-text)');
  for (const c of [CARD.muted, CARD.soft]) expect(ink(c)).toContain('var(--bw-muted)');
  for (const c of [CARD.redSoft, '#FF6B6B', '#D9A5A5']) expect(ink(c)).toContain('var(--bw-danger)');
  expect(card.find(([s]) => s.includes('button['))?.[1]).toContain('var(--bw-on-accent)');
});

test('--bw-lt-* is set on light themes only, and every use keeps its own colour for dark', async () => {
  const set = new Map<string, string>();
  for (const [s, body] of rules) for (const m of body.matchAll(/(--bw-lt-[\w-]+)\s*:/g)) set.set(m[1], s);
  expect(set.size).toBeGreaterThan(0);
  for (const s of set.values()) expect(s).toBe(":root[data-bw-pack='light']");
  let uses = 0;
  for await (const f of new Glob('src/**/*.{ts,tsx,css}').scan(root)) {
    if (/\.test\.|\/testing\//.test(f)) continue;
    for (const m of (await Bun.file(`${root}/${f}`).text()).matchAll(/var\((--bw-lt-[a-z-]*[a-z])\s*(.)/g)) {
      uses++;
      expect([f, m[1], set.has(m[1]), m[2]]).toEqual([f, m[1], true, ',']);
    }
  }
  expect(uses).toBeGreaterThan(20);
});

test('a red button keeps white words, and dark art keeps a bright accent, on light themes only', async () => {
  const body = (sel: string) => rules.find(([s]) => s === `:root[data-bw-pack='light'] ${sel}`)?.[1] ?? '';
  expect(body('[data-on-danger]')).toContain('color: var(--bw-lt-on-danger, #fff) !important');
  expect(body('[data-dark-art]')).toContain('--bw-accent: #e6d08a');
  // The burn button and the NFT's own art are what they are for.
  const src = (f: string) => Bun.file(`${root}/src/mobile/media/${f}`).text();
  expect(await src('NftDetail.tsx')).toMatch(/data-on-danger\s+className=\{`\$\{btn\} w-full text-white/);
  expect(await src('NftHero.tsx')).toMatch(/GoldArt = [\s\S]{0,160}data-dark-art/);
});

test("the approval card's buttons: the theme's own ink, a glow that stays by the button, and readable when off", async () => {
  const card = await Bun.file(`${root}/src/components/approval/ApprovalCard.tsx`).text();
  expect(card).toContain(
    "background: red ? CARD.redInk : 'linear-gradient(180deg, var(--bw-accent-hi), var(--bw-accent))'",
  );
  expect(card).toContain('color: red ? CARD.redBg : `var(--bw-on-accent, ${CARD.bg})`');
  const body = (...has: string[]) => rules.find(([s]) => has.every((h) => s.includes(h)))?.[1] ?? '';
  const main = "button[style*='var(--bw-accent-hi), var(--bw-accent))']";
  expect(body(`:root[data-bw-pack] [data-approval-scroll] ${main}`)).toContain('0 4px 14px');
  // A dark site's ink is checked against its accent only (connectSiteTheme.ts bestOn).
  expect(body("[data-bw-theme='custom'][data-bw-pack='dark']", main)).toContain(
    'background: var(--bw-accent) !important',
  );
  expect(body("[data-bw-pack='light']", `${main}:disabled`)).toContain('background: var(--bw-card2) !important');
  const flat = (s: string) => s.replace(/\s+/g, ' ');
  const off = rules.find(([s]) => flat(s).includes("[data-testid='approval-choices'] button:disabled:not("))!;
  // The careful card's main button has a fill of its own, so its words are its own too (approvalOff.test.ts measures).
  expect(flat(off[0])).toContain("button:disabled:not([data-approval-main='red'])");
  expect(off[1]).toContain('opacity: 1 !important');
  expect(off[1]).toContain('color: var(--bw-muted) !important');
  expect(off[1]).toContain('outline: 1px dashed');
});
