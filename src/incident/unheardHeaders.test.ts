/**
 * A payment's proof held against its block's header (services/unheardPayments.ts headerRoots), with the headers client we
 * ship: a lookup that fails must be no answer, never "the block was replaced". No network: its fetch is given.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ChaintracksClient, OneSatServices } from '@1sat/client';
import { cacheBlockHeaders } from '../services/headerPrefetch';
import { headerRoots } from '../services/unheardPayments';

const error = console.error;
beforeAll(() => void (console.error = () => undefined));
afterAll(() => void (console.error = error));

const ROOT = 'ab'.repeat(31) + 'cd';
const header = (root: string) => {
  const h = new Uint8Array(80);
  h.set(Uint8Array.from(root.match(/../g)!.map((x) => parseInt(x, 16))).reverse(), 36);
  return h;
};
const asked: string[] = [];
const client = (answer: () => Response | Promise<Response>) =>
  new ChaintracksClient('https://headers.test', {
    timeout: 50,
    fetch: (async (u: string, i?: RequestInit) => {
      asked.push(u);
      if (/tip/.test(u)) return new Response(JSON.stringify({ height: 999_999, hash: 'a' }));
      return Promise.race([
        answer(),
        new Promise<never>((_, no) => i?.signal?.addEventListener('abort', () => no(new Error('timed out')))),
      ]);
    }) as never,
  });
const roots = (answer: () => Response | Promise<Response>) => headerRoots({ chaintracks: client(answer) });

test('a header that arrives: the same root stands, another was replaced', async () => {
  const at = roots(() => new Response(header(ROOT)));
  expect(await at(ROOT, 900_000)).toBe(true);
  expect(await at('ef'.repeat(32), 900_000)).toBe(false);
  expect(asked.at(-1)).toContain('height=900000&count=1');
});

describe('no answer, so nothing is said about the block', () => {
  for (const code of [500, 429, 404])
    test(`the header route says ${code}`, async () => {
      const answer = () => new Response('{}', { status: code });
      // Why the client's own check can't be used: it says false.
      expect(await client(answer).isValidRootForHeight(ROOT, 900_000)).toBe(false);
      await expect(roots(answer)(ROOT, 900_000)).rejects.toThrow();
    });
  test('no reply', async () => {
    await expect(roots(() => new Promise<Response>(() => undefined))(ROOT, 900_000)).rejects.toThrow();
  });
  for (const [what, body] of [
    ['an empty body', new Uint8Array(0)],
    ['part of a header', header(ROOT).slice(0, 60)],
    ['a page of text', '<html>busy</html>'],
  ] as const)
    test(what, async () => {
      await expect(roots(() => new Response(body))(ROOT, 900_000)).rejects.toThrow();
    });
  test('services without a headers client', async () => {
    await expect(headerRoots({})(ROOT, 900_000)).rejects.toThrow();
  });
});

test('through the wallet’s own services: read again each time, not from the headers it keeps', async () => {
  const services = new OneSatServices('main');
  let root = ROOT;
  services.chaintracks = client(() => new Response(header(root))) as never;
  cacheBlockHeaders(services);
  await services.getHeaderForHeight(900_000); // kept from now on
  root = 'ef'.repeat(32);
  expect(await headerRoots(services)(ROOT, 900_000)).toBe(false);
});
