/**
 * Test support: a private key's public key is worked out once. A long history on two pretend devices asks for the same few
 * several hundred times, at over a millisecond each, and that was most of such a test's time. The answers are the real ones.
 */
import { afterAll } from 'bun:test';
import { PrivateKey, type PublicKey } from '@bsv/sdk';

export const rememberPublicKeys = () => {
  const real = PrivateKey.prototype.toPublicKey;
  const known = new Map<string, PublicKey>();
  PrivateKey.prototype.toPublicKey = function (this: PrivateKey) {
    const id = this.toString(16);
    let key = known.get(id);
    if (!key) known.set(id, (key = real.call(this)));
    return key;
  };
  afterAll(() => {
    PrivateKey.prototype.toPublicKey = real;
  });
};
