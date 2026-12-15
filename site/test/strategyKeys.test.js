const { describe, expect, test } = require('bun:test');
const { LockingScript, OP, P2PKH, PrivateKey, Transaction, Utils } = require('@bsv/sdk');
const K = require('../lib/strategyKeys');

process.env.STRATEGY_KEY_SECRET = 'test-only-secret';
const key = PrivateKey.fromRandom();
const addr = key.toAddress();
const sign = (msg) => ({
  message: msg,
  pubkey_hex: key.toPublicKey().toString(),
  signature: Utils.toHex(key.sign(Utils.toArray(msg, 'utf8')).toDER()),
});

const inscribed = (type, body, to) => {
  const p = new P2PKH().lock(to);
  return new LockingScript([
    { op: OP.OP_FALSE },
    { op: OP.OP_IF },
    { op: 3, data: Utils.toArray('ord', 'utf8') },
    { op: OP.OP_1 },
    { op: type.length, data: Utils.toArray(type, 'utf8') },
    { op: OP.OP_0 },
    { op: OP.OP_PUSHDATA1, data: Utils.toArray(body, 'utf8') },
    { op: OP.OP_ENDIF },
    ...p.chunks,
  ]);
};

describe('strategy key service', () => {
  test('proofs bind action, outpoint and time', () => {
    const op = 'a'.repeat(64) + '_0';
    const now = Date.now();
    expect(K.verifyProof('unlock', op, sign(K.proofMessage('unlock', op, now)), now)).toEqual({
      ok: true,
      address: addr,
    });
    expect(K.verifyProof('publish', op, sign(K.proofMessage('unlock', op, now)), now).ok).toBe(false);
    expect(K.verifyProof('unlock', op, sign(K.proofMessage('unlock', op, now - 10 * 60_000)), now).ok).toBe(false);
    const forged = {
      ...sign(K.proofMessage('unlock', op, now)),
      pubkey_hex: PrivateKey.fromRandom().toPublicKey().toString(),
    };
    expect(K.verifyProof('unlock', op, forged, now).ok).toBe(false);
  });

  test('reads the inscription and the payment in a mint', () => {
    const env = JSON.stringify({
      format: 'bwalletx.strategy-nft/1',
      keyHash: 'f'.repeat(64),
      author: { address: addr },
      sale: { priceUsd: 5, copies: 10, payTo: addr },
    });
    const tx = new Transaction();
    tx.addOutput({ lockingScript: inscribed(K.CONTENT_TYPE, env, addr), satoshis: 1 });
    tx.addOutput({ lockingScript: new P2PKH().lock(addr), satoshis: 10_000 });
    tx.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 500 });
    const ins = K.inscriptionOf(tx.outputs[0].lockingScript);
    expect(ins.type).toBe(K.CONTENT_TYPE);
    expect(K.parseEnvelope(ins.body).sale.copies).toBe(10);
    expect(K.paidTo(tx, addr)).toBe(10_000); // the 1-sat ordinal output doesn't count as payment
  });

  test('only a whole standard P2PKH script pays the author (b-Aware 8 Dec 2026)', () => {
    const p2pkh = new P2PKH().lock(addr);
    const tx = new Transaction();
    // The same five opcodes inside OP_FALSE OP_IF … OP_ENDIF never run: the output is anyone's.
    tx.addOutput({
      lockingScript: new LockingScript([
        { op: OP.OP_FALSE },
        { op: OP.OP_IF },
        ...p2pkh.chunks,
        { op: OP.OP_ENDIF },
        { op: OP.OP_TRUE },
      ]),
      satoshis: 50_000,
    });
    tx.addOutput({ lockingScript: new LockingScript([...p2pkh.chunks, { op: OP.OP_TRUE }]), satoshis: 40_000 });
    expect(K.paidTo(tx, addr)).toBe(0);
    tx.addOutput({ lockingScript: p2pkh, satoshis: 30_000 });
    expect(K.paidTo(tx, addr)).toBe(30_000);
    expect(K.paidTo(tx, 'not an address')).toBe(0);
  });

  test('one payment pays for one copy: the first inscribed output of its transaction', () => {
    const env = JSON.stringify({ format: 'bwalletx.strategy-nft/1' });
    const tx = new Transaction();
    tx.addOutput({ lockingScript: inscribed(K.CONTENT_TYPE, env, addr), satoshis: 1 });
    tx.addOutput({ lockingScript: inscribed(K.CONTENT_TYPE, env, addr), satoshis: 1 });
    tx.addOutput({ lockingScript: new P2PKH().lock(addr), satoshis: 10_000 });
    const txid = tx.id('hex');
    expect(K.paidFor(tx, `${txid}_0`, addr)).toBe(10_000);
    expect(K.paidFor(tx, `${txid}_1`, addr)).toBe(0);
    expect(K.paidFor(tx, `${txid}_2`, addr)).toBe(0);
  });

  test("the indexer's origin is an outpoint or the lookup fails", async () => {
    const before = globalThis.fetch;
    const answer = (origin) => {
      globalThis.fetch = async () => new Response(JSON.stringify({ origin }), { status: 200 });
    };
    try {
      const op = `${'a'.repeat(64)}_0`;
      answer(`${'A'.repeat(64)}.0`);
      expect(await K.chain.origin(op)).toBe(op);
      answer(`${op}&or=(x)`);
      await expect(K.chain.origin(op)).rejects.toThrow('Bad origin from the indexer');
      answer('');
      expect(await K.chain.origin(op)).toBeNull();
    } finally {
      globalThis.fetch = before;
    }
  });

  test('content keys are sealed at rest', () => {
    const k = Buffer.from('k'.repeat(32)).toString('base64');
    const sealed = K.sealKey(k);
    expect(sealed).not.toContain(k);
    expect(K.openKey(sealed)).toBe(k);
  });
});

describe('contract envelopes', () => {
  const { parseContractEnvelope } = require('../lib/contracts');
  const ok = {
    format: 'bwalletx.contract-nft/1',
    author: { name: 'b', address: '1x' },
    sale: { priceUsd: 0, copies: 10, payTo: '1x' },
    contract: { format: 'bwalletx.contract/1', name: '$1 Bond Vault', network: 'testnet' },
  };
  test('valid contract envelopes parse; bad ones do not', () => {
    expect(parseContractEnvelope(JSON.stringify(ok))?.contract.name).toBe('$1 Bond Vault');
    expect(parseContractEnvelope(JSON.stringify({ ...ok, contract: { ...ok.contract, network: 'moon' } }))).toBeNull();
    expect(parseContractEnvelope(JSON.stringify({ ...ok, sale: { ...ok.sale, copies: 0 } }))).toBeNull();
    expect(parseContractEnvelope('nope')).toBeNull();
  });
});

describe('owns: only a real P2PKH lock counts (b-Aware 912)', () => {
  const op = `${'c'.repeat(64)}_0`;
  const chainWith = (lockingScript) => ({
    tx: async () => ({ outputs: [{ satoshis: 1, lockingScript }] }),
    spent: async () => false,
  });
  const p2pkh = new P2PKH().lock(addr).chunks;
  const other = new P2PKH().lock(PrivateKey.fromRandom().toAddress()).chunks;
  const dead = [{ op: OP.OP_FALSE }, { op: OP.OP_IF }, ...p2pkh, { op: OP.OP_ENDIF }];

  test('accepts a plain lock, an inscription before it, and a MAP / OP_RETURN tail', async () => {
    expect((await K.owns(op, addr, chainWith(new LockingScript(p2pkh)))).ok).toBe(true);
    expect((await K.owns(op, addr, chainWith(inscribed(K.CONTENT_TYPE, '{}', addr)))).ok).toBe(true);
    const tail = new LockingScript([...p2pkh, { op: OP.OP_RETURN }, { op: 3, data: [1, 2, 3] }]);
    expect((await K.owns(op, addr, chainWith(tail))).ok).toBe(true);
  });

  test('refuses the pattern in a dead branch, inside a push, or behind other code', async () => {
    const bad = [
      new LockingScript([...dead, ...other]), // our P2PKH never runs; someone else's does
      new LockingScript([...other, ...dead]),
      new LockingScript([{ op: 25, data: new P2PKH().lock(addr).toBinary() }, { op: OP.OP_DROP }, ...other]),
      new LockingScript([{ op: OP.OP_TRUE }, { op: OP.OP_DROP }, ...p2pkh]),
      new LockingScript([...p2pkh, { op: OP.OP_DROP }, { op: OP.OP_TRUE }]),
    ];
    for (const s of bad) expect((await K.owns(op, addr, chainWith(s))).ok).toBe(false);
  });
});
