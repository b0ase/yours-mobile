import { describe, expect, mock, test } from 'bun:test';
import { runSiteRead, SiteReadMemory, type SiteReadDeps } from './siteRead';

/** The flow behind getBalanceSummary, getCollectiblesSummary, listOutputs('1sat'), proveCollectible and getMail. */
const SITE = 'app.example';
const setup = (over: Partial<SiteReadDeps<string>> = {}, cacheMs = 1000) => {
  const now = { t: 0, locked: false, blocked: false, granted: true, account: 'one', session: 0 };
  let release: (v: string) => void = () => undefined;
  const read = mock(() => new Promise<string>((r) => (release = r)));
  const deps: SiteReadDeps<string> = {
    locked: async () => now.locked,
    account: () => now.account,
    session: () => now.session,
    blocked: async () => now.blocked,
    granted: async () => now.granted,
    grant: async () => void (now.granted = true),
    denied: async () => false,
    noteDenied: async () => undefined,
    ask: async () => ({}),
    read,
    now: () => now.t,
    ...over,
  };
  const memory = new SiteReadMemory<string>(cacheMs);
  const call = () => runSiteRead(SITE, deps, 'bWalletX', memory, (v) => v);
  const begun = async (n = 1) => {
    while (read.mock.calls.length < n) await Promise.resolve();
  };
  return { now, read, memory, call, begun, deps, done: (v = 'secret') => release(v) };
};

describe('what changes while the wallet is being read', () => {
  const cases: [string, (n: ReturnType<typeof setup>['now']) => void, string][] = [
    ['locked', (n) => void (n.locked = true), 'LOCKED'],
    ['blocked', (n) => void (n.blocked = true), 'ERR_PERMISSION_DENIED'],
    ['disconnected', (n) => void (n.granted = false), 'ERR_PERMISSION_DENIED'],
    ['another account', (n) => void (n.account = 'two'), 'ACCOUNT_CHANGED'],
    ['away and back again', (n) => void n.session++, 'ACCOUNT_CHANGED'],
  ];
  for (const [what, change, code] of cases)
    test(`${what}: nothing is answered, and nothing is kept`, async () => {
      const s = setup();
      const r = s.call();
      await s.begun();
      change(s.now);
      s.done();
      expect(await r).toMatchObject({ success: false, code });
      Object.assign(s.now, { locked: false, blocked: false, granted: true, account: 'one' });
      const again = s.call();
      await s.begun(2);
      s.done('new');
      expect(await again).toEqual({ success: true, data: 'new' });
    });

  test('locked at the last moment, after the lock was looked at: LOCKED too', async () => {
    let looks = 0;
    const s = setup({
      read: async () => 'secret',
      locked: async () => s.now.session > 0,
      granted: async () => {
        if (++looks === 2) s.now.session++;
        return true;
      },
    });
    expect(await s.call()).toMatchObject({ success: false, code: 'LOCKED' });
  });

  test('a read that fails because the wallet closed says LOCKED', async () => {
    const s = setup({
      read: async () => {
        s.now.locked = true;
        throw new Error('storage closed');
      },
    });
    expect(await s.call()).toMatchObject({ success: false, code: 'LOCKED' });
  });

  test('Disconnect, then Connect again, during the read: the old read is not answered and does not fill the cache', async () => {
    const s = setup();
    const old = s.call();
    await s.begun();
    s.memory.forget(SITE);
    const releaseOld = s.done;
    const first = s.read.mock.results[0].value as Promise<string>;
    const newer = s.call(); // granted again: its own read
    releaseOld(); // resolves whichever began last once the second has begun, so finish them in turn
    await first.catch(() => undefined);
    expect(await old).toMatchObject({ success: false, code: 'ERR_PERMISSION_DENIED' });
    await s.begun(2);
    s.done('new');
    expect(await newer).toEqual({ success: true, data: 'new' });
    expect(await s.call()).toEqual({ success: true, data: 'new' });
    expect(s.read).toHaveBeenCalledTimes(2);
  });

  test('the part made for one call is checked after, too', async () => {
    const s = setup({ read: async () => 'box' });
    const r = await runSiteRead(
      SITE,
      s.deps,
      'bWalletX',
      s.memory,
      (v) => v,
      async () => {
        s.now.locked = true;
        return 'page';
      },
    );
    expect(r).toMatchObject({ success: false, code: 'LOCKED' });
  });
});

describe('one read for calls that come together', () => {
  test('shared, and kept from the end of the read', async () => {
    const s = setup();
    const both = [s.call(), s.call()];
    await s.begun();
    s.now.t = 5000; // a slow read
    s.done();
    expect(await Promise.all(both)).toEqual([
      { success: true, data: 'secret' },
      { success: true, data: 'secret' },
    ]);
    s.now.t = 5900;
    expect(await s.call()).toEqual({ success: true, data: 'secret' });
    expect(s.read).toHaveBeenCalledTimes(1);
    s.now.t = 6001;
    const later = s.call();
    await s.begun(2);
    s.done('new');
    expect(await later).toEqual({ success: true, data: 'new' });
  });

  test('never for a call with no cache: each signs its own challenge', async () => {
    let n = 0;
    const s = setup({ read: async () => `signed ${++n}` }, 0);
    const [a, b] = await Promise.all([s.call(), s.call()]);
    expect(a).not.toEqual(b);
  });

  test('a failed read is not kept', async () => {
    let bad = true;
    const s = setup({
      read: async () => {
        if (bad) throw new Error('offline');
        return 'ok';
      },
    });
    expect(await s.call()).toMatchObject({ success: false, code: 'ERROR' });
    bad = false;
    expect(await s.call()).toEqual({ success: true, data: 'ok' });
  });
});
