/**
 * Pre-signed payments — key derivation (docs/PRESIGNED-PAYMENTS.md §1.3).
 *
 * Every key is BRC-42 derived, so the payer side is recoverable from the seed
 * alone and the service side from the service root alone:
 *   P = payer claim key   keyID `<setId>:<slot>`         counterparty = service identity
 *   S = service key       keyID `<setId>:<slot>`         counterparty = payer identity
 *   R = payer refund key  keyID `<setId>:<slot>:refund`  counterparty = self
 */
import type { WalletProtocol } from '@bsv/sdk';

export const PRESIGN_PROTOCOL: WalletProtocol = [2, 'bwalletx presign'];

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function slotKeyId(setId: string, index: number): string {
  if (!ID_RE.test(setId)) throw new Error('presign: setId must be 1-64 chars of [A-Za-z0-9_-]');
  if (!Number.isInteger(index) || index < 0 || index > 9999) throw new Error('presign: slot index out of range');
  return `${setId}:${index}`;
}

export function refundKeyId(setId: string, index: number): string {
  return `${slotKeyId(setId, index)}:refund`;
}

// The slot key derivations that return private keys (payer P/R, service S) live in src/testing/childKeys.ts:
// tests and scripts only. The wallet signs a slot through createSignature and never hands out a child private key.
