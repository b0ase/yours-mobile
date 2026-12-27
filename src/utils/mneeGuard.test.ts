// MNEE sends are checked against the coins themselves and what the person was shown. All stubs: nothing is sent.
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Cosign } from '@1sat/templates';
import { LockingScript, PrivateKey, Transaction, Utils } from '@bsv/sdk';
import { MNEE_TOKEN_ID } from '../mobile/wallet/holdersRoom';
import {
  MNEE_APPROVER,
  MNEE_FEE_ADDRESS,
  MNEE_FEE_CHANGED,
  MNEE_FEE_NOT_SHOWN,
  MNEE_NEW_COSIGNER,
  MNEE_WRONG_COIN,
  MNEE_WRONG_TOKEN,
  guardedSendMnee,
  mneeFeeLines,
  mneeFeeQuote,
} from './mneeGuard';
import { sweepLegacyMnee } from './sweepLegacyMnee';

const key = PrivateKey.fromRandom();
const me = key.toPublicKey().toAddress();
const them = PrivateKey.fromRandom().toPublicKey().toAddress();
const other = PrivateKey.fromRandom();
const hex = (s: string) => Utils.toHex(Utils.toArray(s, 'utf8'));

const coinScript = (owner: string, amt: number, id = MNEE_TOKEN_ID, cosigner = MNEE_APPROVER) =>
  LockingScript.fromASM(
    `OP_0 OP_IF ${hex('ord')} OP_1 ${hex('application/bsv-20')} OP_0 ${hex(
      JSON.stringify({ p: 'bsv-20', op: 'transfer', id, amt: String(amt) }),
    )} OP_ENDIF ${Cosign.lock(owner, cosigner).toASM()}`,
  );

function rig(o: { config?: object; script?: LockingScript; utxo?: object; raw?: (hex: string) => string } = {}) {
  const src = new Transaction(1, [], [], 0);
  src.addOutput({ lockingScript: o.script ?? coinScript(me, 500_000), satoshis: 1 });
  const submitted: Transaction[] = [];
  let signed = 0;
  const mnee = {
    getConfig: async () => ({
      approver: MNEE_APPROVER,
      feeAddress: MNEE_FEE_ADDRESS,
      burnAddress: '1FGEBTUu7EqWWK5DKrG6pxjEGLahpATnA8',
      mintAddress: '',
      decimals: 5,
      tokenId: MNEE_TOKEN_ID,
      fees: [{ min: 0, max: Number.MAX_SAFE_INTEGER, fee: 100 }],
      ...o.config,
    }),
    getAllUtxos: async () => [
      { txid: src.id('hex'), vout: 0, owners: [me], data: { bsv21: { amt: 500_000 } }, ...o.utxo },
    ],
    fetchRawTx: async () => (o.raw ?? ((h) => h))(src.toHex()),
    submitRawTx: async (h: string) => {
      submitted.push(Transaction.fromHex(h));
      return {};
    },
    getTxStatus: async () => ({ status: 'SUCCESS' }),
  };
  const ctx = {
    services: { mnee },
    wallet: {
      getPublicKey: async () => ({ publicKey: key.toPublicKey().toString() }),
      createSignature: async () => {
        signed++;
        return { signature: [0x30, 0x01, 0x01] };
      },
    },
  } as never;
  const input = {
    recipients: [{ address: them, amount: 1 }],
    derivations: [{ protocolID: [0, 'onesat'], keyID: 'k' }],
  };
  return {
    mnee: mnee as never,
    submitted,
    signed: () => signed,
    send: (confirmed: Parameters<typeof guardedSendMnee.execute>[2] = null) =>
      guardedSendMnee.execute(ctx, input as never, confirmed),
    sweep: () => sweepLegacyMnee({ mneeClient: mnee as never, legacyPrivateKey: key, destinationAddress: them }),
  };
}
const outs = (t: Transaction) => t.outputs.map((x) => Cosign.decode(x.lockingScript)?.address);
const SHOWN = { fee: 100, feeAddress: MNEE_FEE_ADDRESS, approver: MNEE_APPROVER };

describe('an ordinary send', () => {
  test('goes to MNEE with the recipient, the fee and the change to us', async () => {
    for (const shown of [null, SHOWN]) {
      const r = rig();
      expect((await r.send(shown)).error).toBe('no-ticket-id-returned'); // the stub stops there
      expect(r.submitted).toHaveLength(1);
      expect(outs(r.submitted[0])).toEqual([them, MNEE_FEE_ADDRESS, me]);
    }
  });
  test('the sheet shows the fee, and flags an address or co-signer we do not know', async () => {
    const q = await mneeFeeQuote(rig().mnee, 1);
    expect(q).toEqual(SHOWN);
    expect(mneeFeeLines(q)).toEqual([{ address: 'MNEE’s fee', amount: '$0.001 MNEE' }]);
    const odd = mneeFeeLines({ fee: 100, feeAddress: them, approver: other.toPublicKey().toString() });
    expect(odd[0].address).toContain('an address we don’t know');
    expect(odd[1].address).toContain('a key we don’t know');
  });
});

describe('refused before anything is signed', () => {
  const refused = async (r: ReturnType<typeof rig>, why: string, shown?: typeof SHOWN) => {
    expect((await r.send(shown)).error).toContain(why);
    expect(r.signed()).toBe(0);
    expect(r.submitted).toHaveLength(0);
  };
  test('another token id', () => refused(rig({ config: { tokenId: `${'11'.repeat(32)}_0` } }), MNEE_WRONG_TOKEN));
  test('a fee nobody was shown that is not ordinary', () =>
    refused(rig({ config: { fees: [{ min: 0, max: 1e15, fee: 90_000 }] } }), 'too high'));
  test('a fee, fee address or co-signer other than the sheet showed', async () => {
    for (const config of [
      { fees: [{ min: 0, max: 1e15, fee: 101 }] },
      { feeAddress: other.toPublicKey().toAddress() },
      { approver: other.toPublicKey().toString() },
    ])
      await refused(rig({ config }), MNEE_FEE_CHANGED, SHOWN);
  });
  test('a fee above 1 MNEE never reaches the sheet', () =>
    expect(mneeFeeQuote(rig({ config: { fees: [{ min: 0, max: 1e15, fee: 100_001 }] } }).mnee, 50)).rejects.toThrow(
      'too high',
    ));
  test('a co-signer the coins do not use, with no sheet', () =>
    refused(rig({ config: { approver: other.toPublicKey().toString() } }), MNEE_NEW_COSIGNER));
  test('a source transaction that is not the one asked for', () => {
    const another = new Transaction(1, [], [], 0);
    another.addOutput({ lockingScript: coinScript(me, 500_000), satoshis: 1 });
    another.addOutput({ lockingScript: coinScript(me, 1), satoshis: 1 });
    return refused(rig({ raw: () => another.toHex() }), MNEE_WRONG_COIN);
  });
  test('an amount other than what the coin really holds', () =>
    refused(rig({ utxo: { data: { bsv21: { amt: 200_000 } } } }), MNEE_WRONG_COIN));
  test('a coin that belongs to somebody else', () =>
    refused(rig({ script: coinScript(them, 500_000) }), MNEE_WRONG_COIN));
  test('a coin of another token', () =>
    refused(rig({ script: coinScript(me, 500_000, `${'11'.repeat(32)}_0`) }), MNEE_WRONG_COIN));
});

describe('a co-signer MNEE really changed', () => {
  const next = other.toPublicKey().toString();
  test('is used once the coins are on it, or once the person agreed to it on the sheet', async () => {
    const moved = rig({ config: { approver: next }, script: coinScript(me, 500_000, MNEE_TOKEN_ID, next) });
    await moved.send();
    expect(moved.submitted).toHaveLength(1);
    const agreed = rig({ config: { approver: next } });
    await agreed.send({ ...SHOWN, approver: next });
    expect(agreed.submitted).toHaveLength(1);
  });
});

describe('the old-address sweep makes the same checks', () => {
  test('token id, coin amount and co-signer', async () => {
    const bad: [Parameters<typeof rig>[0], string][] = [
      [{ config: { tokenId: `${'11'.repeat(32)}_0` } }, MNEE_WRONG_TOKEN],
      [{ utxo: { data: { bsv21: { amt: 200_000 } } } }, MNEE_WRONG_COIN],
      [{ config: { approver: other.toPublicKey().toString() } }, MNEE_NEW_COSIGNER],
    ];
    for (const [o, why] of bad) {
      const r = rig(o);
      expect((await r.sweep()).error).toBe(why);
      expect(r.submitted).toHaveLength(0);
    }
    const ok = rig();
    await ok.sweep();
    expect(outs(ok.submitted[0])).toEqual([them, MNEE_FEE_ADDRESS]);
  });
});

test('the send sheet passes on the fee it showed; a send that says nothing about it is refused', async () => {
  const r = rig();
  const say = guardedSendMnee.execute as unknown as (c: unknown, i: unknown) => Promise<{ error?: string }>;
  expect((await say({ services: { mnee: r.mnee } }, { recipients: [] })).error).toBe(MNEE_FEE_NOT_SHOWN);
  const page = readFileSync(join(import.meta.dir, '../pages/BsvWallet.tsx'), 'utf8');
  expect(page).toMatch(/lineItems\.push\(\.\.\.mneeFeeLines\(mneeFee\)\);/);
  expect(page.match(/guardedSendMnee\.execute\(/g)).toHaveLength(1);
  expect(page).toMatch(/guardedSendMnee\.execute\(\s*apiContext,\s*\{[^}]*\}[^}]*\},\s*mneeFee,\s*\);/);
});

test('no other code calls sendMnee directly', () => {
  const root = join(import.meta.dir, '..');
  const hits = (readdirSync(root, { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .filter((f) => /\bsendMnee\.execute\(/.test(readFileSync(join(root, f), 'utf8')));
  expect(hits).toEqual(['utils/mneeGuard.ts']);
});
