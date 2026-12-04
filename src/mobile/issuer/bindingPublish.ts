import { applyAip, type OneSatContext } from '@1sat/actions';
import { Transaction, type Script, type WalletAction } from '@bsv/sdk';
import { ISSUER_BINDING_ENABLED } from '../storeBuild';
import { withTimeout } from '../withTimeout';
import { isTokenId, ISSUER_PROTOCOL, normTokenId, verifyIssueTx } from './issuer';
import { registerIssuer } from './issuerVerify';
import { BINDING_KEY_ID, tokenBindingScript, verifyBoundIssue } from './tokenBinding';
import { flushIssuerRegistrations, registerBinding } from './issuerRegister';

/**
 * Publishing the token-id binding (tokenBinding.ts) for a token THIS wallet minted: one small transaction holding
 * the signed statement, paid by the wallet.
 *
 * Two ways in, and no others:
 *   - the mint itself, straight after its deploy (publishAfterMint: tickets/mintTicket.ts, names/claimPersonal.ts);
 *   - one tap on "Verify your token" for an earlier mint (publishPastMint).
 * Nothing here runs for a token that arrived, was bought or was imported, and nothing publishes in bulk.
 *
 * Why a past mint needs more than "the statement in the mint tx is mine": anyone can copy that statement and its
 * token output into a second tx. So a past mint must be an action this wallet itself created (listActions
 * isOutgoing, never an internalized one), and the FIRST one in its history with that exact token output.
 *
 * "Already published" is read from the wallet's own history by the binding action's label, so it follows the
 * account's storage and needs no record of ours.
 */
export const BINDING_LABEL = 'bwallet binding';
export const bindingLabel = (tokenId: string) => `${BINDING_LABEL} ${normTokenId(tokenId)}`;

/** Action states that mean the binding was sent (or the wallet is still sending it): never pay for a second one. */
const SENT = new Set(['completed', 'unproven', 'sending', 'unprocessed']);
const PAGE = 500;
/** How long a mint waits for its proof. A slower send carries on; once() keeps a tap from paying twice meanwhile. */
const MINT_WAIT_MS = 30_000;

export type BindingResult = { ok: true; txid: string | null } | { ok: false; reason: string };
export type PastMintState = 'offer' | 'published' | 'not-ours';

const identityOf = async (ctx: OneSatContext) =>
  (await ctx.wallet.getPublicKey({ identityKey: true })).publicKey.toLowerCase();

/**
 * Tell bit-sign's registry which tx holds a token's binding: without that pointer no screen can find it, and the
 * token reads "Unverified issuer". Free, best-effort, never blocks. An object so tests can stand in for the network.
 */
export const registryNotice = {
  send: (tokenId: string, bindingTxid: string): void => void registerIssuer(tokenId, { bindingTxid }),
};
const told = new Set<string>();
function tellRegistry(tokenId: string, bindingTxid: string) {
  const key = `${tokenId}:${bindingTxid}`;
  if (told.has(key)) return;
  told.add(key);
  registryNotice.send(tokenId, bindingTxid);
}

async function sentBinding(ctx: OneSatContext, tokenId: string) {
  const res = await ctx.wallet.listActions({ labels: [bindingLabel(tokenId)], limit: 100 });
  return res.actions.find((a) => SENT.has(a.status));
}

export async function bindingPublished(ctx: OneSatContext, tokenId: string): Promise<boolean> {
  return !!(await sentBinding(ctx, tokenId));
}

/** The mint tx, only if its own issuer statement verifies AND is signed by this wallet's identity. */
function ownStatement(tx: Transaction, tokenId: string, identityKey: string): boolean {
  const v = verifyIssueTx(tx, tokenId);
  return v.ok && v.kind === 'bsv21' && v.identityKey === identityKey;
}

/**
 * Is `tokenId` a deploy this wallet created? Walks the whole history oldest first (listActions order) and decides
 * at the first action of our own that carries this exact token output.
 */
async function createdHere(ctx: OneSatContext, tokenId: string, tokenScript: string): Promise<boolean> {
  const txid = tokenId.split('_')[0];
  for (let offset = 0; ; offset += PAGE) {
    const res = await ctx.wallet.listActions({
      labels: [],
      includeOutputs: true,
      includeOutputLockingScripts: true,
      limit: PAGE,
      offset,
    });
    for (const a of res.actions as WalletAction[]) {
      if (!a.isOutgoing || a.status === 'failed' || a.status === 'unsigned') continue;
      if (a.txid === txid) return true;
      if (a.outputs?.some((o) => o.lockingScript === tokenScript)) return false; // an earlier original: a copy
    }
    if (res.actions.length < PAGE || offset + PAGE >= res.totalActions) return false;
  }
}

async function mintTxOf(ctx: OneSatContext, tokenId: string): Promise<Transaction> {
  const txid = tokenId.split('_')[0];
  if (!ctx.services) throw new Error('No network service to read the mint');
  const tx = (await ctx.services.getBeefForTxid(txid)).findTxid(txid)?.tx;
  if (!tx) throw new Error("Couldn't read the mint transaction. Try again.");
  return tx;
}

/** What the token page shows for `tokenId`. Reads only. */
async function pastMint(ctx: OneSatContext, tokenId: string): Promise<{ state: PastMintState; tx?: Transaction }> {
  if (!isTokenId(tokenId)) return { state: 'not-ours' };
  const sent = await sentBinding(ctx, tokenId);
  if (sent) {
    if (sent.txid) tellRegistry(tokenId, sent.txid); // again, in case the first notice never arrived
    return { state: 'published' };
  }
  const tx = await mintTxOf(ctx, tokenId);
  if (!ownStatement(tx, tokenId, await identityOf(ctx))) return { state: 'not-ours' };
  const script = tx.outputs[Number(tokenId.split('_')[1])].lockingScript.toHex();
  if (!(await createdHere(ctx, tokenId, script))) return { state: 'not-ours' };
  return { state: 'offer', tx };
}

export async function pastMintState(
  ctx: OneSatContext,
  tokenId: string,
  enabled: boolean = ISSUER_BINDING_ENABLED,
): Promise<PastMintState> {
  if (!enabled) return 'not-ours';
  return (await pastMint(ctx, normTokenId(tokenId))).state;
}

/** Sign the binding, check it as a verifier would, then spend: one createAction. Throws on any failure. */
async function send(ctx: OneSatContext, tokenId: string, tx: Transaction): Promise<string | null> {
  const identityKey = await identityOf(ctx);
  const signed: Script = await applyAip(
    ctx,
    tokenBindingScript({ tokenId, identityKey }),
    ISSUER_PROTOCOL,
    BINDING_KEY_ID,
    'anyone',
  );
  const check = verifyBoundIssue(tx, tokenId, [signed]);
  if (!check.ok) throw new Error(`Issuer proof did not check out (${check.reason}), so nothing was sent.`);
  const res = await ctx.wallet.createAction({
    description: 'Issuer proof',
    labels: [BINDING_LABEL, bindingLabel(tokenId)],
    outputs: [{ lockingScript: signed.toHex(), satoshis: 0, outputDescription: 'Issuer proof (MAP + AIP)' }],
    options: { randomizeOutputs: false, acceptDelayedBroadcast: false },
  });
  if (res.sendWithResults?.some((r) => r.status === 'failed') || !res.txid)
    throw new Error("The issuer proof wasn't sent. Try again.");
  tellRegistry(tokenId, res.txid);
  return res.txid;
}

const inflight = new Map<string, Promise<BindingResult>>();

/** After a binding is out: tell bit-sign's registry (fire and forget; queued and retried on failure). Never awaited. */
function announce(tokenId: string, txid: string | null) {
  if (txid) void registerBinding(tokenId, txid).catch(() => undefined);
}

/** One publish at a time per token: a second tap (or the mint and a tap) shares the first one's result. */
function once(tokenId: string, run: () => Promise<string | null>): Promise<BindingResult> {
  const running = inflight.get(tokenId);
  if (running) return running;
  const p = run()
    .then((txid): BindingResult => ({ ok: true, txid }))
    .catch((e): BindingResult => ({ ok: false, reason: e instanceof Error ? e.message : String(e) }))
    .finally(() => inflight.delete(tokenId));
  inflight.set(tokenId, p);
  return p;
}

/**
 * Straight after this wallet's own deploy. `deployTx` is the AtomicBEEF the deploy returned. Never throws: a mint
 * is never undone or blocked by its proof (the token page then offers "Verify your token").
 */
export async function publishAfterMint(
  ctx: OneSatContext,
  tokenId: string,
  deployTx: number[] | undefined,
  enabled: boolean = ISSUER_BINDING_ENABLED,
  waitMs: number = MINT_WAIT_MS,
): Promise<BindingResult> {
  if (!enabled) return { ok: false, reason: 'off' };
  void flushIssuerRegistrations().catch(() => undefined);
  const id = normTokenId(tokenId);
  const publish = once(id, async () => {
    if (await bindingPublished(ctx, id)) return null;
    const tx = deployTx ? Transaction.fromAtomicBEEF(deployTx) : await mintTxOf(ctx, id);
    if (!ownStatement(tx, id, await identityOf(ctx))) throw new Error('The mint carries no issuer statement of ours');
    const sent = await send(ctx, id, tx);
    announce(id, sent);
    return sent;
  });
  const result = await withTimeout(publish, waitMs, 'issuer proof').catch(
    (e: Error): BindingResult => ({ ok: false, reason: e.message }),
  );
  if (!result.ok) console.warn('[issuer] issuer proof not published:', result.reason);
  return result;
}

/** The "Verify your token" tap. Re-checks everything; refuses anything this wallet did not mint. */
export async function publishPastMint(
  ctx: OneSatContext,
  tokenId: string,
  enabled: boolean = ISSUER_BINDING_ENABLED,
): Promise<BindingResult> {
  if (!enabled) return { ok: false, reason: 'off' };
  const id = normTokenId(tokenId);
  return once(id, async () => {
    const m = await pastMint(ctx, id);
    if (m.state === 'published') return null;
    if (m.state !== 'offer' || !m.tx) throw new Error("This wallet didn't mint this token.");
    const sent = await send(ctx, id, m.tx);
    announce(id, sent);
    return sent;
  });
}
