import { beforeEach, describe, expect, test } from 'bun:test';
import {
  FeaturePausedError,
  PAUSED_MESSAGE,
  STATUS_TTL,
  STATUS_UNKNOWN_MESSAGE,
  UNREAD_RETRY_MS,
  assertNotPaused,
  getPaused,
  guardSpending,
  isPaused,
  parseStatus,
  pauseState,
  resetKillSwitchCache,
  spendingPausedStrict,
} from './killSwitch';

const res = (body: unknown, ok = true) => Promise.resolve({ ok, json: async () => body } as Response);

describe('parseStatus', () => {
  test('plain names pause that feature', () => {
    expect([...parseStatus({ paused: ['spending'] }, '5.2.39')]).toEqual(['spending']);
  });
  test('versions limit an entry to those versions', () => {
    const raw = { paused: [{ feature: 'passkeyCreate', versions: ['5.2.38'] }] };
    expect(parseStatus(raw, '5.2.39').size).toBe(0);
    expect(parseStatus(raw, '5.2.38').has('passkeyCreate')).toBe(true);
  });
  test('an unknown running version matches (pause too much, not too little)', () => {
    expect(parseStatus({ paused: [{ feature: 'spending', versions: ['5.2.38'] }] }, null).has('spending')).toBe(true);
  });
  test('only listed features count; recovery can never be paused', () => {
    const raw = { paused: ['showSeed', 'restore', 'unlock', 'passkeyRestore', { feature: 'backup' }, 42, null] };
    expect(parseStatus(raw, '5.2.39').size).toBe(0);
  });
  test('junk gives nothing paused', () => {
    for (const raw of [null, 'x', {}, { paused: 'spending' }]) expect(parseStatus(raw, '5.2.39').size).toBe(0);
  });
});

describe('getPaused', () => {
  beforeEach(resetKillSwitchCache);
  test('fails open on a network error or a bad status', async () => {
    expect((await getPaused(() => Promise.reject(new Error('offline')), 1)).size).toBe(0);
    resetKillSwitchCache();
    expect((await getPaused(() => res({ paused: ['spending'] }, false), 1)).size).toBe(0);
  });
  test('caches for STATUS_TTL, then refetches', async () => {
    let calls = 0;
    const f = () => (calls++, res({ paused: ['spending'] }));
    expect((await getPaused(f, 1000)).has('spending')).toBe(true);
    await getPaused(f, 1000 + STATUS_TTL - 1);
    expect(calls).toBe(1);
    await getPaused(f, 1000 + STATUS_TTL);
    expect(calls).toBe(2);
  });
});

describe('guardSpending', () => {
  test('createAction and signAction refuse while paused; other methods still work', async () => {
    const wallet = {
      createAction: async () => 'created',
      signAction: async () => 'signed',
      listOutputs: async () => 'listed',
    };
    const g = guardSpending(wallet, async () => {
      throw new FeaturePausedError('spending');
    });
    await expect(g.createAction()).rejects.toThrow(PAUSED_MESSAGE);
    await expect(g.signAction()).rejects.toThrow(PAUSED_MESSAGE);
    expect(await g.listOutputs()).toBe('listed');
  });
  test('passes arguments and this through when not paused', async () => {
    const wallet = {
      tag: 'w',
      async createAction(this: { tag: string }, args: { n: number }, originator?: string) {
        return `${this.tag}:${args.n}:${originator}`;
      },
    };
    const g = guardSpending(wallet, async () => {});
    expect(await g.createAction({ n: 3 }, 'admin')).toBe('w:3:admin');
  });
  test('b-Aware 25 Oct: a tx-digest signature (hashToDirectlySign) is refused while paused; plain signing is not', async () => {
    let paused = false;
    const wallet = {
      createSignature: async (a: { hashToDirectlySign?: number[] }) => (a.hashToDirectlySign ? 'tx' : 'msg'),
    };
    const g = guardSpending(wallet, async () => {
      if (paused) throw new FeaturePausedError('spending');
    });
    expect(await g.createSignature({ hashToDirectlySign: [1] })).toBe('tx');
    paused = true; // switched on after the flow started
    await expect(g.createSignature({ hashToDirectlySign: [1] })).rejects.toThrow(PAUSED_MESSAGE);
    expect(await g.createSignature({})).toBe('msg'); // sign-in and message signatures are not payments
  });
});

/**
 * CTO audit, 16 Dec 2026: the switch failed open, so a status file that could not be read let payments through while
 * spending was meant to be paused. Spending callers now treat "could not read" as paused; other features do not.
 */
describe('spending fails closed when the status cannot be read', () => {
  beforeEach(resetKillSwitchCache);
  const offline = () => Promise.reject(new Error('offline'));
  const running = () => res({ paused: [] });

  test('unreadable: spending reads unknown and counts as paused; passkeyCreate stays open', async () => {
    expect(await pauseState('spending', offline, 1)).toBe('unknown');
    expect(await isPaused('spending', offline, 1)).toBe(true);
    expect(await spendingPausedStrict(offline, 1)).toBe(true);
    expect(await isPaused('passkeyCreate', offline, 1)).toBe(false);
    await expect(assertNotPaused('passkeyCreate', offline, 1)).resolves.toBeUndefined();
    // getPaused itself is unchanged (it lists what the file pauses: nothing it could read).
    expect((await getPaused(offline, 1)).size).toBe(0);
  });

  test('a bad answer (not ok) counts as unreadable too', async () => {
    expect(await spendingPausedStrict(() => res({ paused: [] }, false), 1)).toBe(true);
  });

  test('assertNotPaused says the status could not be read, not that spending is paused', async () => {
    const err = await assertNotPaused('spending', offline, 1).catch((e) => e);
    expect(err).toBeInstanceOf(FeaturePausedError);
    expect(err.unknown).toBe(true);
    expect(err.message).toBe(STATUS_UNKNOWN_MESSAGE);
    resetKillSwitchCache();
    const paused = await assertNotPaused('spending', () => res({ paused: ['spending'] }), 1).catch((e) => e);
    expect(paused.unknown).toBe(false);
    expect(paused.message).toBe(PAUSED_MESSAGE);
  });

  test('read and running: nothing is refused', async () => {
    expect(await pauseState('spending', running, 1)).toBe('running');
    expect(await isPaused('spending', running, 1)).toBe(false);
    await expect(assertNotPaused('spending', running, 1)).resolves.toBeUndefined();
  });

  test('a failed read is asked again after UNREAD_RETRY_MS (not held for STATUS_TTL)', async () => {
    let calls = 0;
    let up = false;
    const f = () => (calls++, up ? running() : offline());
    expect(await spendingPausedStrict(f, 1000)).toBe(true);
    up = true;
    expect(await spendingPausedStrict(f, 1000 + UNREAD_RETRY_MS - 1)).toBe(true);
    expect(calls).toBe(1);
    expect(await spendingPausedStrict(f, 1000 + UNREAD_RETRY_MS)).toBe(false);
    expect(calls).toBe(2);
    expect(UNREAD_RETRY_MS).toBeLessThan(STATUS_TTL);
  });

  test('the default guard (every wallet payment) refuses when the status cannot be read', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    try {
      let created = 0;
      const g = guardSpending({
        createAction: async () => created++,
        signAction: async () => created++,
        listOutputs: async () => 'listed',
      });
      await expect(g.createAction()).rejects.toThrow(STATUS_UNKNOWN_MESSAGE);
      await expect(g.signAction()).rejects.toThrow(STATUS_UNKNOWN_MESSAGE);
      expect(await g.listOutputs()).toBe('listed');
      expect(created).toBe(0);
      // The default callers (agent trades, paired agents, pot payments) use the same strict check.
      expect(await spendingPausedStrict()).toBe(true);
      expect(await isPaused('passkeyCreate')).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      resetKillSwitchCache();
    }
  });
});
