/**
 * Owner's phone, 28 Dec 2026: the Seal sheet was approved, "Waiting for request…" stayed up and no signature came back
 * in 90 s, twice. The signature was waiting in the permissions manager behind a running account sync. Real
 * LocalWalletPermissionsManager over a wallet whose database never answers.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hash, PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { SEAL_PROTOCOL } from './sealPass';
import { sealStorageReady, signApprovedSeal } from './sealSign';

const never = () => new Promise<never>(() => undefined);
const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<'waiting'>((r) => setTimeout(() => r('waiting'), ms))]);

const key = PrivateKey.fromRandom();
const keys = new ProtoWallet(key);
/** The account's own wallet while a sync holds its database: keys work, every database read waits. */
const syncing = {
  createSignature: (a: never) => keys.createSignature(a),
  getPublicKey: (a: never) => keys.getPublicKey(a),
  listOutputs: never,
};
const data = Utils.toArray('{"the":"record"}', 'utf8');
const seal = { nonce: 'nonce-aaaaaaaaaaaaaaaa', recordHash: Utils.toHex(Hash.sha256(data)) };

describe('an approved seal is signed while the account is syncing', () => {
  test('what went wrong: through the permissions manager it waits for the database', async () => {
    const mgr = new LocalWalletPermissionsManager(
      syncing as never,
      'admin',
      {},
      { store: new InMemoryPermissionStore() },
    );
    mgr.bindCallback('onProtocolPermissionRequested', (async (r: { requestID: string }) => {
      await mgr.grantPermission({ requestID: r.requestID, ephemeral: true } as never);
    }) as never);
    const slowSite = globalThis.fetch;
    globalThis.fetch = never as never; // the site's manifest.json doesn't come either
    try {
      const out = within(
        mgr.createSignature(
          { protocolID: [...SEAL_PROTOCOL] as [2, string], keyID: seal.nonce, counterparty: 'anyone', data },
          'bitsign.example',
        ),
        300,
      );
      expect(await out).toBe('waiting');
    } finally {
      globalThis.fetch = slowSite;
    }
  });

  test('now it is signed at once, and the signature checks against the identity key', async () => {
    const out = await within(signApprovedSeal(syncing as never, seal, data), 1000);
    if (out === 'waiting') throw new Error('still waiting');
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      protocolID: [...SEAL_PROTOCOL] as [2, string],
      keyID: seal.nonce,
      counterparty: key.toPublicKey().toString(),
      data,
      signature: out.signature,
    });
    expect(valid).toBe(true);
  });

  test('only the record that was approved is signed', async () => {
    let asked = 0;
    const w = { createSignature: async () => (asked++, { signature: [1] }) };
    await expect(signApprovedSeal(w, seal, Utils.toArray('{"another":"record"}', 'utf8'))).rejects.toThrow('changed');
    await expect(signApprovedSeal(w, seal, undefined)).rejects.toThrow('changed');
    expect(asked).toBe(0);
  });
});

describe('a wallet too busy to finish a seal says so before the sheet', () => {
  test('no answer from the database: ERR_WALLET_NOT_READY, which bit-sign retries', async () => {
    const err = (await sealStorageReady({ listOutputs: never }, 20).catch((e: unknown) => e)) as { code?: string };
    expect(err.code).toBe('ERR_WALLET_NOT_READY');
  });
  test('an answer: goes on, and leaves no timer behind', async () => {
    let cleared = 0;
    await sealStorageReady({ listOutputs: async () => ({}) }, 20, { set: () => 1, clear: () => void cleared++ });
    expect(cleared).toBe(1);
  });
  test('a database that fails is reported as it is', async () => {
    const bad = { listOutputs: () => Promise.reject(new Error('broken')) };
    await expect(sealStorageReady(bad, 20)).rejects.toThrow('broken');
  });
});

describe('background.ts', () => {
  const bg = readFileSync(join(import.meta.dir, '..', 'background.ts'), 'utf8');
  const fn = bg.slice(bg.indexOf('const processCWICreateSignature'), bg.indexOf('const processCWIEncrypt'));
  const at = (s: string) => {
    const i = fn.indexOf(s);
    expect(i).toBeGreaterThan(0);
    return i;
  };
  test('ready to pay and to answer, then the sheet, then the checks again, then signed on the account that was asked', () => {
    const order = [
      'await paymentHoldNow()',
      'await sealStorageReady(ctx.baseWallet',
      'await askSealSheet(',
      'if (accountContext !== ctx) throw',
      'if (await siteBlocked(message.originator)) throw siteBlockedError()',
      'if (!pairedGrantAllowed(message.originator)) throw pairingEndedError()',
      'sealPasses?.approve(sealSite, seal)',
      'await signApprovedSeal(ctx.baseWallet',
      'sealPasses?.signed(sealSite, sealRecord)',
      'await w.createSignature(message.params, message.originator)',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
