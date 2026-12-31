import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * @mnee/ts-sdk is installed with a copy of the SDK of its own (2.1.4). A key or transaction made by one copy is not an
 * `instanceof` the other's class, and such a check then fails without a word. Nothing here loads it (MNEE goes through
 * @1sat/client, on our SDK), so no object can cross. Keep it that way, or pass plain text and bytes only.
 */
test('nothing loads the package that brings its own copy of the SDK', () => {
  const root = join(import.meta.dir, '../..');
  const files = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.name === 'node_modules'
        ? []
        : e.isDirectory()
          ? files(join(d, e.name))
          : /\.(tsx?|m?js|html)$/.test(e.name)
            ? [join(d, e.name)]
            : [],
    );
  const loads = /(?:from|import|require)\s*\(?\s*['"]@mnee\/ts-sdk/;
  const all = ['src', 'site', 'api', 'relay'].flatMap((d) => files(join(root, d)));
  expect(
    all.filter((f) => f !== import.meta.path && loads.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f)),
  ).toEqual([]);
  expect(loads.test("import Mnee from '@mnee/ts-sdk';")).toBe(true);
}, 60_000);
