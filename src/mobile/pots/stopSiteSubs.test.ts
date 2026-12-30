import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { keepGlobals } from '../../testing/stubGlobals';

keepGlobals('localStorage');
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};
const { getSub, makePot, saveSub } = await import('./pots');
const { payDue: withList } = await import('./payDue');
/** Without the list of paid bills: this file is about the rest (paidBills.test.ts has the list). */
const payDue: typeof withList = (deps, now) => withList({ bills: null, ...deps }, now);
const { applyStoppedSites, blockSiteLabel, noteSubscribedSites, siteSubsLine } = await import('./stopSiteSubs');
const { noteStoppedSite, subscribedSiteCount } = await import('../../services/stoppedSites');

const memKv = () => {
  let all: Record<string, unknown> = {};
  return {
    get: async (k: string) => (k in all ? { [k]: all[k] } : {}),
    set: async (o: Record<string, unknown>) => void (all = { ...all, ...o }),
  };
};
const sub = (id: string, origin: string | undefined, start: number, status = 'active') =>
  saveSub({
    id,
    potId: 'pot',
    payee: { name: id, address: '1abc', ...(origin ? { origin } : {}) },
    amount: { value: 5, currency: 'USD' },
    period: 'month',
    start,
    maxCount: null,
    paidCount: 0,
    periodIndex: 0,
    nextDue: start,
    status: status as never,
    mode: 'onOpen',
  });

beforeEach(() => {
  mem.clear();
  makePot('pot', 'Bills');
});

describe('stopping a site stops its subscriptions', () => {
  test('active, low and paused ones are cancelled for good; other sites and standing orders are not', async () => {
    const kv = memKv();
    sub('a', 'https://site.example', 1);
    sub('b', 'https://site.example:8443', 1, 'paused');
    sub('other', 'https://other.example', 1);
    sub('mine', undefined, 1);
    expect(siteSubsLine('site.example')).toBe(' Its 2 subscriptions stop too.');
    expect(siteSubsLine('other.example')).toBe(' Its subscription stops too.');
    expect(siteSubsLine('nobody.example')).toBe('');
    await noteSubscribedSites(kv);
    const label = async (site: string) => blockSiteLabel(await subscribedSiteCount(kv, site));
    expect(await label('site.example')).toBe('Block and stop its subscriptions');
    expect(await label('https://other.example')).toBe('Block and stop its subscription');
    expect(await label('nobody.example')).toBe('Block this site');
    expect(await applyStoppedSites(kv)).toEqual([]);
    await noteStoppedSite(kv, 'https://site.example', 100);
    expect((await applyStoppedSites(kv)).map((s) => s.id).sort()).toEqual(['a', 'b']);
    expect(['a', 'b', 'other', 'mine'].map((id) => getSub(id)?.status)).toEqual([
      'cancelled',
      'cancelled',
      'active',
      'active',
    ]);
    expect(siteSubsLine('site.example')).toBe('');
  });

  test('one approved after that is a new subscription and keeps running', async () => {
    const kv = memKv();
    await noteStoppedSite(kv, 'site.example', 100);
    sub('later', 'https://site.example', 200);
    expect(await applyStoppedSites(kv)).toEqual([]);
    expect(getSub('later')?.status).toBe('active');
  });

  test('two sites stopped at once are both kept', async () => {
    const kv = memKv();
    sub('a', 'https://a.example', 1);
    sub('b', 'https://b.example', 1);
    await Promise.all([noteStoppedSite(kv, 'a.example', 5), noteStoppedSite(kv, 'b.example', 5)]);
    expect(await applyStoppedSites(kv)).toHaveLength(2);
  });

  test('a site stopped while a pay run is on its way is not paid by it', async () => {
    const kv = memKv();
    sub('a', 'https://a.example', 1);
    const signed: string[] = [];
    const run = (endStopped?: () => Promise<boolean>) =>
      payDue(
        {
          bsvUsd: 50,
          spendingPaused: async () => false,
          resolve: async () => {
            await noteStoppedSite(kv, 'a.example', 5); // blocked on its own sheet meanwhile
            return '1abc';
          },
          sign: async (potId) => (signed.push(potId), { rawTx: '00', txid: 'T' }),
          broadcast: async () => undefined,
          ...(endStopped ? { endStopped } : {}),
        },
        1000,
      );
    // Couldn't be read: it waits, and nothing about it changes.
    expect(await run(async () => false)).toMatchObject([{ id: 'a', ok: false }]);
    expect(getSub('a')?.status).toBe('active');
    expect(await run(async () => (await applyStoppedSites(kv), true))).toEqual([]);
    expect(signed).toEqual([]);
    expect(getSub('a')?.status).toBe('cancelled');
    expect(readFileSync(new URL('./potsEngine.ts', import.meta.url), 'utf8')).toContain(
      'endStopped: stopSubsOfStoppedSites',
    );
  });

  test('every way to stop a site leaves the note, and the charger reads it before it pays', () => {
    const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
    const bg = read('../../background.ts');
    const revoke = bg.slice(
      bg.indexOf('const processPermissionsRevokeAll = async'),
      bg.indexOf('[PERMISSIONS_REVOKE_ALL] Error'),
    );
    expect(revoke).toContain('noteStoppedSite(chrome.storage.local, message.originator)');
    const tick = read('./potsEngine.ts');
    expect(tick.indexOf('stopSubsOfStoppedSites()')).toBeGreaterThan(0);
    expect(tick.indexOf('await stopSubsOfStoppedSites()')).toBeLessThan(tick.indexOf('await payDue('));
  });
});
