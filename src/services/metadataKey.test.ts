import { describe, expect, test } from 'bun:test';
import { KeyDeriver, PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client';
import { keepMetadataKey } from './metadataKey';

const META: [2, string] = [2, 'admin metadata encryption'];

describe('the wallet’s record key', () => {
  test('is the protocol the permissions manager really uses', () => {
    const named = (WalletPermissionsManager as unknown as { METADATA_ENCRYPTION_PROTOCOL: unknown })
      .METADATA_ENCRYPTION_PROTOCOL;
    expect(named).toEqual(META);
  });

  test('is the same key as before, worked out once; every other key is worked out each time', async () => {
    const root = PrivateKey.fromRandom();
    const plain = new KeyDeriver(root);
    const kept = new KeyDeriver(root);
    keepMetadataKey(kept);
    expect(kept.deriveSymmetricKey(META, '1', 'self').toHex()).toBe(
      plain.deriveSymmetricKey(META, '1', 'self').toHex(),
    );
    expect(kept.deriveSymmetricKey(META, '1', 'self')).toBe(kept.deriveSymmetricKey(META, '1', 'self'));
    expect(await kept.deriveSymmetricKeyAsync(META, '1', 'self')).toBe(kept.deriveSymmetricKey(META, '1', 'self'));
    for (const [p, k, c] of [
      [META, '2', 'self'],
      [META, '1', 'anyone'],
      [[1, 'boffice titles'], '1', 'self'],
    ] as [[1 | 2, string], string, 'self' | 'anyone'][]) {
      expect(kept.deriveSymmetricKey(p, k, c).toHex()).toBe(plain.deriveSymmetricKey(p, k, c).toHex());
      expect(kept.deriveSymmetricKey(p, k, c)).not.toBe(kept.deriveSymmetricKey(p, k, c));
    }
  });

  test('records written before open after, and the other way round; another account’s never do', async () => {
    const root = PrivateKey.fromRandom();
    const deriver = new KeyDeriver(root);
    keepMetadataKey(deriver);
    const a = new ProtoWallet(new KeyDeriver(root) as never);
    const b = new ProtoWallet(deriver as never);
    const args = { protocolID: META, keyID: '1', counterparty: 'self' as const };
    for (const [from, to] of [
      [a, b],
      [b, a],
    ]) {
      const { ciphertext } = await from.encrypt({ ...args, plaintext: Utils.toArray('note', 'utf8') });
      expect(Utils.toUTF8((await to.decrypt({ ...args, ciphertext })).plaintext)).toBe('note');
    }
    const other = new KeyDeriver(PrivateKey.fromRandom());
    keepMetadataKey(other);
    expect(other.deriveSymmetricKey(META, '1', 'self').toHex()).not.toBe(
      deriver.deriveSymmetricKey(META, '1', 'self').toHex(),
    );
  });
});
