import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import { LockingScript, PrivateKey, ProtoWallet, Script, Transaction, type CreateActionArgs } from '@bsv/sdk';
import { deployBsv21 } from '../tickets/mintTicket';
import { deployPersonalToken } from '../names/claimPersonal';
import { ISSUER_BINDING_ENABLED } from '../storeBuild';
import { emptyTokenForm, tokenCost } from '../tokens/token';
import { approvalLines, costSummary } from '../exchange/launch/launch';
import { withFeeOutput } from '../mint/mint';
import { BINDING_FEE_LABEL, bindingFeeSats } from './bindingFee';
import { bindingLabel, pastMintState, publishAfterMint, publishPastMint, registryNotice } from './bindingPublish';
import { parseCanonicalSigned } from './issuer';
import { tokenBindingScript, verifyBoundIssue } from './tokenBinding';

/**
 * Publishing the token-id binding, against a stubbed wallet: real keys and real signatures (ProtoWallet), no
 * network and no broadcast. createAction only records the transaction it was asked to make.
 */
type Action = {
  txid: string;
  isOutgoing: boolean;
  status: string;
  labels: string[];
  outputs: { outputIndex: number; lockingScript: string; satoshis: number }[];
};

let nonce = 1;

// The notice to bit-sign's registry is recorded, never sent.
const notices: [string, string][] = [];
const realSend = registryNotice.send;
beforeAll(() => {
  registryNotice.send = (tokenId, txid) => void notices.push([tokenId, txid]);
});
afterAll(() => {
  registryNotice.send = realSend;
});

function fakeWallet() {
  const key = PrivateKey.fromRandom();
  const proto = new ProtoWallet(key);
  const actions: Action[] = [];
  const txs = new Map<string, Transaction>();
  const asked: CreateActionArgs[] = [];
  const control = { failBinding: false };

  const record = (tx: Transaction, isOutgoing: boolean, labels: string[] = [], status = 'unproven') => {
    const txid = tx.id('hex');
    txs.set(txid, tx);
    actions.push({
      txid,
      isOutgoing,
      status,
      labels,
      outputs: tx.outputs.map((o, i) => ({
        outputIndex: i,
        lockingScript: o.lockingScript.toHex(),
        satoshis: o.satoshis ?? 0,
      })),
    });
    return txid;
  };
  const build = (outputs: { lockingScript: string; satoshis: number }[]) =>
    new Transaction(
      1,
      [],
      outputs.map((o) => ({ lockingScript: LockingScript.fromHex(o.lockingScript), satoshis: o.satoshis })),
      nonce++,
    );

  const wallet = {
    getPublicKey: proto.getPublicKey.bind(proto),
    createSignature: proto.createSignature.bind(proto),
    createHmac: proto.createHmac.bind(proto),
    encrypt: proto.encrypt.bind(proto),
    createAction: async (args: CreateActionArgs) => {
      asked.push(args);
      if (control.failBinding && args.description === 'Issuer proof') throw new Error('broadcast failed');
      const tx = build((args.outputs ?? []) as { lockingScript: string; satoshis: number }[]);
      const txid = record(tx, true, args.labels ?? []);
      return { txid, tx: tx.toAtomicBEEF() };
    },
    listActions: async (a: { labels: string[]; limit?: number; offset?: number }) => {
      const hit = actions.filter((x) => !a.labels.length || a.labels.some((l) => x.labels.includes(l)));
      const offset = a.offset ?? 0;
      return { totalActions: hit.length, actions: hit.slice(offset, offset + (a.limit ?? 10)) };
    },
    listOutputs: async () => ({ totalOutputs: 0, outputs: [] }),
  };
  const ctx = {
    wallet,
    chain: 'main',
    services: {
      getBeefForTxid: async (txid: string) => ({ findTxid: () => ({ tx: txs.get(txid) }) }),
      overlay: { submitBsv21Discovery: async () => undefined },
    },
  } as unknown as OneSatContext;

  const bindings = () => asked.filter((a) => a.description === 'Issuer proof');
  return { ctx, key, actions, txs, asked, bindings, record, build, control };
}

/** registerIssuer (best effort, after a mint) waits 3 s and then calls the network: that timer is never armed here. */
async function offline<T>(run: () => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) =>
    ms === 3000 ? 0 : real(fn, ms)) as unknown as typeof setTimeout;
  try {
    return await run();
  } finally {
    globalThis.setTimeout = real;
  }
}

const mint = (w: ReturnType<typeof fakeWallet>, binding: boolean) =>
  offline(() =>
    deployBsv21(w.ctx, { symbol: 'TEST', amount: '1000', decimals: 0, icon: null, feeSats: 0, binding }, false),
  );

const scriptOf = (a: CreateActionArgs) => Script.fromHex(a.outputs![0].lockingScript);

/** A mint made with publishing off: the "minted before today" case. */
async function oldMint() {
  const w = fakeWallet();
  const tokenId = await mint(w, false);
  return { w, tokenId, tx: w.txs.get(tokenId.split('_')[0])! };
}

describe('the flag', () => {
  test('ON by default (RB, 4 Dec 2026); turned off: no fee on the sheet, no second transaction', async () => {
    expect(ISSUER_BINDING_ENABLED).toBe(true);
    expect(bindingFeeSats(100)).toBeGreaterThan(0);
    expect(bindingFeeSats(100, false)).toBe(0);
    const w = fakeWallet();
    const tokenId = await offline(() =>
      deployBsv21(w.ctx, { symbol: 'TEST', amount: '1', decimals: 0, icon: null, feeSats: 0 }, false),
    );
    // ON by default: the mint, then its proof. Turned off, nothing more is offered or asked.
    expect(w.asked).toHaveLength(2);
    expect(await pastMintState(w.ctx, tokenId, false)).toBe('not-ours');
    expect((await publishPastMint(w.ctx, tokenId, false)).ok).toBe(false);
    expect(w.asked).toHaveLength(2);
  });

  test('on, the fee is a positive whole number of sats', () => {
    expect(bindingFeeSats(100, true)).toBe(52);
    expect(bindingFeeSats(0, true)).toBe(1);
  });
});

describe('publishing with the mint', () => {
  test('a mint publishes exactly one binding, for its own token id, and it verifies', async () => {
    const w = fakeWallet();
    const tokenId = await mint(w, true);
    expect(w.asked).toHaveLength(2);
    expect(w.bindings()).toHaveLength(1);
    const b = w.bindings()[0];
    expect(b.outputs).toHaveLength(1);
    expect(b.outputs![0].satoshis).toBe(0);
    expect(b.labels).toContain(bindingLabel(tokenId));
    const verdict = verifyBoundIssue(w.txs.get(tokenId.split('_')[0])!, tokenId, [scriptOf(b)]);
    expect(verdict.ok).toBe(true);
    const parsed = parseCanonicalSigned(scriptOf(b), (f) =>
      tokenBindingScript({ tokenId: f.token_id, identityKey: f.identity_key }),
    );
    expect(parsed?.fields.token_id).toBe(tokenId);
    // Nothing left to offer, and neither a tap nor a repeat pays again.
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('published');
    await publishPastMint(w.ctx, tokenId, true);
    await publishAfterMint(w.ctx, tokenId, undefined, true);
    expect(w.bindings()).toHaveLength(1);
  });

  test('a mint carrying a fee output (the coin launcher) keeps that fee off the binding', async () => {
    const w = fakeWallet();
    const withFee = withFeeOutput(w.ctx, 500, PrivateKey.fromRandom().toAddress());
    await offline(() =>
      deployBsv21(withFee, { symbol: 'TEST', amount: '1', decimals: 0, icon: null, feeSats: 0, binding: true }, false),
    );
    expect(w.bindings()).toHaveLength(1);
    expect(w.bindings()[0].outputs).toHaveLength(1);
  });

  test('the launch approval sheet shows the proof as its own line, inside the total', () => {
    const cost = { networkSats: 100, launchFeeSats: 0, depositSats: 0, bindingSats: 52, totalSats: 152, txCount: 3 };
    const lines = approvalLines({ ...emptyTokenForm(), ticker: 'T', supply: '1' }, cost, String, false);
    expect(lines).toContainEqual({ label: BINDING_FEE_LABEL, value: '52' });
    expect(costSummary(cost, String)).toContain(`${BINDING_FEE_LABEL} 52`);
    expect(BINDING_FEE_LABEL.length).toBeLessThanOrEqual(16);
  });

  test('the personal token mint publishes one too', async () => {
    const w = fakeWallet();
    const link = await offline(() =>
      deployPersonalToken(
        w.ctx,
        {
          name: 'alice',
          supply: '1000',
          identityAddress: w.key.toAddress(),
          icon: `${'a'.repeat(64)}_0`,
          choice: { kind: 'mint' },
          binding: true,
        },
        false,
      ),
    );
    expect(w.bindings()).toHaveLength(1);
    const tx = w.txs.get(link.tokenId.split('_')[0])!;
    expect(verifyBoundIssue(tx, link.tokenId, [scriptOf(w.bindings()[0])]).ok).toBe(true);
  });

  test('a failed publish does not undo or block the mint, and leaves the row; one tap then publishes', async () => {
    const w = fakeWallet();
    w.control.failBinding = true;
    const tokenId = await mint(w, true);
    expect(tokenId).toMatch(/^[0-9a-f]{64}_0$/);
    expect(w.actions).toHaveLength(1);
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('offer');
    expect(await publishPastMint(w.ctx, tokenId, true)).toEqual({ ok: false, reason: 'broadcast failed' });
    w.control.failBinding = false;
    expect((await publishPastMint(w.ctx, tokenId, true)).ok).toBe(true);
    expect(w.actions.filter((a) => a.labels.includes(bindingLabel(tokenId)))).toHaveLength(1);
  });

  test('a hung publish does not hold the mint, and a tap meanwhile does not start a second one', async () => {
    const { w, tokenId } = await oldMint();
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const wallet = w.ctx.wallet as unknown as { createAction: (a: CreateActionArgs) => Promise<unknown> };
    const real = wallet.createAction;
    wallet.createAction = async (a) => {
      await gate;
      return real(a);
    };
    expect((await publishAfterMint(w.ctx, tokenId, undefined, true, 20)).ok).toBe(false);
    const tap = publishPastMint(w.ctx, tokenId, true);
    release();
    expect((await tap).ok).toBe(true);
    expect(w.bindings()).toHaveLength(1);
  });

  test('a binding the wallet marked failed is offered again', async () => {
    const { w, tokenId } = await oldMint();
    w.record(w.build([]), true, [bindingLabel(tokenId)], 'failed');
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('offer');
  });
});

describe('an earlier mint', () => {
  test('is offered, publishes only on the tap, and only once for two taps', async () => {
    const { w, tokenId, tx } = await oldMint();
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('offer');
    expect(w.bindings()).toHaveLength(0);
    const [a, b] = await Promise.all([publishPastMint(w.ctx, tokenId, true), publishPastMint(w.ctx, tokenId, true)]);
    expect(a.ok && b.ok).toBe(true);
    expect(w.bindings()).toHaveLength(1);
    expect(verifyBoundIssue(tx, tokenId, [scriptOf(w.bindings()[0])]).ok).toBe(true);
  });

  test('is found past the first page of history', async () => {
    const w = fakeWallet();
    for (let i = 0; i < 600; i++) w.record(w.build([]), true);
    const tokenId = await mint(w, false);
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('offer');
  });
});

describe('telling the registry', () => {
  test('a publish sends the binding txid, and a later look does not send it again', async () => {
    const w = fakeWallet();
    const before = notices.length;
    const tokenId = await mint(w, true);
    const sent = w.actions.find((a) => a.labels.includes(bindingLabel(tokenId)))!;
    expect(notices.slice(before)).toEqual([[tokenId, sent.txid]]);
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('published');
    expect(notices.length).toBe(before + 1);
  });

  test('a binding found only in history (an earlier session) is sent when its token page is opened', async () => {
    const w = fakeWallet();
    const tokenId = `${'9a'.repeat(32)}_0`;
    const txid = w.record(w.build([{ lockingScript: '006a', satoshis: 0 }]), true, [bindingLabel(tokenId)]);
    const before = notices.length;
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('published');
    expect(notices.slice(before)).toEqual([[tokenId, txid]]);
    expect(w.asked.length).toBe(0);
  });
});

describe('never published', () => {
  const refused = async (w: ReturnType<typeof fakeWallet>, tokenId: string) => {
    const before = w.asked.length;
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('not-ours');
    expect((await publishPastMint(w.ctx, tokenId, true)).ok).toBe(false);
    expect((await publishAfterMint(w.ctx, tokenId, undefined, true)).ok).toBe(false);
    expect(w.asked).toHaveLength(before);
  };

  test('a received token someone else minted (it arrived, was bought or was imported)', async () => {
    const { tokenId, tx } = await oldMint();
    const w = fakeWallet();
    w.record(tx, false);
    await refused(w, tokenId);
  });

  test('a copy of our statement on a second token that someone else sent us', async () => {
    const { w, tx } = await oldMint();
    const copy = new Transaction(1, [], tx.outputs, nonce++);
    w.record(copy, false);
    const before = w.asked.length;
    const id = `${copy.id('hex')}_0`;
    expect(await pastMintState(w.ctx, id, true)).toBe('not-ours');
    expect((await publishPastMint(w.ctx, id, true)).ok).toBe(false);
    expect(w.asked).toHaveLength(before);
  });

  test('a copy of our statement that this wallet was later made to sign (the original is earlier)', async () => {
    const { w, tokenId, tx } = await oldMint();
    const copy = new Transaction(1, [], tx.outputs, nonce++);
    w.record(copy, true);
    const before = w.asked.length;
    const id = `${copy.id('hex')}_0`;
    expect(await pastMintState(w.ctx, id, true)).toBe('not-ours');
    expect((await publishPastMint(w.ctx, id, true)).ok).toBe(false);
    expect(w.asked).toHaveLength(before);
    expect(await pastMintState(w.ctx, tokenId, true)).toBe('offer');
  });

  test('a mint with no issuer statement', async () => {
    const w = fakeWallet();
    const { tx } = await oldMint();
    const bare = w.build([{ lockingScript: tx.outputs[0].lockingScript.toHex(), satoshis: 1 }]);
    w.record(bare, true);
    await refused(w, `${bare.id('hex')}_0`);
  });
});
