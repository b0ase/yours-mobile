import { expect, test } from 'bun:test';
import { cachedMeta, resolveMeta } from './resolveMeta';

const op = (c: string) => `${c.repeat(64)}_0`;
const row = (outpoint: string, map: unknown) => ({
  outpoint,
  origin: { outpoint, data: { insc: { file: { type: 'image/png' } }, map } },
});

test("an item's own record says whether it is adult, looked up once", async () => {
  const asked: string[][] = [];
  const rows = [
    row(op('a'), { name: 'Sunset', subTypeData: { nsfw: true } }),
    row(op('b'), { name: 'Sunset', description: 'hentai' }),
    row(op('c'), { name: { odd: 1 } }),
    row(op('d'), undefined),
  ];
  const f = (async (_u: string, init: { body: string }) => {
    asked.push(JSON.parse(init.body) as string[]);
    return Response.json(rows);
  }) as unknown as typeof fetch;
  const all = ['a', 'b', 'c', 'd'].map(op);
  expect(await resolveMeta(all, f)).toBe(4);
  expect(all.map((o) => cachedMeta(o)?.adult)).toEqual([true, true, false, false]);
  expect(cachedMeta(op('c'))?.name).toBeUndefined();
  expect(await resolveMeta(all, f)).toBe(0);
  expect(asked).toHaveLength(1);
});
