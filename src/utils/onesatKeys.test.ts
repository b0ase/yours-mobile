import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { KeyDeriver, PrivateKey } from '@bsv/sdk';
import * as actions from '@1sat/actions';
import * as types from '@1sat/types';
import { ONESAT_PROTOCOL, P1SAT_PROTOCOL } from './onesatKeys';

const SRC = join(import.meta.dir, '..');
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : [],
  );
/** Names a file takes from a 1Sat package, or reads off a whole-package import. */
const takesTheirs = (text: string): boolean =>
  [...text.matchAll(/(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]@1sat\/[^'"]+['"]/g)].some((m) =>
    /\b(?:ONESAT|P1SAT)_PROTOCOL\b/.test(m[1].replace(/\bLEGACY_ONESAT_PROTOCOL\b/g, '')),
  ) || /[\w)]\s*\.\s*(?:ONESAT|P1SAT)_PROTOCOL\b/.test(text);

describe("the wallet's own 1Sat key family", () => {
  test("is level 0, 'onesat', whatever a library's default is", () => {
    expect(ONESAT_PROTOCOL).toEqual([0, 'onesat']);
    expect(P1SAT_PROTOCOL).toBe(ONESAT_PROTOCOL);
  });

  test('gives the same key for a made-up wallet as it always has', () => {
    const kd = new KeyDeriver(PrivateKey.fromHex('11'.repeat(32)));
    const key = (id: string) => kd.derivePublicKey(ONESAT_PROTOCOL, id, 'self', true).toAddress();
    expect([key('1sat 0'), key('lock')]).toEqual([
      '1Le5K937k2j9KNVH6SVTBuc9FyYhwWVjZ5',
      '14QWzba9vMuuyu1Hsicat2p2xtscm1p7aX',
    ]);
  });

  test('no file takes the constant from a 1Sat package', () => {
    const bad = files(SRC).filter((f) => f !== import.meta.path && takesTheirs(readFileSync(f, 'utf8')));
    expect(bad.map((f) => relative(SRC, f))).toEqual([]);
    // The check itself sees each way of taking it, and leaves the older family alone.
    expect(takesTheirs("import {\n  listLocks,\n  P1SAT_PROTOCOL,\n} from '@1sat/actions';")).toBe(true);
    expect(takesTheirs("import { ONESAT_PROTOCOL as P } from '@1sat/types';")).toBe(true);
    expect(takesTheirs('const p = types.ONESAT_PROTOCOL;')).toBe(true);
    expect(takesTheirs("import { LEGACY_ONESAT_PROTOCOL } from '@1sat/types';")).toBe(false);
    expect(takesTheirs("import { ONESAT_PROTOCOL } from './onesatKeys';")).toBe(false);
  }, 60_000);

  test('the installed libraries still use the same family inside their own actions (a change here needs a plan, not a bump)', () => {
    for (const lib of [actions, types] as { ONESAT_PROTOCOL?: unknown; P1SAT_PROTOCOL?: unknown }[]) {
      expect(lib.ONESAT_PROTOCOL).toEqual([0, 'onesat']);
      expect(lib.P1SAT_PROTOCOL).toEqual([0, 'onesat']);
    }
  });
});
