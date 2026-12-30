import { describe, expect, test } from 'bun:test';
import { KeyDeriver, P2PKH, PrivateKey, ProtoWallet, Transaction } from '@bsv/sdk';
import { BTRUST_PROTOCOL, checkIn, inheritanceLock, type InheritancePlan } from './inheritance';
import {
  beaconAddress,
  beaconScript,
  ownerKeyID,
  planFromScript,
  scanForLocks,
  type ChainReader,
  type OwnerKeys,
} from './derive';
import { buildHeirsClaim, ownerSigner, signCheckIn, signWithdraw } from './sign';

const root = PrivateKey.fromRandom();
const wallet = new ProtoWallet(root);
// Seed-only: keys come straight from the root key (what a restored phrase gives), no plan file, no server.
const keys: OwnerKeys = async (keyID) =>
  new KeyDeriver(root).derivePublicKey(BTRUST_PROTOCOL, keyID, 'self', true).toString();
const heirKeys = [0, 1, 2].map(() => PrivateKey.fromRandom().toPublicKey().toString());
const planFor = async (slot: number, h = 1_000_000): Promise<InheritancePlan> => ({
  v: 1,
  ownerPubKey: await keys(ownerKeyID(slot)),
  heirs: heirKeys.map((pubKey, i) => ({ name: `Heir ${i + 1}`, pubKey })),
  heirsHeight: h,
  leadHeight: h + 30_000,
});

/** A fake chain: transactions indexed by every P2PKH address they pay. */
function fakeChain(txs: Transaction[], spentSet = new Set<string>()): ChainReader & { calls: string[] } {
  const calls: string[] = [];
  const byId = new Map(txs.map((t) => [t.id('hex'), t]));
  return {
    calls,
    history: async (address) => {
      calls.push(address);
      const p2 = new P2PKH().lock(address).toHex();
      return txs.filter((t) => t.outputs.some((o) => o.lockingScript.toHex() === p2)).map((t) => t.id('hex'));
    },
    rawTx: async (txid) => byId.get(txid)!.toHex(),
    spent: async (txid, vouts) => new Set(vouts.filter((v) => spentSet.has(`${txid}:${v}`))),
    spentBy: async (txid, vout) =>
      txs
        .find((t) =>
          t.inputs.some(
            (i) => (i.sourceTXID ?? i.sourceTransaction?.id('hex')) === txid && i.sourceOutputIndex === vout,
          ),
        )
        ?.id('hex') ?? null,
  };
}

function fund(plan: InheritancePlan, sats = 50_000) {
  const t = new Transaction();
  t.addInput({
    sourceTXID: PrivateKey.fromRandom().toHex(),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
    sequence: 0xffffffff,
  });
  t.addOutput({ lockingScript: inheritanceLock(plan), satoshis: sats });
  t.addOutput({ lockingScript: beaconScript(plan.ownerPubKey), satoshis: 1 });
  return t;
}

/** The owner takes a lock's coins back. */
const takeBack = async (lockTx: Transaction, plan: InheritancePlan, slot = 0) => {
  const t = await signWithdraw({
    lockTx,
    vout: 0,
    plan,
    owner: await ownerSigner(wallet, slot),
    payTo: PrivateKey.fromRandom().toAddress(),
  });
  return t;
};

describe('derivation', () => {
  test('slot 0 is the key bTrust has always used (keyID "owner"), later slots differ', async () => {
    const legacy = (await wallet.getPublicKey({ protocolID: BTRUST_PROTOCOL, keyID: 'owner', counterparty: 'self' }))
      .publicKey;
    expect(await keys(ownerKeyID(0))).toBe(legacy);
    expect(ownerKeyID(3)).toBe('owner 3');
    expect(await keys(ownerKeyID(1))).not.toBe(legacy);
    expect(() => ownerKeyID(-1)).toThrow();
  });
  test('the same seed gives the same keys (wallet and bare key deriver agree)', async () => {
    const w = (await wallet.getPublicKey({ protocolID: BTRUST_PROTOCOL, keyID: 'owner 2', counterparty: 'self' }))
      .publicKey;
    expect(await keys('owner 2')).toBe(w);
    expect((await ownerSigner(wallet, 2)).pubKey).toBe(w);
  });
});

describe('planFromScript', () => {
  test('rebuilds the plan byte-for-byte from the lock script', async () => {
    const plan = await planFor(0);
    const got = planFromScript(inheritanceLock(plan));
    expect(got).toEqual(plan);
    expect(planFromScript(inheritanceLock(plan), ['Ann', 'Bob', 'Cy'])?.heirs[1].name).toBe('Bob');
  });
  test('returns null for anything else', async () => {
    expect(planFromScript(new P2PKH().lock(PrivateKey.fromRandom().toAddress()))).toBeNull();
    const s = inheritanceLock(await planFor(0));
    s.chunks.splice(6, 1);
    expect(planFromScript(s)).toBeNull();
  });
});

describe('seed-only scan', () => {
  test('finds locks in slots 0 and 2 (with a gap), marks spent ones, follows check-ins', async () => {
    const p0 = await planFor(0);
    const p2 = await planFor(2, 1_200_000);
    const f0 = fund(p0);
    const f2 = fund(p2);
    // Owner checks in on slot 0: the old lock is spent, the new one carries a beacon to the same slot.
    const ci = await signCheckIn({
      lockTx: f0,
      vout: 0,
      plan: p0,
      next: checkIn(p0, 1_050_000),
      owner: await ownerSigner(wallet),
    });
    const chain = fakeChain([f0, f2, ci], new Set([`${f0.id('hex')}:0`]));
    const { locks, nextSlot } = await scanForLocks(keys, chain, { gapLimit: 3 });
    expect(locks.map((l) => [l.slot, l.spent])).toEqual([
      [0, true],
      [0, false],
      [2, false],
    ]);
    expect(locks[1].plan.heirsHeight).toBe(1_050_000 + 52_601);
    expect(locks[2].plan).toEqual(p2);
    expect(nextSlot).toBe(3);
    // slots 0..5 scanned: stops after 3 empty slots in a row (3, 4, 5).
    expect(chain.calls.length).toBe(6);
    expect(chain.calls[0]).toBe(beaconAddress(p0.ownerPubKey));
  });

  test('a lock beyond the gap limit is not reached; an empty seed costs gapLimit lookups', async () => {
    const far = fund(await planFor(8));
    const chain = fakeChain([far]);
    const r = await scanForLocks(keys, chain, { gapLimit: 5 });
    expect(r.locks).toEqual([]);
    expect(r.nextSlot).toBe(0);
    expect(chain.calls.length).toBe(5);
    expect((await scanForLocks(keys, fakeChain([far]), { gapLimit: 10 })).locks.length).toBe(1);
  });

  test('ignores other owners’ locks paid alongside our beacon', async () => {
    const p0 = await planFor(0);
    const t = fund(p0);
    const other = { ...p0, ownerPubKey: PrivateKey.fromRandom().toPublicKey().toString() };
    t.addOutput({ lockingScript: inheritanceLock(other), satoshis: 999 });
    const { locks } = await scanForLocks(keys, fakeChain([t]));
    expect(locks.length).toBe(1);
    expect(locks[0].vout).toBe(0);
  });
});

test('an heir finds the live lock from the plan file alone', async () => {
  const { findPlanLock } = await import('./derive');
  const p0 = await planFor(0);
  const f0 = fund(p0);
  expect((await findPlanLock(p0, fakeChain([f0])))?.vout).toBe(0);
  // Taken back: only a real spend seen says so. "Spent", with nobody naming where to, is "couldn't check".
  const gone = new Set([`${f0.id('hex')}:0`]);
  expect(await findPlanLock(p0, fakeChain([f0, await takeBack(f0, p0)], gone))).toBeNull();
  await expect(findPlanLock(p0, fakeChain([f0], gone))).rejects.toThrow('Couldn’t check');
  expect(await findPlanLock({ ...p0, heirsHeight: 999_999 }, fakeChain([f0]))).toBeNull();
});

test('a tiny copy of the same lock, before the real one or beside it, does not hide the money', async () => {
  const { findPlanLock } = await import('./derive');
  const p0 = await planFor(0);
  const real = fund(p0);
  const tiny = fund(p0);
  tiny.outputs[0].satoshis = 1;
  const both = fund(p0);
  both.outputs[0].satoshis = 1;
  both.addOutput({ lockingScript: inheritanceLock(p0), satoshis: 70_000_000 });
  for (const order of [
    [tiny, real],
    [real, tiny],
  ])
    expect((await findPlanLock(p0, fakeChain(order)))?.txid).toBe(real.id('hex'));
  expect((await findPlanLock(p0, fakeChain([both])))?.sats).toBe(70_000_000);
  // The real one claimed: a copy too small to pay for its own claim is not a lock.
  expect(
    await findPlanLock(p0, fakeChain([tiny, real, await takeBack(real, p0)], new Set([`${real.id('hex')}:0`]))),
  ).toBeNull();
});

describe('an old plan file still finds the lock after check-ins', () => {
  const owner = () => ownerSigner(wallet);
  /** Fund a plan, then check in `n` times. Returns every transaction, every plan and which outputs are spent. */
  async function checkedIn(n: number, sats = 50_000) {
    const plans = [await planFor(0)];
    const txs = [fund(plans[0], sats)];
    const spent = new Set<string>();
    for (let i = 0; i < n; i++) {
      const next = checkIn(plans[i], 1_000_000 + 10_000 * (i + 1));
      txs.push(await signCheckIn({ lockTx: txs[i], vout: 0, plan: plans[i], next, owner: await owner() }));
      spent.add(`${txs[i].id('hex')}:0`);
      plans.push(next);
    }
    return { plans, txs, spent };
  }

  test('the first file, after three check-ins, finds the newest lock with its new dates and the file’s names', async () => {
    const { findPlanLock } = await import('./derive');
    const { plans, txs, spent } = await checkedIn(3);
    const file = { ...plans[0], heirs: plans[0].heirs.map((h, i) => ({ ...h, name: ['Ana', 'Ben', 'Cleo'][i] })) };
    for (const order of [txs, [...txs].reverse()]) {
      const lock = await findPlanLock(file, fakeChain(order, spent));
      expect(lock?.txid).toBe(txs[3].id('hex'));
      expect(lock?.plan.heirsHeight).toBe(plans[3].heirsHeight);
      expect(lock?.plan.leadHeight).toBe(plans[3].leadHeight);
      expect(lock?.plan.heirs.map((h) => h.name)).toEqual(['Ana', 'Ben', 'Cleo']);
    }
    // a file handed out in the middle works too
    expect((await findPlanLock(plans[1], fakeChain(txs, spent)))?.txid).toBe(txs[3].id('hex'));
  });

  test('two heirs with the first file can claim the newest lock, and not before its new date', async () => {
    const { findPlanLock } = await import('./derive');
    const { plans, txs, spent } = await checkedIn(3);
    const lock = (await findPlanLock(plans[0], fakeChain(txs, spent)))!;
    const payTo = PrivateKey.fromRandom().toAddress();
    const at = (height: number) => () =>
      buildHeirsClaim({ lockTx: lock.tx, vout: lock.vout, plan: lock.plan, payTo, height });
    expect(at(plans[0].heirsHeight)).toThrow('cannot claim yet');
    expect(at(plans[3].heirsHeight)()).toBeInstanceOf(Transaction);
  });

  test('a planted copy with the same keys and other dates is never followed, however big', async () => {
    const { findPlanLock } = await import('./derive');
    const { plans, txs, spent } = await checkedIn(2);
    const planted = fund({ ...plans[0], heirsHeight: 499_000_000, leadHeight: 499_000_001 }, 90_000_000);
    for (const order of [
      [planted, ...txs],
      [...txs, planted],
    ])
      expect((await findPlanLock(plans[0], fakeChain(order, spent)))?.txid).toBe(txs[2].id('hex'));
  });

  test('withdrawn or claimed after a check-in: nothing is found', async () => {
    const { findPlanLock } = await import('./derive');
    const { plans, txs, spent } = await checkedIn(1);
    txs.push(await takeBack(txs[1], plans[1]));
    spent.add(`${txs[1].id('hex')}:0`);
    expect(await findPlanLock(plans[0], fakeChain(txs, spent))).toBeNull();
  });

  test('a file that names its funding transaction is followed without reading the address, so spam can’t hide it', async () => {
    const { findPlanLock } = await import('./derive');
    const { plans, txs, spent } = await checkedIn(3);
    const byInput = (txid: string, vout: number) =>
      txs
        .find((t) =>
          t.inputs.some(
            (i) => (i.sourceTXID ?? i.sourceTransaction?.id('hex')) === txid && i.sourceOutputIndex === vout,
          ),
        )
        ?.id('hex') ?? null;
    const chain: ChainReader = {
      ...fakeChain(txs, spent),
      spentBy: async (t, v) => byInput(t, v),
      history: async () => {
        throw new Error('too much history');
      },
    };
    for (const p of [plans[0], plans[3]]) {
      const lock = await findPlanLock({ ...p, slot: 0, fundingTxid: txs[0].id('hex'), vout: 0 }, chain);
      expect(lock?.txid).toBe(txs[3].id('hex'));
      expect(lock?.plan.heirsHeight).toBe(plans[3].heirsHeight);
    }
  });

  test('a chain service that lies about a transaction, or about what spent the lock, is not believed', async () => {
    const { findPlanLock } = await import('./derive');
    const { plans, txs, spent } = await checkedIn(1);
    const planted = fund({ ...plans[0], heirsHeight: 499_000_000, leadHeight: 499_000_001 }, 90_000_000);
    const base = fakeChain([planted, ...txs], spent);
    const file = { ...plans[0], fundingTxid: txs[0].id('hex'), vout: 0 };
    const wrongSpend: ChainReader = { ...base, spentBy: async () => planted.id('hex') };
    expect((await findPlanLock(file, wrongSpend))?.txid).not.toBe(planted.id('hex'));
    const wrongTx: ChainReader = { ...base, rawTx: async () => planted.toHex() };
    await expect(findPlanLock(plans[0], wrongTx)).rejects.toThrow('isn’t certain');
    // a service that names the wrong spender: the real check-in at the address is still followed
    expect((await findPlanLock(file, wrongSpend))?.txid).toBe(txs[1].id('hex'));
  });

  /** Something extra at an address that was used. At every address, the scan would never meet an empty one and stop. */
  const atUsed = (at: string[], extra: string) => (at.length ? [extra, ...at] : at);

  test('one transaction the service can’t return doesn’t hide the lock, and is never read as “no coins”', async () => {
    const { findPlanLock } = await import('./derive');
    const { plans, txs, spent } = await checkedIn(2);
    const base = fakeChain(txs, spent);
    const dust = '77'.repeat(32);
    const gap: ChainReader = {
      ...base,
      history: async (a) => atUsed(await base.history(a), dust),
      rawTx: async (t) => {
        if (t === dust) throw new Error('Transaction not found.');
        return base.rawTx(t);
      },
    };
    expect((await findPlanLock(plans[0], gap))?.txid).toBe(txs[2].id('hex'));
    // the funding transaction dropped by the service: the address still leads there from a newer file
    const lost: ChainReader = {
      ...gap,
      rawTx: async (t) => {
        if (t === dust || t === txs[0].id('hex')) throw new Error('Transaction not found.');
        return base.rawTx(t);
      },
    };
    expect((await findPlanLock({ ...plans[1], fundingTxid: txs[0].id('hex'), vout: 0 }, lost))?.txid).toBe(
      txs[2].id('hex'),
    );
    // nothing found and something unread: say so
    await expect(findPlanLock(plans[0], lost)).rejects.toThrow('isn’t certain');
    // the owner's own scan skips it too, and says it did
    const scan = await scanForLocks(keys, gap);
    expect(scan.locks.filter((l) => !l.spent).map((l) => l.txid)).toEqual([txs[2].id('hex')]);
    expect(scan.unread).toBeGreaterThan(0);
  });

  test('a service that is behind on “is it spent?” never shows the old dates', async () => {
    const { findPlanLock } = await import('./derive');
    const { plans, txs } = await checkedIn(2);
    const behind: ChainReader = { ...fakeChain(txs, new Set()), spentBy: async () => null };
    for (const file of [plans[0], { ...plans[0], fundingTxid: txs[0].id('hex'), vout: 0 }])
      expect((await findPlanLock(file, behind))?.plan.heirsHeight).toBe(plans[2].heirsHeight);
  });

  test('an error or a missing row for “is it spent?” is not taken as unspent', async () => {
    const { wocChain } = await import('./derive');
    const t = '11'.repeat(32);
    const say = (rows: unknown) => wocChain((async () => new Response(JSON.stringify(rows))) as never);
    await expect(say([]).spent(t, [0])).rejects.toThrow('Could not check');
    await expect(say([{ utxo: { txid: t, vout: 0 }, error: 'unavailable' }]).spent(t, [0])).rejects.toThrow(
      'Could not check',
    );
    await expect(
      say([{ utxo: { txid: t, vout: 0 }, spentIn: { txid: t, vin: 0, status: 'Unknown UTXO' }, error: '' }]).spent(
        t,
        [0],
      ),
    ).rejects.toThrow('Could not check');
    await expect(say({ message: 'busy' }).spent(t, [0])).rejects.toThrow('Could not check');
    expect(await say([{ utxo: { txid: t, vout: 0 }, error: '' }]).spent(t, [0])).toEqual(new Set());
    const spentRow = [{ utxo: { txid: t, vout: 0 }, spentIn: { txid: '22'.repeat(32) }, error: '' }];
    expect(await say(spentRow).spent(t, [0])).toEqual(new Set([0]));
    expect(await say(spentRow).spentBy!(t, 0)).toBe('22'.repeat(32));
  });

  test('the address history is read page by page, and never cut short quietly', async () => {
    const { wocChain } = await import('./derive');
    const page = (rows: string[], nextPageToken?: string) =>
      new Response(JSON.stringify({ result: rows.map((tx_hash) => ({ tx_hash })), nextPageToken }));
    const three = wocChain((async (u: string) =>
      u.includes('/unconfirmed/')
        ? page([])
        : u.includes('token=c')
          ? page(['3'])
          : u.includes('token=b')
            ? page(['2'], 'c')
            : page(['1'], 'b')) as never);
    expect(await three.history('1x')).toEqual(['1', '2', '3']);
    let n = 0;
    const endless = wocChain((async () => page(['x'], `t${n++}`)) as never);
    await expect(endless.history('1x')).rejects.toThrow('too much history');
  });
});
