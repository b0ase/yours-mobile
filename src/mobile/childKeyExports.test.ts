// Guard: shipped modules never hand out a BRC-42 child PRIVATE key. A child private key plus its tweak gives the root
// by subtraction, and the counterparty knows the tweak (for 'anyone' it is public). Test helpers that do return one
// live in src/testing/childKeys.ts, which shipped code must not import.
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { PrivateKey } from '@bsv/sdk';
import * as dealLock from './deals/dealLock';
import * as issuer from './issuer/issuer';
import * as presign from './presign';
import * as presignKeys from './presign/keys';
import * as iconOverride from './tokens/iconOverride';

const SRC = join(import.meta.dir, '..');
const isTestOnly = (rel: string) =>
  rel.startsWith('testing/') || /\.test\.tsx?$/.test(rel) || /\.fixture\.tsx?$/.test(rel);
const shippedFiles = (sub: string) =>
  (readdirSync(join(SRC, sub), { recursive: true }) as string[])
    .map((f) => join(sub, f))
    .filter((rel) => /\.tsx?$/.test(rel) && !isTestOnly(rel));

const holdsPrivateKey = (v: unknown, seen = new Set<unknown>()): boolean => {
  if (v instanceof PrivateKey) return true;
  if (!v || typeof v !== 'object' || seen.has(v)) return false;
  seen.add(v);
  return Object.values(v).some((x) => holdsPrivateKey(x, seen));
};

describe('no shipped export returns a child private key', () => {
  test('the test-only helpers are not exported by the production modules', () => {
    const removed: [object, string][] = [
      [presignKeys, 'payerSlotKeys'],
      [presignKeys, 'serviceSlotKeys'],
      [presign, 'payerSlotKeys'],
      [presign, 'serviceSlotKeys'],
      [issuer, 'issuerSigningPrivateKey'],
      [iconOverride, 'iconSigningPrivateKey'],
      [dealLock, 'dealKeys'],
    ];
    for (const [mod, name] of removed) expect({ name, exported: name in mod }).toEqual({ name, exported: false });
  });

  test('the public-key helpers for these protocols return public values only', () => {
    const root = PrivateKey.fromRandom();
    const other = PrivateKey.fromRandom().toPublicKey().toString();
    const ref = 'deal-2026-12-05.0001';
    const results = [
      dealLock.dealPubKeys(root, ref, other),
      dealLock.dealCounterpartyOf(root, ref, dealLock.dealPubKeys(root, ref, other).ownPub, [other]),
      dealLock.dealBeaconPubKey(root, 0),
      issuer.issuerSigningKey(other),
      iconOverride.iconSigningKey(other),
    ];
    for (const r of results) expect(holdsPrivateKey(r)).toBe(false);
  });

  test('in src/mobile, every derivePrivateKey result is turned into a public key on the spot', () => {
    const offenders: string[] = [];
    for (const rel of shippedFiles('mobile')) {
      const text = readFileSync(join(SRC, rel), 'utf8');
      // The call (one level of nested parentheses in its arguments) and the method chained onto its result.
      for (const m of text.matchAll(/\.derivePrivateKey\((?:[^()]|\([^()]*\))*\)(\s*\.\w+)?/g)) {
        if ((m[1] ?? '').trim() !== '.toPublicKey') offenders.push(`${rel}: ${m[0].slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('shipped code does not import the test-only key helpers', () => {
    const offenders = shippedFiles('.').filter((rel) =>
      /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"][^'"]*testing\/childKeys(?:\.ts)?['"]/.test(
        readFileSync(join(SRC, rel), 'utf8'),
      ),
    );
    expect(offenders).toEqual([]);
  });
});
