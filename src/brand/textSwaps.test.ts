import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BCORP_TEXT, EXTENSION_TEXT } from '../../vite.brand';
import { MOBILE_TEXT } from '../../vite.config.mobile';

/**
 * The builds reword some sources by exact text and stop when a text is gone. Unit tests never run a build, so a
 * reworded sentence used to show up only there: this checks every text against its file.
 */
const ROOT = join(import.meta.dir, '../..');
type Table = Record<string, [string, string][]>;

const missing = (table: Table, before: Table = {}): string[] => {
  const code = new Map<string, string>();
  const out: string[] = [];
  const run = (t: Table, report: boolean) => {
    for (const [key, swaps] of Object.entries(t)) {
      const file = key.split('#')[0];
      if (!code.has(file)) {
        if (!existsSync(join(ROOT, file))) {
          if (report) out.push(`${file}: no such file`);
          continue;
        }
        code.set(file, readFileSync(join(ROOT, file), 'utf8'));
      }
      for (const [from, to] of swaps) {
        const now = code.get(file)!;
        if (report && !now.includes(from)) out.push(`${file}: "${from.slice(0, 80)}"`);
        code.set(file, now.split(from).join(to));
      }
    }
  };
  run(before, false);
  run(table, true);
  return out;
};

describe('build-time wording swaps still match their files', () => {
  test('every edition', () => expect(missing(BCORP_TEXT)).toEqual([]));
  test('the extension', () => expect(missing(EXTENSION_TEXT, BCORP_TEXT)).toEqual([]));
  test('phones and web', () => expect(missing(MOBILE_TEXT, BCORP_TEXT)).toEqual([]));
  test('a missing text is reported', () =>
    expect(missing({ 'package.json': [['no such text here', 'x']] })).toHaveLength(1));
});
