/**
 * A real toolbox wallet on one fake-indexeddb store, for tests that need what the toolbox really builds. The network is
 * a stand-in: what the wallet would broadcast is kept in `sent`, and nothing goes anywhere.
 */
import 'fake-indexeddb/auto';
import {
  Beef,
  KeyDeriver,
  LockingScript,
  MerklePath,
  P2PKH,
  PrivateKey,
  Random,
  type Script,
  Transaction,
  Utils,
} from '@bsv/sdk';
import { StorageIdb, StorageProvider, Wallet, WalletStorageManager } from '@bsv/wallet-toolbox-client';
import { forceLegacyActionBatch } from '../services/actionBatchMode';

const HEIGHT = 971_004;
const PROTOCOL: [0, string] = [0, 'onesat'];
let n = 0;

/** A Run transaction's record output: `out` counts the NFTs that come right after it. */
export const runRecord = (out: number): LockingScript => {
  const json = JSON.stringify({ in: 0, ref: [], out: Array(out).fill('ab'), del: [], cre: [], exec: [] });
  return new LockingScript()
    .writeOpCode(0)
    .writeOpCode(0x6a)
    .writeBin(Utils.toArray('run', 'utf8'))
    .writeBin([5])
    .writeBin([])
    .writeBin(Utils.toArray(json, 'utf8')) as LockingScript;
};

export async function storeWallet() {
  const sent: Transaction[] = [];
  const svc: Record<string, unknown> = {
    chain: 'main',
    getChainTracker: async () => ({ isValidRootForHeight: async () => true, currentHeight: async () => HEIGHT + 1 }),
    getHeight: async () => HEIGHT + 1,
    getHeaderForHeight: async () => new Array(80).fill(0),
    nLockTimeIsFinal: async () => true,
    hashOutputScript: (s: string) => s,
    getStatusForTxids: async (txids: string[]) => ({
      status: 'success',
      results: txids.map((txid) => ({ txid, status: 'known', depth: 0 })),
    }),
    postBeef: async (beef: Beef, txids: string[]) => {
      for (const t of txids) {
        const tx = beef.findTxid(t)?.tx;
        if (tx) sent.push(tx);
      }
      return [{ name: 'mock', status: 'success', txidResults: txids.map((txid) => ({ txid, status: 'success' })) }];
    },
  };
  const services = new Proxy(svc, {
    get: (t, p) =>
      p in t || typeof p === 'symbol' || p === 'then'
        ? t[p as string]
        : async () => {
            throw new Error(`mock services: ${String(p)}`);
          },
  }) as never;
  const kd = new KeyDeriver(PrivateKey.fromRandom());
  const name = `store-wallet-${++n}-${Utils.toHex(Random(4))}`; // fake-indexeddb is shared across files
  const s = new StorageIdb(StorageProvider.createStorageBaseOptions('main'));
  (s as unknown as { dbName: string }).dbName = name;
  await s.migrate(name, `sik-${name}`);
  await s.makeAvailable();
  s.setServices(services);
  const sm = new WalletStorageManager(kd.identityKey, s, []);
  await sm.makeAvailable();
  await sm.setActive(s.getSettings().storageIdentityKey);
  sm.setServices(services);
  const wallet = new Wallet({ chain: 'main', keyDeriver: kd, storage: sm, services } as never);
  forceLegacyActionBatch(wallet);
  /**
   * A mined coin at a key of the wallet's, filed in `basket` (`copies`: that many in its transaction; `after`:
   * an output that comes before them). Returns the first one's outpoint.
   */
  const put = async (
    basket: string,
    sats: number,
    scriptAt: (address: string) => Script = (a) => new P2PKH().lock(a),
    more: { tags?: string[]; ci?: Record<string, unknown>; copies?: number; after?: LockingScript } = {},
  ) => {
    const keyID = `k-${++n}`;
    const tx = new Transaction();
    tx.addInput({
      sourceTXID: Utils.toHex(Random(32)),
      sourceOutputIndex: 0,
      unlockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
      sequence: 0xffffffff,
    });
    const lockingScript = scriptAt(kd.derivePublicKey(PROTOCOL, keyID, 'self', true).toAddress()) as LockingScript;
    const copies = more.copies ?? 1;
    const first = more.after ? 1 : 0;
    if (more.after) tx.addOutput({ lockingScript: more.after, satoshis: 0 });
    for (let i = 0; i < copies; i++) tx.addOutput({ lockingScript, satoshis: sats });
    const txid = tx.id('hex');
    tx.merklePath = new MerklePath(HEIGHT - n, [[{ offset: 0, hash: txid, txid: true }]]);
    const beef = new Beef();
    beef.mergeTransaction(tx);
    await wallet.internalizeAction({
      tx: beef.toBinaryAtomic(txid),
      outputs: Array.from({ length: copies }, (_, i) => ({
        outputIndex: first + i,
        protocol: 'basket insertion' as const,
        insertionRemittance: {
          basket,
          tags: more.tags,
          customInstructions: JSON.stringify({ protocolID: PROTOCOL, keyID, counterparty: 'self', ...more.ci }),
        },
      })),
      description: 'Coin in',
    });
    return `${txid}.${first}`;
  };
  /** Ordinary spendable money (a payment to a key the wallet funds from). */
  const fund = async (sats: number) => {
    const anyone = new PrivateKey(1).toPublicKey().toString();
    const derivationPrefix = Utils.toBase64(Random(8));
    const derivationSuffix = Utils.toBase64(Random(8));
    const to = kd
      .derivePublicKey([2, '3241645161d8'], `${derivationPrefix} ${derivationSuffix}`, anyone, true)
      .toAddress();
    const tx = new Transaction();
    tx.addInput({
      sourceTXID: Utils.toHex(Random(32)),
      sourceOutputIndex: 0,
      unlockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
      sequence: 0xffffffff,
    });
    tx.addOutput({ lockingScript: new P2PKH().lock(to), satoshis: sats });
    const txid = tx.id('hex');
    tx.merklePath = new MerklePath(HEIGHT - ++n, [[{ offset: 0, hash: txid, txid: true }]]);
    const beef = new Beef();
    beef.mergeTransaction(tx);
    await wallet.internalizeAction({
      tx: beef.toBinaryAtomic(txid),
      outputs: [
        {
          outputIndex: 0,
          protocol: 'wallet payment',
          paymentRemittance: { derivationPrefix, derivationSuffix, senderIdentityKey: anyone },
        },
      ],
      description: 'Money in',
    });
  };
  return { wallet, store: s, services, kd, sent, put, fund };
}
