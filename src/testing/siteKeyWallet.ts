/**
 * A site's calls through the real permissions manager over real keys, wrapped as initWallet.ts wraps it. The sheet is
 * the callback, answering as background.ts does with Remember on.
 */
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { guardCertificateListing } from '../services/certificateListing';
import { guardKeyOnlyGrants, type memoryKeyOnlyStore } from '../services/keyOnlyGrants';
import { oneUseGrant } from '../services/oneShotGrant';
import { guardSharedKeySigning, isOneUseRequestID } from '../services/sharedKeySigning';

export const ADMIN = 'admin.bwalletx.invalid';
export const SITE = 'shop.example';
export const THEM = PrivateKey.fromRandom().toPublicKey().toString();
type Req = { requestID: string; protocolID: [number, string]; usageType?: string; counterparty?: string };
type Wallet = Record<string, (a: unknown, o?: string) => Promise<Record<string, unknown>>>;

export const siteWallet = (
  o: {
    answer?: (r: Req) => boolean;
    slow?: number;
    remember?: (r: Req) => boolean;
    keyOnly?: boolean;
    notes?: ReturnType<typeof memoryKeyOnlyStore>;
  } = {},
) => {
  const store = new InMemoryPermissionStore();
  const keys = new ProtoWallet(PrivateKey.fromRandom());
  const certs: Record<string, unknown>[] = [];
  const underlying = {
    ...Object.fromEntries(
      ['createSignature', 'verifySignature', 'getPublicKey', 'encrypt', 'decrypt', 'createHmac', 'verifyHmac'].map(
        (k) => [k, (a: never) => (keys as unknown as Record<string, (x: never) => unknown>)[k](a)],
      ),
    ),
    listOutputs: async () => ({ outputs: [], totalOutputs: 0 }),
    listCertificates: async () => ({ totalCertificates: certs.length, certificates: certs }),
  };
  const mgr = new LocalWalletPermissionsManager(underlying as never, ADMIN, {}, { store });
  const sheets: Req[] = [];
  mgr.bindCallback('onProtocolPermissionRequested', (async (r: Req) => {
    sheets.push(r);
    if (o.slow) await new Promise((done) => setTimeout(done, o.slow));
    if (o.answer && !o.answer(r)) return void (await mgr.denyPermission(r.requestID));
    await mgr.grantPermission(
      isOneUseRequestID(r.requestID)
        ? oneUseGrant(r.requestID)
        : { requestID: r.requestID, expiry: 0, ...(o.remember && !o.remember(r) ? { ephemeral: true } : {}) },
    );
  }) as never);
  guardCertificateListing(mgr, { adminOriginator: ADMIN });
  if (o.keyOnly !== false) guardKeyOnlyGrants(mgr, { adminOriginator: ADMIN, store: o.notes });
  const wallet = guardSharedKeySigning(mgr, { adminOriginator: ADMIN }) as unknown as Wallet;
  return { wallet, sheets, keys, certs, uses: () => sheets.map((s) => s.usageType) };
};
