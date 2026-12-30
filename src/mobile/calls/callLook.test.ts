import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  atOnce,
  BUTTON_WORDS,
  callLayer,
  CALL_LAYER,
  RINGING_LAYER,
  labelToSend,
  nameToSave,
  termsBeforeAnswer,
  whoIs,
} from './callLook';
import { IDLE, reduce, shortKey, type Peer, type ServerCall } from './machine';

const KEY = `02${'a'.repeat(64)}`;
const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');

describe('the words under the buttons', () => {
  const light = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  test('the name and the time have it too, over a video', () => {
    expect(src('./CallScreen.tsx').match(/style=\{videoOn \? BUTTON_WORDS : undefined\}/g)).toHaveLength(3);
  });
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
  test('a free-form name from the contacts is shown as it is, as theirs, and nothing is asked', async () => {
    const mum = { key: KEY, label: 'Mum', verified: false, mine: true } as const;
    let asked = 0;
    const check = async (k: string, l: string) => (asked++, owns('zoe@bwalletx.com')(k, l));
    expect(atOnce(nobody, () => 'Mum', '$zoe')).toEqual(mum);
    expect(await whoIs(nobody, ['zoe@bwalletx.com'], () => 'Mum', check)).toEqual(mum);
    expect(await whoIs({ ...mum }, [], none, check)).toEqual(mum);
    expect(asked).toBe(0);
    // Saved without a name: that is no name.
    expect(await whoIs(nobody, [], () => shortKey(KEY), fails)).toEqual(plain);
  });
  test('a $name or a paymail in the contacts: theirs is checked, anything else says it isn’t', async () => {
    for (const name of ['$alex', 'alex@bwalletx.com', '$alex (not verified)']) {
      const kept = name.replace(' (not verified)', '');
      const doubtful = { key: KEY, label: `${kept} (not verified)`, verified: false, mine: true };
      expect(atOnce(nobody, () => name)).toEqual(doubtful);
      expect(await whoIs(nobody, [], () => name, owns(kept))).toEqual({ key: KEY, label: kept, verified: true });
      // Also when the list handed the name over with the call.
      const tapped: Peer = { key: KEY, label: name, verified: false, mine: true };
      expect(await whoIs(tapped, [], none, owns(kept))).toEqual({ key: KEY, label: kept, verified: true });
      for (const check of [owns('$somebody'), other, fails]) {
        expect(await whoIs(nobody, ['$zoe'], () => name, check)).toEqual(doubtful);
        expect(await whoIs(tapped, [], none, check)).toEqual(doubtful);
      }
    }
  });
  test('the start of their key, as some contacts were saved, is no name: who was looked up is shown', async () => {
    const zoe = { key: KEY, label: 'zoe@bwalletx.com', verified: true };
    for (const saved of [KEY.slice(0, 10), KEY.slice(0, 10).toUpperCase(), shortKey(KEY)]) {
      const tapped: Peer = { key: KEY, label: saved, verified: false, mine: true };
      expect(await whoIs(nobody, [zoe.label], () => saved, owns(zoe.label))).toEqual(zoe);
      expect(await whoIs(tapped, [zoe.label], none, owns(zoe.label))).toEqual(zoe);
      expect(await whoIs(nobody, [zoe.label], () => saved, fails)).toEqual(plain);
    }
    // The start of somebody else's key is only words: it is what the person called them.
    expect(atOnce(nobody, () => '03bbbbbbbb')).toEqual({ key: KEY, label: '03bbbbbbbb', verified: false, mine: true });
  });
  test('a call rings before anybody was asked, and is named afterwards', () => {
    expect(atOnce(plain, none, '$zoe').label).toBe(`${shortKey(KEY)} (says $zoe)`);
    const call = { id: 'c', peer_key: KEY, direction: 'incoming', status: 'ringing' } as ServerCall;
    const rings = reduce(IDLE, { type: 'RING_IN', call, peer: atOnce(plain, none, '$zoe') });
    const zoe: Peer = { key: KEY, label: '$zoe', verified: true };
    expect(reduce(rings, { type: 'NAMED', peer: zoe })).toEqual({ ...rings, peer: zoe } as typeof rings);
    expect(reduce(rings, { type: 'NAMED', peer: { ...zoe, key: `03${'b'.repeat(64)}` } })).toBe(rings);
    expect(reduce(IDLE, { type: 'NAMED', peer: zoe })).toBe(IDLE);
    const store = src('./store.ts');
    const tick = store.slice(
      store.indexOf('async function tick('),
      store.indexOf("document.addEventListener('visibilitychange'"),
    );
    expect(tick.indexOf("type: 'RING_IN'")).toBeGreaterThan(0);
    expect(tick.indexOf("type: 'RING_IN'")).toBeLessThan(tick.indexOf('whoIs('));
    expect(tick).not.toContain('await whoIs(');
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
    // Only a look-up (peer.ts) says so: no list, contact or button does.
    for (const f of [list, src('./Directory.tsx'), src('../chat/ContactViews.tsx'), src('./BPhoneSettings.tsx')])
      expect(f).not.toMatch(/dial\(\{[^}]*verified: true/);
    expect(src('./Directory.tsx')).not.toContain('verified: !!');
    expect(screen).toContain('{peer.verified && <BadgeCheck');
    expect(screen).toMatch(/\{peer\.mine && \([^)]*>\s*From your contacts/);
    // Neither "Add to friends" takes the caller's word.
    expect(list).not.toContain('name: c.peer_label');
    expect(screen).not.toContain('addContact({ key: peer.key, name: peer.label })');
    // The calls server isn't told what somebody is called in the contacts.
    expect(store).toContain('callee: labelToSend(peer) ?? shortKey(peer.key)');
  });
  test('a server is told a checked name or nothing, whoever asks for it', () => {
    const name = (p: Partial<Peer>) => labelToSend({ key: KEY, label: 'Mum', verified: false, ...p });
    expect([name({ mine: true }), name({}), name({ label: '$alex (not verified)', mine: true })]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(name({ label: '$zoe', verified: true })).toBe('$zoe');
    const store = src('./store.ts');
    // Only here do the calls server's requests carry a name, and each goes through it.
    expect(store.match(/client\.(block|place)\(/g)).toHaveLength(2);
    expect(store).toContain('export async function blockCaller(peer: Peer) {');
    expect(store).toContain('client.block(peer.key, labelToSend(peer));');
    for (const f of ['./CallScreen.tsx', './CallsList.tsx', './Directory.tsx', './BPhoneSettings.tsx'])
      expect(src(f)).not.toMatch(/\.(block|place)\(/);
  });
});
