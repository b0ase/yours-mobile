import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { getKeys } from '../utils/keys';
import { recordFromKeys } from './accountRecord';

const keys = getKeys();
const OWN = ['1Primary', '1Second'];
const right = {
  addresses: { bsvAddress: keys.walletAddress, ordAddress: keys.ordAddress, identityAddress: keys.identityAddress },
  pubKeys: { bsvPubKey: keys.walletPubKey, ordPubKey: keys.ordPubKey, identityPubKey: keys.identityPubKey },
  primaryAddress: '1Second',
};

describe("an account's record follows its keys", () => {
  test('a right one is left alone, with the receive address the user picked', () => {
    expect(recordFromKeys(right, keys, OWN)).toBeNull();
    expect(recordFromKeys(undefined, keys, OWN)).toBeNull();
  });

  test('a receive address the wallet has no key for is replaced; so is a missing one', () => {
    expect(recordFromKeys({ ...right, primaryAddress: '1Stranger' }, keys, OWN)).toEqual({
      primaryAddress: '1Primary',
    });
    expect(recordFromKeys({ ...right, primaryAddress: undefined }, keys, OWN)).toEqual({ primaryAddress: '1Primary' });
  });

  test('a wrong address or public key is put right', () => {
    const addresses = { ...right.addresses, bsvAddress: '1Stranger' };
    const pubKeys = { ...right.pubKeys, identityPubKey: '02ff' };
    expect(recordFromKeys({ ...right, addresses, pubKeys }, keys, OWN)).toEqual({
      addresses: right.addresses,
      pubKeys: right.pubKeys,
    });
  });

  test('checked each time an account opens', () => {
    const src = readFileSync(new URL('../initWallet.ts', import.meta.url), 'utf8');
    expect(src).toContain('const record = recordFromKeys(account, keys, own)');
    expect(src).toContain('[keys.identityAddress]: record as Account');
  });
});
