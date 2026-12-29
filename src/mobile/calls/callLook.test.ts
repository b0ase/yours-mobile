import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { BUTTON_WORDS, callLayer, CALL_LAYER, RINGING_LAYER, termsBeforeAnswer, whoCharges } from './callLook';
import { shortKey, type Peer } from './machine';

const KEY = `02${'a'.repeat(64)}`;
const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');

describe('the words under the buttons', () => {
  const light = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  test('at least 4.5 to 1 over a picture of any brightness', () => {
    const shade = Number(/, ([\d.]+)\)$/.exec(BUTTON_WORDS.background)![1]);
    expect(BUTTON_WORDS.color).toBe('#ffffff');
    for (let v = 0; v <= 1; v += 0.05) expect(1.05 / (light(v * (1 - shade)) + 0.05)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('an incoming call lies over everything', () => {
  test('while it rings; not once it is answered, nor while the terms are asked first', () => {
    expect(callLayer('incoming', false)).toBe(RINGING_LAYER);
    for (const [phase, terms] of [
      ['incoming', true],
      ['active', false],
      ['connecting', false],
      ['quote', false],
    ] as const)
      expect(callLayer(phase, terms)).toBe(CALL_LAYER);
    const terms = Number(
      /z-\[(\d+)\] flex items-end bg-black\/60" data-testid="terms-sheet"/.exec(src('../ugc/UgcSheets.tsx'))![1],
    );
    expect([RINGING_LAYER > terms, CALL_LAYER < terms]).toEqual([true, true]);
  });
  test('Accept before the terms are agreed shows them; afterwards, and on the setup screens, it answers', () => {
    expect(termsBeforeAnswer(false, '/m/calls')).toBe(true);
    expect(termsBeforeAnswer(true, '/m/calls')).toBe(false);
    expect(termsBeforeAnswer(false, '/create-wallet')).toBe(false);
    const screen = src('./CallScreen.tsx');
    // Both buttons go by it.
    expect(screen.match(/onClick=\{\(\) => answer\(/g)).toHaveLength(2);
    expect(screen.match(/void accept\(/g)).toHaveLength(2);
  });
});

describe('who a price is for', () => {
  const nobody: Peer = { key: KEY, label: '$zoe', verified: false };
  const none = () => undefined;
  const owns =
    (name: string) =>
    async (key: string, claim: string): Promise<Peer> =>
      claim === name
        ? { key, label: claim, verified: true }
        : { key, label: `${shortKey(key)} (says ${claim})`, verified: false };

  test('a checked name stays', async () => {
    const peer = { key: KEY, label: '$zoe', verified: true };
    expect(await whoCharges(peer, [], none, owns('x'))).toBe(peer);
  });
  test('the person’s own name for them comes first', async () => {
    const r = await whoCharges(nobody, ['zoe@bwalletx.com'], () => 'Zoë', owns('zoe@bwalletx.com'));
    expect(r).toEqual({ key: KEY, label: 'Zoë', verified: true });
  });
  test('a claim that is theirs is shown; one that isn’t never is', async () => {
    expect((await whoCharges(nobody, ['zoe@bwalletx.com', '$zoe'], none, owns('zoe@bwalletx.com'))).label).toBe(
      'zoe@bwalletx.com',
    );
    const other = async (): Promise<Peer> => ({ key: `03${'b'.repeat(64)}`, label: '$zoe', verified: true });
    const fails = () => Promise.reject(new Error('offline'));
    for (const check of [owns('somebody'), other, fails])
      expect(await whoCharges(nobody, [null, '$zoe'], none, check)).toEqual({
        key: KEY,
        label: shortKey(KEY),
        verified: false,
      });
  });
  test('the price screen gets it', () => {
    const dial = src('./store.ts').slice(src('./store.ts').indexOf('export async function dial('));
    expect(dial.indexOf('whoCharges(')).toBeLessThan(dial.indexOf("type: 'QUOTE', peer: who,"));
  });
});
