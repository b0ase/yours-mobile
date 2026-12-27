import { Hash, Utils } from '@bsv/sdk';

/** The type of bit-sign's identity certificate. On its own (no network code), so the approval sheets can read it too. */
export const KYC_CERT_TYPE_NAME = 'bit-sign.online/kyc/wallet-v1';
export const KYC_CERT_TYPE = Utils.toBase64(Hash.sha256(KYC_CERT_TYPE_NAME, 'utf8'));
