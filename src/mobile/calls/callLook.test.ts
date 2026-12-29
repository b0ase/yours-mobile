import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { BUTTON_WORDS, callLayer, CALL_LAYER, RINGING_LAYER, nameToSave, termsBeforeAnswer, whoIs } from './callLook';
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
  test('Accept while the terms wait under it shows them; otherwise it answers', () => {
    expect([termsBeforeAnswer(false, true), termsBeforeAnswer(true, true), termsBeforeAnswer(false, false)]).toEqual([
      true,
      false,
      false,
    ]);
    const screen = src('./CallScreen.tsx');
    // Both buttons go by it.
    expect(screen.match(/onClick=\{\(\) => answer\(/g)).toHaveLength(2);
    expect(screen.match(/void accept\(/g)).toHaveLength(2);
  });
});

describe('who is called', () => {
  const nobody: Peer = { key: KEY, label: '$zoe', verified: false };
  const plain: Peer = { key: KEY, label: shortKey(KEY), verified: false };
  const none = () => undefined;
  const owns =
    (name: string) =>
    async (key: string, claim: string): Promise<Peer> =>
      claim === name
        ? { key, label: claim, verified: true }
        : { key, label: `${shortKey(key)} (says ${claim})`, verified: false };
  const other = async (): Promise<Peer> => ({ key: `03${'b'.repeat(64)}`, label: '$zoe', verified: true });
  const fails = () => Promise.reject(new Error('offline'));

  test('a name just checked stays', async () => {
    const peer = { key: KEY, label: '$zoe', verified: true };
    expect(await whoIs(peer, [], () => 'Zoë', owns('x'))).toBe(peer);
  });
  test('the person’s own name for them is shown as theirs, never as a checked one', async () => {
    const r = await whoIs(nobody, ['zoe@bwalletx.com'], () => 'Zoë', owns('zoe@bwalletx.com'));
    expect(r).toEqual({ key: KEY, label: 'Zoë', verified: false, mine: true });
    // Saved without a name of their own: that is no name.
    expect(await whoIs(nobody, [], () => shortKey(KEY), fails)).toEqual(plain);
  });
  test('a claim that is theirs is shown; one that isn’t never is', async () => {
    expect(await whoIs(nobody, ['zoe@bwalletx.com', '$zoe'], none, owns('zoe@bwalletx.com'))).toEqual({
      key: KEY,
      label: 'zoe@bwalletx.com',
      verified: true,
    });
    for (const check of [owns('somebody'), other, fails])
      expect(await whoIs(nobody, [null, '$zoe'], none, check)).toEqual(plain);
  });
  test('Add saves a name that was checked just now, and otherwise the short key', async () => {
    expect(await nameToSave(KEY, '$zoe', owns('$zoe'))).toEqual({ name: '$zoe', checked: true });
    for (const [claim, check] of [
      ['$zoe', owns('somebody')],
      ['$zoe', other],
      ['$zoe', fails],
      [null, owns('$zoe')],
    ] as const)
      expect(await nameToSave(KEY, claim, check)).toEqual({ name: shortKey(KEY), checked: false });
  });
  test('wiring', () => {
    const [store, list, screen] = ['./store.ts', './CallsList.tsx', './CallScreen.tsx'].map(src);
    const dial = store.slice(
      store.indexOf('export async function dial('),
      store.indexOf('export async function acceptQuote('),
    );
    expect(dial.indexOf('await named(')).toBeLessThan(dial.indexOf("type: 'QUOTE'"));
    expect(dial.indexOf('await named(')).toBeLessThan(dial.indexOf("type: 'DIAL'"));
    // Only a look-up (peer.ts) says so: no list, contact or button does.
    for (const f of [list, src('./Directory.tsx'), src('../chat/ContactViews.tsx'), src('./BPhoneSettings.tsx')])
      expect(f).not.toMatch(/dial\(\{[^}]*verified: true/);
    expect(src('./Directory.tsx')).not.toContain('verified: !!');
    expect(screen).toContain('{peer.verified && <BadgeCheck');
    expect(screen).toContain('{peer.mine && <div className="text-xs text-[#c9ccd1]">From your contacts</div>}');
    // Neither "Add to friends" takes the caller's word.
    expect(list).not.toContain('name: c.peer_label');
    expect(screen).not.toContain('addContact({ key: peer.key, name: peer.label })');
    // The calls server isn't told what somebody is called in the contacts.
    expect(store).toContain('callee: peer.mine ? shortKey(peer.key) : peer.label');
  });
});
