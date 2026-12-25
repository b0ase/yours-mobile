/**
 * b-Aware 961 (15 Dec 2026): blocking a site from the sheet revoked its grants but left its open envelope (and the
 * other per-site records Revoke All clears). Block runs Revoke All.
 *
 * CTO audit, 16 Dec 2026: Block used to run Revoke All FIRST and write the block after, so the site was unblocked in
 * between and an action it had built could still be signed. Block is now Revoke All in block mode: the revoke
 * generation, then the block, then the grants (the block kept), then the envelope, then the site's unsigned actions.
 * Checked here by running it (runSiteRevoke over real stores), not by reading the order of lines in background.ts.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { InMemoryPermissionStore, normalizeOriginator } from '@1sat/wallet';
import { EnvelopeStore, type EnvelopeState } from './envelopes';
import { RevokeGenerations, runSiteRevoke, type RevokeRecord } from './revokeGeneration';
import { readSiteBlock, revokeGrantsKeepingBlock } from './siteBlockGate';
import { BLOCK_SITE_BASKET } from './reservedBaskets';

const ADMIN = 'admin.bwalletx.test';
const SITE = 'https://arcade.example';
const KEY = normalizeOriginator(SITE);

test('Block: generation, block, grants (block kept), envelope, then the pending actions; the site stays blocked', async () => {
  const order: string[] = [];
  let envData: unknown;
  const envelopes = new EnvelopeStore({
    load: async () => envData,
    save: async (s: EnvelopeState) => {
      if (!Object.keys(s.envelopes).length) order.push('envelope');
      envData = JSON.parse(JSON.stringify(s));
    },
  });
  await envelopes.fill(KEY, 10_000);
  const store = new InMemoryPermissionStore();
  await store.putGrant({
    key: { type: 'basket', originator: KEY, basket: 'tickets' },
    expiry: 0,
    grantedAt: 1,
  } as never);
  const gens = new RevokeGenerations({ load: async () => undefined, save: async () => void order.push('generation') });
  const put = store.putGrant.bind(store);
  const del = store.deleteGrant.bind(store);
  store.putGrant = async (g) => (order.push(`put ${(g.key as { basket?: string }).basket}`), put(g));
  store.deleteGrant = async (k) => (order.push(`delete ${(k as { basket?: string }).basket}`), del(k));
  const records: RevokeRecord[] = [];

  const failed = await runSiteRevoke({
    kind: 'block',
    bump: () => gens.bump(KEY),
    first: [
      [
        'block',
        () =>
          store.putGrant({
            key: { type: 'basket', originator: KEY, basket: BLOCK_SITE_BASKET },
            expiry: 0,
            grantedAt: 2,
          } as never),
      ],
    ],
    steps: [
      ['site grants', () => revokeGrantsKeepingBlock(store as never, SITE)],
      ['envelope', () => envelopes.close(KEY)],
    ],
    abortPending: async () => void order.push('pending actions'),
    record: (r) => void records.push(r),
  });

  expect(failed).toEqual([]);
  expect(order).toEqual(['generation', `put ${BLOCK_SITE_BASKET}`, 'delete tickets', 'envelope', 'pending actions']);
  expect(await envelopes.get(KEY)).toBeUndefined();
  expect(await readSiteBlock(store, SITE, ADMIN)).toBe('blocked');
  expect((await store.listGrants({ originator: KEY })).map((g) => (g.key as { basket?: string }).basket)).toEqual([
    BLOCK_SITE_BASKET,
  ]);
  expect(records[0].kind).toBe('block');
  expect(records[0].effectiveAt).toBeGreaterThanOrEqual(records[0].requestedAt);
});

test('background.ts: Block is Revoke All in block mode, and Revoke All still closes the envelope', () => {
  const background = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
  const i = background.indexOf('const blockSite = async () => {');
  expect(i).toBeGreaterThan(-1);
  const s = background.slice(i, background.indexOf('\n    };', i));
  expect(s).toContain('await processPermissionsRevokeAll({ originator: bundle.originator, block: true }');
  // No second write of the block after the revoke (it is the `first` step inside it).
  expect(s).not.toContain('BLOCK_SITE_BASKET');
  const r = background.slice(background.indexOf('const processPermissionsRevokeAll'));
  const revokeAll = r.slice(0, r.indexOf('// PERMISSION RESPONSE HANDLER'));
  expect(revokeAll).toContain("['envelope', () => accountContext?.envelopes.closeSite(site)]");
  expect(revokeAll).toContain('basket: BLOCK_SITE_BASKET');
});
