import { describe, expect, test } from 'bun:test';
import { P2PKH, PrivateKey, Script, Utils, type CreateActionArgs, type WalletInterface } from '@bsv/sdk';
import { buildInscriptionScript } from '@1sat/templates';
import type { OneSatContext } from '@1sat/actions';

(globalThis as Record<string, unknown>).__MINT_FEE_ADDRESS__ = '';
const {
  batchesFrom,
  copyMap,
  copyName,
  COPY_OVERHEAD_BYTES,
  masterMap,
  mintNumberedRun,
  NUMBERED_BATCH,
  numberedCost,
  NumberedRunStopped,
  renamed,
  withNumberedCopies,
} = await import('./numberedRun');
const { txFeeSats } = await import('./mint');
const { lockOfInscription } = await import('./mintMedia');
const { claimedMaster, copyNumber, masterView, sealOf, verifyCopy } = await import('../media/masterCopy');
const { signIssueWithKey } = await import('../issuer/issuer');

/** Stands in for the wallet's issuer key in tests. */
const KEY = PrivateKey.fromRandom();
const SIGNER = KEY.toAddress();
const keySign = async (_ctx: OneSatContext, s: Script) => signIssueWithKey(s, KEY);

const ADDR = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const M = 'a'.repeat(64) + '_0';
const enc = (s: string) => new TextEncoder().encode(s);

/** MAP fields of an inscription script: the pushes after OP_RETURN, "SET", then key/value pairs. */
const mapOf = (hex: string): Record<string, string> => {
  const ret = Script.fromHex(hex).chunks.find((c) => c.op === 0x6a);
  const pushes = Script.fromBinary(ret?.data ?? []).chunks.map((c) =>
    new TextDecoder().decode(new Uint8Array(c.data ?? [])),
  );
  const at = pushes.indexOf('SET');
  const out: Record<string, string> = {};
  for (let i = at + 1; at >= 0 && i + 1 < pushes.length && pushes[i] !== '|'; i += 2) out[pushes[i]] = pushes[i + 1];
  return out;
};

describe('names and MAP', () => {
  test('copy name: "#7 of 1,000", title shortened to fit 100 characters', () => {
    expect(copyName(' Night Drive ', 7, 1000)).toBe('Night Drive #7 of 1,000');
    const long = copyName('x'.repeat(100), 1000, 1000);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.endsWith('… #1,000 of 1,000')).toBe(true);
  });
  test('master is a 1Sat collection of N, edition "master"', () => {
    const m = masterMap(
      { app: 'bWallet', type: 'ord', name: 'Album', kind: 'music', artist: 'Vex' },
      1000,
      ' d ',
      SIGNER,
    );
    expect(m).toMatchObject({
      subType: 'collection',
      edition: 'master',
      editions: '1000',
      artist: 'Vex',
      signer: SIGNER,
    });
    expect(JSON.parse(m.subTypeData)).toEqual({ description: 'd', quantity: 1000, rarityLabels: [], traits: {} });
  });
  test('copy k of N names its master as collection and as master', () => {
    const c = copyMap('bWallet', 'Album', M, 7, 1000, 'music');
    expect(c).toMatchObject({
      app: 'bWallet',
      type: 'ord',
      name: 'Album #7 of 1,000',
      subType: 'collectionItem',
      kind: 'music',
      edition: '7/1000',
      editions: '1000',
      master: M,
    });
    expect(JSON.parse(c.subTypeData)).toEqual({ collectionId: M, mintNumber: 7 });
  });
  test('renamed sets the display name in JSON instructions only', () => {
    expect(JSON.parse(renamed(JSON.stringify({ keyID: 'k', name: 'a #1' }), 'a #2')!)).toEqual({
      keyID: 'k',
      name: 'a #2',
    });
    expect(renamed('not json', 'x')).toBe('not json');
    expect(renamed(undefined, 'x')).toBeUndefined();
    expect(renamed(JSON.stringify({ keyID: 'k' }), 'x')).toBe(JSON.stringify({ keyID: 'k' }));
  });
});

describe('batches and cost', () => {
  test('batches of 100, carrying on from any number', () => {
    expect(NUMBERED_BATCH).toBe(100);
    expect(batchesFrom(250)).toEqual([
      [1, 100],
      [101, 200],
      [201, 250],
    ]);
    expect(batchesFrom(1000).length).toBe(10);
    expect(batchesFrom(250, 101)).toEqual([
      [101, 200],
      [201, 250],
    ]);
    expect(batchesFrom(250, 251)).toEqual([]);
  });
  test('cost: master tx + each batch + 1 sat per copy; 1% fee once', () => {
    const c = numberedCost({ fileBytes: 5e6, coverBytes: 30_000, copyBytes: 20_000, editions: 250, satsPerKb: 100 });
    const per = 20_000 + COPY_OVERHEAD_BYTES;
    const expected =
      txFeeSats(5_030_000, 100) +
      txFeeSats(per * 100, 100) +
      99 +
      txFeeSats(per * 100, 100) +
      99 +
      txFeeSats(per * 50, 100) +
      49;
    expect(c.networkSats).toBe(expected);
    expect(c.txCount).toBe(4);
    expect(c.bytes).toBe(5_030_000 + per * 250);
    expect(c.feeSats).toBe(0); // no fee address built in here
    const f = numberedCost({
      fileBytes: 1e6,
      coverBytes: 0,
      copyBytes: 10_000,
      editions: 30,
      satsPerKb: 100,
      feeAddress: ADDR,
    });
    expect(f.feeSats).toBe(Math.ceil(f.networkSats * 0.01));
  });
  test('carrying on: no master, no second 1% fee, only the copies left', () => {
    const c = numberedCost({
      fileBytes: 5e6,
      coverBytes: 0,
      copyBytes: 20_000,
      editions: 250,
      satsPerKb: 100,
      from: 201,
      feeAddress: ADDR,
    });
    expect(c.txCount).toBe(1);
    expect(c.feeSats).toBe(0);
    expect(c.networkSats).toBe(txFeeSats((20_000 + COPY_OVERHEAD_BYTES) * 50, 100) + 49);
  });
});

describe('withNumberedCopies', () => {
  const lock = new P2PKH().lock(PrivateKey.fromRandom().toAddress());
  test('copies first+1…last follow output 0 with their own MAP, same owner lock', async () => {
    let seen: CreateActionArgs | null = null;
    const wallet = {
      createAction: async (a: CreateActionArgs) => {
        seen = a;
        return { txid: 'f'.repeat(64) };
      },
    } as unknown as WalletInterface;
    const cover = { base64Content: btoa('jpegbytes'), contentType: 'image/jpeg' };
    const first = buildInscriptionScript(lock, enc('jpegbytes'), 'image/jpeg', copyMap('bWallet', 'T', M, 1, 3));
    const ctx = withNumberedCopies(
      { wallet } as OneSatContext,
      cover,
      [1, 2, 3].map((k) => copyMap('bWallet', 'T', M, k, 3)),
      keySign,
    );
    await ctx.wallet.createAction({
      description: 'Create inscription',
      outputs: [
        {
          lockingScript: first.toHex(),
          satoshis: 1,
          outputDescription: 'Inscription',
          basket: '1sat',
          tags: ['type:image/jpeg', 'origin', 'sha256:aa', 'id:q_0'],
          customInstructions: JSON.stringify({ keyID: 'k', name: 'T #1 of 3' }),
        },
        { lockingScript: '6a', satoshis: 0, outputDescription: 'Issuer signature' },
      ],
    });
    const outs = seen!.outputs!;
    expect(outs.length).toBe(4);
    expect(mapOf(outs[0].lockingScript).edition).toBe('1/3');
    expect(mapOf(outs[1].lockingScript).edition).toBe('2/3');
    expect(mapOf(outs[2].lockingScript).name).toBe('T #3 of 3');
    expect(lockOfInscription(outs[2].lockingScript)?.toHex()).toBe(lock.toHex());
    expect(outs[2].tags).toContain('id:q_2');
    expect(JSON.parse(outs[2].customInstructions!).name).toBe('T #3 of 3');
    expect(outs[3].outputDescription).toBe('Issuer signature');
    // every copy, output 0 included, carries a valid AIP signature by the run's signer
    for (const o of outs.slice(0, 3)) {
      const k = Number(mapOf(o.lockingScript).edition.split('/')[0]);
      expect(
        verifyCopy(o.lockingScript, M, { edition: 'master', subType: 'collection', editions: '3', signer: SIGNER })?.k,
      ).toBe(k);
    }
  });
});

describe('mintNumberedRun', () => {
  const lock = new P2PKH().lock(PrivateKey.fromRandom().toAddress());
  /** A fake inscribe: builds output 0 like the real one and calls the (wrapped) wallet; `failOn` = call to fail. */
  const fakeChain = (failOn = -1) => {
    const calls: CreateActionArgs[] = [];
    const signed: string[] = [];
    let n = 0;
    const wallet = {
      createAction: async (a: CreateActionArgs) => {
        calls.push(a);
        return { txid: (calls.length - 1).toString(16).padStart(64, '0') };
      },
    } as unknown as WalletInterface;
    const deps = {
      sign: (ctx: OneSatContext) => ctx,
      // These runs are about numbers and batches. A real signature is ~6 ms of pure arithmetic, so 250 of them took over
      // 5 s on a busy machine; the tests above check real ones. Here: which scripts were handed over to be signed.
      aip: async (_ctx: OneSatContext, script: Script) => {
        signed.push(script.toHex());
        return new Script(script.chunks.slice())
          .writeBin([0x7c])
          .writeBin(Utils.toArray(`signed ${signed.length}`, 'utf8'));
      },
      signer: async () => SIGNER,
      inscribe: {
        execute: async (
          ctx: OneSatContext,
          i: { base64Content: string; contentType: string; map?: Record<string, string> },
        ) => {
          const call = n++;
          if (call === failOn) return { error: 'insufficient funds' }; // before the wallet was asked: certainly not sent
          const body = Uint8Array.from(atob(i.base64Content), (c) => c.charCodeAt(0));
          const r = await ctx.wallet.createAction({
            description: 'Create inscription',
            outputs: [
              {
                lockingScript: buildInscriptionScript(lock, body, i.contentType, i.map).toHex(),
                satoshis: 1,
                outputDescription: 'Inscription',
                basket: '1sat',
                tags: [`type:${i.contentType}`, 'origin', 'id:a_0'],
              },
            ],
          });
          return { txid: r.txid };
        },
      },
    };
    return { calls, signed, deps, ctx: { wallet } as unknown as OneSatContext };
  };
  const input = (editions: number) => ({
    base64Content: btoa('the whole album'),
    contentType: 'audio/mpeg',
    title: 'Album',
    description: '',
    map: { app: 'bWallet', type: 'ord', name: 'Album', kind: 'music' },
    copyCover: { base64Content: btoa('jpg'), contentType: 'image/jpeg' },
    editions,
    feeSats: 0,
  });

  test('250 copies: master tx, then 3 batches numbered 1…250 pointing at the master', async () => {
    const { calls, signed, deps, ctx } = fakeChain();
    const progress: number[] = [];
    const r = await mintNumberedRun(ctx, { ...input(250), onProgress: (p) => progress.push(p.minted) }, deps);
    expect(calls.length).toBe(4);
    expect(r.masterId).toBe(`${'0'.repeat(64)}_0`);
    const master = mapOf(calls[0].outputs![0].lockingScript);
    expect(master).toMatchObject({
      subType: 'collection',
      edition: 'master',
      editions: '250',
      kind: 'music',
      signer: SIGNER,
    });
    const numbers = calls.slice(1).flatMap((c) => c.outputs!.map((o) => mapOf(o.lockingScript).edition));
    expect(numbers.length).toBe(250);
    expect(numbers[0]).toBe('1/250');
    expect(numbers[249]).toBe('250/250');
    expect(new Set(numbers).size).toBe(250);
    // Every copy was signed, each its own script, and the signed script is the one minted.
    expect(signed.map((h) => mapOf(h).edition)).toEqual(numbers);
    const minted = calls.slice(1).flatMap((c) => c.outputs!.map((o) => o.lockingScript));
    expect(minted.every((h, i) => h.startsWith(signed[i]) && h.length > signed[i].length)).toBe(true);
    expect(calls.slice(1).every((c) => c.outputs!.every((o) => mapOf(o.lockingScript).master === r.masterId))).toBe(
      true,
    );
    expect(progress).toEqual([0, 100, 200, 250]);
  });

  test('a batch that fails stops with where to carry on; carrying on mints only the rest', async () => {
    const a = fakeChain(2); // master ok, batch 1 ok, batch 2 fails
    let stopped: InstanceType<typeof NumberedRunStopped> | null = null;
    try {
      await mintNumberedRun(a.ctx, input(250), a.deps);
    } catch (e) {
      stopped = e as InstanceType<typeof NumberedRunStopped>;
    }
    expect(stopped).toBeInstanceOf(NumberedRunStopped);
    expect(stopped!.next).toBe(101);
    expect(stopped!.message).toContain('Minted 100 of 250');
    const b = fakeChain();
    await mintNumberedRun(b.ctx, { ...input(250), resume: { masterId: stopped!.masterId, from: 101 } }, b.deps);
    expect(b.calls.length).toBe(2); // no second master
    const numbers = b.calls.flatMap((c) => c.outputs!.map((o) => mapOf(o.lockingScript).edition));
    expect(numbers[0]).toBe('101/250');
    expect(numbers.length).toBe(150);
    expect(b.signed.length).toBe(150);
  });

  test('fewer than 2 copies is refused', async () => {
    const { deps, ctx } = fakeChain();
    await expect(mintNumberedRun(ctx, input(1), deps)).rejects.toThrow('at least 2');
  });
});

describe('master of a copy (NFT detail)', () => {
  test('copy number', () => {
    expect(copyNumber('7/1000')).toEqual({ k: 7, n: 1000 });
    expect(copyNumber('0/10')).toBeNull();
    expect(copyNumber('11/10')).toBeNull();
    expect(copyNumber('master')).toBeNull();
    expect(copyNumber(7)).toBeNull();
  });
  /** A real copy k of n of master M: picture + owner lock sealed into its MAP, signed by `key`. */
  const lock = new P2PKH().lock(PrivateKey.fromRandom().toAddress());
  const pic = Uint8Array.from(enc('small jpeg'));
  const copy = (
    k: number,
    n: number,
    o: { key?: PrivateKey; map?: Record<string, string>; seal?: string; lock?: Script } = {},
  ) => {
    const l = o.lock ?? lock;
    const seal = o.seal ?? sealOf(buildInscriptionScript(l, pic, 'image/jpeg').toHex());
    const map = { ...(o.map ?? copyMap('bWallet', 'Album', M, k, n, 'music')), seal };
    return signIssueWithKey(buildInscriptionScript(l, pic, 'image/jpeg', map), o.key ?? KEY).toHex();
  };
  const master = { edition: 'master', subType: 'collection', editions: '1000', signer: SIGNER };
  const swapBytes = (hex: string, from: number[], to: number[]) => hex.replace(Utils.toHex(from), Utils.toHex(to));

  test('a genuine signed copy is "Copy k of N" of its master', () => {
    const hex = copy(7, 1000);
    expect(claimedMaster(hex)).toBe(M);
    expect(verifyCopy(hex, M, master)).toEqual({ k: 7, n: 1000, master: M, name: 'Album #7 of 1,000' });
  });
  test('a signed MAP moved onto another owner lock or another picture is rejected', () => {
    const hex = copy(7, 1000);
    const other = new P2PKH().lock(PrivateKey.fromRandom().toAddress());
    const ownLock = lock.chunks[2].data!;
    const moved = swapBytes(hex, ownLock, other.chunks[2].data!);
    expect(moved).not.toBe(hex);
    expect(verifyCopy(moved, M, master)).toBeNull();
    const repainted = swapBytes(hex, Array.from(enc('small jpeg')), Array.from(enc('other jpeg')));
    expect(repainted).not.toBe(hex);
    expect(verifyCopy(repainted, M, master)).toBeNull();
    // a seal that names a different lock than the one the output carries
    const otherSeal = sealOf(buildInscriptionScript(other, pic, 'image/jpeg').toHex());
    expect(verifyCopy(copy(7, 1000, { seal: otherSeal }), M, master)).toBeNull();
  });
  test('forged or mismatched copies are not shown as copies', () => {
    expect(verifyCopy(copy(7, 1000, { key: PrivateKey.fromRandom() }), M, master)).toBeNull();
    expect(verifyCopy(copy(7, 1000), 'b'.repeat(64) + '_0', master)).toBeNull();
    expect(verifyCopy(copy(7, 1000), M, { ...master, edition: '1/1' })).toBeNull();
    expect(verifyCopy(copy(7, 1000), M, { ...master, signer: undefined })).toBeNull();
    expect(verifyCopy(copy(7, 2000), M, master)).toBeNull();
    const extra = { ...copyMap('bWallet', 'Album', M, 7, 1000, 'music'), url: 'https://x' };
    expect(verifyCopy(copy(7, 1000, { map: extra }), M, master)).toBeNull();
    const { app, ...rest } = copyMap('bWallet', 'Album', M, 7, 1000, 'music');
    expect(verifyCopy(copy(7, 1000, { map: { ...rest, app } }), M, master)).toBeNull();
    const wrongNo = {
      ...copyMap('bWallet', 'Album', M, 7, 1000),
      subTypeData: JSON.stringify({ collectionId: M, mintNumber: 8 }),
    };
    expect(verifyCopy(copy(7, 1000, { map: wrongNo }), M, master)).toBeNull();
    const hex = copy(7, 1000);
    const tampered = swapBytes(hex, Array.from(enc('7/1000')), Array.from(enc('8/1000')));
    expect(tampered).not.toBe(hex);
    expect(verifyCopy(tampered, M, master)).toBeNull();
    const seal = sealOf(buildInscriptionScript(lock, pic, 'image/jpeg').toHex());
    const plain = buildInscriptionScript(lock, pic, 'image/jpeg', { ...copyMap('bWallet', 'Album', M, 7, 1000), seal });
    expect(verifyCopy(plain.toHex(), M, master)).toBeNull();
    expect(verifyCopy('zz', M, master)).toBeNull();
  });
  test('only a real master of a picture, video or audio file is shown', () => {
    const real = { edition: 'master', subType: 'collection' };
    expect(masterView(real, 'audio/mpeg')).toBe('audio');
    expect(masterView(real, 'video/mp4')).toBe('video');
    expect(masterView(real, 'image/png')).toBe('image');
    expect(masterView(real, 'image/svg+xml')).toBeNull();
    expect(masterView(real, 'text/html')).toBeNull();
    expect(masterView({ edition: '1/1', subType: 'collection' }, 'audio/mpeg')).toBeNull();
    expect(masterView({ edition: 'master' }, 'audio/mpeg')).toBeNull();
  });
});
