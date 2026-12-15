import { describe, expect, test } from 'bun:test';
import { LockingScript, OP, Script, Utils } from '@bsv/sdk';
import { locksToHash } from './opnsChain';

const H = '11'.repeat(20);
const P2PKH = `76a914${H}88ac`;
const ls = (hex: string) => LockingScript.fromHex(hex);

describe('OpNS owner output must really lock to the owner (b-Aware 900)', () => {
  test('a plain P2PKH, an inscription then P2PKH, and P2PKH with an OP_RETURN tail pass', () => {
    expect(locksToHash(ls(P2PKH), H)).toBe(true);
    const env = new Script([
      { op: OP.OP_0 },
      { op: OP.OP_IF },
      { op: 3, data: Utils.toArray('ord', 'utf8') },
      { op: OP.OP_1 },
      { op: 4, data: [1, 2, 3, 4] },
      { op: OP.OP_0 },
      { op: 2, data: [9, 9] },
      { op: OP.OP_ENDIF },
    ]).toHex();
    expect(locksToHash(ls(env + P2PKH), H)).toBe(true);
    expect(locksToHash(ls(P2PKH + env), H)).toBe(true);
    expect(locksToHash(ls(env + P2PKH + '6a0401020304'), H)).toBe(true);
  });

  test('the owner bytes inside a data push do not count', () => {
    expect(locksToHash(ls(`19${P2PKH}75` + `76a914${'22'.repeat(20)}88ac`), H)).toBe(false);
  });

  test('code after the P2PKH (that could make it spendable by anyone) does not count', () => {
    expect(locksToHash(ls(`${P2PKH}7551`), H)).toBe(false); // OP_DROP OP_1
    expect(locksToHash(ls(`51${P2PKH}`), H)).toBe(false);
  });

  test('a P2PKH hidden in a branch that never runs does not count', () => {
    expect(locksToHash(ls(`0063${P2PKH}6851`), H)).toBe(false);
  });

  test('another hash does not count', () => {
    expect(locksToHash(ls(`76a914${'22'.repeat(20)}88ac`), H)).toBe(false);
  });
});
