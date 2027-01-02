// Token escrow, the wallet half (tokenEscrow.ts is the pure script + settlement builder). Every function is one
// approval sheet and runs only when the person taps a button. Keys stay in the BRC-100 wallet: the escrow key and
// the fee-reserve key are seed-derived (ESCROW_PROTOCOL, keyID = escrow id), so a restore recovers both.
// bit-sign is only the mailbox (src/lib/commission-store.ts); nothing here is custodial.
import { assertCommissionsCreateEnabled, COMMISSIONS_CREATE_ENABLED } from '../chat/commissions';
import { sendBsv21, type OneSatContext } from '@1sat/actions';
import { P2PKH, ProtoWallet, PublicKey, Transaction, Utils } from '@bsv/sdk';
import { withExtraOutput } from '../airdrops/note';
import { broadcastRaw } from '../pots/potSend';
import { guardedSendBsv21 } from '../../services/tokenSpendGuard';
import { tokenRecipient, withExactOutputs } from './exactOutput';
import {
  COMMISSION_TERMS_PROTOCOL,
  ESCROW_PROTOCOL,
  RESERVE_SATS,
  addEscrowSignature,
  buildSettlement,
  escrowKeyId,
  escrowScript,
  finalizeSettlement,
  proposalTx,
  reserveKeyId,
  settlementProblem,
  sighash,
  termsKeyId,
  termsMessage,
  toChecksig,
  type Escrow,
  type Funding,
  type RoleKey,
  type WireProposal,
} from './tokenEscrow';

const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, '0')).join('');
const parseTx = (raw: number[] | Uint8Array | undefined): Transaction => {
  if (!raw?.length) throw new Error('The wallet did not return a transaction');
  const tx = Array.from(raw);
  try {
    return Transaction.fromAtomicBEEF(tx);
  } catch {
    return Transaction.fromBinary(tx);
  }
};

/** Blocks after the deadline before the refund unlocks (≈ 1 day). KEEP IN STEP with bit-sign REFUND_GRACE_BLOCKS. */
export const REFUND_GRACE_BLOCKS = 144;
export const refundHeightFor = (deadline: Date, now: Date, height: number) =>
  height + Math.max(0, Math.ceil((deadline.getTime() - now.getTime()) / 600_000)) + REFUND_GRACE_BLOCKS;

export async function escrowPubKey(ctx: OneSatContext, escrowId: string): Promise<string> {
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: ESCROW_PROTOCOL,
    keyID: escrowKeyId(escrowId),
    counterparty: 'self',
  });
  return publicKey.toLowerCase();
}

async function reservePubKey(ctx: OneSatContext, escrowId: string): Promise<string> {
  const { publicKey } = await ctx.wallet.getPublicKey({
    protocolID: ESCROW_PROTOCOL,
    keyID: reserveKeyId(escrowId),
    counterparty: 'self',
  });
  return publicKey.toLowerCase();
}

/** Sign the commission terms (sha256 of the text) with the identity key. The caller has shown the text. */
export async function signTerms(
  ctx: OneSatContext,
  t: { roomId: string; ticker: string; no: number; docHash: string; handle: string; role: 'poster' | 'deliverer' },
): Promise<{ identityKey: string; signature: string }> {
  const message = termsMessage({ ticker: t.ticker, no: t.no, docHash: t.docHash, handle: t.handle, role: t.role });
  const [{ publicKey }, { signature }] = await Promise.all([
    ctx.wallet.getPublicKey({ identityKey: true }),
    ctx.wallet.createSignature({
      protocolID: COMMISSION_TERMS_PROTOCOL,
      keyID: termsKeyId(t.roomId, t.no),
      counterparty: 'anyone',
      data: Array.from(new TextEncoder().encode(message)),
    }),
  ]);
  return { identityKey: publicKey, signature: hex(signature) };
}

/**
 * Who an escrow key belongs to. The server passes the other parties' keys along, and two of them move the reward, so
 * each comes with its owner's signature: the identity key of the person (or the arbiter) whose role it is, over this
 * escrow, this role and this key.
 */
const ESCROW_KEY_PROTOCOL: [2, string] = [2, 'bwx escrow key owner'];
const keyWords = (escrowId: string, k: Pick<RoleKey, 'role' | 'pubkey'>) =>
  Array.from(new TextEncoder().encode(`bwx escrow key\n${escrowId}\n${k.role}\n${k.pubkey.toLowerCase()}`));

/** This wallet's escrow key for a role, signed as its own. */
export async function ownEscrowKey(ctx: OneSatContext, escrowId: string, role: RoleKey['role']): Promise<RoleKey> {
  const pubkey = await escrowPubKey(ctx, escrowId);
  const { signature } = await ctx.wallet.createSignature({
    protocolID: ESCROW_KEY_PROTOCOL,
    keyID: escrowId,
    counterparty: 'anyone',
    data: keyWords(escrowId, { role, pubkey }),
  });
  return { role, pubkey, signature: hex(signature) };
}

/** Throws unless `owner` (an identity key the caller looked up itself) signed this key for this role and escrow. */
export async function checkEscrowKey(escrowId: string, k: RoleKey, owner: string): Promise<void> {
  const ok =
    !!k.signature &&
    /^([0-9a-f]{2})+$/i.test(k.signature) &&
    (await new ProtoWallet('anyone')
      .verifySignature({
        protocolID: ESCROW_KEY_PROTOCOL,
        keyID: escrowId,
        counterparty: owner,
        data: keyWords(escrowId, k),
        signature: Utils.toArray(k.signature, 'hex'),
      })
      .then(
        (r) => r.valid,
        () => false,
      ));
  if (!ok) throw new Error(`Couldn't check that the ${k.role}'s key is theirs, so nothing was locked.`);
}

async function signEscrowInput(ctx: OneSatContext, p: WireProposal): Promise<WireProposal> {
  const myKey = await escrowPubKey(ctx, p.escrowId);
  const { signature } = await ctx.wallet.createSignature({
    hashToDirectlySign: sighash(proposalTx(p), 0),
    protocolID: ESCROW_PROTOCOL,
    keyID: escrowKeyId(p.escrowId),
    counterparty: 'self',
  });
  return addEscrowSignature(p, myKey, hex(toChecksig(signature)));
}

const reserveSigner = (ctx: OneSatContext, escrowId: string) => async (digest: number[]) => {
  const { signature } = await ctx.wallet.createSignature({
    hashToDirectlySign: digest,
    protocolID: ESCROW_PROTOCOL,
    keyID: reserveKeyId(escrowId),
    counterparty: 'self',
  });
  return toChecksig(signature);
};

/**
 * Poster: lock the reward. ONE token send (the escrow output plus the fee reserve), then the time-locked refund
 * signed by this wallet. Returns the body for bit-sign POST {action:'fund'}. Irreversible once broadcast except by
 * the release or the refund: the caller must have shown the confirmation step.
 */
export async function fundEscrow(
  ctx: OneSatContext,
  a: {
    escrowId: string;
    tokenId: string;
    amt: bigint;
    arbiter: RoleKey;
    deliverer?: RoleKey | null;
    /** The identity keys those two must belong to, looked up by this wallet. */
    owners: { arbiter: string; deliverer?: string };
    deadline: Date;
    /** This wallet's token receive address (where a refund lands). */
    posterAddress: string;
  },
  /** New commission escrows are paused (chat/commissions.ts COMMISSIONS_CREATE_ENABLED). */
  createEnabled: boolean = COMMISSIONS_CREATE_ENABLED,
): Promise<{ body: Record<string, unknown>; escrow: Escrow; funding: Funding; refund: WireProposal }> {
  // Escrow ruling §6: no new escrow with the room arbiter's key. Refused here, before any key is derived or any
  // token moves, so no caller can create one. Settling a funded escrow does not come through this function.
  assertCommissionsCreateEnabled(createEnabled);
  if (a.arbiter.role !== 'arbiter' || (a.deliverer && a.deliverer.role !== 'deliverer'))
    throw new Error('Unexpected escrow keys; nothing was locked.');
  await checkEscrowKey(a.escrowId, a.arbiter, a.owners.arbiter);
  if (a.deliverer) await checkEscrowKey(a.escrowId, a.deliverer, a.owners.deliverer ?? '');
  const posterKey = await escrowPubKey(ctx, a.escrowId);
  const reserveKey = await reservePubKey(ctx, a.escrowId);
  const keys: RoleKey[] = [
    { role: 'poster', pubkey: posterKey },
    { role: 'arbiter', pubkey: a.arbiter.pubkey.toLowerCase() },
    ...(a.deliverer ? [{ role: 'deliverer' as const, pubkey: a.deliverer.pubkey.toLowerCase() }] : []),
  ];
  const escrow: Escrow = { escrowId: a.escrowId, tokenId: a.tokenId, amt: a.amt, keys };
  const script = escrowScript(escrow);
  const reserveScript = new P2PKH().lock(PublicKey.fromString(reserveKey).toAddress());
  const height = await ctx.services?.chaintracks.currentHeight();
  if (!height) throw new Error('Could not read the block height; nothing was locked.');
  const refundAfterHeight = refundHeightFor(a.deadline, new Date(), height);
  // Checked before the wallet signs: nothing is locked unless both outputs are exactly as built (exactOutput.ts).
  const exact = withExactOutputs(ctx.wallet, [
    { lockingScript: script.toHex(), satoshis: 1 },
    { lockingScript: reserveScript.toHex(), satoshis: RESERVE_SATS },
  ]);
  const wallet = withExtraOutput(exact, {
    lockingScript: reserveScript.toHex(),
    satoshis: RESERVE_SATS,
    outputDescription: 'Network fee reserve for a commission escrow',
  });
  const res = await guardedSendBsv21.execute({ ...ctx, wallet }, {
    tokenId: a.tokenId,
    recipients: [tokenRecipient(a.tokenId, a.amt, script)],
  } as Parameters<typeof sendBsv21.execute>[1]);
  if (!res.txid || res.error) throw new Error(res.error ?? 'The reward was not locked');
  const fundTx = parseTx(res.tx);
  const vout = fundTx.outputs.findIndex((o) => o.lockingScript.toHex() === script.toHex());
  const reserveVout = fundTx.outputs.findIndex((o) => o.lockingScript.toHex() === reserveScript.toHex());
  if (vout < 0 || reserveVout < 0) throw new Error('Escrow outputs not found in the transaction');
  const funding: Funding = { fundTx, vout, reserveVout, reservePubKey: reserveKey };
  const unsigned = await buildSettlement(
    { kind: 'refund', escrow, funding, posterAddress: a.posterAddress, refundAfterHeight },
    reserveSigner(ctx, a.escrowId),
  );
  const refund = await signEscrowInput(ctx, unsigned);
  return {
    escrow,
    funding,
    refund,
    body: {
      action: 'fund',
      posterKey,
      posterAddress: a.posterAddress,
      refundAfterHeight,
      rawTx: fundTx.toHex(),
      vout,
      reserveVout,
      refundProposal: refund,
    },
  };
}

/** Rebuild the escrow + funding from bit-sign's escrow row (works on any device after a restore). */
export function escrowFromRow(
  row: {
    id: string;
    token_id: string;
    amount: string;
    pubkeys: RoleKey[];
    fund_raw_tx: string;
    vout: number;
    reserve_vout: number;
  },
  reservePub: string,
): { escrow: Escrow; funding: Funding } {
  const escrow: Escrow = { escrowId: row.id, tokenId: row.token_id, amt: BigInt(row.amount), keys: row.pubkeys };
  return {
    escrow,
    funding: {
      fundTx: Transaction.fromHex(row.fund_raw_tx),
      vout: row.vout,
      reserveVout: row.reserve_vout,
      reservePubKey: reservePub,
    },
  };
}

export const NOT_THEIR_ADDRESS =
  "The address in this entry isn't the one that belongs to the person who made it. Nothing was signed. If they changed wallets, ask them to deliver again.";

/**
 * Poster accepts an entry: build + sign the release to the entrant's payout address. Body for POST {accept}.
 * `theirs`: the address this wallet looked up for the person who made the entry. The one in the entry came through the
 * server, so it is only paid when it is that one.
 */
export async function acceptRelease(
  ctx: OneSatContext,
  row: Parameters<typeof escrowFromRow>[0],
  entry: { id: string; payout_address: string; content_sha256: string | null },
  theirs: string,
): Promise<Record<string, unknown>> {
  if (!theirs || entry.payout_address !== theirs) throw new Error(NOT_THEIR_ADDRESS);
  const mine = await escrowPubKey(ctx, row.id);
  if (!row.pubkeys.some((k) => k.role === 'poster' && k.pubkey.toLowerCase() === mine))
    throw new Error("This escrow isn't the one you locked. Nothing was signed.");
  const { escrow, funding } = escrowFromRow(row, await reservePubKey(ctx, row.id));
  const unsigned = await buildSettlement(
    { kind: 'release', escrow, funding, payTo: entry.payout_address, contentSha256: entry.content_sha256 },
    reserveSigner(ctx, row.id),
  );
  const problem = settlementProblem(unsigned, { kind: 'release', escrow, to: entry.payout_address });
  if (problem) throw new Error(problem);
  return { action: 'accept', entryId: entry.id, releaseProposal: await signEscrowInput(ctx, unsigned) };
}

/** Any party: broadcast a fully signed settlement (finalize refuses short of 2 signatures). */
export async function broadcastSettlement(p: WireProposal): Promise<{ txid: string }> {
  const { rawTx, txid } = finalizeSettlement(p);
  await broadcastRaw(rawTx);
  return { txid };
}
