/** Block, Revoke all and Coin return treat a site as one site on every port, and with or without a trailing dot. */
import { describe, expect, test } from 'bun:test';
import { InMemoryPermissionStore, permissionKeyToString } from '@1sat/wallet';
import { EnvelopeStore, type EnvelopeState } from './envelopes';
import { originatorForOrigin } from './originKey';
import { takePendingFor } from './pairedPromptGuard';
import { hostKey, sameHost } from './permissionSite';
import { BLOCK_SITE_BASKET } from './reservedBaskets';
import { guardRevokedSites } from './revokeGeneration';
import { readSiteBlock, revokeGrantByToken, revokeGrantsKeepingBlock, revokeSiteGrants } from './siteBlockGate';

const ADMIN = 'admin.local';
const SPELLINGS = ['shop.example', 'shop.example:8443', 'https://shop.example:9443', 'SHOP.example.'];
const grant = (originator: string, basket: string) =>
  ({ key: { type: 'basket', originator, basket }, expiry: 0, grantedAt: 1 }) as never;

test('hostKey: one key for every spelling; other hosts and paired channels stay apart', () => {
  for (const s of SPELLINGS) expect(hostKey(s)).toBe('shop.example');
  expect(sameHost('shop.example', 'a.shop.example')).toBe(false);
  expect(sameHost('shop.example', 'shop.example.c61.paired.invalid')).toBe(false);
  expect(sameHost('', '')).toBe(false);
  expect(originatorForOrigin('https://shop.example.').originator).toBe('shop.example');
  expect(originatorForOrigin('https://shop.example.:8443').originator).toBe('shop.example:8443');
});

describe('Block', () => {
  test('a block made from any spelling holds for every other', async () => {
    for (const made of SPELLINGS) {
      const store = new InMemoryPermissionStore();
      await store.putGrant(grant(hostKey(made), BLOCK_SITE_BASKET));
      for (const asks of SPELLINGS) expect(await readSiteBlock(store as never, asks, ADMIN)).toBe('blocked');
      expect(await readSiteBlock(store as never, 'other.example', ADMIN)).toBe('open');
    }
  });

  test('an older block kept with its port still holds there', async () => {
    const store = new InMemoryPermissionStore();
    await store.putGrant(grant('shop.example:8443', BLOCK_SITE_BASKET));
    expect(await readSiteBlock(store as never, 'shop.example:8443', ADMIN)).toBe('blocked');
  });
});

describe('Revoke all', () => {
  const filled = async () => {
    const store = new InMemoryPermissionStore();
    for (const o of ['shop.example', 'shop.example:8443', 'other.example']) await store.putGrant(grant(o, 'notes'));
    await store.putGrant(grant('shop.example', BLOCK_SITE_BASKET));
    return store;
  };
  const left = async (s: InMemoryPermissionStore) =>
    (await s.listGrants()).map((g) => permissionKeyToString(g.key)).sort();

  test('grants on every port go; another site keeps its own', async () => {
    const store = await filled();
    expect(await revokeSiteGrants(store as never, 'shop.example')).toBe(3);
    expect(await left(store)).toEqual(['basket:other.example:notes']);
  });

  test('in block mode only the block is kept', async () => {
    const store = await filled();
    expect(await revokeGrantsKeepingBlock(store as never, 'shop.example:8443')).toBe(2);
    expect(await left(store)).toEqual(['basket:other.example:notes', `basket:shop.example:${BLOCK_SITE_BASKET}`]);
  });

  test('one permission of a site with a port is really removed', async () => {
    const store = await filled();
    const txid = `idb:${permissionKeyToString({ type: 'basket', originator: 'shop.example:8443', basket: 'notes' } as never)}`;
    expect(await revokeGrantByToken(store as never, { txid })).toBe(true);
    expect(await left(store)).not.toContain('basket:shop.example:8443:notes');
    expect((await left(store)).length).toBe(3);
    expect(await revokeGrantByToken(store as never, { txid })).toBe(false);
    expect(await revokeGrantByToken(store as never, { txid: 'ab'.repeat(32) })).toBe(false);
  });

  test('every envelope of the site is returned, another site keeps its own', async () => {
    let saved: EnvelopeState | undefined;
    const store = new EnvelopeStore({
      key: 't',
      load: async () => saved,
      save: async (s) => void (saved = s),
    } as never);
    const env = (originator: string, balanceSats: number) => ({
      originator,
      balanceSats,
      perSpendSats: 1,
      createdAt: 1,
      updatedAt: 1,
      filledSats: balanceSats,
      spentSats: 0,
      history: [],
    });
    saved = {
      envelopes: {
        'shop.example': env('shop.example', 10),
        'shop.example:8443': env('shop.example:8443', 20),
        'other.example': env('other.example', 40),
      },
    };
    expect(await store.closeSite('shop.example')).toBe(30);
    expect(Object.keys(saved?.envelopes ?? {})).toEqual(['other.example']);
    expect(await store.closeSite('shop.example')).toBe(0);
  });

  test('open sheets from every port are taken; others stay', () => {
    const map = new Map(
      ['shop.example', 'shop.example:8443', 'other.example'].map((originator, i) => [
        String(i),
        { request: { originator } },
      ]),
    );
    expect(takePendingFor(map, 'shop.example').map(([id]) => id)).toEqual(['0', '1']);
    expect([...map.keys()]).toEqual(['2']);
  });

  test('an older block kept with its port also stops building and signing', async () => {
    const store = new InMemoryPermissionStore();
    let calls = 0;
    const wallet = {
      createAction: async () => ({ signableTransaction: { reference: `r${++calls}` } }),
      signAction: async () => ({ txid: 'signed' }),
      abortAction: async () => ({ aborted: true }),
    };
    guardRevokedSites(wallet, {
      generations: { get: async () => 0 },
      blocked: async (site) => (await readSiteBlock(store as never, site, ADMIN)) === 'blocked',
      blockedError: () => new Error('blocked'),
      adminOriginator: ADMIN,
      normalize: hostKey,
    });
    const create = wallet.createAction as (...a: unknown[]) => Promise<unknown>;
    const sign = wallet.signAction as (...a: unknown[]) => Promise<unknown>;
    await create({}, 'shop.example:8443');
    await store.putGrant(grant('shop.example:8443', BLOCK_SITE_BASKET));
    await expect(sign({ reference: 'r1' }, 'shop.example:8443')).rejects.toThrow('blocked');
    await expect(create({}, 'shop.example:8443')).rejects.toThrow('blocked');
    expect(calls).toBe(1);
  });

  test('an unsigned action built on another port is stopped', async () => {
    const aborted: string[] = [];
    const wallet = {
      createAction: async () => ({ signableTransaction: { reference: 'r1' } }),
      signAction: async () => ({ txid: 'signed' }),
      abortAction: async (a: { reference: string }) => (aborted.push(a.reference), { aborted: true }),
    };
    const guard = guardRevokedSites(wallet, {
      generations: { get: async () => 0 },
      blocked: async () => false,
      blockedError: () => new Error('blocked'),
      adminOriginator: ADMIN,
      normalize: hostKey,
    });
    await (wallet.createAction as (...a: unknown[]) => Promise<unknown>)({}, 'shop.example:8443');
    expect(await guard.abortPending('shop.example')).toBe(1);
    expect(aborted).toEqual(['r1']);
    await expect(
      (wallet.signAction as (...a: unknown[]) => Promise<unknown>)({ reference: 'r1' }, 'shop.example:8443'),
    ).rejects.toThrow();
  });
});
