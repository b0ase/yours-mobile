import { describe, expect, test } from 'bun:test';
import { SECOND_TAP_MS, secondTapGuard } from './secondTap';

const setup = () => {
  let t = 1000;
  const guard = secondTapGuard(() => t);
  const send = (type: string, cancel = false) => {
    let stopped = 0;
    guard.hear({
      type,
      target: { closest: (s: string) => (cancel && s === '[data-cancel]' ? {} : null) },
      preventDefault: () => void stopped++,
      stopPropagation: () => void stopped++,
    });
    return stopped === 2 ? 'ignored' : 'heard';
  };
  return { guard, send, wait: (ms: number) => void (t += ms) };
};

describe('the second tap of a double tap', () => {
  test('before the screen has turned, every tap is heard', () => {
    const { send } = setup();
    expect([send('pointerdown'), send('click')]).toEqual(['heard', 'heard']);
  });

  test('is ignored for a moment after it turned, and heard after that', () => {
    const { guard, send, wait } = setup();
    guard.turned();
    wait(330);
    expect([send('pointerdown'), send('click')]).toEqual(['ignored', 'ignored']);
    wait(SECOND_TAP_MS - 330 + 1);
    expect([send('pointerdown'), send('click')]).toEqual(['heard', 'heard']);
  });

  test('a finger that goes down too early is ignored however late it lifts; the next tap is heard', () => {
    const { guard, send, wait } = setup();
    guard.turned();
    wait(330);
    expect(send('pointerdown')).toBe('ignored');
    wait(500);
    expect(send('click')).toBe('ignored');
    expect([send('pointerdown'), send('click')]).toEqual(['heard', 'heard']);
  });

  test('an ignored press that never became a click takes nothing from the next one', () => {
    const { guard, send, wait } = setup();
    guard.turned();
    wait(100);
    expect(send('pointerdown')).toBe('ignored');
    wait(1000);
    expect([send('pointerdown'), send('click')]).toEqual(['heard', 'heard']);
  });

  test('Cancel is always heard', () => {
    const { guard, send } = setup();
    guard.turned();
    expect([send('pointerdown', true), send('click', true)]).toEqual(['heard', 'heard']);
  });
});
