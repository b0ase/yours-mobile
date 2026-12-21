/**
 * `window.CWI.proveCollectible({ outpoint, challenge })` (21 Dec 2026): the wallet signs that this person holds one
 * collectible the site names, so a shop can open what goes with it (the full record, a room, a download) to whoever holds
 * the copy now, however often it was sent on. Site developers and servers: docs/COLLECTIBLE-PROOF.md.
 *
 * Until now a site could only check a copy sitting under a key it had asked for itself: the wallet's own ordinals key
 * ([0,'onesat']) is reserved, so a copy sent on inside the wallet could prove nothing. It stays reserved. What a site
 * gets here is one signature over one fixed text, made by the wallet:
 *
 *   bwalletx collectible proof v1|<site>|<txid>_<vout>|<challenge>
 *
 *  - The site is the one the browser reports, so a proof made for one site is no use at another.
 *  - The text is signed as `data` (the wallet hashes it), never as a hash the site supplies. A transaction signature
 *    signs the hash of a 32-byte hash; this text is longer and always starts with the words above, so a proof can never
 *    be a spend.
 *  - Only a key that locks that very coin signs: the key and counterparty on the wallet's own record are derived and
 *    compared with the coin's locking script first. A record a site wrote for its own insertion can't point the
 *    signature at another key, and only the wallet's collectible keys are ever used.
 *
 * Same flow as the read-only calls (services/siteRead.ts): one line on the connect sheet, unticked, remembered for that
 * site and account, removed by Disconnect and Forget site. Nothing is said about the coin before the person allows it.
 * Refused: a coin the wallet doesn't hold, one in Quarantine (NOT_HELD, the same answer), one not on chain yet, one in a
 * sale listing. Pure over sources: unit-tested in collectibleProof.test.ts.
 */
import { Hash, OP, PublicKey, Script, Utils, type WalletProtocol } from '@bsv/sdk';
import { LEGACY_ONESAT_PROTOCOL, ORDLOCK_V2_TAG } from '@1sat/types';
import { COLLECTIBLE_PROOF_BASKET } from './reservedBaskets';
import { collectibleProofText, readProofRequest, type CollectibleProofRequest } from './collectibleProofAction';
import { asOrigin, type NftHold, type OrdinalMeta } from './collectiblesSummary';
import { LEGACY_ORD_PROTOCOL, legacyOrdVisible } from './legacyOrd';
import { SiteReadMemory, runSiteRead, type SiteReadDeps } from './siteRead';
import { keyCandidates, type KeyRef } from './tokenSendHeal';
import { ONESAT } from '../mobile/market/launchpad/tokens';
import { getTagValue } from '../utils/format';

export * from './collectibleProofAction';
export { COLLECTIBLE_PROOF_BASKET };

/** The keys the wallet locks collectibles with: its own, the older name of the same, and the old ord address's. */
const COLLECTIBLE_PROTOCOLS: readonly WalletProtocol[] = [ONESAT, LEGACY_ONESAT_PROTOCOL, LEGACY_ORD_PROTOCOL];

export type CollectibleProof = {
  /** `<txid>_<vout>`, as signed. */
  outpoint: string;
  /** The site as signed (a host). */
  site: string;
  /** Compressed public key, hex. Its hash is in the coin's locking script. */
  publicKey: string;
  /** DER signature, hex, over sha256 of the text. */
  signature: string;
};
export type ProofRefusal = 'NOT_HELD' | 'LISTED' | 'NOT_ON_CHAIN' | 'NOT_READY' | 'UNSUPPORTED';
type ProofAnswer = { proof: CollectibleProof } | { refused: ProofRefusal };

const REFUSALS: Record<ProofRefusal, string> = {
  NOT_HELD: 'This collectible is not in the wallet',
  LISTED: 'This collectible is listed for sale. Take it off sale first.',
  NOT_ON_CHAIN: 'This collectible is still on its way. Try again in a minute.',
  NOT_READY: 'The wallet is still loading. Open it once, then try again.',
  UNSUPPORTED: "The wallet can't sign for this collectible",
};

export type ProofRow = { outpoint: string; tags?: string[]; customInstructions?: string };
export type CollectibleProofSources = {
  /** The mirrored Quarantine for the active account, or null when it was never written (unknown: refuse). */
  hold: () => Promise<NftHold | null>;
  /** The wallet's own transactions not on chain (media/unbroadcast.ts walletTxStates). */
  txStates: () => Promise<{ offChain: Set<string>; pending: Set<string> }>;
  /** Every coin in the ordinals basket, with tags and records (no scripts), in the wallet's own order. */
  rows: () => Promise<ProofRow[]>;
  /** The one coin at this place in that order, with its locking script. */
  coinAt: (index: number) => Promise<{ outpoint: string; lockingScript?: string } | undefined>;
  /** Indexer facts for the coin when it carries no origin tag. */
  meta: (outpoint: string) => Promise<OrdinalMeta | undefined>;
  getPublicKey: (k: KeyRef & { forSelf: true }) => Promise<{ publicKey: string }>;
  createSignature: (k: KeyRef & { data: number[] }) => Promise<{ signature: number[] }>;
};

/**
 * The key hashes (hex) a script pays to: every P2PKH that runs, so not one inside an inscription (OP_IF … OP_ENDIF), nor
 * anything after an OP_RETURN. A collectible has exactly one.
 */
export const p2pkhHashes = (scriptHex: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  const { chunks } = Script.fromHex(scriptHex);
  for (const [i, c] of chunks.entries()) {
    if (c.op === OP.OP_IF || c.op === OP.OP_NOTIF) depth++;
    else if (c.op === OP.OP_ENDIF) depth--;
    else if (depth === 0 && c.op === OP.OP_RETURN) break;
    else if (
      depth === 0 &&
      c.op === OP.OP_DUP &&
      chunks[i + 1]?.op === OP.OP_HASH160 &&
      chunks[i + 2]?.data?.length === 20 &&
      chunks[i + 3]?.op === OP.OP_EQUALVERIFY &&
      chunks[i + 4]?.op === OP.OP_CHECKSIG
    )
      out.push(Utils.toHex(chunks[i + 2].data!));
  }
  return out;
};

type KeyRecord = { protocolID?: unknown; keyID?: unknown; counterparty?: unknown };
/** A coin's record, or null when it has none (or it isn't JSON). */
const parseRecord = (raw: string | undefined): KeyRecord | null => {
  try {
    const v: unknown = JSON.parse(raw || 'null');
    return typeof v === 'object' ? (v as KeyRecord | null) : null;
  } catch {
    return null;
  }
};

/** The key on the wallet's record of a coin; the 1Sat default (keyID = the coin's outpoint) when it has none. */
export const recordedKey = (row: ProofRow): KeyRef | null => {
  const ci = parseRecord(row.customInstructions);
  if (!ci?.protocolID && !ci?.keyID)
    return { protocolID: ONESAT as KeyRef['protocolID'], keyID: row.outpoint.replace('_', '.'), counterparty: 'self' };
  const p = ci.protocolID;
  if (!Array.isArray(p) || typeof ci.keyID !== 'string' || !ci.keyID) return null;
  if (!COLLECTIBLE_PROTOCOLS.some((x) => p.length === 2 && p[0] === x[0] && p[1] === x[1])) return null;
  const counterparty = typeof ci.counterparty === 'string' && ci.counterparty ? ci.counterparty : 'self';
  return { protocolID: [p[0], p[1]] as KeyRef['protocolID'], keyID: ci.keyID, counterparty };
};

const isListed = (tags: string[]) =>
  tags.some((t) => t === ORDLOCK_V2_TAG || t === 'ordlock' || t.startsWith('ordlock:'));

/** The read behind the call: finds the coin, checks it is the person's to show, and signs with the key that locks it. */
export const signCollectibleProof = async (
  site: string,
  request: CollectibleProofRequest,
  src: CollectibleProofSources,
): Promise<ProofAnswer> => {
  const text = collectibleProofText(site, request);
  if (!text) return { refused: 'UNSUPPORTED' };
  const hold = await src.hold();
  if (!hold) return { refused: 'NOT_READY' };
  const rows = await src.rows();
  const index = rows.findIndex((r) => asOrigin(r?.outpoint) === request.outpoint);
  if (index < 0) return { refused: 'NOT_HELD' };
  const row = rows[index];
  const tags = (row.tags ?? []).filter((t): t is string => typeof t === 'string');

  // Quarantine first, and with the plain "not held" answer: a site must not learn that its airdrop arrived.
  let origin = asOrigin(getTagValue(tags, 'origin'));
  if (!origin) origin = asOrigin((await src.meta(request.outpoint).catch(() => undefined))?.origin);
  if (hold.quarantined.has(request.outpoint) || (origin && hold.quarantined.has(origin)))
    return { refused: 'NOT_HELD' };
  if (!legacyOrdVisible(request.outpoint, hold.legacy, hold.kept, hold.keptOrigins, origin ?? undefined))
    return { refused: 'NOT_HELD' };

  if (isListed(tags)) return { refused: 'LISTED' };
  const states = await src.txStates();
  const txid = request.outpoint.slice(0, 64);
  if (states.offChain.has(txid) || states.pending.has(txid)) return { refused: 'NOT_ON_CHAIN' };

  const coin = await src.coinAt(index);
  // The basket changed between the two reads: never sign for the coin that took its place.
  if (!coin || asOrigin(coin.outpoint) !== request.outpoint || !coin.lockingScript)
    throw new Error('Your collectibles changed just now. Try again.');
  const locks = p2pkhHashes(coin.lockingScript);
  const recorded = recordedKey(row);
  if (locks.length !== 1 || !recorded) return { refused: 'UNSUPPORTED' };

  for (const key of keyCandidates(recorded)) {
    const got = await src.getPublicKey({ ...key, forSelf: true }).catch(() => null);
    if (!got) continue;
    const publicKey = PublicKey.fromString(got.publicKey).toString();
    if (Utils.toHex(Hash.hash160(publicKey, 'hex')) !== locks[0]) continue;
    const { signature } = await src.createSignature({ ...key, data: Utils.toArray(text, 'utf8') });
    return {
      proof: { outpoint: request.outpoint, site: site.toLowerCase(), publicKey, signature: Utils.toHex(signature) },
    };
  }
  return { refused: 'UNSUPPORTED' };
};

/** Rebuilds the answer from its known fields only, so nothing else can ride out to a site. */
const publicAnswer = (a: ProofAnswer): ProofAnswer =>
  'proof' in a
    ? {
        proof: {
          outpoint: a.proof.outpoint,
          site: a.proof.site,
          publicKey: a.proof.publicKey,
          signature: a.proof.signature,
        },
      }
    : { refused: a.refused };

/** One sheet per account and site. No answer is ever reused: each proof carries its own challenge. */
export class CollectibleProofMemory extends SiteReadMemory<ProofAnswer> {
  constructor() {
    super(0);
  }
}
export type CollectibleProofDeps = Omit<SiteReadDeps<ProofAnswer>, 'read'> & {
  sources: () => Promise<CollectibleProofSources>;
};
export type CollectibleProofResult =
  | { success: true; data: CollectibleProof }
  | { success: false; error: string; code: string };

export const runCollectibleProof = async (
  origin: string | undefined,
  params: unknown,
  deps: CollectibleProofDeps,
  walletName: string,
  memory: CollectibleProofMemory,
): Promise<CollectibleProofResult> => {
  const request = readProofRequest(params);
  // Checked before any sheet: a malformed call never asks the person anything.
  if (origin && !request)
    return {
      success: false,
      error: 'Send { outpoint: "<txid>_<vout>", challenge }: 16 to 200 letters, digits or . _ ~ -',
      code: 'INVALID_REQUEST',
    };
  const { sources, ...flow } = deps;
  const read = async () => signCollectibleProof(origin!, request!, await sources());
  const r = await runSiteRead(origin, { ...flow, read }, walletName, memory, publicAnswer);
  if (!r.success) return r;
  if ('proof' in r.data) return { success: true, data: r.data.proof };
  return { success: false, error: REFUSALS[r.data.refused], code: r.data.refused };
};
