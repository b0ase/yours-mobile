import type { SymmetricKey, WalletProtocol } from '@bsv/sdk';

/**
 * The permissions manager encrypts the description and notes of every wallet record under one key, and works that key
 * out again (two elliptic-curve steps, 6 to 9 ms) for each record it reads back. A wallet with 1,000 records spent
 * seconds on that every time a list was opened (29 Dec 2026). This keeps that one key for as long as the wallet is
 * open: same key, worked out once. It lives on the key deriver, which already holds the root key, and goes with it on
 * a lock. Every other key is worked out each time, exactly as before.
 */
const PROTOCOL = 'admin metadata encryption';
type Derive<T> = (protocolID: WalletProtocol, keyID: string, counterparty: unknown) => T;
type Deriver = {
  deriveSymmetricKey: Derive<SymmetricKey>;
  deriveSymmetricKeyAsync?: Derive<Promise<SymmetricKey>>;
};

const isMetadata = (p: WalletProtocol, keyID: string, counterparty: unknown) =>
  Array.isArray(p) && p[0] === 2 && p[1] === PROTOCOL && keyID === '1' && counterparty === 'self';

export function keepMetadataKey(deriver: object): void {
  const d = deriver as Deriver;
  let key: SymmetricKey | undefined;
  const sync = d.deriveSymmetricKey.bind(d);
  const slow = d.deriveSymmetricKeyAsync?.bind(d);
  d.deriveSymmetricKey = (p, k, c) => (isMetadata(p, k, c) ? (key ??= sync(p, k, c)) : sync(p, k, c));
  if (slow)
    d.deriveSymmetricKeyAsync = async (p, k, c) =>
      isMetadata(p, k, c) ? (key ??= await slow(p, k, c)) : slow(p, k, c);
}
