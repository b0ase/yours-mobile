import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ASK_MS, NOT_RECORDED, ON_LOST_MS, RecordAsk, parseRecordMessage, type RecordMessage } from './recordAsk';

const rig = () => {
  const sent: string[] = [];
  const r = new RecordAsk((m: RecordMessage) => void sent.push(`${m.t} ${m.id}`));
  const get = (t: string, id = 'a', now = 0, more: object = { video: false }) =>
    r.receive({ v: 1, t, id, ...(t === 'ask' ? more : {}) }, now);
  return { r, sent, get };
};

describe('may I record this call?', () => {
  test('a yes is the person’s tap, for that recording only', () => {
    const { r, sent, get } = rig();
    get('ask', 'a', 0, { video: true });
    expect(r.view()).toEqual({ ask: { id: 'a', video: true, card: 1 }, on: null });
    expect(sent).toEqual([]);
    r.answer('a', true);
    expect(sent).toEqual(['yes a']);
    get('on', 'a', 1);
    expect(r.view().on).toEqual({ id: 'a', agreed: true });
    get('on', 'b', 2);
    expect(r.view().on).toEqual({ id: 'b', agreed: false });
  });
  test('recording without asking, or after a no, is shown as that, and can be stopped', () => {
    const { r, sent, get } = rig();
    get('on', 'x');
    expect(r.view().on).toEqual({ id: 'x', agreed: false });
    r.stop();
    expect(sent).toEqual(['off x']);
    expect(r.view()).toEqual(NOT_RECORDED);
    get('ask');
    r.answer('a', false);
    get('on');
    expect(r.view().on?.agreed).toBe(false);
  });
  test('no answer is a no', () => {
    const { r, sent, get } = rig();
    get('ask');
    r.tick(ASK_MS - 1);
    expect(r.view().ask).not.toBeNull();
    r.tick(ASK_MS);
    expect(r.view().ask).toBeNull();
    expect(sent).toEqual(['no a']);
  });
  test('one card at a time, and after two noes no more cards', () => {
    const { r, sent, get } = rig();
    get('ask', 'a');
    get('ask', 'b');
    expect(r.view().ask?.id).toBe('a');
    r.answer('b', true); // not the one on the screen
    expect(sent).toEqual([]);
    r.answer('a', false);
    get('ask', 'c');
    r.answer('c', false);
    get('ask', 'd');
    expect(r.view().ask).toBeNull();
    r.peerLeft();
    get('ask', 'e');
    expect(r.view().ask).toBeNull();
    expect(sent).toEqual(['no a', 'no c', 'no d', 'no e']);
  });
  test('three cards in a call, also when each is taken back or they leave and come back', () => {
    const { r, sent, get } = rig();
    for (const id of ['a', 'b', 'c']) {
      get('ask', id);
      expect(r.view().ask?.id).toBe(id);
      if (id === 'b') r.peerLeft();
      else get('off', id);
    }
    get('ask', 'd');
    expect(r.view().ask).toBeNull();
    expect(sent).toEqual(['no d']);
  });
  test('an id is good for one card, and each card has a number of its own', () => {
    const { r, sent, get } = rig();
    get('ask', 'a');
    get('off', 'a');
    get('ask', 'a');
    expect(r.view().ask).toBeNull();
    expect(sent).toEqual(['no a']);
    get('ask', 'b');
    expect(r.view().ask?.card).toBe(2);
  });
  test('the dot goes when “on” stops coming, and comes back with it', () => {
    const { r, get } = rig();
    get('ask');
    r.answer('a', true);
    get('on', 'a', 1000);
    r.tick(1000 + ON_LOST_MS);
    expect(r.view().on).not.toBeNull();
    r.tick(1001 + ON_LOST_MS);
    expect(r.view().on).toBeNull();
    get('on', 'a', 40_000);
    expect(r.view().on?.agreed).toBe(true);
  });
  test('“off” ends it; an “on” after our Stop is no longer agreed', () => {
    const { r, get } = rig();
    get('ask');
    r.answer('a', true);
    get('on');
    get('off', 'other');
    expect(r.view().on).not.toBeNull();
    get('off');
    expect(r.view()).toEqual(NOT_RECORDED);
    get('ask', 'b');
    r.answer('b', true);
    get('on', 'b');
    r.stop();
    get('on', 'b');
    expect(r.view().on?.agreed).toBe(false);
  });
  test('they take the question back; they leave and come back: asked again', () => {
    const { r, sent, get } = rig();
    get('ask');
    get('off');
    expect(r.view().ask).toBeNull();
    get('ask', 'b');
    r.answer('b', true);
    r.peerLeft();
    get('on', 'b');
    expect(r.view().on?.agreed).toBe(false);
    expect(sent).toEqual(['yes b']);
  });
  test('badly formed: nothing', () => {
    for (const bad of [
      null,
      'ask',
      {},
      { v: 2, t: 'on', id: 'a' },
      { v: 1, t: 'record', id: 'a' },
      { v: 1, t: 'on' },
      { v: 1, t: 'on', id: '' },
      { v: 1, t: 'on', id: 'a'.repeat(65) },
      { v: 1, t: 'on', id: '<b>' },
      { v: 1, t: 'ask', id: 'a' },
      { v: 1, t: 'ask', id: 'a', video: 'yes' },
    ])
      expect(parseRecordMessage(bad)).toBeNull();
    expect(parseRecordMessage({ v: 1, t: 'ask', id: 'a', video: true, name: 'Your bank' })).toEqual({
      v: 1,
      t: 'ask',
      id: 'a',
      video: true,
    });
  });
});

describe('wiring', () => {
  const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
  test('only the other person in this call is listened to, up to 1 KB', () => {
    const media = src('./media.ts');
    expect(media).toContain('from?.identity !== this.peer || payload.byteLength > RECORD_MAX_BYTES');
    expect(src('./store.ts')).toContain("new CallMedia('peer' in s ? s.peer.key.toLowerCase() : '')");
  });
  test('Allow works only after this card has been up a moment, whatever id it carries', () => {
    const bar = src('./RecordAskBar.tsx');
    expect(bar).toContain('ask && armed === card && answerRecording');
    expect(bar).toContain('setArmed(0);');
  });
  test('the name on the card is the wallet’s, and never an unchecked one', () => {
    const bar = src('./RecordAskBar.tsx');
    expect(bar).toContain("peer.verified || peer.mine ? bareName(peer.label) : 'The other person'");
  });
});
