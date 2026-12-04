// $SCAMMERS Royalty Token grants: the wallet half. Pure rules in royaltyGrant.ts; design docs/deals/ROYALTY-GRANT-TOOL.md.
//
// - signGrantCard runs on bcorp@: it works out the three lock keys for one grant and signs the card. It moves nothing.
// - sendRoyaltyGrant runs on scammers@: ONE transaction, N $SCAMMERS into the reviewed deal lock. It refuses on any
//   other account, refuses a card it can't verify, and refuses to sign outputs that differ from what was reviewed.
// Nothing here broadcasts without the caller's one approval sheet (RoyaltyGrantsPage.tsx).
import { Transaction, Utils, P2PKH, type WalletInterface } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { DEAL_PROTOCOL, walletDealKeys } from './dealLock';
import {
  GRANT_CARD_KIND,
  GRANT_CARD_PROTOCOL,
  GRANT_KEYS,
  SCAMMERS_TOKEN_ID,
  canonicalCard,
  grantOutputProblem,
  grantRef,
  grantSendParts,
  normaliseRequest,
  registerEntry,
  verifyGrantCard,
  type GrantCard,
  type GrantKeys,
  type GrantRequest,
  type VerifiedGrant,
} from './royaltyGrant';
import { withExtraOutput } from '../airdrops/note';
import { maxOverlayFee, withTokenSendGuard, type OverlayFee } from '../wallet/send/tokenFee';
import { guardedSendBsv21 } from '../../services/tokenSpendGuard';

type KeyWallet = Pick<WalletInterface, 'getPublicKey' | 'createSignature'>;

export const identityKeyOf = async (wallet: Pick<WalletInterface, 'getPublicKey'>) =>
  (await wallet.getPublicKey({ identityKey: true })).publicKey.toLowerCase();

export { grantDeskRole } from './grantDesk';

/**
 * bcorp@ only: the grant card for one signed Licence. bcorp@ works out its own lock key (counterparty = member), the
 * member's lock key and $boase's lock key (counterparty = bcorp@) for ref = grantRef(docId, seq), and signs the card
 * under GRANT_CARD_PROTOCOL. The result is self-verified before it is returned.
 */
export async function signGrantCard(
  wallet: KeyWallet,
  input: GrantRequest,
  now = Date.now(),
  keys: GrantKeys = GRANT_KEYS,
): Promise<GrantCard> {
  const req = normaliseRequest(input, keys);
  if ((await identityKeyOf(wallet)) !== keys.company)
    throw new Error('Grant cards are signed by bcorp@ only. Switch to the bcorp@ account.');
  const ref = grantRef(req.docId, req.seq);
  const { ownPub, theirsPub } = await walletDealKeys(wallet, ref, req.memberKey);
  const succ = await wallet.getPublicKey({
    protocolID: DEAL_PROTOCOL,
    keyID: ref,
    counterparty: keys.successor,
    forSelf: false,
  });
  const body: Omit<GrantCard, 'sig'> = {
    ...req,
    v: 1,
    kind: GRANT_CARD_KIND,
    ref,
    holderKey: theirsPub,
    companyLockKey: ownPub,
    successorKey: succ.publicKey.toLowerCase(),
    successorIdentityKey: keys.successor,
    signedAt: now,
  };
  const { signature } = await wallet.createSignature({
    protocolID: GRANT_CARD_PROTOCOL,
    keyID: ref,
    counterparty: 'anyone',
    data: Utils.toArray(canonicalCard(body), 'utf8'),
  });
  const card: GrantCard = { ...body, sig: Utils.toHex(signature) };
  await verifyGrantCard(card, keys);
  return card;
}

/** The indexer's fee for one grant output (token change counted too), as the sheet shows it. null = no fee. */
export async function grantOverlayFee(ctx: OneSatContext): Promise<OverlayFee | null> {
  const bsv21 = ctx.services?.bsv21;
  if (!bsv21) throw new Error('Token details are unavailable.');
  const d = await bsv21.getTokenDetails(SCAMMERS_TOKEN_ID, { fresh: true });
  return maxOverlayFee(d.status?.fee_address, d.status?.fee_per_output, 1);
}

/** A wallet whose createAction refuses outputs that aren't the reviewed grant (grantOutputProblem). */
export const withGrantOutputGuard = <W extends object>(
  wallet: W,
  expectedLockHex: string,
  beaconHex: string | null,
): W =>
  new Proxy(wallet, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== 'function') return v;
      if (prop !== 'createAction') return (v as (...a: unknown[]) => unknown).bind(target);
      return (args: { outputs?: { lockingScript: string; satoshis: number }[] }, ...rest: unknown[]) => {
        const problem = grantOutputProblem(args.outputs ?? [], expectedLockHex, beaconHex);
        if (problem) throw new Error(`${problem} Nothing was sent.`);
        return (v as (...a: unknown[]) => unknown).call(target, args, ...rest);
      };
    },
  });

// One grant per ref on this device: a second tap, or a reload mid-send, never sends the same grant twice.
const LEDGER_KEY = 'bwx.royaltygrants.';
type LedgerRow = { txid?: string; vout?: number; started: number; error?: string };
export const loadGrantLedger = (account: string): Record<string, LedgerRow> => {
  try {
    const j = JSON.parse(localStorage.getItem(LEDGER_KEY + account) ?? '{}') as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, LedgerRow>) : {};
  } catch {
    return {};
  }
};
const saveGrantLedger = (account: string, ref: string, row: LedgerRow) => {
  try {
    localStorage.setItem(LEDGER_KEY + account, JSON.stringify({ ...loadGrantLedger(account), [ref]: row }));
  } catch {
    /* storage blocked: the chain and the register are the record */
  }
};
/** The owner says an interrupted grant was NOT sent (after checking History), so it may be tried again. */
export const clearInterruptedGrant = (account: string, ref: string) => {
  const l = loadGrantLedger(account);
  if (l[ref] && !l[ref].txid) {
    delete l[ref];
    try {
      localStorage.setItem(LEDGER_KEY + account, JSON.stringify(l));
    } catch {
      /* ignore */
    }
  }
};

export type GrantResult = { txid: string; vout: number; outpoint: string; entry: ReturnType<typeof registerEntry> };

/**
 * scammers@ only: send one grant. Call only after the one approval sheet showed `v` and `fee`. Throws (with nothing
 * sent) on any check; a throw after the wallet signed leaves the ledger row "started" so the sheet says check History.
 */
export async function sendRoyaltyGrant(
  ctx: OneSatContext,
  account: string,
  v: VerifiedGrant,
  fee: OverlayFee | null,
  keys: GrantKeys = GRANT_KEYS,
): Promise<GrantResult> {
  if ((await identityKeyOf(ctx.wallet)) !== keys.sender)
    throw new Error('Royalty grants are sent from scammers@ only. Nothing was sent.');
  // Re-verify: the sheet's copy is only what was shown.
  const fresh = await verifyGrantCard(v.card, keys);
  const parts = grantSendParts(fresh);
  const prior = loadGrantLedger(account)[fresh.card.ref];
  if (prior?.txid) throw new Error(`This grant was already sent (${prior.txid.slice(0, 12)}…). Nothing was sent.`);
  if (prior) throw new Error('This grant was interrupted. Check History before you send it again.');

  let wallet = withGrantOutputGuard(ctx.wallet, parts.expectedLockHex, parts.beaconHex);
  wallet = withTokenSendGuard(
    wallet,
    fee ? { feeScript: new P2PKH().lock(fee.address).toHex(), maxSats: fee.sats } : null,
    SCAMMERS_TOKEN_ID,
  );
  if (parts.beaconHex)
    wallet = withExtraOutput(wallet, {
      lockingScript: parts.beaconHex,
      satoshis: 1,
      outputDescription: 'Royalty grant beacon',
    });

  saveGrantLedger(account, fresh.card.ref, { started: Date.now() });
  let res: Awaited<ReturnType<typeof guardedSendBsv21.execute>>;
  try {
    res = await guardedSendBsv21.execute(
      { ...ctx, wallet },
      {
        tokenId: parts.tokenId,
        recipients: [{ amount: parts.amount, destination: { lockingScript: parts.destinationHex } }],
      },
    );
  } catch (e) {
    // The guards refuse before signing and say so; anything else may have been broadcast.
    if (/Nothing was sent/.test(e instanceof Error ? e.message : String(e)))
      clearInterruptedGrant(account, fresh.card.ref);
    throw e;
  }
  if ('error' in res && res.error) {
    // Refused before broadcast (the guards throw; sendBsv21 returns errors before signing): safe to try again.
    clearInterruptedGrant(account, fresh.card.ref);
    throw new Error(`${res.error}. Nothing was sent.`);
  }
  const txid = 'txid' in res ? res.txid : undefined;
  if (!txid) throw new Error('The wallet did not return a transaction id. Check History before you try again.');
  let vout = -1;
  try {
    const tx = 'tx' in res && res.tx ? Transaction.fromAtomicBEEF(Array.from(res.tx as ArrayLike<number>)) : null;
    vout = tx?.outputs.findIndex((o) => o.lockingScript.toHex() === parts.expectedLockHex) ?? -1;
  } catch {
    vout = -1;
  }
  // sendBsv21 puts recipients first and never shuffles: the lock is output 0 when the tx can't be read back.
  if (vout < 0) vout = 0;
  saveGrantLedger(account, fresh.card.ref, { started: Date.now(), txid, vout });
  return { txid, vout, outpoint: `${txid}.${vout}`, entry: registerEntry(fresh, txid, vout) };
}
