import { describe, expect, test } from 'bun:test';
import { mainLabel, notNowLeavesUnticked, standingAnswers } from './cardAnswer';

const words = (o: Partial<Parameters<typeof mainLabel>[0]>) =>
  mainLabel({ verb: 'Connect', pays: '', leftOut: '', unanswered: 0, ...o });

describe('the main button', () => {
  test('whenever it pays, it says so and how much', () => {
    for (const verb of ['Connect', 'Reconnect', 'Allow inside this site', 'I trust it, allow', 'Allow', 'Pay'])
      expect(words({ verb, pays: '10¢' })).toMatch(/(?:[Pp]ay|·) 10¢/);
    expect(words({ verb: 'Pay', pays: '10¢' })).toBe('Pay 10¢');
    expect(words({ verb: 'Mint', mint: true, pays: '10¢' })).toBe('Mint · 10¢');
    expect(words({ verb: 'Reconnect', pays: '10¢' })).toBe('Reconnect & pay 10¢');
  });
  test('it says what it leaves out, and what comes next', () => {
    expect(words({ leftOut: ' without your balance' })).toBe('Connect without your balance');
    expect(words({ verb: 'Pay', pays: '10¢', leftOut: ' without your balance' })).toBe('Pay 10¢, without your balance');
    expect(words({ unanswered: 1 })).toBe('Connect, then ask about the new one');
    expect(words({ unanswered: 2 })).toBe('Connect, then ask about the new ones');
  });
});

describe('what an answer carries', () => {
  const all = { allowed: true, remember: true, trustSite: true, envelopeUsd: 5 };
  test('nothing that was not drawn', () => {
    expect(standingAnswers({ ...all, drawn: [] })).toEqual({ remember: false, trustSite: false, envelopeUsd: 0 });
    expect(standingAnswers({ ...all, drawn: ['remember'] })).toMatchObject({ remember: true, trustSite: false });
    expect(standingAnswers({ ...all, drawn: ['envelope'] })).toEqual({
      remember: false,
      trustSite: false,
      envelopeUsd: 5,
    });
  });
  test('nothing on Not now, and nothing unticked', () => {
    const drawn = ['remember', 'trust', 'envelope'];
    expect(standingAnswers({ ...all, drawn, allowed: false })).toEqual({
      remember: false,
      trustSite: false,
      envelopeUsd: 0,
    });
    expect(standingAnswers({ ...all, drawn })).toEqual({ remember: true, trustSite: true, envelopeUsd: 5 });
    expect(standingAnswers({ ...all, drawn, remember: false })).toMatchObject({ remember: false, trustSite: false });
  });
});

test('Not now leaves lines unticked only when there was nothing else on the card', () => {
  const off = { checked: false, ticked: false };
  const card = { careful: false, pays: false, lines: [off, off] };
  expect(notNowLeavesUnticked(card)).toBe(true);
  expect(notNowLeavesUnticked({ ...card, lines: [off, { checked: true, ticked: true }] })).toBe(false);
  expect(notNowLeavesUnticked({ ...card, lines: [{ checked: true, ticked: false }] })).toBe(false);
  expect(notNowLeavesUnticked({ ...card, lines: [{ checked: false, ticked: true }] })).toBe(false);
  expect(notNowLeavesUnticked({ ...card, careful: true })).toBe(false);
  expect(notNowLeavesUnticked({ ...card, pays: true })).toBe(false);
  expect(notNowLeavesUnticked({ ...card, lines: [] })).toBe(false);
});
