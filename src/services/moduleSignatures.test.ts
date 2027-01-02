import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createAssetPermissionModules } from '@1sat/permission-module';
import { Beef, MerklePath, P2PKH, PrivateKey, Script, Transaction, TransactionSignature } from '@bsv/sdk';
import { ONE_SIGNATURE_PER_COIN, oneSignaturePerCoin, UNREADABLE_MESSAGE } from './moduleSignatures';

const ADMIN = 'admin.invalid';
const message = (coin: number, outputs = 7, rest = 0) => {
  const m = new Array<number>(182).fill(rest);
  m.fill(coin, 68, 104);
  m[104] = 25;
  m.fill(outputs, 182 - 40, 182 - 8);
  return m;
};
const setup = () => {
  const passed: unknown[] = [];
  const clock = { t: 1_000 };
  const one = { onRequest: async (r: { args: unknown }) => (passed.push(r.args), { args: r.args }) };
  const modules = oneSignaturePerCoin({ '1sat': one }, { adminOriginator: ADMIN, now: () => clock.t });
  const sign = (data: number[], keyID = '1', originator = 'shop.example') =>
    modules['1sat'].onRequest({
      method: 'createSignature',
      args: { data, keyID, protocolID: [0, 'p 1sat'], counterparty: 'self' },
      originator,
    } as never);
  return { passed, clock, modules, sign };
};

test('each coin of an approved payment is signed once; the same request again is answered', async () => {
  const s = setup();
  await s.sign(message(1));
  await s.sign(message(2));
  await s.sign(message(1));
  expect(s.passed).toHaveLength(3);
  await expect(s.sign(message(1), 'another key')).rejects.toThrow(ONE_SIGNATURE_PER_COIN);
  await expect(s.sign(message(1, 7, 9))).rejects.toThrow(ONE_SIGNATURE_PER_COIN);
  expect(s.passed).toHaveLength(3);
  // Another payment, another site, the wallet itself, and much later: each on its own.
  await s.sign(message(1, 8));
  await s.sign(message(1), 'k', 'other.example');
  await s.sign(message(1), 'k', ADMIN);
  s.clock.t += 11 * 60_000;
  await s.sign(message(1), 'later');
  expect(s.passed).toHaveLength(7);
});

test('a refusal does not use the coin up; everything else goes straight to the module', async () => {
  let refuse = true;
  const mod = {
    onRequest: async (r: { args: unknown }) => {
      if (refuse) throw new Error('no');
      return { args: r.args };
    },
  };
  const m = oneSignaturePerCoin({ x: mod }, { adminOriginator: ADMIN });
  const call = (keyID: string) =>
    m.x.onRequest({ method: 'createSignature', args: { data: message(1), keyID }, originator: 'a' } as never);
  await expect(call('1')).rejects.toThrow('no');
  refuse = false;
  await call('2');
  await m.x.onRequest({ method: 'createAction', args: {}, originator: 'a' } as never);
  await m.x.onRequest({ method: 'createSignature', args: { data: [1, 2] }, originator: 'a' } as never);
});

test('every asset module has it', () => {
  const src = readFileSync(new URL('../initWallet.ts', import.meta.url), 'utf8');
  expect(src).toMatch(/oneSignaturePerCoin\(\s*createAssetPermissionModules\(/);
});

describe('with the real module, after an approved payment', () => {
  const SHOP = 'shop.example';
  /** A payment of two coins the person approved: the module signs for those coins without asking. */
  const approved = async (guarded = true) => {
    const src = new Transaction();
    src.addInput({ sourceTXID: '11'.repeat(32), sourceOutputIndex: 0, unlockingScript: new Script(), sequence: 1 });
    const own = new P2PKH().lock(new PrivateKey(5).toAddress());
    for (const satoshis of [5000, 6000]) src.addOutput({ lockingScript: own, satoshis });
    src.merklePath = new MerklePath(900_000, [[{ offset: 0, hash: src.id('hex'), txid: true }]]);
    const tx = new Transaction();
    for (const sourceOutputIndex of [0, 1])
      tx.addInput({ sourceTransaction: src, sourceOutputIndex, unlockingScript: new Script(), sequence: 0xffffffff });
    tx.addOutput({ lockingScript: new P2PKH().lock(new PrivateKey(9).toAddress()), satoshis: 10_000 });
    const beef = new Beef();
    beef.mergeTransaction(tx);
    const atomic = beef.toBinaryAtomic(tx.id('hex'));
    const asked: string[] = [];
    const base = {
      signAction: async () => ({ txid: tx.id('hex'), tx: atomic }),
      listOutputs: async () => ({ totalOutputs: 0, outputs: [] }),
    };
    const made = createAssetPermissionModules({
      wallet: base as never,
      promptHandler: async (r: { kind: string }) => {
        asked.push(r.kind);
        return r.kind === 'transaction';
      },
      adminOriginator: ADMIN,
    });
    const mod = (guarded ? oneSignaturePerCoin(made, { adminOriginator: ADMIN }) : made)['1sat'] as unknown as {
      onRequest(r: unknown): Promise<{ args: { data: unknown } }>;
      onResponse(r: unknown, c: unknown): Promise<unknown>;
    };
    await mod.onRequest({ method: 'createAction', args: { description: 'Pay', outputs: [] }, originator: SHOP });
    await mod.onResponse(
      { signableTransaction: { tx: atomic, reference: 'r1' } },
      { method: 'createAction', originator: SHOP },
    );
    const messageOf = (vin: number) =>
      TransactionSignature.format({
        sourceTXID: src.id('hex'),
        sourceOutputIndex: vin,
        sourceSatoshis: src.outputs[vin].satoshis!,
        transactionVersion: tx.version,
        otherInputs: tx.inputs.filter((_, i) => i !== vin),
        inputIndex: vin,
        outputs: tx.outputs,
        inputSequence: 0xffffffff,
        subscript: own,
        lockTime: tx.lockTime,
        scope: TransactionSignature.SIGHASH_ALL | TransactionSignature.SIGHASH_FORKID,
      });
    const sign = (data: unknown, keyID = '1', more: object = {}) =>
      mod.onRequest({
        method: 'createSignature',
        args: { protocolID: [0, 'p 1sat'], keyID, data, ...more },
        originator: SHOP,
      });
    asked.length = 0;
    return { sign, asked, messageOf };
  };

  test('each coin is signed for once; the module alone would sign the same coin again with anything after it', async () => {
    const bare = await approved(false);
    for (const extra of [[], [0], [0, 0], [0, 0, 0]]) await bare.sign([...bare.messageOf(0), ...extra], 'other');
    expect(bare.asked).toEqual([]);

    const s = await approved();
    await s.sign(s.messageOf(0));
    await s.sign(s.messageOf(0));
    await s.sign(s.messageOf(1));
    expect(s.asked).toEqual([]);
    for (const extra of [[0], [7, 7], [0, 0, 0], new Array<number>(300).fill(1)])
      for (const as of [(m: number[]) => m, (m: number[]) => Uint8Array.from(m)])
        await expect(s.sign(as([...s.messageOf(0), ...extra]), 'other')).rejects.toThrow(UNREADABLE_MESSAGE);
    for (const as of [
      (m: number[]) => m,
      (m: number[]) => Uint8Array.from(m),
      (m: number[]) => Uint8Array.from(m).buffer,
      (m: number[]) => new DataView(Uint8Array.from(m).buffer),
      (m: number[]) => Buffer.from(m),
    ])
      await expect(s.sign(as(s.messageOf(0)), 'other')).rejects.toThrow(ONE_SIGNATURE_PER_COIN);
    expect(s.asked).toEqual([]);
  });
  test('a typed array first counts as the coin’s one signature, and goes on as plain bytes', async () => {
    const s = await approved();
    const r = await s.sign(Uint8Array.from(s.messageOf(0)));
    expect(r.args.data).toEqual(s.messageOf(0));
    await expect(s.sign(s.messageOf(0), 'other')).rejects.toThrow(ONE_SIGNATURE_PER_COIN);
  });
  test('cut short, the length written another way, a hash beside it, or not bytes: refused', async () => {
    const s = await approved();
    const m = s.messageOf(0);
    const longForm = [...m.slice(0, 104), 0xfd, m[104], 0, ...m.slice(105)];
    await s.sign(longForm); // the same coin, so its one signature
    await expect(s.sign(m, 'other')).rejects.toThrow(ONE_SIGNATURE_PER_COIN);
    for (const extra of [1, 4, 8]) await expect(s.sign(m.slice(0, -extra))).rejects.toThrow(UNREADABLE_MESSAGE);
    await expect(s.sign(m, '1', { hashToDirectlySign: new Array(32).fill(1) })).rejects.toThrow(UNREADABLE_MESSAGE);
    await expect(s.sign(m.map((b, i) => (i === 70 ? b + 256 : b)))).rejects.toThrow(UNREADABLE_MESSAGE);
    await expect(s.sign({ length: m.length, ...m })).rejects.toThrow(UNREADABLE_MESSAGE);
    expect(s.asked).toEqual([]);
    await expect(s.sign([1, 2, 3])).rejects.toThrow('user rejected'); // a short one is still asked about
    expect(s.asked).toEqual(['signature']);
  });
  test('a plain message it cannot read as a coin’s is asked about every time, however long, and never just signed', async () => {
    const s = await approved();
    const text = (n: number) => Array.from({ length: n }, (_, i) => 97 + (i % 26));
    const unread = [
      text(157),
      Uint8Array.from(text(200)),
      [...text(104), 0xfd, 0xff, 0xff, ...text(400)], // says its script is longer than the message
      [...text(104), 0xff, ...new Array<number>(8).fill(0xff), ...text(100)],
      s.messageOf(0).slice(0, -12), // a coin's, cut before its outputs end
    ];
    let n = 0;
    for (const m of [...unread, ...unread]) {
      await expect(s.sign(m)).rejects.toThrow('user rejected');
      expect(s.asked).toEqual(new Array(++n).fill('signature'));
    }
  });
});
