import { expect, test } from 'bun:test';
import { MerklePath } from '@bsv/sdk';
import { minedDeep, type DeepDeps } from './minedDeep';

const TX = 'ab'.repeat(32);
const proof = (height = 100, hash = TX) => new MerklePath(height, [[{ offset: 0, hash, txid: true }]]);
const deps = (
  o: { confirmations?: unknown; status?: number; tip?: number; root?: boolean; txid?: string } = {},
): DeepDeps => ({
  fetch: async () => {
    const status = o.status ?? 200;
    return {
      ok: status === 200,
      status,
      json: async () => ({ txid: o.txid ?? TX, confirmations: 'confirmations' in o ? o.confirmations : 2 }),
    };
  },
  tracker: { currentHeight: async () => o.tip ?? 101, isValidRootForHeight: async () => o.root ?? true },
});

test('both sources, and a block on top: yes', async () => {
  expect(await minedDeep(TX, proof(), deps())).toBe(true);
});

test('anything less: no', async () => {
  const no: [string, MerklePath | undefined, DeepDeps][] = [
    ['still waiting', proof(), deps({ confirmations: undefined })],
    ['only one block, says the explorer', proof(), deps({ confirmations: 1 })],
    ['only one block, by the headers', proof(), deps({ tip: 100 })],
    ['the explorer doesn’t know it', proof(), deps({ status: 404 })],
    ['the explorer is busy', proof(), deps({ status: 429 })],
    ['the explorer answers for another payment', proof(), deps({ txid: 'cd'.repeat(32) })],
    ['a count that isn’t a number', proof(), deps({ confirmations: '9' })],
    ['no proof here', undefined, deps()],
    ['the proof is for another payment', proof(100, 'cd'.repeat(32)), deps()],
    ['the proof doesn’t fit the block', proof(), deps({ root: false })],
    [
      'the headers can’t be reached',
      proof(),
      {
        ...deps(),
        tracker: {
          currentHeight: async () => Promise.reject(new Error('off')),
          isValidRootForHeight: async () => true,
        },
      },
    ],
    ['the explorer can’t be reached', proof(), { ...deps(), fetch: async () => Promise.reject(new Error('off')) }],
  ];
  for (const [what, p, d] of no) expect(`${what}: ${await minedDeep(TX, p, d)}`).toBe(`${what}: false`);
});
