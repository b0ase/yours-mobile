import { describe, expect, test } from 'bun:test';
import { P1SAT_PROTOCOL } from '../../utils/onesatKeys';
import { Utils } from '@bsv/sdk';

const outputs: { outpoint: string; tags?: string[]; customInstructions?: string }[] = [];
// The wallet's ordinals come in through ownerSigner's `list` parameter: no module mock.
const list = async () => outputs;
const { isListed, keyOf, ownerSigner } = await import('./ownership');
const { PodcastListedError } = await import('./podcasts');

const TX = 'a'.repeat(64);
const fakeCtx = () => {
  const calls: { sig?: Record<string, unknown>; pub?: Record<string, unknown> } = {};
  const wallet = {
    getPublicKey: async (a: Record<string, unknown>) => ((calls.pub = a), { publicKey: '02' + 'b'.repeat(64) }),
    createSignature: async (a: Record<string, unknown>) => ((calls.sig = a), { signature: [0x30, 0x01] }),
  };
  return { ctx: { wallet } as never, calls };
};

describe('podcast ownership signer', () => {
  test('signs the raw message bytes (wallet sha256s data) with the key from customInstructions', async () => {
    outputs.length = 0;
    outputs.push({
      outpoint: `${TX}_2`,
      tags: [`origin:${TX}_0`],
      customInstructions: JSON.stringify({ protocolID: [1, 'P1SAT'], keyID: `${TX}.2` }),
    });
    const { ctx, calls } = fakeCtx();
    const r = await ownerSigner(ctx, `${TX}_0`, list)('bwx-podcast:p:n');
    expect(calls.sig!.data).toEqual(Utils.toArray('bwx-podcast:p:n', 'utf8'));
    expect(calls.sig!.hashToDirectlySign).toBeUndefined();
    expect(calls.sig!.keyID).toBe(`${TX}.2`);
    expect(calls.sig!.counterparty).toBe('self');
    expect(calls.pub!.keyID).toBe(`${TX}.2`);
    expect(r).toEqual({ pubKey: '02' + 'b'.repeat(64), sig: '3001' });
  });
  test('default key is P1SAT with keyID = current outpoint', () => {
    expect(keyOf({ outpoint: `${TX}_5` })).toEqual({
      protocolID: P1SAT_PROTOCOL as never,
      keyID: `${TX}.5`,
      counterparty: 'self',
    });
  });
  test('an NFT someone sent to this wallet signs with their key as the counterparty', async () => {
    const sender = '03' + 'c'.repeat(64);
    outputs.length = 0;
    outputs.push({
      outpoint: `${TX}_3`,
      tags: [`origin:${TX}_0`],
      customInstructions: JSON.stringify({ protocolID: P1SAT_PROTOCOL, keyID: 'sent', counterparty: sender }),
    });
    const { ctx, calls } = fakeCtx();
    await ownerSigner(ctx, `${TX}_0`, list)('m');
    expect(calls.pub).toMatchObject({ keyID: 'sent', counterparty: sender, forSelf: true });
    expect(calls.sig).toMatchObject({ keyID: 'sent', counterparty: sender });
  });
  test('OrdLock-listed NFT → PodcastListedError, never signs', async () => {
    outputs.length = 0;
    outputs.push({ outpoint: `${TX}_1`, tags: [`origin:${TX}_0`, 'ordlock'] });
    expect(isListed(outputs[0])).toBe(true);
    const { ctx, calls } = fakeCtx();
    await expect(ownerSigner(ctx, `${TX}_0`, list)('m')).rejects.toBeInstanceOf(PodcastListedError);
    expect(calls.sig).toBeUndefined();
  });
});
