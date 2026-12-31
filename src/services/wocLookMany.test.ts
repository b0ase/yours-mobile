import { expect, test } from 'bun:test';
import { WOC_LOOK_MAX, wocLookMany } from './seedChange';

const id = (n: number) => n.toString(16).padStart(64, '0');
const op = (n: number) => `${id(n)}.0`;
const row = (n: number, more: object = {}) => ({ utxo: { txid: id(n), vout: 0 }, error: '', ...more });
const lookup = (answers: (() => Response)[]) => {
  const sent: { utxos: unknown[] }[] = [];
  const look = wocLookMany({
    fetch: (async (_: string, i: RequestInit) => {
      sent.push(JSON.parse(String(i.body)));
      return answers[Math.min(sent.length, answers.length) - 1]();
    }) as never,
    sleep: async () => undefined,
  } as never);
  return { look, sent };
};

// The shapes WhatsOnChain gives, checked against it on 30 Dec 2026, a spend not yet in a block included.
test('each coin by its own row: unspent, spent (in a block or not yet), never seen; no row or an error is no answer', async () => {
  const { look } = lookup([
    () =>
      Response.json([
        row(3, { spentIn: { txid: id(3), vin: 0, status: 'Unknown UTXO' } }),
        row(1),
        row(2, { spentIn: { txid: id(9), vin: 1, status: 'unconfirmed' } }),
        row(4, { spentIn: { txid: id(8), vin: 0, status: 'confirmed' } }),
        row(5, { error: 'try later' }),
        row(77),
      ]),
  ]);
  expect(await look([1, 2, 3, 4, 5, 6].map(op))).toEqual(
    new Map<string, never>([
      [op(3), { state: 'unknown' }],
      [op(1), { state: 'unspent' }],
      [op(2), { state: 'spent', by: id(9), confirmed: false }],
      [op(4), { state: 'spent', by: id(8), confirmed: true }],
    ] as never),
  );
});

test('one coin given two different answers has none; the same answer twice is one', async () => {
  const { look } = lookup([
    () =>
      Response.json([
        row(1),
        row(1, { spentIn: { txid: id(9), vin: 0, status: 'confirmed' } }),
        row(2),
        row(2),
        row(3),
      ]),
  ]);
  expect([...(await look([1, 2, 3].map(op))).keys()]).toEqual([op(2), op(3)]);
});

test('a rate limit is waited out, and a page that is no answer says nothing', async () => {
  const slow = lookup([() => new Response('<html>429</html>', { status: 429 }), () => Response.json([row(1)])]);
  expect(await slow.look([op(1)])).toEqual(new Map([[op(1), { state: 'unspent' as const }]]));
  expect(slow.sent.length).toBe(2);
  for (const bad of [() => new Response('<html>'), () => Response.json({ error: 'x' }), () => Response.json(null)])
    expect((await lookup([bad]).look([op(1)])).size).toBe(0);
});

test('never more than it takes in one request', async () => {
  const { look, sent } = lookup([() => Response.json([])]);
  await look(Array.from({ length: 50 }, (_, i) => op(i + 1)));
  expect(sent[0].utxos.length).toBe(WOC_LOOK_MAX);
});
