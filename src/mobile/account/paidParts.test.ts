import { expect, test } from 'bun:test';
import { paidParts, partKey } from './paidParts';
import {
  clearUnfinishedRun,
  loadUnfinishedRun,
  resumeInput,
  saveUnfinishedRun,
  type UnfinishedRun,
} from '../mint/unfinishedRun';
import { mintNumberedRun, NumberedRunStopped, type NumberedDeps } from '../mint/numberedRun';
import { publishedSoFar } from '../media/releases/AddReleasePage';
import { ACCOUNT_CHANGED_MESSAGE } from '../../services/pageAccount';
import { paymentRunningFrom, trackPayments } from '../../services/keepOpen';

const memory = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};

test('parts already paid for are found again by the same account only, until the job is done', () => {
  const s = memory();
  const k = partKey(new Uint8Array([1, 2]), 'audio/mpeg', 'One');
  expect(partKey(new Uint8Array([1, 2]), 'audio/mpeg', 'Two')).not.toBe(k);
  paidParts('release', 'A', s).add(k, 'x_0');
  expect(paidParts('release', 'A', s).get(k)).toBe('x_0');
  expect(paidParts('release', 'B', s).get(k)).toBeUndefined();
  paidParts('release', 'A', s).done([k]);
  expect(paidParts('release', 'A', s).get(k)).toBeUndefined();
});

test('a numbered run stopped by a switch says what is minted, and is finished after a reload without the file', async () => {
  const master = 'ab'.repeat(32);
  const calls: { map?: Record<string, string> }[] = [];
  const deps = (from: number): NumberedDeps => ({
    inscribe: {
      execute: (async (_c: unknown, input: { map?: Record<string, string> }) => {
        calls.push(input);
        return calls.length > from ? { error: ACCOUNT_CHANGED_MESSAGE } : { txid: master };
      }) as never,
    },
    sign: (ctx) => ctx,
    aip: async (_c, x) => x,
    signer: async () => '1signer',
  });
  const ctx = { wallet: { createAction: async () => ({}), getPublicKey: async () => ({ publicKey: '' }) } } as never;
  const cover = { base64Content: 'AAAA', contentType: 'image/jpeg' };
  const stopped = await mintNumberedRun(
    ctx,
    {
      base64Content: 'BBBB',
      contentType: 'image/png',
      title: 'Sun',
      description: '',
      map: { app: 'bWallet' },
      copyCover: cover,
      editions: 200,
      feeSats: 0,
    },
    deps(2),
  ).catch((e: unknown) => e as NumberedRunStopped);
  expect(stopped).toBeInstanceOf(NumberedRunStopped);
  const e = stopped as NumberedRunStopped;
  expect(e.message).toContain(`Copies 1 to ${e.next - 1} are minted; ${e.next} to 200 are not`);

  const s = memory();
  const run: UnfinishedRun = {
    masterId: e.masterId,
    from: e.next,
    editions: 200,
    title: 'Sun',
    app: 'bWallet',
    copyCover: cover,
  };
  saveUnfinishedRun('A', run, s);
  expect(loadUnfinishedRun('B', s)).toBeNull();
  const left = loadUnfinishedRun('A', s)!;
  expect(left).toEqual(run);
  calls.length = 0;
  const done = await mintNumberedRun(ctx, resumeInput(left), deps(99));
  expect(done.masterId).toBe(e.masterId);
  // no second master, and the first copy minted is the first one missing
  expect(calls[0].map?.edition).toBe(`${e.next}/200`);
  clearUnfinishedRun('A', 'other', s);
  expect(loadUnfinishedRun('A', s)).not.toBeNull();
  clearUnfinishedRun('A', e.masterId, s);
  expect(loadUnfinishedRun('A', s)).toBeNull();
});

test('a release that stopped names its tracks', () => {
  expect(publishedSoFar(2, 5)).toContain('Tracks 1 to 2 are published; tracks 3 to 5 and the release are not.');
  expect(publishedSoFar(5, 5)).toContain('Tracks 1 to 5 are published; the release is not.');
  expect(publishedSoFar(0, 5)).toBe('Nothing was published.');
});

test('the card waits for a payment begun before the switch, not for later ones', async () => {
  const ends: (() => void)[] = [];
  let now = 1000;
  const w = trackPayments({ createAction: () => new Promise<void>((ok) => ends.push(ok)) }, () => now);
  const first = w.createAction();
  expect(paymentRunningFrom(1500, 1500)).toBe(true);
  now = 2000;
  const later = w.createAction();
  ends[0]();
  await first;
  expect(paymentRunningFrom(1500, 2500)).toBe(true); // its note, for a moment
  expect(paymentRunningFrom(1500, 9000)).toBe(false); // though the later one still runs
  ends[1]();
  await later;
  expect(paymentRunningFrom(1500, 2500)).toBe(false);
});
