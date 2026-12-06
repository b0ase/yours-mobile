import { describe, expect, test } from 'bun:test';
import { gateChoices, gateMinInput, parseGateInput } from './roomGatePick';

const TX = 'a'.repeat(64);
const TX2 = 'b'.repeat(64);

describe('gateChoices: the tokens a room owner can pick', () => {
  test('holdings first, then tokens this wallet minted, one entry per token', () => {
    const c = gateChoices(
      [
        { kind: 'bsv21', id: `${TX}_0`, symbol: 'FILM' },
        { kind: 'coll', id: `${TX2}_0`, symbol: 'Foxes' },
      ],
      [
        { tokenId: `${TX}_0`, ticker: 'FILM' },
        { tokenId: `${TX2}_1`, ticker: '$NEW' },
      ],
    );
    expect(c).toEqual([
      { key: `bsv21:${TX}_0`, label: '$FILM' },
      { key: `coll:${TX2}_0`, label: 'Foxes' },
      { key: `bsv21:${TX2}_1`, label: '$NEW' },
    ]);
  });
  test('nothing held: empty, and junk ids are skipped', () => {
    expect(gateChoices(null)).toEqual([]);
    expect(gateChoices([{ kind: 'bsv21', id: 'nope', symbol: 'X' }])).toEqual([]);
  });
});

describe('parseGateInput: a pasted token id', () => {
  test('a bare BSV-21 id, either separator', () => {
    expect(parseGateInput(` ${TX}_0 `)).toBe(`bsv21:${TX}_0`);
    expect(parseGateInput(`${TX.toUpperCase()}.1`)).toBe(`bsv21:${TX}_1`);
  });
  test('a full key', () => {
    expect(parseGateInput(`coll:${TX}_0`)).toBe(`coll:${TX}_0`);
  });
  test('a ticker or junk is refused', () => {
    expect(parseGateInput('BOASE')).toBeNull();
    expect(parseGateInput('')).toBeNull();
  });
});

describe('gateMinInput', () => {
  test('a positive amount', () => {
    expect(gateMinInput('1')).toBe('1');
    expect(gateMinInput(' 0.5 ')).toBe('0.5');
  });
  test('zero, negative, blank or words: null', () => {
    for (const t of ['0', '0.0', '-1', '', 'one']) expect(gateMinInput(t)).toBeNull();
  });
});
