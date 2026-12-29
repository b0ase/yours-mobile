/**
 * Signing a document with the card signature (docCard.ts; owner, 29 Dec 2026).
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const mem = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
});
if (typeof window === 'undefined') Object.assign(globalThis, { window: new EventTarget() });

const { docCard, firstChoice } = await import('./docCard');
const { getSignature, setSignature } = await import('./signature');
const A = 'M1 2L3 4Z';
const B = 'M5 6L7 8Z';
const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

describe('card signature on a document', () => {
  beforeEach(() => mem.clear());

  test('offered first when there is one', () => {
    setSignature('1AAA', A);
    expect(docCard('1AAA')?.path).toBe(A);
    expect(firstChoice(docCard('1AAA'), undefined)).toBe('card');
    expect(firstChoice(docCard('1AAA'), [])).toBe('card');
  });

  test('no card signature, no account, or a drawing under way: the pad', () => {
    expect(firstChoice(docCard('1AAA'), undefined)).toBe('draw');
    expect(docCard(null)).toBeUndefined();
    expect(firstChoice(undefined, undefined)).toBe('draw');
    setSignature('1AAA', A);
    expect(firstChoice(docCard('1AAA'), [{}])).toBe('draw');
  });

  test("never another account's", () => {
    setSignature('1AAA', A);
    expect(docCard('1BBB')?.path).toBe('');
    docCard('1BBB')!.keep(B);
    expect(getSignature('1AAA')?.svgPath).toBe(A);
    expect(getSignature('1BBB')?.svgPath).toBe(B);
  });

  test('a damaged one is not offered', () => {
    mem.set('bwallet.signature.1AAA', '{"v":1,"svgPath":"<script>","createdAt":1}');
    expect(firstChoice(docCard('1AAA'), undefined)).toBe('draw');
  });

  test('used only on a tap; a fresh one is kept only when ticked', () => {
    const pad = src('./SignaturePad.tsx');
    expect(pad).toContain('onClick={() => onSave(card.path, [])}');
    expect(pad.match(/onSave\(/g)?.length).toBe(2);
    expect(pad).toContain('const [keep, setKeep] = useState(false);');
    expect(pad).toContain('if (keep) card?.keep(path);');
  });

  test('every document pad offers it; the card’s own pad does not', () => {
    expect(src('../pair/BitsignHost.tsx')).toContain('card={card}');
    expect(src('../chat/NativeSealPage.tsx')).toContain('card={docCard()}');
    expect(src('../offer/OffersPage.tsx').match(/card=\{docCard\(\)\}/g)?.length).toBe(2);
    expect(src('./useCardSignature.tsx')).not.toContain('docCard');
  });

  test('the page that asks is not told: its answer is the same drawing as ever', () => {
    const host = src('../pair/BitsignHost.tsx');
    expect(host).toContain('onSave={(path) => answerDrawRequest(path)}');
    expect(src('../pair/bitsign.ts')).not.toMatch(/docCard|cardSignature/);
  });
});
