import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The old bCredits (b-only prepaid credits) is RETIRED (owner, 12 Nov 2026: "I just don't want that coming back again
 * and again UNLESS we figure out a model that works"). It was an assistant's invention, never the owner's. Bringing a
 * credits product back is an owner decision; then this test changes on purpose, in the same commit, saying so.
 *
 * Changed on purpose (RB, 19 Dec 2026): RB brought credits back as the $20/month subscription, "Subscribe to b",
 * first written as "$b" (notes/subscribe-to-b-plan.md). That model lives in src/mobile/bsub and calls /api/bitsign/b/*.
 *
 * Changed on purpose again (RB, 19 Dec 2026, verbatim: "yes, switch it to plain b credits"): screens now say
 * "b credits", whole numbers, no $ sign and no decimals: $20 a month buys 2,000 b credits, unused credits roll over,
 * and they have no cash value, can't be transferred or cashed out and are not a token. So the bsub module must say
 * "b credits" and must never say "$b" or "1 $b = 1¢". The old module, routes, flag, wallet view and the old name
 * (one word, "bCredits"/"b-credits") stay banned.
 */
const ROOT = new URL('../../', import.meta.url).pathname;
const SELF = 'bcreditsRetired.test.ts';
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|css|mjs|js|md)$/.test(f) && f !== SELF ? [p] : [];
  });
const files = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'docs')), join(ROOT, 'vite.config.mobile.ts')];
// This guard's own file name (cited in docs/STORE-AUDIT.md) is not a reappearance.
const text = (f: string) => readFileSync(f, 'utf8').replace(/bcreditsRetired\.test\.ts/g, '');
const hits = (re: RegExp) => files.filter((f) => re.test(text(f))).map((f) => f.slice(ROOT.length));

describe('bCredits stays retired', () => {
  test('the credits module is gone', () => expect(existsSync(join(ROOT, 'src/mobile/credits'))).toBe(false));
  test('no "bCredits" anywhere in src, docs or the build patches', () => expect(hits(/b-?credits?\b/i)).toEqual([]));
  test('no calls to the retired bit-sign routes', () =>
    expect(hits(/\/api\/bitsign\/credits(\/(deposit|debit|ledger)\b|['"`?])/)).toEqual([]));
  test('no BCREDITS_ flag', () => expect(hits(/\bBCREDITS_[A-Z_]+/)).toEqual([]));
  test('the b credits subscription (RB, 19 Dec 2026) is the model that came back: its own module and routes', () => {
    const dir = join(ROOT, 'src/mobile/bsub');
    expect(existsSync(dir)).toBe(true);
    const bsub = walk(dir).map((f) => readFileSync(f, 'utf8'));
    expect(bsub.some((t) => t.includes("'/api/bitsign/b/'"))).toBe(true);
    expect(bsub.filter((t) => /\/api\/bitsign\/credits/i.test(t))).toEqual([]);
    // Plain b credits (RB, 19 Dec 2026): the module says "b credits" and never "$b" (in copy or in comments). Its
    // tests may still feed it the first server's `paidWith: "$b"` replies, which it reads.
    expect(bsub.some((t) => /\bb credits\b/.test(t))).toBe(true);
    const shipped = walk(dir).filter((f) => !f.endsWith('.test.ts'));
    expect(shipped.filter((f) => /\$b(?![a-z{])/.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
  test('no "1 $b = 1¢" anywhere in src or docs (RB, 19 Dec 2026: plain b credits)', () =>
    expect(hits(/1 \$b = 1/)).toEqual([]));
  test('no Credits wallet view or tab', () => {
    expect(readFileSync(join(ROOT, 'src/mobile/wallet/walletKind.ts'), 'utf8')).not.toMatch(/'credits'/);
    expect(readFileSync(join(ROOT, 'src/mobile/nfts/WalletTabs.tsx'), 'utf8')).not.toMatch(/'\/m\/credits'/);
  });
});
