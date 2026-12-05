/**
 * TEST AND TOOL HELPERS ONLY: BRC-42 child PRIVATE keys from a raw root key.
 *
 * Never import this from shipped code (src/** outside tests and src/testing). In BRC-42 a child private key plus
 * its tweak gives the root back by subtraction, and the counterparty knows the tweak (for 'anyone' it is public).
 * So shipped modules export public-key helpers only, and the wallet signs through createSignature. The guard test
 * src/mobile/childKeyExports.test.ts checks both rules.
 */
import { KeyDeriver, type PrivateKey, type PublicKey } from '@bsv/sdk';
import { DEAL_PROTOCOL, dealKeyId } from '../mobile/deals/dealLock';
import { ISSUER_KEY_ID, ISSUER_PROTOCOL } from '../mobile/issuer/issuer';
import { PRESIGN_PROTOCOL, refundKeyId, slotKeyId } from '../mobile/presign/keys';
import { ICON_KEY_ID, ICON_PROTOCOL } from '../mobile/tokens/iconOverride';

/** Payer side of a pre-signed slot: private P and R plus the public S (docs/PRESIGNED-PAYMENTS.md §1.3). */
export function payerSlotKeys(
  payerRoot: PrivateKey,
  serviceIdentity: PublicKey,
  setId: string,
  index: number,
): { P: PrivateKey; R: PrivateKey; S: PublicKey } {
  const d = new KeyDeriver(payerRoot);
  const keyId = slotKeyId(setId, index);
  return {
    P: d.derivePrivateKey(PRESIGN_PROTOCOL, keyId, serviceIdentity.toString()),
    R: d.derivePrivateKey(PRESIGN_PROTOCOL, refundKeyId(setId, index), 'self'),
    S: d.derivePublicKey(PRESIGN_PROTOCOL, keyId, serviceIdentity.toString(), false),
  };
}

/** Service side of a pre-signed slot: private S plus the public P. */
export function serviceSlotKeys(
  serviceRoot: PrivateKey,
  payerIdentity: PublicKey,
  setId: string,
  index: number,
): { S: PrivateKey; P: PublicKey } {
  const d = new KeyDeriver(serviceRoot);
  const keyId = slotKeyId(setId, index);
  return {
    S: d.derivePrivateKey(PRESIGN_PROTOCOL, keyId, payerIdentity.toString()),
    P: d.derivePublicKey(PRESIGN_PROTOCOL, keyId, payerIdentity.toString(), false),
  };
}

/** Private side of issuerSigningKey (what the wallet's createSignature uses). */
export function issuerSigningPrivateKey(identityPriv: PrivateKey): PrivateKey {
  return new KeyDeriver(identityPriv).derivePrivateKey(ISSUER_PROTOCOL, ISSUER_KEY_ID, 'anyone');
}

/** Private side of iconSigningKey (what the wallet's createSignature uses). */
export function iconSigningPrivateKey(identityPriv: PrivateKey): PrivateKey {
  return new KeyDeriver(identityPriv).derivePrivateKey(ICON_PROTOCOL, ICON_KEY_ID, 'anyone');
}

/** Deal lock keys with this party's private lock key (`own`); shipped code uses dealPubKeys (dealLock.ts). */
export function dealKeys(root: PrivateKey, ref: string, counterparty: PublicKey | string) {
  const d = new KeyDeriver(root);
  const keyID = dealKeyId(ref);
  const cp = typeof counterparty === 'string' ? counterparty.toLowerCase() : counterparty.toString();
  const own = d.derivePrivateKey(DEAL_PROTOCOL, keyID, cp);
  return {
    own,
    ownPub: own.toPublicKey().toString(),
    theirsPub: d.derivePublicKey(DEAL_PROTOCOL, keyID, cp, false).toString(),
  };
}
