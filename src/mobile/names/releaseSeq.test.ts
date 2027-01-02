/** Sending on a name whose record is ahead of what is served: the server's number is used, once. */
import { expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { releaseName } from './paymail';

const setup = (at: unknown, status = 409) => {
  const sent: string[] = [];
  const f = (async (u: string, i?: RequestInit) => {
    if (i?.method !== 'POST') return Response.json({ pubkey: '02' });
    const seq = (JSON.parse(String(i.body)) as { fields: { seq: string } }).fields.seq;
    sent.push(seq);
    return Number(seq) > Number(at)
      ? Response.json({ pending: {} })
      : Response.json({ error: 'seq must go up', seq: at }, { status });
  }) as never;
  const go = () => releaseName(f, new ProtoWallet(PrivateKey.fromRandom()) as never, 'npg', '02'.padEnd(66, 'a'));
  return { sent, go };
};

test('the number the server gives is used, plus one', async () => {
  const s = setup(7);
  expect(await s.go()).toBe(8);
  expect(s.sent).toEqual(['1', '8']);
});

test('any other refusal, or a number no name is near, is not signed for', async () => {
  for (const [at, status] of [
    [7, 403],
    [2 ** 40, 409],
    ['x', 409],
  ] as const) {
    const s = setup(at, status);
    await expect(s.go()).rejects.toThrow('seq must go up');
    expect(s.sent).toEqual(['1']);
  }
});
