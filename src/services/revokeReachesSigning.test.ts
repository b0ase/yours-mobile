/**
 * CTO audit, 16 Dec 2026: Revoke All, Block and Coin return did not reach signing. A site could build an action with
 * signAndProcess:false, the user revoke or block it, and the site then sign the action it had built before.
 *
 * Real pieces as initWallet wires them (LocalWalletPermissionsManager, guardEnvelopes, the spend ledger, the error
 * and labels guards, and guardRevokedSites outermost), over a fake base wallet that, like real storage, refuses to
 * sign an aborted action. The revokes run through runSiteRevoke in the order background.ts uses.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Beef, MerklePath, P2PKH, PrivateKey, Script, Transaction } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager, normalizeOriginator } from '@1sat/wallet';
import {
  ENVELOPE_GONE_REASON,
  ENVELOPE_UNREAD_REASON,
  EnvelopeStore,
  guardEnvelopes,
  type EnvelopeBackend,
  type EnvelopeState,
} from './envelopes';
import { withLocalSpendLedger } from './spendLedger';
import { preserveOriginalErrors } from './permissionAbortGuard';
import { guardLabelsOnSpend } from './labelsOnSpend';
import {
  NOT_NOTED_REASON,
  REVOKE_GEN_PREFIX,
  REVOKE_UNKNOWN_REASON,
  REVOKED_REASON,
  RevokeGenerations,
  chromeRevokeGenBackend,
  guardRevokedSites,
  runSiteRevoke,
  type RevokeGenBackend,
  type RevokeKind,
  type RevokeRecord,
} from './revokeGeneration';
import { BLOCK_UNKNOWN_REASON, readSiteBlock, revokeGrantsKeepingBlock } from './siteBlockGate';
import { BLOCK_SITE_BASKET } from './reservedBaskets';
import { siteBlockedError } from './refusalCodes';
import { BLOCKED_SITE_REFUSAL } from './permissionBundle';
import { MAX_REVOKES, recordRevoke } from '../mobile/wallet/connectionLog';
import type { Step } from './everyStep';

const ADMIN = 'admin.bwalletx.test';
const SITE = 'https://arcade.example';
const KEY = normalizeOriginator(SITE);
const FUNDS = 1_000_000;
const FEE = 2;
const FILL = 10_000;
const payee = new P2PKH().lock(new PrivateKey(99).toAddress()).toHex();

const memEnvelopes = (): EnvelopeBackend & { failLoads: boolean } => {
  let data: unknown;
  const b = {
    failLoads: false,
    load: async () => {
      if (b.failLoads) throw new Error('storage unavailable');
      return data === undefined ? undefined : JSON.parse(JSON.stringify(data));
    },
    save: async (s: EnvelopeState) => {
      data = JSON.parse(JSON.stringify(s));
    },
  };
  return b;
};

const memGens = (order?: string[]): RevokeGenBackend & { data: Map<string, unknown>; fail: boolean } => {
  const data = new Map<string, unknown>();
  const b = {
    data,
    fail: false,
    load: async (k: string) => {
      if (b.fail) throw new Error('storage unavailable');
      return data.get(k);
    },
    save: async (k: string, v: number) => {
      if (b.fail) throw new Error('storage unavailable');
      order?.push('generation');
      data.set(k, v);
    },
  };
  return b;
};

/** One coin. Signing an aborted action fails, as storage refuses it; `broadcast` lists what was signed and sent. */
function fakeBase(onCreate?: () => Promise<void>) {
  const calls: string[] = [];
  const broadcast: string[] = [];
  const src = new Transaction();
  src.addInput({
    sourceTXID: '11'.repeat(32),
    sourceOutputIndex: 0,
    unlockingScript: new Script(),
    sequence: 0xffffffff,
  });
  src.addOutput({ lockingScript: new P2PKH().lock(new PrivateKey(5).toAddress()), satoshis: FUNDS });
  src.merklePath = new MerklePath(900_000, [[{ offset: 0, hash: src.id('hex'), txid: true }]]);
  const signable = new Map<string, number[]>();
  const aborted = new Set<string>();
  let n = 0;
  return {
    calls,
    broadcast,
    aborted,
    createAction: async (args: { outputs?: { lockingScript: string; satoshis: number }[] }) => {
      calls.push('createAction');
      const tx = new Transaction();
      tx.addInput({
        sourceTransaction: src,
        sourceOutputIndex: 0,
        unlockingScript: new Script(),
        sequence: 0xffffffff,
      });
      let out = 0;
      for (const o of args.outputs ?? []) {
        tx.addOutput({ lockingScript: Script.fromHex(o.lockingScript), satoshis: o.satoshis });
        out += o.satoshis;
      }
      tx.addOutput({ lockingScript: new P2PKH().lock(new PrivateKey(6).toAddress()), satoshis: FUNDS - out - FEE });
      const beef = new Beef();
      beef.mergeTransaction(tx);
      const reference = `ref-${++n}`;
      const atomic = beef.toBinaryAtomic(tx.id('hex'));
      signable.set(reference, atomic);
      await onCreate?.();
      return { signableTransaction: { tx: atomic, reference } };
    },
    signAction: async (args: { reference: string }) => {
      calls.push('signAction');
      if (aborted.has(args.reference)) throw new Error('that action was aborted');
      broadcast.push(args.reference);
      const tx = signable.get(args.reference)!;
      return { txid: Transaction.fromAtomicBEEF(tx).id('hex'), tx };
    },
    abortAction: async (args: { reference: string }) => {
      calls.push('abortAction');
      if (broadcast.includes(args.reference) || aborted.has(args.reference))
        throw new Error('an inprocess, outgoing action that has not been signed and shared to the network.');
      aborted.add(args.reference);
      return { aborted: true };
    },
    listOutputs: async () => ({ totalOutputs: 0, outputs: [] }),
    listActions: async () => ({ totalActions: 0, actions: [] }),
    encrypt: async (a: { plaintext: number[] }) => ({ ciphertext: a.plaintext }),
    decrypt: async (a: { ciphertext: number[] }) => ({ plaintext: a.ciphertext }),
  };
}

/** A permission store that can be made unreadable and logs the writes Block makes, in order. */
class SpyStore extends InMemoryPermissionStore {
  failReads = false;
  constructor(private readonly order: string[]) {
    super();
  }
  override async findGrant(key: Parameters<InMemoryPermissionStore['findGrant']>[0]) {
    if (this.failReads) throw new Error('IndexedDB unavailable');
    return super.findGrant(key);
  }
  override async putGrant(grant: Parameters<InMemoryPermissionStore['putGrant']>[0]) {
    this.order.push(`put ${(grant.key as { basket?: string }).basket ?? grant.key.type}`);
    return super.putGrant(grant);
  }
  override async deleteGrant(key: Parameters<InMemoryPermissionStore['deleteGrant']>[0]) {
    this.order.push(`delete ${(key as { basket?: string }).basket ?? key.type}`);
    return super.deleteGrant(key);
  }
}

async function stack(opts: { onCreate?: (gens: RevokeGenerations) => Promise<void> } = {}) {
  const order: string[] = [];
  const genBackend = memGens(order);
  const gens = new RevokeGenerations(genBackend);
  const base = fakeBase(opts.onCreate ? () => opts.onCreate!(gens) : undefined);
  const baseAbort = base.abortAction;
  base.abortAction = async (a) => (order.push('abort'), baseAbort(a));
  const store = new SpyStore(order);
  const mgr = new LocalWalletPermissionsManager(base as never, ADMIN, {}, { store } as never);
  (mgr as unknown as Record<string, unknown>).requestPermissionFlow = async () => {
    throw new Error('User denied');
  };
  const envBackend = memEnvelopes();
  const envelopes = new EnvelopeStore(envBackend);
  await envelopes.fill(KEY, FILL);
  const ledger = { total: async () => 0, record: async () => undefined };
  const w = guardLabelsOnSpend(
    preserveOriginalErrors(
      withLocalSpendLedger(
        guardEnvelopes(mgr, {
          unattendedPaused: async () => false,
          envelopes,
          adminOriginator: ADMIN,
          normalize: normalizeOriginator,
        }),
        ledger as never,
        () => undefined,
      ),
      () => undefined,
    ),
    { adminOriginator: ADMIN },
  );
  const guard = guardRevokedSites(w, {
    generations: gens,
    blocked: async (site) => {
      const state = await readSiteBlock(store, site, ADMIN);
      if (state === 'unknown') throw new Error('the block store could not be read');
      return state === 'blocked';
    },
    blockedError: siteBlockedError,
    adminOriginator: ADMIN,
    normalize: normalizeOriginator,
    log: () => undefined,
  });
  // A standing grant the site holds (so Revoke All and Block have something to remove).
  await store.putGrant({
    key: { type: 'basket', originator: KEY, basket: 'arcade-tickets' },
    expiry: 0,
    grantedAt: 1,
  } as never);
  order.length = 0;

  const records: RevokeRecord[] = [];
  let clock = 1_000;
  const now = () => ++clock;
  const revoke = (kind: RevokeKind, extra: { abortPending?: () => Promise<unknown> } = {}) => {
    const requestedAt = now();
    const blockStep: Step = [
      'block',
      () =>
        store.putGrant({
          key: { type: 'basket', originator: KEY, basket: BLOCK_SITE_BASKET },
          expiry: 0,
          grantedAt: requestedAt,
        } as never),
    ];
    const grants: Step[] =
      kind === 'coinReturn'
        ? []
        : [
            [
              'site grants',
              async () => {
                if (kind === 'block') {
                  await revokeGrantsKeepingBlock(store as never, SITE);
                  mgr.clearPermissionCache();
                } else await mgr.revokeAllForOriginator(SITE);
              },
            ],
          ];
    return runSiteRevoke({
      kind,
      requestedAt,
      now,
      bump: () => gens.bump(KEY),
      first: kind === 'block' ? [blockStep] : [],
      steps: [...grants, ['envelope', () => envelopes.close(KEY)]],
      abortPending: extra.abortPending ?? (() => guard.abortPending(KEY)),
      record: (r) => void records.push(r),
      log: () => undefined,
    });
  };
  const buildUnsigned = async (sats = 500) => {
    const r = (await w.createAction(
      {
        description: 'Play one round',
        outputs: [{ lockingScript: payee, satoshis: sats, outputDescription: 'one round' }],
        options: { signAndProcess: false },
      } as never,
      SITE,
    )) as { signableTransaction: { reference: string } };
    return r.signableTransaction.reference;
  };
  const sign = (reference: string) => w.signAction({ reference, spends: {} } as never, SITE);
  return {
    w,
    base,
    store,
    gens,
    genBackend,
    envelopes,
    envBackend,
    guard,
    order,
    records,
    revoke,
    buildUnsigned,
    sign,
  };
}

const KINDS: [string, RevokeKind][] = [
  ['Revoke All', 'revokeAll'],
  ['Block', 'block'],
  ['Coin return', 'coinReturn'],
];

describe('an action built before a revoke can never be signed after it', () => {
  test.each(KINDS)(
    '%s: the unsigned action is aborted and signAction refused; nothing is broadcast',
    async (_, kind) => {
      const s = await stack();
      const ref = await s.buildUnsigned();
      expect(s.guard.pendingFor(SITE)).toEqual([ref]);
      expect(await s.revoke(kind)).toEqual([]);
      expect(s.base.aborted.has(ref)).toBe(true);
      expect(s.guard.pendingFor(SITE)).toEqual([]);
      await expect(s.sign(ref)).rejects.toThrow(NOT_NOTED_REASON);
      expect(s.base.calls).not.toContain('signAction');
      expect(s.base.broadcast).toEqual([]);
    },
  );

  test.each(KINDS)('%s: even when the abort fails, the new generation refuses the signature', async (_, kind) => {
    const s = await stack();
    const ref = await s.buildUnsigned();
    const failed = await s.revoke(kind, {
      abortPending: async () => {
        throw new Error('abort did not run');
      },
    });
    expect(failed).toEqual(['pending actions: abort did not run']);
    await expect(s.sign(ref)).rejects.toThrow(REVOKED_REASON);
    expect(s.base.calls).not.toContain('signAction');
    expect(s.base.broadcast).toEqual([]);
    // Refusing it ends it too.
    expect(s.base.aborted.has(ref)).toBe(true);
  });

  test('a revoke while the action is being built: it is aborted at once and createAction refused', async () => {
    const s = await stack({ onCreate: async (gens) => void (await gens.bump(KEY)) });
    await expect(s.buildUnsigned()).rejects.toThrow(REVOKED_REASON);
    expect(s.base.aborted.size).toBe(1);
    expect(s.base.calls).not.toContain('signAction');
  });

  test('without a revoke the same action signs as before', async () => {
    const s = await stack();
    const ref = await s.buildUnsigned();
    await s.sign(ref);
    expect(s.base.broadcast).toEqual([ref]);
    expect(s.guard.pendingFor(SITE)).toEqual([]);
  });

  test("another site's revoke leaves this site's action alone", async () => {
    const s = await stack();
    const ref = await s.buildUnsigned();
    await s.gens.bump(normalizeOriginator('https://other.example'));
    expect(await s.guard.abortPending('https://other.example')).toBe(0);
    await s.sign(ref);
    expect(s.base.broadcast).toEqual([ref]);
  });

  test('a site cannot sign an action it did not build through this wallet, or another site built', async () => {
    const s = await stack();
    const ref = await s.buildUnsigned();
    await expect(s.w.signAction({ reference: 'ref-999', spends: {} } as never, SITE)).rejects.toThrow(NOT_NOTED_REASON);
    await expect(s.w.signAction({ reference: ref, spends: {} } as never, 'https://other.example')).rejects.toThrow(
      NOT_NOTED_REASON,
    );
    expect(s.base.broadcast).toEqual([]);
  });

  test('the wallet itself (admin) is not affected', async () => {
    const s = await stack();
    await s.gens.bump(KEY);
    s.genBackend.fail = true;
    const r = (await s.w.createAction(
      {
        description: 'own payment',
        outputs: [{ lockingScript: payee, satoshis: 100, outputDescription: 'own payment' }],
      } as never,
      ADMIN,
    )) as { txid?: string };
    expect(typeof r.txid).toBe('string');
  });
});

describe('Block: generation, then the block, then the grants, then the aborts', () => {
  test('the order of the writes, and the site stays blocked afterwards', async () => {
    const s = await stack();
    await s.buildUnsigned();
    await s.revoke('block');
    expect(s.order).toEqual([
      'generation',
      `put ${BLOCK_SITE_BASKET}`,
      'delete arcade-tickets',
      // Returning the coins, then the site's unsigned action is aborted.
      'abort',
    ]);
    expect(await readSiteBlock(s.store, SITE, ADMIN)).toBe('blocked');
    expect(await s.store.listGrants({ originator: KEY })).toHaveLength(1);
    await expect(s.buildUnsigned()).rejects.toThrow(BLOCKED_SITE_REFUSAL);
  });

  test('Revoke All on its own still unblocks (that is how a site is unblocked)', async () => {
    const s = await stack();
    await s.revoke('block');
    await s.revoke('revokeAll');
    expect(await readSiteBlock(s.store, SITE, ADMIN)).toBe('open');
  });
});

describe('fail closed: what cannot be read refuses signing', () => {
  test('block store unreadable: readSiteBlock says unknown', async () => {
    const s = await stack();
    s.store.failReads = true;
    expect(await readSiteBlock(s.store, SITE, ADMIN)).toBe('unknown');
    expect(BLOCK_UNKNOWN_REASON).toContain('nothing was signed or paid');
  });

  test('block store unreadable: a new action is refused, and one already built is not signed', async () => {
    const s = await stack();
    const ref = await s.buildUnsigned();
    s.store.failReads = true;
    await expect(s.sign(ref)).rejects.toThrow(REVOKE_UNKNOWN_REASON);
    await expect(s.buildUnsigned()).rejects.toThrow(REVOKE_UNKNOWN_REASON);
    expect(s.base.calls).not.toContain('signAction');
    expect(s.base.broadcast).toEqual([]);
  });

  test('revoke generation unreadable: refused both ways', async () => {
    const s = await stack();
    const ref = await s.buildUnsigned();
    s.genBackend.fail = true;
    await expect(s.sign(ref)).rejects.toThrow(REVOKE_UNKNOWN_REASON);
    await expect(s.buildUnsigned()).rejects.toThrow(REVOKE_UNKNOWN_REASON);
    expect(s.base.broadcast).toEqual([]);
  });

  test('envelope closed after the action was built: refused, ended, nothing broadcast', async () => {
    const s = await stack();
    const ref = await s.buildUnsigned();
    // The envelope alone (no generation bump): its own check refuses.
    await s.envelopes.close(KEY);
    await expect(s.sign(ref)).rejects.toThrow(ENVELOPE_GONE_REASON);
    expect(s.base.aborted.has(ref)).toBe(true);
    expect(s.base.broadcast).toEqual([]);
  });

  test('envelope unreadable when signing: refused', async () => {
    const s = await stack();
    const ref = await s.buildUnsigned();
    s.envBackend.failLoads = true;
    await expect(s.sign(ref)).rejects.toThrow(ENVELOPE_UNREAD_REASON);
    expect(s.base.broadcast).toEqual([]);
  });
});

describe('revoke generations are kept in storage', () => {
  test('a new instance over the same storage (a restarted worker) reads the same generation', async () => {
    const backend = memGens();
    const a = new RevokeGenerations(backend, () => 5);
    expect(await a.get(KEY)).toBe(0);
    const g1 = await a.bump(KEY);
    const b = new RevokeGenerations(backend, () => 5);
    expect(await b.get(KEY)).toBe(g1);
    expect(await b.bump(KEY)).toBeGreaterThan(g1);
    expect(backend.data.get(REVOKE_GEN_PREFIX + KEY)).toBe(await a.get(KEY));
  });

  test('only goes up, even with a clock that goes back, and concurrent bumps never collide', async () => {
    let t = 1_000;
    const g = new RevokeGenerations(memGens(), () => t);
    const first = await g.bump(KEY);
    t = 10;
    const all = await Promise.all([g.bump(KEY), g.bump(KEY), g.bump(KEY)]);
    expect(new Set(all).size).toBe(3);
    expect(Math.min(...all)).toBeGreaterThan(first);
  });

  test('a damaged record reads as unreadable, and a bump replaces it with a fresh number', async () => {
    const backend = memGens();
    backend.data.set(REVOKE_GEN_PREFIX + KEY, 'junk');
    const g = new RevokeGenerations(backend, () => 777);
    await expect(g.get(KEY)).rejects.toThrow('damaged');
    expect(await g.bump(KEY)).toBe(777);
    expect(await g.get(KEY)).toBe(777);
  });

  test('chrome.storage.local backend: saved and read back under one key per site; errors reject', async () => {
    const mem: Record<string, unknown> = {};
    const runtime: { lastError?: { message: string } } = {};
    const g = globalThis as Record<string, unknown>;
    const had = g.chrome;
    g.chrome = {
      runtime,
      storage: {
        local: {
          get: (k: string, cb: (v: Record<string, unknown>) => void) => cb({ [k]: mem[k] }),
          set: (v: Record<string, unknown>, cb: () => void) => (Object.assign(mem, v), cb()),
        },
      },
    };
    try {
      const gens = new RevokeGenerations(chromeRevokeGenBackend(), () => 42);
      await gens.bump(KEY);
      expect(mem[REVOKE_GEN_PREFIX + KEY]).toBe(42);
      expect(await new RevokeGenerations(chromeRevokeGenBackend()).get(KEY)).toBe(42);
      runtime.lastError = { message: 'quota' };
      await expect(gens.get(KEY)).rejects.toThrow('quota');
      await expect(gens.bump(KEY)).rejects.toThrow('quota');
    } finally {
      g.chrome = had;
    }
  });
});

describe('each revoke logs when it was asked for and when it took effect', () => {
  test.each(KINDS)('%s: requested and effective times', async (_, kind) => {
    const s = await stack();
    await s.buildUnsigned();
    await s.revoke(kind);
    expect(s.records).toHaveLength(1);
    const [r] = s.records;
    expect(r.kind).toBe(kind);
    expect(typeof r.requestedAt).toBe('number');
    expect(r.effectiveAt).toBeGreaterThan(r.requestedAt);
    expect(r.failed).toBeUndefined();
  });

  const run = (opts: Partial<Parameters<typeof runSiteRevoke>[0]>) => {
    const records: RevokeRecord[] = [];
    let t = 100;
    return runSiteRevoke({
      kind: 'block',
      requestedAt: 50,
      now: () => ++t,
      bump: async () => undefined,
      steps: [],
      abortPending: async () => 0,
      record: (r) => void records.push(r),
      log: () => undefined,
      ...opts,
    }).then((failed) => ({ failed, records }));
  };

  test('generation not written: no effective time (signing was not cut off), and the failure is logged', async () => {
    const { records } = await run({
      bump: async () => {
        throw new Error('storage unavailable');
      },
    });
    expect(records[0].effectiveAt).toBeUndefined();
    expect(records[0].failed).toEqual(['revoke generation: storage unavailable']);
  });

  test('Block: the block not written means no effective time either', async () => {
    const { records } = await run({
      first: [
        [
          'block',
          () => {
            throw new Error('locked');
          },
        ],
      ],
    });
    expect(records[0].effectiveAt).toBeUndefined();
  });

  test('a later step failing still has an effective time, with the failure listed', async () => {
    const { records, failed } = await run({
      steps: [
        [
          'envelope',
          () => {
            throw new Error('no Web Locks');
          },
        ],
      ],
    });
    expect(failed).toEqual(['envelope: no Web Locks']);
    expect(records[0]).toEqual({ kind: 'block', requestedAt: 50, effectiveAt: 101, failed });
  });

  test('a log that cannot be written never stops the revoke', async () => {
    const { failed } = await run({
      record: () => {
        throw new Error('full');
      },
    });
    expect(failed).toEqual([]);
  });

  test('the connection log keeps them per site, newest first, capped', () => {
    let log = {};
    for (let i = 0; i < MAX_REVOKES + 5; i++)
      log = recordRevoke(log, SITE, { kind: 'revokeAll', requestedAt: i, effectiveAt: i + 1 });
    const revokes = (log as Record<string, { revokes: RevokeRecord[] }>)['arcade.example'].revokes;
    expect(revokes).toHaveLength(MAX_REVOKES);
    expect(revokes[0]).toEqual({ kind: 'revokeAll', requestedAt: MAX_REVOKES + 4, effectiveAt: MAX_REVOKES + 5 });
    const failedLog = recordRevoke({}, SITE, { kind: 'block', requestedAt: 1, failed: ['x'.repeat(500)] });
    const kept = (failedLog as Record<string, { revokes: RevokeRecord[] }>)['arcade.example'].revokes[0];
    expect(kept.effectiveAt).toBeUndefined();
    expect(kept.failed?.[0]).toHaveLength(200);
  });
});

describe('background.ts wires it this way', () => {
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
  const revokeAll = bg.slice(
    bg.indexOf('const processPermissionsRevokeAll = async ('),
    bg.indexOf('// PERMISSION RESPONSE HANDLER'),
  );

  test('Block runs Revoke All in block mode (the block written first, kept through the grant deletion)', () => {
    const i = bg.indexOf('const blockSite = async () => {');
    const block = bg.slice(i, bg.indexOf('\n    };', i));
    expect(block).toContain('await processPermissionsRevokeAll({ originator: bundle.originator, block: true }');
    expect(revokeAll).toContain('first: message.block');
    expect(revokeAll).toContain('revokeGrantsKeepingBlock(store as never, message.originator)');
    expect(revokeAll).toContain("['basket grants', () => revokeBasketGrantsFor(message.originator, !!message.block)]");
    // Revoke All still closes the envelope.
    expect(revokeAll).toContain("['envelope', () => accountContext?.envelopes.closeSite(site)]");
  });

  test('the generation is bumped before the wallet is even opened, and the revoke is logged', () => {
    expect(revokeAll.indexOf('const requestedAt = Date.now();')).toBeLessThan(
      revokeAll.indexOf('revokeGenerations.bump('),
    );
    expect(revokeAll.indexOf('revokeGenerations.bump(')).toBeLessThan(revokeAll.indexOf('await ensureWallet('));
    expect(revokeAll).toContain('abortPending: () => accountContext?.siteActions.abortPending(site)');
    expect(revokeAll).toContain('record: logRevoke(site)');
    const log = bg.slice(bg.indexOf('const logRevoke = '));
    expect(log.slice(0, log.indexOf('\n};'))).toContain('recordRevoke(');
  });

  test("Coin return (the site's own and the wallet's) goes through the same revoke", () => {
    const coin = bg.slice(bg.indexOf('const coinReturn = '));
    const body = coin.slice(0, coin.indexOf('\n};'));
    expect(body).toContain("kind: 'coinReturn'");
    expect(body).toContain('siteActions.abortPending(');
    expect(bg).toContain('const returned = await coinReturn(site);'); // the site's own (SPENDING_AUTH_REVOKE)
    expect(bg).toContain('data: { returnedSats: await coinReturn(site) }'); // Settings › Envelopes
  });
});
