import { listOrdinals, sendAllBsv, sendOrdinals, type OneSatContext } from '@1sat/actions';
import { heldBsv21Balances } from '../airdrops/heldBalances';
import { activeNftQuarantine } from '../airdrops/inbox';
import { normId } from '../airdrops/quarantine';
import { appendAgentLog } from './agentAccounts';
import { guardedSendBsv21 } from '../../services/tokenSpendGuard';
import { forOneAccount } from '../account/oneAccount';
import { notYetSent } from '../../utils/notYetSent';

/**
 * Sweep back (docs/SMART-WALLET-SPEC.md §1): move everything in the CURRENT account (an agent account) to
 * another account: every BSV-21 token, every NFT that isn't listed for sale, then all BSV last (it pays the
 * fees of the earlier steps). Each step is logged; one failing step doesn't stop the others.
 */
/**
 * Where a sweep back lands: the destination account's deposit (receive) address, the BRC-29 address its wallet
 * scans and counts (Account.primaryAddress, persisted when that account's wallet starts), for BSV, tokens and NFTs
 * alike. Only when that account has never been opened on this device (no primaryAddress yet) do its legacy
 * addresses stand in; the legacy-address sync (services/legacyOrd.ts) takes those in, so nothing is stranded.
 */
export const sweepBackTarget = (dest: {
  name?: string;
  primaryAddress?: string;
  addresses: { bsvAddress: string; ordAddress: string };
}): { bsvAddress: string; ordAddress: string; label: string } => ({
  bsvAddress: dest.primaryAddress || dest.addresses.bsvAddress,
  ordAddress: dest.primaryAddress || dest.addresses.ordAddress,
  label: dest.name || 'your account',
});

type Moved = { tokens: number; nfts: number; bsvTxid: string | null };
export type SweepResult = Moved & {
  errors: string[];
  /** The part the wallet signed and kept but hasn't sent yet, and what it said of it (utils/notYetSent.ts). */
  queued?: Moved & { message: string };
};

const movedText = (m: Moved) =>
  [
    m.tokens && `${m.tokens} token${m.tokens === 1 ? '' : 's'}`,
    m.nfts && `${m.nfts} NFT${m.nfts === 1 ? '' : 's'}`,
    m.bsvTxid && 'all BSV',
  ]
    .filter(Boolean)
    .join(', ');

/** What the screen says of a finished sweep: "Moved" only for what went out. */
export const sweepSummary = (r: SweepResult): { text: string; kind: 'success' | 'error' | 'info' } => {
  const moved = movedText(r);
  const queued = r.queued ? `Queued: ${movedText(r.queued)}. ${r.queued.message}` : '';
  const said = moved || !queued ? `Moved ${moved || (r.errors.length ? 'nothing' : 'nothing (empty)')}.` : '';
  const text = [said, queued].filter(Boolean).join(' ');
  return r.errors.length
    ? { text: `${text} Problems: ${r.errors.join('; ')}`, kind: 'error' }
    : { text, kind: queued ? 'info' : 'success' };
};

export async function sweepBack(
  ctx: OneSatContext,
  agentId: string,
  to: { bsvAddress: string; ordAddress: string; label: string },
): Promise<SweepResult> {
  ctx = forOneAccount(ctx); // each step from the account being emptied, never one switched to since
  const out: SweepResult = { tokens: 0, nfts: 0, bsvTxid: null, errors: [] };
  /** Logs one step and says where it counts: with what went out, or with what is still waiting to. */
  const log = (what: string, txid: string): Moved => {
    const message = notYetSent(txid);
    const detail = `${message ? 'Queued, not confirmed as sent:' : 'Sent'} ${what} to ${to.label}`;
    appendAgentLog(agentId, { at: Date.now(), action: 'sweep', detail, usd: 0, txid });
    return message ? (out.queued ??= { tokens: 0, nfts: 0, bsvTxid: null, message }) : out;
  };

  const balances = await heldBsv21Balances(ctx).catch(() => []);
  for (const b of balances) {
    const amount = BigInt(b.all.confirmed);
    if (amount <= 0n || !b.id) continue;
    const r = await guardedSendBsv21
      .execute(ctx, { tokenId: b.id, recipients: [{ amount, destination: { address: to.ordAddress } }] })
      .catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e), txid: undefined }));
    if (r.txid) {
      log(`all $${b.sym ?? 'token'}`, r.txid).tokens++;
    } else out.errors.push(`$${b.sym ?? b.id}: ${r.error ?? 'failed'}`);
  }

  const { outputs } = await listOrdinals.execute(ctx, { limit: 500, offset: 0 }).catch(() => ({ outputs: [] }));
  // Quarantined NFTs stay put: sweeping them with yours would link your coins to their sender.
  const qNfts = activeNftQuarantine();
  const nfts = outputs.filter((o) => !o.tags?.includes('ordlock') && !qNfts.has(normId(o.outpoint)));
  if (nfts.length) {
    const r = await sendOrdinals
      .execute(ctx, { transfers: nfts.map((o) => ({ id: o.outpoint, address: to.ordAddress })) })
      .catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e), txid: undefined }));
    if (r.txid) {
      log(`${nfts.length} NFT${nfts.length === 1 ? '' : 's'}`, r.txid).nfts = nfts.length;
    } else out.errors.push(`NFTs: ${r.error ?? 'failed'}`);
  }

  const r = await sendAllBsv
    .execute(ctx, { destination: to.bsvAddress })
    .catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e), txid: undefined }));
  if (r.txid) {
    log('all BSV', r.txid).bsvTxid = r.txid;
  } else if (r.error && !/no (utxos|funds)|insufficient|nothing/i.test(r.error)) out.errors.push(`BSV: ${r.error}`);

  return out;
}
