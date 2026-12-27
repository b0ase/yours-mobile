/**
 * The storage and chain side of walletHeal.ts: what initWallet passes in. Its own module so the tests run exactly the
 * production wiring. Read only: only recoverTxid (services/recoverByTxid.ts) writes, on its own proof.
 */
import { Hash, Utils } from '@bsv/sdk';
import type { StorageProvider } from '@bsv/wallet-toolbox-client';
import { scanMissingCoins, type RestoreDeps, type ScanDeps } from './findMissingCoins';
import { brc29Script, isSetAsideMoney, type TxidRecoverDeps } from './recoverByTxid';
import { parseWocScriptUnspent, type BrokenRow, type BrokenRows, type WalletHealDeps } from './walletHeal';

type Store = Pick<StorageProvider, 'findOutputs' | 'findTransactions'>;
const PAGE = 1000;
/** Rows handed over in one pass, the longest unasked first; the pass looks up fewer still. */
export const MAX_ROWS = 50;
/** A payment in one of these with no txid was never signed: its change never existed on chain. */
const NEVER_SENT = ['failed', 'unsigned', 'unprocessed', 'nosend'] as const;

/**
 * Money records with no txid on this device's store (set aside or not) that may exist on chain: every one of them in
 * `open`, and the next ones to look up in `rows`. One that keeps neither a script nor a pair that gives one names no
 * coin: there is nothing to look up, now or later, so it is in neither.
 */
export async function findBrokenRows(
  sp: Store,
  userId: number,
  keyDeriver: TxidRecoverDeps['keyDeriver'],
  o: Parameters<WalletHealDeps['brokenRows']>[0],
): Promise<BrokenRows> {
  const neverSent = new Set<number>();
  for (const status of NEVER_SENT)
    for (const t of await sp.findTransactions({ partial: { userId, status }, noRawTx: true }))
      if (!t.txid) neverSent.add(t.transactionId);
  const open: number[] = [];
  const noPair: number[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await sp.findOutputs({ partial: { userId }, noScript: true, paged: { limit: PAGE, offset } });
    // Change, or money set aside from a backup page (its change flag and basket went with it).
    for (const r of page)
      if (
        !r.txid &&
        r.satoshis > 0 &&
        r.spentBy == null &&
        (r.change || isSetAsideMoney(r)) &&
        !neverSent.has(r.transactionId)
      )
        (r.derivationPrefix && r.derivationSuffix ? open : noPair).push(r.outputId);
    if (page.length < PAGE) break;
  }
  // Without a pair, only a kept script can name the coin.
  for (const outputId of noPair)
    if ((await sp.findOutputs({ partial: { userId, outputId } }))[0]?.lockingScript?.length) open.push(outputId);
  open.sort((a, b) => a - b);
  const nothing = new Set<number>();
  const next = open.filter((id) => !o.skip(id)).sort((a, b) => o.lastAsked(a) - o.lastAsked(b));
  const rows: BrokenRow[] = [];
  for (const outputId of next) {
    if (rows.length >= MAX_ROWS) break;
    const [r] = await sp.findOutputs({ partial: { userId, outputId } });
    if (!r) continue;
    let lockingScript = r.lockingScript?.length ? Utils.toHex(Array.from(r.lockingScript)) : '';
    // No script kept: the row's own pair gives it.
    if (!lockingScript && r.derivationPrefix && r.derivationSuffix)
      try {
        lockingScript = brc29Script(keyDeriver, {
          derivationPrefix: r.derivationPrefix,
          derivationSuffix: r.derivationSuffix,
          senderIdentityKey: r.senderIdentityKey,
        });
      } catch {
        // not a pair this wallet can derive
      }
    if (lockingScript) rows.push({ outputId, vout: r.vout, satoshis: r.satoshis, lockingScript });
    else nothing.add(outputId);
  }
  return { rows, open: open.filter((id) => !nothing.has(id)) };
}

export function makeHealDeps(w: {
  storage: {
    isActiveStorageProvider: () => boolean;
    getAuth: () => Promise<{ userId?: number }>;
    runAsStorageProvider: <R>(fn: (sp: StorageProvider) => Promise<R>) => Promise<R>;
  };
  keyDeriver: TxidRecoverDeps['keyDeriver'];
  missing: { scan: ScanDeps; restore: RestoreDeps };
  recoverTxid: RestoreDeps['recoverTxid'];
  chain: 'main' | 'test';
}): Pick<WalletHealDeps, 'isLocal' | 'scan' | 'restore' | 'brokenRows' | 'scriptUtxos'> {
  const { storage, missing } = w;
  return {
    isLocal: () => storage.isActiveStorageProvider(),
    scan: (o) => scanMissingCoins({ ...missing.scan, ...o, onlyActive: true }),
    restore: {
      recoverTxid: w.recoverTxid,
      markInputsSpent: missing.restore.markInputsSpent,
      spendableSats: missing.restore.spendableSats,
      log: missing.restore.log,
    },
    brokenRows: async (o) => {
      if (!storage.isActiveStorageProvider()) return { rows: [], open: [] };
      const userId = (await storage.getAuth()).userId!;
      return storage.runAsStorageProvider((sp) => findBrokenRows(sp, userId, w.keyDeriver, o));
    },
    // WhatsOnChain's unspent outputs of one script (goes through the shared WoC rate limiter).
    scriptUtxos: async (hex) => {
      const hash = Utils.toHex(Hash.sha256(Utils.toArray(hex, 'hex')).reverse());
      const res = await fetch(`https://api.whatsonchain.com/v1/bsv/${w.chain}/script/${hash}/unspent/all`);
      if (!res.ok) return undefined;
      return parseWocScriptUnspent(await res.json());
    },
  };
}
