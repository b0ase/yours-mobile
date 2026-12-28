/**
 * Owner's phone, 28 Dec 2026: the Seal sheet was approved, "Waiting for request…" stayed up and no signature came back
 * in 90 s, twice. The signature was waiting in the permissions manager behind a running account sync. Real
 * LocalWalletPermissionsManager over a wallet whose database never answers; then the whole new sequence, run for real,
 * with everything that can change while a person reads the sheet or finds their USB key.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hash, PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { SEAL_PASS_MS, SEAL_PROTOCOL, SealPasses, type SealSign } from './sealPass';
import { runSeal, sealStorageReady, type SealSigner, type SealSteps } from './sealSign';

const SITE = 'bitsign.example';
const never = () => new Promise<never>(() => undefined);
const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<'waiting'>((r) => setTimeout(() => r('waiting'), ms))]);

const key = PrivateKey.fromRandom();
const keys = new ProtoWallet(key);
const data = Utils.toArray('{"the":"record"}', 'utf8');
const seal = {
  nonce: 'nonce-aaaaaaaaaaaaaaaa',
  recordHash: Utils.toHex(Hash.sha256(data)),
  key: key.toPublicKey().toString(),
} as SealSign;

/** An account's own wallet, counting what it signs. `db`: how its database answers. */
const account = (k: PrivateKey, db: () => Promise<unknown> = async () => ({})) => {
  const p = new ProtoWallet(k);
  const signed: { data: number[]; keyID: string }[] = [];
  const wallet = {
    createSignature: (a: { data: number[]; keyID: string }) => (signed.push(a), p.createSignature(a as never)),
    getPublicKey: (a: never) => p.getPublicKey(a),
    listOutputs: db,
  } as unknown as SealSigner;
  return { wallet, signed };
};

/** The background's own steps over a real SealPasses, with switches for what may change. */
const world = (over: Partial<SealSteps> = {}) => {
  const log: string[] = [];
  let t = 1_000;
  const passes = new SealPasses(() => t);
  const now = { blocked: false, paired: true, sameAccount: true };
  const steps: SealSteps = {
    hold: () => (log.push('hold'), () => void log.push('let go')),
    canPay: async () => void log.push('can pay'),
    ask: async () => void log.push('sheet'),
    approved: () => {
      log.push('approved');
      passes.approve(SITE, seal);
    },
    usb: async () => void log.push('usb'),
    stillAllowed: async () => {
      if (now.blocked) throw new Error('blocked');
      if (!now.paired) throw new Error('pairing ended');
    },
    stillApproved: () => {
      if (!passes.approvedFor(SITE, seal.recordHash)) throw new Error('not approved');
      if (!now.sameAccount) throw new Error('another account');
    },
    failed: () => {
      log.push('failed');
      passes.drop(SITE);
    },
    ...over,
  };
  return { log, now, passes, steps, later: (ms: number) => void (t += ms) };
};

describe('an approved seal is signed while the account is syncing', () => {
  test('what went wrong: through the permissions manager it waits for the database', async () => {
    const syncing = {
      createSignature: (a: never) => keys.createSignature(a),
      getPublicKey: (a: never) => keys.getPublicKey(a),
      listOutputs: never,
    };
    const mgr = new LocalWalletPermissionsManager(
      syncing as never,
      'admin',
      {},
      { store: new InMemoryPermissionStore() },
    );
    mgr.bindCallback('onProtocolPermissionRequested', (async (r: { requestID: string }) => {
      await mgr.grantPermission({ requestID: r.requestID, ephemeral: true } as never);
    }) as never);
    const site = globalThis.fetch;
    globalThis.fetch = never as never; // the site's manifest.json doesn't come either
    try {
      const args = { protocolID: [...SEAL_PROTOCOL] as [2, string], keyID: seal.nonce, counterparty: 'anyone', data };
      expect(await within(mgr.createSignature(args, SITE), 300)).toBe('waiting');
    } finally {
      globalThis.fetch = site;
    }
  });

  test('now: a sync that starts while the sheet is up changes nothing, and the signature checks', async () => {
    let busy = false;
    const { wallet } = account(key, () => (busy ? never() : Promise.resolve({})));
    const w = world({ ask: async () => void (busy = true) });
    const out = await within(runSeal(wallet, seal, data, w.steps), 1000);
    if (out === 'waiting') throw new Error('still waiting');
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      protocolID: [...SEAL_PROTOCOL] as [2, string],
      keyID: seal.nonce,
      counterparty: seal.key,
      data,
      signature: out.signature,
    });
    expect(valid).toBe(true);
  });

  test('the order: ready, let go, sheet, approved, USB key, signed', async () => {
    const { wallet, signed } = account(key);
    const w = world();
    await runSeal(wallet, seal, data, w.steps);
    expect(w.log).toEqual(['hold', 'can pay', 'let go', 'sheet', 'approved', 'usb']);
    expect(signed.length).toBe(1);
  });
});

describe('never without an approval of exactly that record', () => {
  test('said no, or the sheet ran out: nothing signed, no pass opened', async () => {
    const { wallet, signed } = account(key);
    const w = world({ ask: () => Promise.reject(new Error('Permission denied.')) });
    await expect(runSeal(wallet, seal, data, w.steps)).rejects.toThrow('denied');
    expect(signed.length).toBe(0);
    expect(w.log).toEqual(['hold', 'can pay', 'let go']);
  });
  test('data that is not the record read: refused before any sheet', async () => {
    const { wallet, signed } = account(key);
    const w = world();
    await expect(runSeal(wallet, seal, Utils.toArray('{"another":1}', 'utf8'), w.steps)).rejects.toThrow('not the one');
    await expect(runSeal(wallet, seal, undefined, w.steps)).rejects.toThrow('not the one');
    expect([signed.length, w.log.length]).toEqual([0, 0]);
  });
  test('the site changing its data while the sheet is up changes nothing', async () => {
    const { wallet, signed } = account(key);
    const theirs = [...data];
    const w = world({ ask: async () => void theirs.fill(0) });
    await runSeal(wallet, seal, theirs, w.steps);
    expect(signed[0].data).toEqual(data);
    expect(signed[0].keyID).toBe(seal.nonce);
  });
});

describe('what changes while the person finds their USB key stops it', () => {
  const during = (change: (w: ReturnType<typeof world>) => void) => {
    const w = world();
    w.steps.usb = async () => change(w);
    return w;
  };
  const cases: [string, (w: ReturnType<typeof world>) => void, string][] = [
    ['the wallet is locked or another account opened', (w) => (w.now.sameAccount = false), 'another account'],
    ['the site is blocked', (w) => (w.now.blocked = true), 'blocked'],
    ['its pairing ends', (w) => (w.now.paired = false), 'pairing ended'],
    ['Revoke all', (w) => w.passes.drop(SITE), 'not approved'],
    ['the approval runs out', (w) => w.later(SEAL_PASS_MS + 1), 'not approved'],
  ];
  for (const [name, change, says] of cases)
    test(name, async () => {
      const { wallet, signed } = account(key);
      const w = during(change);
      await expect(runSeal(wallet, seal, data, w.steps)).rejects.toThrow(says);
      expect(signed.length).toBe(0);
      expect(w.log.at(-1)).toBe('failed');
      expect(w.passes.signing(SITE)).toBe(false);
    });
  test('no USB key: refused, and the pass is closed', async () => {
    const { wallet, signed } = account(key);
    const w = world({ usb: () => Promise.reject(new Error('Plug in your USB key')) });
    await expect(runSeal(wallet, seal, data, w.steps)).rejects.toThrow('USB');
    expect(signed.length).toBe(0);
    expect(w.passes.signing(SITE)).toBe(false);
  });
  test('locked while the wallet asks whether the site is blocked: still caught, that check is the last', async () => {
    const { wallet, signed } = account(key);
    const w = world();
    w.steps.stillAllowed = async () => void (w.now.sameAccount = false);
    await expect(runSeal(wallet, seal, data, w.steps)).rejects.toThrow('another account');
    expect(signed.length).toBe(0);
  });
});

test('nothing is awaited between the last check and the signing call', async () => {
  const { wallet, signed } = account(key);
  const w = world();
  const check = w.steps.stillApproved;
  w.steps.stillApproved = () => {
    check();
    // The first thing that can run after this check, if anything were awaited before signing.
    queueMicrotask(() => void w.log.push(signed.length === 1 ? 'signed first' : 'something was awaited'));
  };
  await runSeal(wallet, seal, data, w.steps);
  expect(w.log.at(-1)).toBe('signed first');
});

describe('another account can never sign it', () => {
  test('the open wallet is not the account the record names: refused before the sheet', async () => {
    const { wallet, signed } = account(PrivateKey.fromRandom());
    const w = world();
    await expect(runSeal(wallet, seal, data, w.steps)).rejects.toThrow('another account');
    expect([signed.length, w.log.length]).toEqual([0, 0]);
  });
  test('or it stopped being, after the approval', async () => {
    const { wallet, signed } = account(key);
    const other = new ProtoWallet(PrivateKey.fromRandom());
    const w = world({ usb: async () => void (wallet.getPublicKey = (a) => other.getPublicKey(a)) });
    await expect(runSeal(wallet, seal, data, w.steps)).rejects.toThrow('another account');
    expect(signed.length).toBe(0);
  });
});

describe('a wallet too busy to finish a seal says so before the sheet', () => {
  test('the database does not answer: ERR_WALLET_NOT_READY, no sheet, and the sync goes on', async () => {
    const { wallet } = account(key, never);
    const w = world();
    const err = (await runSeal(wallet, seal, data, w.steps, 20).catch((e: unknown) => e)) as { code?: string };
    expect(err.code).toBe('ERR_WALLET_NOT_READY');
    expect(w.log).toEqual(['hold', 'can pay', 'let go']);
  });
  test("it couldn't pay for the seal yet: no sheet", async () => {
    const { wallet } = account(key);
    const w = world({ canPay: () => Promise.reject(new Error('still loading')) });
    await expect(runSeal(wallet, seal, data, w.steps)).rejects.toThrow('still loading');
    expect(w.log).toEqual(['hold', 'let go']);
  });
  test('an answer leaves no timer behind, and a broken database is reported as it is', async () => {
    let cleared = 0;
    await sealStorageReady({ listOutputs: async () => ({}) }, 20, { set: () => 1, clear: () => void cleared++ });
    expect(cleared).toBe(1);
    await expect(sealStorageReady({ listOutputs: () => Promise.reject(new Error('broken')) }, 20)).rejects.toThrow(
      'broken',
    );
  });
});

describe('background.ts gives it the real steps', () => {
  const bg = readFileSync(join(import.meta.dir, '..', 'background.ts'), 'utf8');
  const fn = bg.slice(bg.indexOf('const processCWICreateSignature'), bg.indexOf('const processCWIEncrypt'));
  const call = fn.slice(fn.indexOf('await runSeal('), fn.indexOf('sealPasses?.signed('));
  test('every check, over the account that was open when it was asked', () => {
    for (const s of [
      'runSeal(ctx.baseWallet',
      'paymentHoldNow()',
      'askSealSheet(site, sealSheetFor(seal, sealSite))',
      'sealPasses?.approve(sealSite, seal)',
      "ensureUsbSeen('sign with your keys', site)",
      'if (await siteBlocked(site)) throw siteBlockedError()',
      'if (!pairedGrantAllowed(site)) throw pairingEndedError()',
      'if (!sealPasses?.approvedFor(sealSite, seal.recordHash)) throw sealApprovalEndedError()',
      'if (accountContext !== ctx) throw',
      'sealPasses.drop(sealSite)',
    ])
      expect(call).toContain(s);
    // A record naming another site: worked out AND refused, before the sheet.
    const other = fn.indexOf('const otherSite = crossSiteSignRefusal(site, message.params);');
    const refused = fn.indexOf('if (otherSite) throw new Error(otherSite);');
    expect(other).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(other);
    expect(refused).toBeLessThan(fn.indexOf('await runSeal('));
    // It failed: this call's own pass and hold, never another tab's.
    const failed = call.slice(call.indexOf('failed: () => {'));
    expect(failed).toContain('if (sealPasses?.approvedFor(sealSite, seal.recordHash)) sealPasses.drop(sealSite)');
    expect(failed).toContain('letGo?.()');
    expect(call).toContain('letGo = sealFirst.hold(sealSite, true)');
  });
  test('it answers once, with the marker the phone keeps its Face ID pass by, and goes no further', () => {
    const after = fn.slice(fn.indexOf('sealPasses?.signed('), fn.indexOf('await w.createSignature('));
    expect(after).toContain('sealApproved: true');
    expect(after.indexOf('return true;')).toBeGreaterThan(after.indexOf('sealApproved: true'));
    expect(after.indexOf('return true;')).toBeLessThan(after.indexOf('} else {'));
  });
});

describe('only the record that is approved now', () => {
  test('another record or site, or one already signed: no', () => {
    const passes = new SealPasses(() => 1_000);
    expect(passes.approvedFor(SITE, seal.recordHash)).toBe(false);
    passes.approve(SITE, seal);
    expect(passes.approvedFor(SITE, seal.recordHash)).toBe(true);
    expect(passes.approvedFor(SITE, 'ff'.repeat(32))).toBe(false);
    expect(passes.approvedFor('other.example', seal.recordHash)).toBe(false);
    passes.signed(SITE, seal.recordHash);
    expect(passes.approvedFor(SITE, seal.recordHash)).toBe(false);
  });
});
