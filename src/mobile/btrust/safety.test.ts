/** bTrust when the chain service is slow, wrong or behind, or strangers send things to the owner's address. */
import { describe, expect, test } from 'bun:test';
import { KeyDeriver, P2PKH, PrivateKey, ProtoWallet, Transaction, UnlockingScript } from '@bsv/sdk';
import { BTRUST_PROTOCOL, checkIn, inheritanceLock, type InheritancePlan } from './inheritance';
import * as derive from './derive';
import * as fund from './fund';
import * as sign from './sign';

const { beaconScript, findPlanLock, ownerKeyID, scanForLocks, wocChain } = derive;
const { ownerSigner } = sign;
type Reader = derive.ChainReader;

const root = PrivateKey.fromRandom();
const wallet = new ProtoWallet(root);
const keys: derive.OwnerKeys = async (keyID) =>
  new KeyDeriver(root).derivePublicKey(BTRUST_PROTOCOL, keyID, 'self', true).toString();
/** Three heirs with wallets of their own. */
const people = async () => {
  const wallets = [0, 1, 2].map(() => new ProtoWallet(PrivateKey.fromRandom()));
  const signers = await Promise.all(wallets.map((w) => sign.heirSigner(w)));
  return { signers, heirs: signers.map((s, i) => ({ name: `Heir ${i + 1}`, pubKey: s.pubKey })) };
};
const family = await people();
/** Three heirs who are only keys: enough for a stranger's lock, and much quicker to make than wallets. */
const strangers = () =>
  [0, 1, 2].map((i) => ({ name: `Heir ${i + 1}`, pubKey: PrivateKey.fromRandom().toPublicKey().toString() }));
const planFor = async (slot = 0, heirs = family.heirs, h = 1_000_000): Promise<InheritancePlan> => ({
  v: 1,
  ownerPubKey: await keys(ownerKeyID(slot)),
  heirs,
  heirsHeight: h,
  leadHeight: h + 30_000,
});
const address = () => PrivateKey.fromRandom().toAddress();
const id = (t: Transaction) => t.id('hex');
const from = (i: Transaction['inputs'][number]) => i.sourceTXID ?? i.sourceTransaction?.id('hex');

/** Pays each plan its sats, and the owner's address 1 sat. */
function pay(owner: string, outs: [InheritancePlan, number][]) {
  const t = new Transaction();
  t.addInput({
    sourceTXID: PrivateKey.fromRandom().toHex(),
    sourceOutputIndex: 0,
    unlockingScript: new UnlockingScript([]),
    sequence: 0xffffffff,
  });
  for (const [plan, satoshis] of outs) t.addOutput({ lockingScript: inheritanceLock(plan), satoshis });
  t.addOutput({ lockingScript: beaconScript(owner), satoshis: 1 });
  return t;
}
const lockUp = (plan: InheritancePlan, sats = 50_000) => pay(plan.ownerPubKey, [[plan, sats]]);

/** A chain that knows every transaction and who spent what. The newest is listed first. */
function chainOf(txs: Transaction[], over: Partial<Reader> = {}): Reader {
  const spender = (txid: string, v: number) =>
    txs.find((t) => t.inputs.some((i) => from(i) === txid && i.sourceOutputIndex === v));
  return {
    history: async (a) => {
      const p2 = new P2PKH().lock(a).toHex();
      return txs
        .filter((t) => t.outputs.some((o) => o.lockingScript.toHex() === p2))
        .map(id)
        .reverse();
    },
    rawTx: async (txid) => {
      const t = txs.find((x) => id(x) === txid);
      if (!t) throw new Error('Transaction not found.');
      return t.toHex();
    },
    spent: async (txid, vouts) => new Set(vouts.filter((v) => spender(txid, v))),
    spentBy: async (txid, v) => {
      const t = spender(txid, v);
      return t ? id(t) : null;
    },
    ...over,
  };
}

const checkInOnce = async (lockTx: Transaction, plan: InheritancePlan, height = 1_050_000) => {
  const next = checkIn(plan, height);
  return { next, tx: await sign.signCheckIn({ lockTx, vout: 0, plan, next, owner: await ownerSigner(wallet, 0) }) };
};
const takeBack = async (lockTx: Transaction, plan: InheritancePlan) =>
  sign.signWithdraw({ lockTx, vout: 0, plan, owner: await ownerSigner(wallet), payTo: address() });
const never = () => new Promise<never>(() => {});
const quick = { askMs: 60, crossCheckMs: 250, readMs: 400 };
const inFile = (plan: InheritancePlan, t: Transaction) => ({ ...plan, fundingTxid: id(t), vout: 0 });
const unknown = async () => {
  throw new Error('Unknown UTXO');
};

describe('a slow chain service', () => {
  test('a question that is never answered is given up on, and stopped', async () => {
    let stopped = 0;
    const hang = ((_u: string, i?: RequestInit) => {
      i?.signal?.addEventListener('abort', () => stopped++);
      return never();
    }) as unknown as typeof fetch;
    const chain = wocChain(hang, 40);
    const inTime = <T>(p: Promise<T>) => Promise.race([p, Bun.sleep(800).then(() => 'still waiting')]);
    await expect(inTime(chain.rawTx('11'.repeat(32)))).rejects.toThrow('too long');
    await expect(inTime(chain.history('1x'))).rejects.toThrow('too long');
    await expect(inTime(chain.spent('11'.repeat(32), [0]))).rejects.toThrow('too long');
    // an answer that starts and never ends counts too
    const half = (async () => ({ ok: true, status: 200, text: never, json: never })) as unknown as typeof fetch;
    await expect(inTime(wocChain(half, 40).rawTx('1'))).rejects.toThrow('too long');
    expect(stopped).toBe(3);
  });

  test('the address is read unconfirmed first, then newest first', async () => {
    const rows = (l: [string, number][]) =>
      new Response(JSON.stringify({ result: l.map(([tx_hash, height]) => ({ tx_hash, height })) }));
    const chain = wocChain((async (u: string) =>
      u.includes('/unconfirmed/')
        ? rows([['new', 0]])
        : rows([
            ['old', 5],
            ['later', 9],
          ])) as never);
    expect(await chain.history('1x')).toEqual(['new', 'later', 'old']);
  });

  test('payments that never arrive don’t stall an heir: a set time, and “couldn’t be fully checked”', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const junk = Array.from({ length: 300 }, () => PrivateKey.fromRandom().toHex());
    const real = chainOf([lock]);
    const slow = chainOf([lock], {
      history: async (a) => [...junk, ...(await real.history(a))],
      rawTx: (t) => (junk.includes(t) ? never() : real.rawTx(t)),
    });
    const t0 = Date.now();
    const found = await findPlanLock(inFile(plan, lock), slow, quick);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(found?.txid).toBe(id(lock));
    expect(found?.unchecked).toBe(true);
    // an address whose list never arrives: the same
    const deaf = chainOf([lock], { history: never });
    expect((await findPlanLock(inFile(plan, lock), deaf, quick))?.unchecked).toBe(true);
    // and when all of it was read, there is nothing to warn about
    expect((await findPlanLock(inFile(plan, lock), real))?.unchecked).toBeUndefined();
  });

  test('a huge transaction at the address is not opened, and the answer says so', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const real = chainOf([lock]);
    const big = 'ab'.repeat(32);
    const chain = chainOf([lock], {
      history: async (a) => [big, ...(await real.history(a))],
      rawTx: async (t) => (t === big ? '00'.repeat(3_000_000) : real.rawTx(t)),
    });
    const found = await findPlanLock(inFile(plan, lock), chain);
    expect([found?.txid, found?.unchecked]).toEqual([id(lock), true]);
  });

  test('300 payments from strangers and a service that is behind: today’s dates, never the old ones', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const { tx, next } = await checkInOnce(lock, plan);
    const spam = Array.from({ length: 300 }, () => pay(plan.ownerPubKey, []));
    const behind = { spent: async () => new Set<number>(), spentBy: async () => null };
    const found = await findPlanLock(inFile(plan, lock), chainOf([lock, tx, ...spam], behind));
    expect(found?.plan.heirsHeight).toBe(next.heirsHeight);
    expect(found?.unchecked).toBeUndefined();
  }, 15_000);
});

describe('the block height', () => {
  const now = Date.UTC(2026, 11, 30, 12);
  const ask = (...a: (number | undefined | (() => Promise<number>))[]) =>
    derive.confirmedHeight(
      a.map((x) => (typeof x === 'function' ? x : async () => x)),
      { ms: 40, othersMs: 40, now },
    );

  test('one far from what the date suggests is refused', async () => {
    await expect(ask(5_000_000)).rejects.toThrow('Couldn’t confirm the block height');
    await expect(ask(5_000_000, 5_000_000)).rejects.toThrow('Couldn’t confirm the block height');
    await expect(ask(700_000, never)).rejects.toThrow('Couldn’t confirm the block height');
    await expect(ask(undefined, 0)).rejects.toThrow('Couldn’t confirm the block height');
    expect(await ask(5_000_000, 982_060)).toBe(982_060);
    expect(await ask(982_060, 5_000_000)).toBe(982_060);
  });

  test('of two that fit, the lower one: too high would keep the heirs out', async () => {
    expect(await ask(984_500, 982_060)).toBe(982_060);
  });

  test('the second source is used when the first fails or never answers', async () => {
    expect(await ask(never, 982_060)).toBe(982_060);
    expect(await ask(unknown, 982_060)).toBe(982_060);
  });

  test('years from now, today’s real height still fits, with room for faster or slower blocks', () => {
    const years = (n: number) => now + n * 365.25 * 86_400_000;
    for (const n of [0, 1, 5, 20])
      for (const speed of [0.97, 1, 1.03])
        expect(derive.plausibleHeight(982_080 + Math.round(n * 52_596 * speed), years(n))).toBe(true);
    expect(derive.plausibleHeight(982_080 + 52_596, years(0))).toBe(false);
  });

  test('without one, nothing is locked, and the page asks both sources', async () => {
    expect(fund.fundingMismatch(await planFor(), 0, false)).toContain('Couldn’t confirm the block height');
    expect(await Bun.file(new URL('./BTrustPage.tsx', import.meta.url)).text()).toMatch(
      /confirmedHeight\(\[\s*async \(\) => apiContext\.services\?\.chaintracks\.currentHeight\(\),\s*\(\) => wocHeight\(\)/,
    );
  });
});

describe('what the chain service says is checked', () => {
  test('a made-up check-in is never believed', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const { tx, next } = await checkInOnce(lock, plan);
    const late = { ...plan, heirsHeight: 499_000_000, leadHeight: 499_000_001 };
    // unsigned, and with a real check-in's signature copied on
    const fake = lockUp(late, 9_000_000);
    fake.inputs[0].sourceTXID = id(lock);
    const copied = lockUp(late, 9_000_000);
    copied.inputs[0].sourceTXID = id(lock);
    copied.inputs[0].unlockingScript = tx.inputs[0].unlockingScript;
    for (const lie of [fake, copied]) {
      const real = chainOf([lock, tx, lie]);
      for (const file of [plan, inFile(plan, lock)]) {
        expect((await findPlanLock(file, real))?.plan.heirsHeight).toBe(next.heirsHeight);
        // named as the spender too, and with nothing but the lie to go on: "couldn't check"
        await expect(findPlanLock(file, chainOf([lie, lock]))).rejects.toThrow('Couldn’t check');
      }
    }
  });

  test('spent, with nobody saying where: couldn’t check, not “no coins”', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const chain = chainOf([lock], { spent: async () => new Set([0]), spentBy: async () => null });
    for (const file of [plan, inFile(plan, lock)])
      await expect(findPlanLock(file, chain)).rejects.toThrow('Couldn’t check');
  });

  test('a file whose own transaction the service doesn’t have: couldn’t check, not “no coins”', async () => {
    const plan = await planFor();
    await expect(findPlanLock(inFile(plan, lockUp(plan)), chainOf([]))).rejects.toThrow('Couldn’t check');
    expect(await findPlanLock(plan, chainOf([]))).toBeNull();
  });

  test('coins seen to be taken back are gone, whatever else can’t be read', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const { tx, next } = await checkInOnce(lock, plan);
    const txs = [lock, tx, await takeBack(tx, next)];
    const real = chainOf(txs);
    const chain = chainOf(txs, { history: async (a) => ['77'.repeat(32), ...(await real.history(a))] });
    for (const file of [plan, inFile(plan, lock)]) expect(await findPlanLock(file, chain)).toBeNull();
  });

  test('a lock whose state can’t be told is shown as not fully checked', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const found = await findPlanLock(inFile(plan, lock), chainOf([lock], { spent: unknown }));
    expect([found?.txid, found?.unchecked]).toEqual([id(lock), true]);
  });
});

describe('a claim two heirs signed with a date years ahead', () => {
  const claimAt = async (lock: Transaction, plan: InheritancePlan, height: number) => {
    const tx = sign.buildHeirsClaim({ lockTx: lock, vout: 0, plan, payTo: address(), height });
    const sigs = [await sign.heirSignature(tx, plan, family.signers[1])];
    sigs.push(await sign.heirSignature(tx, plan, family.signers[2]));
    return sign.finishHeirsClaim(tx, plan, sigs);
  };
  const now = 1_000_100;
  // It pays the owner's address too, or the service names it as the spender.
  const cases = async (height: number) => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const claim = await claimAt(lock, plan, height);
    const real = chainOf([lock, claim]);
    // Only at an address that was used: at every one, the scan would never meet an empty one, and would walk all 200.
    const listed = {
      history: async (a: string) => {
        const at = await real.history(a);
        return at.length ? [id(claim), ...at] : at;
      },
    };
    const readers = [chainOf([lock, claim]), chainOf([lock, claim], listed)];
    readers.push(
      chainOf([lock, claim], { ...listed, spent: async () => new Set<number>(), spentBy: async () => null }),
    );
    readers.push(chainOf([lock, claim], { ...listed, spentBy: async () => null }));
    return { plan, lock, readers };
  };

  test('the coins are still found, by the owner and by an heir', async () => {
    const { plan, lock, readers } = await cases(now + 200_000);
    for (const chain of readers) {
      for (const file of [plan, inFile(plan, lock)])
        expect((await findPlanLock(file, chain, { height: now }))?.txid).toBe(id(lock));
      expect((await scanForLocks(keys, chain, { height: now })).locks.map((l) => l.spent)).toEqual([false]);
    }
  }, 20_000);

  test('“spent” with no spend to show never hides a lock from its owner', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const spent = async () => new Set([0]);
    const nobody = async () => '77'.repeat(32);
    for (const spentBy of [undefined, async () => null, nobody, unknown]) {
      const { locks } = await scanForLocks(keys, chainOf([lock], { spent, spentBy }), { height: now });
      expect(locks.map((l) => [l.spent, l.unchecked])).toEqual([[false, true]]);
    }
    // coins really taken back, shown by the service only
    const gone = chainOf([lock, await takeBack(lock, plan)]);
    expect((await scanForLocks(keys, gone, { height: now })).locks.map((l) => l.spent)).toEqual([true]);
  });

  test('without a confirmed height, today’s date is used', async () => {
    const { plan, lock, readers } = await cases(400_000_000);
    expect((await findPlanLock(inFile(plan, lock), readers[1]))?.txid).toBe(id(lock));
    expect((await scanForLocks(keys, readers[1])).locks[0].spent).toBe(false);
  });

  test('a claim that can be in a block by now is a spend', async () => {
    const { plan, lock, readers } = await cases(now);
    for (const chain of readers.slice(0, 2)) {
      expect(await findPlanLock(inFile(plan, lock), chain, { height: now })).toBeNull();
      expect((await scanForLocks(keys, chain, { height: now })).locks[0].spent).toBe(true);
    }
  });
});

describe('the owner’s scan', () => {
  test('one lock that can’t be checked is marked, and doesn’t stop the rest', async () => {
    const plan = await planFor();
    const [bad, good, other] = [lockUp(plan, 40_000), lockUp(plan, 50_000), lockUp(await planFor(1), 60_000)];
    const real = chainOf([bad, good, other]);
    const chain = chainOf([bad, good, other], {
      spent: async (t, v) => (t === id(bad) ? unknown() : real.spent(t, v)),
    });
    const { locks, nextSlot } = await scanForLocks(keys, chain);
    expect(locks.map((l) => [l.sats, l.spent, !!l.unchecked]).sort()).toEqual([
      [40_000, false, true],
      [50_000, false, false],
      [60_000, false, false],
    ]);
    expect(nextSlot).toBe(2);
  });

  test('specks are never asked about, no question names more than 20, and one bad one spoils no others', async () => {
    const plan = await planFor();
    const t = pay(plan.ownerPubKey, [
      ...Array.from({ length: 1200 }, (): [InheritancePlan, number] => [plan, 1]),
      ...Array.from({ length: 45 }, (_, i): [InheritancePlan, number] => [plan, 1000 + i]),
    ]);
    const asked: number[] = [];
    const chain = chainOf([t], {
      spent: async (_t, v) => {
        asked.push(v.length);
        return new Set();
      },
    });
    const { locks } = await scanForLocks(keys, chain, { funded: new Set([id(t)]) });
    expect(asked).toEqual([20, 20, 5]);
    expect(locks.length).toBe(45);
    const picky = chainOf([t], { spent: async (_t, v) => (v.includes(1203) ? unknown() : new Set<number>()) });
    const r = await scanForLocks(keys, picky, { funded: new Set([id(t)]) });
    expect(r.locks.filter((l) => l.unchecked).map((l) => l.vout)).toEqual([1203]);
  }, 20_000);

  test('a lock is the owner’s only when this wallet funded it, or the owner’s own signature moved it', async () => {
    const mine = await planFor();
    const strangers = await people();
    // A stranger can lock coins with this owner's key and heirs of their own choosing…
    const evil = await planFor(0, strangers.heirs, 900_000);
    const planted = lockUp(evil, 80_000);
    // …and those heirs can really move the coins on into a later lock. It is a true spend, but not the owner's.
    const later = { ...evil, heirsHeight: 1_500_000, leadHeight: 1_500_001 };
    const claim = sign.buildHeirsClaim({ lockTx: planted, vout: 0, plan: evil, payTo: address(), height: 950_000 });
    claim.outputs[0].lockingScript = inheritanceLock(later);
    claim.addOutput({ lockingScript: beaconScript(evil.ownerPubKey), satoshis: 1 });
    claim.outputs[0].satoshis! -= 1;
    const sigs = [];
    for (const s of strangers.signers.slice(0, 2)) sigs.push(await sign.heirSignature(claim, evil, s));
    const moved = await sign.finishHeirsClaim(claim, evil, sigs);
    expect(sign.verifySpend(moved)).toBe(true);
    const lock = lockUp(mine);
    const { tx } = await checkInOnce(lock, mine);
    // A made-up "check-in" of the planted lock, with a signature copied from a real one.
    const fake = lockUp({ ...evil, heirsHeight: 1_600_000, leadHeight: 1_600_001 });
    fake.inputs[0].sourceTXID = id(planted);
    fake.inputs[0].unlockingScript = tx.inputs[0].unlockingScript;
    const txs = [planted, moved, lock, tx, fake];
    const own = async (funded?: Set<string>) =>
      (await scanForLocks(keys, chainOf(txs), { funded })).locks.filter((l) => l.own).map((l) => l.txid);
    expect(await own()).toEqual([id(tx)]);
    expect((await own(new Set([id(lock)]))).sort()).toEqual([id(lock), id(tx)].sort());
  });

  test('strangers’ locks can’t use up the time for the owner’s own', async () => {
    const plan = await planFor();
    const lock = lockUp(plan);
    const { tx } = await checkInOnce(lock, plan);
    // Same owner key and dates as the real plan, other heirs.
    const planted = Array.from({ length: 40 }, () => lockUp({ ...plan, heirs: strangers() }));
    const real = chainOf([lock, tx, ...planted]);
    const slow = chainOf([lock, tx, ...planted], {
      spent: (t, v) => (planted.some((p) => id(p) === t) ? never() : real.spent(t, v)),
    });
    // 40 strangers' locks that never answer need 40 x askMs, more than the whole readMs: the time runs out, and the
    // owner's own lock must already have been asked about. A 250 ms budget was too tight on a busy machine (the owner's
    // own check didn't fit); 1 s holds with every core busy.
    const askMs = 40;
    const readMs = 1000;
    expect(40 * askMs).toBeGreaterThan(readMs);
    const t0 = Date.now();
    const { locks } = await scanForLocks(keys, slow, { askMs, readMs });
    expect(Date.now() - t0).toBeLessThan(3 * readMs);
    const own = locks.find((l) => l.txid === id(tx));
    expect([own?.own, own?.spent, own?.unchecked]).toEqual([true, false, undefined]);
    expect(locks.filter((l) => l.unchecked).length).toBe(40);
  }, 20_000);

  test('a lock not proven to be the owner’s is marked, shows its heirs’ keys first, and never becomes the plan', async () => {
    const page = await Bun.file(new URL('./CheckInPanel.tsx', import.meta.url)).text();
    expect(page).toMatch(/if \(own\) onPreview\(/);
    expect(page.match(/onPreview\(/g)?.length).toBe(1);
    expect(page).toContain('Not proven to be yours');
    expect(page).toMatch(/l\.own \|\| shown === `\$\{l\.txid\}:\$\{l\.vout\}` \?/);
  });
});

describe('a new lock never reuses a place', () => {
  const w = {
    getPublicKey: async ({ keyID }: { keyID: string }) => ({ publicKey: await keys(keyID) }),
  } as unknown as Parameters<typeof fund.nextOwnerSlot>[0];

  test('nothing a stranger sends can stop it, or move it back', async () => {
    const chain = chainOf([lockUp(await planFor()), lockUp(await planFor(2))], { rawTx: never, spent: unknown });
    const r = await Promise.race([fund.nextOwnerSlot(w, chain, []), Bun.sleep(1000)]);
    expect(r).toMatchObject({ slot: 3, ownerPubKey: await keys(ownerKeyID(3)) });
  });

  test('an address that can’t be read: no guess', async () => {
    const real = chainOf([lockUp(await planFor(0))]);
    const third = derive.beaconAddress(await keys(ownerKeyID(2)));
    const chain = chainOf([], {
      rawTx: real.rawTx,
      history: async (a) => {
        if (a === third) throw new Error('Could not read the chain.');
        return real.history(a);
      },
    });
    await expect(fund.nextOwnerSlot(w, chain, [])).rejects.toThrow('Could not read');
    // the scan goes on, and doesn't call that place free
    const scan = await scanForLocks(keys, chain);
    expect([scan.locks.length, scan.unread, scan.nextSlot]).toEqual([1, 1, 3]);
  });

  test('a lock saved on this device counts before the service shows it; another account’s doesn’t', async () => {
    const saved: fund.SavedPlan = { txid: '11'.repeat(32), slot: 1, plan: await planFor(1), savedAt: 0 };
    const other = { ...saved, slot: 7, plan: { ...saved.plan, ownerPubKey: family.heirs[0].pubKey } };
    expect((await fund.nextOwnerSlot(w, chainOf([]), [saved, other])).slot).toBe(2);
  });

  test('this wallet’s own transactions: its records and its saved plans', async () => {
    const saved: fund.SavedPlan[] = [{ txid: 'aa', slot: 0, plan: await planFor(), savedAt: 0 }];
    const has = { listActions: async () => ({ totalActions: 1, actions: [{ txid: 'bb' }] }) };
    expect([...(await fund.fundedHere(has as never, saved))].sort()).toEqual(['aa', 'bb']);
    expect([...(await fund.fundedHere({}, saved))]).toEqual(['aa']);
  });
});

test('a claim is only sent when everything it pays goes to the address shown', async () => {
  const plan = await planFor();
  const [a, b] = [address(), address()];
  const claim = sign.buildHeirsClaim({ lockTx: lockUp(plan), vout: 0, plan, payTo: a, height: 1_000_100 });
  expect([sign.paysOnly(claim, a), sign.paysOnly(claim, b)]).toEqual([true, false]);
  claim.addOutput({ lockingScript: new P2PKH().lock(b), satoshis: 5 });
  expect(sign.paysOnly(claim, a)).toBe(false);
  const page = await Bun.file(new URL('./HeirClaimPanel.tsx', import.meta.url)).text();
  expect(page).toMatch(/to === box\.current/);
  expect(page).toMatch(/value=\{payTo\}\s*disabled=\{busy\}/);
  expect(page).toMatch(/Everything goes to \{ready\.to\}/);
});
