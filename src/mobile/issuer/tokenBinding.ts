import { KeyDeriver, OP, PrivateKey, Script, Utils, type PublicKey, type Transaction } from '@bsv/sdk';
import {
  aipValid,
  ISSUER_APP,
  ISSUER_PROTOCOL,
  MAP_PREFIX,
  normTokenId,
  parseCanonicalSigned,
  verifyIssueTx,
  type IssueVerdict,
} from './issuer';

/**
 * The token-id binding: the second half of an "Issued by" statement.
 *
 * The statement inside the mint tx (issuer.ts) signs a hash of the token output's script, because the token id
 * does not exist until that tx is built. So the same script and statement copied into another tx verify again,
 * and the copy has the same ticker, name and icon. Only something signed AFTER the mint can name the token id:
 *
 *   OP_FALSE OP_RETURN
 *     1PuQa7K62MiKCtssSLKy1kh56WWU7MtUR5 SET app bWallet type issue_token token_id <txid_vout>
 *       identity_key <33-byte hex>
 *   | 15PciHG22SNLQJXMoSUaWVi7WSqc7hCfva BITCOIN_ECDSA <address> <compact sig>
 *
 * Signed by its own child of the issuer's identity key (key id 'token 1'). Not key id '1': room admin signs
 * challenge messages with that one (chat/issuerKey.ts), so it could be coaxed into signing a binding.
 *
 * Published by bindingPublish.ts (behind ISSUER_BINDING_ENABLED) and required by every "Issued by" check
 * (issuerVerify.ts, bmint/check/verify.ts). Pure: no network, no wallet.
 */
export const BINDING_TYPE = 'issue_token';
export const BINDING_KEY_ID = 'token 1';

const { toArray } = Utils;

/** Unsigned binding statement (sign with AIP, [2,'bwallet issuer'] / 'token 1' / 'anyone'). */
export function tokenBindingScript(f: { tokenId: string; identityKey: string }): Script {
  const s = new Script().writeOpCode(OP.OP_FALSE).writeOpCode(OP.OP_RETURN);
  s.writeBin(toArray(MAP_PREFIX, 'utf8'));
  s.writeBin(toArray('SET', 'utf8'));
  const pairs: [string, string][] = [
    ['app', ISSUER_APP],
    ['type', BINDING_TYPE],
    ['token_id', normTokenId(f.tokenId)],
    ['identity_key', f.identityKey.toLowerCase()],
  ];
  for (const [k, v] of pairs) {
    s.writeBin(toArray(k, 'utf8'));
    s.writeBin(toArray(v, 'utf8'));
  }
  return s;
}

/** The public key an issuer signs bindings with, derivable by anyone from the identity key. */
export function bindingSigningKey(identityKey: string): PublicKey {
  return new KeyDeriver(new PrivateKey(1)).derivePublicKey(ISSUER_PROTOCOL, BINDING_KEY_ID, identityKey, false);
}

/** The exact script for these parsed fields, or null if any value is not strictly canonical. */
function rebuild(f: Record<string, string>): Script | null {
  if (f.app !== ISSUER_APP || f.type !== BINDING_TYPE) return null;
  if (!/^[0-9a-f]{64}_(0|[1-9]\d{0,5})$/.test(f.token_id ?? '')) return null;
  if (!/^0[23][0-9a-f]{64}$/.test(f.identity_key ?? '')) return null;
  return tokenBindingScript({ tokenId: f.token_id, identityKey: f.identity_key });
}

/**
 * "Issued by" for `tokenId`, strictly: the mint tx's own statement verifies (verifyIssueTx) AND one of `bindings`
 * is a statement naming this exact token id, signed by the same identity. Anything less is not verified, so a
 * copy of the mint statement on a second token is refused even when ticker, name and icon are identical.
 * `bindings` may come from anywhere (an index is only a pointer): each is checked here.
 */
export function verifyBoundIssue(tokenTx: Transaction, tokenId: string, bindings: Script[]): IssueVerdict {
  const mint = verifyIssueTx(tokenTx, tokenId);
  if (!mint.ok) return mint;
  let reason = 'issuer statement has no token id';
  for (const script of bindings) {
    const p = parseCanonicalSigned(script, rebuild);
    if (!p) continue;
    if (p.fields.token_id !== mint.tokenId) {
      reason = 'issuer statement is for another token';
      continue;
    }
    if (p.fields.identity_key !== mint.identityKey) {
      reason = 'token id is signed by someone else';
      continue;
    }
    if (!aipValid(p.message, p.signature, p.address)) {
      reason = 'invalid signature';
      continue;
    }
    if (bindingSigningKey(mint.identityKey).toAddress() !== p.address) {
      reason = 'signature is not from the stated identity';
      continue;
    }
    return mint;
  }
  return { ok: false, reason };
}
