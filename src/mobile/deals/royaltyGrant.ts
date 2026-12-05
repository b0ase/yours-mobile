// $SCAMMERS Royalty Token grants (Cartel Licence v0.6 clause 2.1): the pure half. No DOM, no network, no keys held.
// Design: docs/deals/ROYALTY-GRANT-TOOL.md. Wallet half: royaltyGrantApi.ts. Tests: royaltyGrant.test.ts.
//
// A grant is ONE transaction from the scammers@ wallet: N $SCAMMERS into a deal lock (dealLock.ts, PR #595):
//
//   holder  = the member's lock key        (BRC-42 [2,'bwx deal'], keyID = ref, member ↔ bcorp@)
//   issuer  = bcorp@'s company lock key    (same protocol and keyID, bcorp@ ↔ member)
//   successor = $boase's lock key          (same protocol and keyID, $boase ↔ bcorp@)
//   termsHash = the sealed Licence's docHash (sha-256 of the signed copy)
//
// scammers@ only SENDS. It can't work out any of the three lock keys (each needs a private key of one side), and it
// must never sign for bCorp. So bcorp@ works them out on its own device and signs a GRANT CARD over them and the
// grant facts (signGrantCard in royaltyGrantApi.ts); scammers@ verifies the card against bcorp@'s identity key, checks
// the 50,000,000 cap (Licence 2.2) and builds the lock from the card. The member can check their own key and bCorp's
// from their own seed (dealPubKeys(root, ref, BCORP_IDENTITY_KEY)).
//
// Withdrawal (Licence 4.2): the member and bcorp@ (or $boase) co-sign the lock back to scammers@ (royaltyReturnPlan,
// returnProblem below), on the #595 2-signature spend.
import { BSV21 } from '@1sat/templates';
import {
  Hash,
  KeyDeriver,
  LockingScript,
  P2PKH,
  ProtoWallet,
  Utils,
  type PrivateKey,
  type Transaction,
  type WalletProtocol,
} from '@bsv/sdk';
import {
  DEAL_PROTOCOL,
  dealBeaconScript,
  dealKeyId,
  dealLockScript,
  dealLockSuffix,
  parseDealLock,
  type CoSpendPlan,
  type DealCoSpend,
  type DealLock,
} from './dealLock';
import { proposalTx } from '../placement/partnership/multisig';

import { BCORP_IDENTITY_KEY, BOASE_IDENTITY_KEY, GRANT_KEYS, SCAMMERS_IDENTITY_KEY, type GrantKeys } from './grantDesk';
export { BCORP_IDENTITY_KEY, BOASE_IDENTITY_KEY, GRANT_KEYS, SCAMMERS_IDENTITY_KEY, type GrantKeys };

/** $SCAMMERS (BSV-21, 1,000,000,000 supply, 0 decimals: one base unit is one token). */
export const SCAMMERS_TOKEN_ID = '1d468d38277e6a7a80cccdd8719b230b61a1370d3b61c2b2497fa06a7af7c479_0';

/** Licence 2.2: no person's Royalty + Qualifying Tokens, with their connected persons', may exceed this. */
export const ROYALTY_CAP = 50_000_000n;
/** The test path (RB's own 1p run first): a test card grants at most this many tokens. */
export const TEST_GRANT_MAX = 10n;

/** bcorp@'s signature over a grant card. Wallet-only (services/reservedProtocolList.ts): no site may mint one. */
export const GRANT_CARD_PROTOCOL: WalletProtocol = [2, 'bwx grant card'];
export const GRANT_CARD_KIND = 'bwx-royalty-grant';

const PUB_RE = /^0[23][0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DOC_ID_RE = /^[\w-]{1,100}$/;
const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COUNT_RE = /^(0|[1-9]\d{0,17})$/;

const fail = (reason: string): never => {
  throw new Error(`Royalty grant: ${reason}`);
};

/**
 * The deal ref (and BRC-42 keyID) of a grant: "scr." + the first 16 hex of sha256(docId) + "." + seq. Seq is 1 for
 * the first grant under a Licence and goes up by one for each re-issue (Holder Terms 7.3) or key rotation (7.4), so
 * every lock gets fresh keys. The Licence id itself never goes on chain.
 */
export function grantRef(docId: string, seq: number): string {
  if (!DOC_ID_RE.test(docId)) fail('the Licence document id is malformed');
  if (!Number.isSafeInteger(seq) || seq < 1 || seq > 9999) fail('seq must be 1 to 9999');
  const h = Utils.toHex(Hash.sha256(Utils.toArray(docId, 'utf8'))).slice(0, 16);
  return dealKeyId(`scr.${h}.${seq}`);
}

/** What bcorp@ is asked to sign keys for. All of it comes from the sealed Licence and the royalty register. */
export type GrantRequest = {
  /** bChatX document id of the sealed Cartel Licence. */
  docId: string;
  /** sha-256 of the signed copy (the seal's docHash). Becomes the lock's termsHash. */
  licenceHash: string;
  /** The member's $handle (no $), for the sheet and the register. */
  memberHandle: string;
  /** The member's identity key, from their signature on the Licence. */
  memberKey: string;
  /** Royalty Tokens to grant (whole $SCAMMERS). */
  tokens: string;
  /** 1 for a first grant; +1 per re-issue or rotation. */
  seq: number;
  /** Royalty + Qualifying Tokens already held by the member AND their connected persons, from the register. */
  groupTotal: string;
  /** The 1p test path: at most TEST_GRANT_MAX tokens, marked test on the register. */
  test: boolean;
  /** Optional: the member's next seed-only beacon key (dealLock.ts beacon), when their wallet supplied one. */
  beaconKey: string | null;
};

/** A grant request plus bcorp@'s keys for it, signed by bcorp@'s identity key. */
export type GrantCard = GrantRequest & {
  v: 1;
  kind: typeof GRANT_CARD_KIND;
  ref: string;
  holderKey: string;
  companyLockKey: string;
  successorKey: string;
  successorIdentityKey: string;
  signedAt: number;
  /** DER signature by bcorp@ under GRANT_CARD_PROTOCOL, keyID = ref, counterparty 'anyone'. */
  sig: string;
};

const CARD_FIELDS = [
  'v',
  'kind',
  'docId',
  'licenceHash',
  'memberHandle',
  'memberKey',
  'tokens',
  'seq',
  'groupTotal',
  'test',
  'beaconKey',
  'ref',
  'holderKey',
  'companyLockKey',
  'successorKey',
  'successorIdentityKey',
  'signedAt',
] as const;

/** Checks and normalises a request. Throws on anything off; applies the cap. */
export function normaliseRequest(r: GrantRequest, keys: GrantKeys = GRANT_KEYS): GrantRequest {
  const docId = String(r.docId ?? '').trim();
  if (!DOC_ID_RE.test(docId)) fail('the Licence document id is malformed');
  const licenceHash = String(r.licenceHash ?? '').toLowerCase();
  if (!HEX64.test(licenceHash)) fail('the Licence hash must be the 64-hex sha-256 of the signed copy');
  const memberHandle = String(r.memberHandle ?? '')
    .trim()
    .replace(/^\$/, '')
    .toLowerCase();
  if (!HANDLE_RE.test(memberHandle)) fail('the member handle is malformed');
  const memberKey = String(r.memberKey ?? '').toLowerCase();
  if (!PUB_RE.test(memberKey)) fail("the member's identity key must be a compressed public key");
  if ([keys.company, keys.successor, keys.sender].includes(memberKey))
    fail('the member must be someone other than bcorp@, $boase or scammers@');
  const tokens = String(r.tokens ?? '').replace(/,/g, '');
  if (!COUNT_RE.test(tokens) || tokens === '0') fail('tokens must be a whole number above 0');
  const groupTotal = String(r.groupTotal ?? '').replace(/,/g, '');
  if (!COUNT_RE.test(groupTotal)) fail('the group total must be a whole number (0 if none)');
  if (!Number.isSafeInteger(r.seq) || r.seq < 1 || r.seq > 9999) fail('seq must be 1 to 9999');
  if (typeof r.test !== 'boolean') fail('test must be true or false');
  const beaconKey = r.beaconKey == null || r.beaconKey === '' ? null : String(r.beaconKey).toLowerCase();
  if (beaconKey !== null && !PUB_RE.test(beaconKey)) fail('the beacon key must be a compressed public key');
  const out: GrantRequest = {
    docId,
    licenceHash,
    memberHandle,
    memberKey,
    tokens,
    seq: r.seq,
    groupTotal,
    test: r.test,
    beaconKey,
  };
  const cap = capProblem(out);
  if (cap) fail(cap);
  return out;
}

/**
 * Why this grant breaks the cap (Licence 2.2), or null. The register re-checks it in the same transaction that
 * records the outpoint (docs/deals/royalty-register.DRAFT.sql), so a stale groupTotal can't get past it.
 */
export function capProblem(r: Pick<GrantRequest, 'tokens' | 'groupTotal' | 'test'>): string | null {
  const n = BigInt(r.tokens);
  const before = BigInt(r.groupTotal);
  if (r.test && n > TEST_GRANT_MAX) return `a test grant is at most ${TEST_GRANT_MAX} tokens`;
  if (n + before > ROYALTY_CAP)
    return `this would give the person and their connected persons ${(n + before).toLocaleString('en-GB')} Royalty and Qualifying Tokens; the most is 50,000,000 (Licence 2.2)`;
  return null;
}

/**
 * Totals per connected group from register rows (royalty + qualifying, live outpoints only). `group` maps an identity
 * key to its group id; a key with no group is its own group.
 */
export function groupTotalFor(
  memberKey: string,
  rows: readonly { identityKey: string; tokens: string | bigint; void: boolean }[],
  group: Readonly<Record<string, string>> = {},
): bigint {
  const g = (k: string) => group[k.toLowerCase()] ?? k.toLowerCase();
  const mine = g(memberKey);
  return rows.filter((r) => !r.void && g(r.identityKey) === mine).reduce((s, r) => s + BigInt(r.tokens), 0n);
}

/** The exact bytes bcorp@ signs: the card fields (not sig) as sorted-key JSON, no whitespace. */
export function canonicalCard(c: Omit<GrantCard, 'sig'>): string {
  const o = c as unknown as Record<string, unknown>;
  const norm: Record<string, unknown> = {};
  for (const k of CARD_FIELDS) {
    if (!(k in o)) fail(`the card is missing ${k}`);
    norm[k] = o[k];
  }
  return `{${[...CARD_FIELDS]
    .sort()
    .map((k) => `${JSON.stringify(k)}:${JSON.stringify(norm[k])}`)
    .join(',')}}`;
}

/** The three lock keys of a grant, worked out on bcorp@ (root = bcorp@'s key; pure twin of signGrantCard). */
export function companyGrantKeys(
  bcorpRoot: PrivateKey,
  ref: string,
  memberKey: string,
  successorIdentityKey = BOASE_IDENTITY_KEY,
) {
  const d = new KeyDeriver(bcorpRoot);
  const keyID = dealKeyId(ref);
  return {
    companyLockKey: d.derivePublicKey(DEAL_PROTOCOL, keyID, memberKey, true).toString(),
    holderKey: d.derivePublicKey(DEAL_PROTOCOL, keyID, memberKey, false).toString(),
    successorKey: d.derivePublicKey(DEAL_PROTOCOL, keyID, successorIdentityKey, false).toString(),
  };
}

/** The deal lock a (verified) card describes. */
export function grantLock(
  card: Pick<GrantCard, 'tokens' | 'holderKey' | 'companyLockKey' | 'successorKey' | 'ref' | 'licenceHash'>,
): DealLock {
  return {
    tokenId: SCAMMERS_TOKEN_ID,
    amt: BigInt(card.tokens),
    holderKey: card.holderKey,
    issuerKey: card.companyLockKey,
    successorKeys: [card.successorKey],
    ref: card.ref,
    termsHash: card.licenceHash,
  };
}

/** Parses pasted card text (JSON). Throws a plain message on anything that isn't one. */
export function parseGrantCard(text: string): GrantCard {
  let o: unknown;
  try {
    o = JSON.parse(text.trim());
  } catch {
    return fail('that is not a grant card (it should be the text bcorp@ copied)');
  }
  if (!o || typeof o !== 'object' || (o as { kind?: unknown }).kind !== GRANT_CARD_KIND)
    fail('that is not a grant card');
  const c = o as GrantCard;
  if (c.v !== 1) fail('this wallet reads grant card v1 only');
  const extra = Object.keys(c).filter((k) => k !== 'sig' && !(CARD_FIELDS as readonly string[]).includes(k));
  if (extra.length) fail(`unexpected field ${extra[0]}`);
  return c;
}

export type VerifiedGrant = { card: GrantCard; lock: DealLock; lockScript: LockingScript; groupAfter: bigint };

/**
 * Everything scammers@ checks before it builds a grant: the fields, the cap, the ref, distinct keys, the successor
 * is $boase, and bcorp@'s signature over all of it. Returns the lock to send to. Throws, naming the problem.
 */
export async function verifyGrantCard(c: GrantCard, keys: GrantKeys = GRANT_KEYS): Promise<VerifiedGrant> {
  const req = normaliseRequest(c, keys);
  if (c.v !== 1 || c.kind !== GRANT_CARD_KIND) fail('not a v1 grant card');
  if (c.ref !== grantRef(req.docId, req.seq)) fail('the ref does not match the Licence id and seq');
  if (String(c.successorIdentityKey).toLowerCase() !== keys.successor) fail('the successor must be $boase');
  if (!Number.isSafeInteger(c.signedAt) || c.signedAt <= 0) fail('signedAt is missing');
  const lk = [c.holderKey, c.companyLockKey, c.successorKey].map((k) => String(k ?? '').toLowerCase());
  if (!lk.every((k) => PUB_RE.test(k))) fail('every lock key must be a compressed public key');
  const card: GrantCard = {
    ...req,
    v: 1,
    kind: GRANT_CARD_KIND,
    ref: c.ref,
    holderKey: lk[0],
    companyLockKey: lk[1],
    successorKey: lk[2],
    successorIdentityKey: keys.successor,
    signedAt: c.signedAt,
    sig: String(c.sig ?? '').toLowerCase(),
  };
  if (!(await cardSignatureValid(card, keys.company)))
    fail("bcorp@'s signature on this card does not check out. Nothing was sent.");
  // normaliseDealLock (inside dealLockScript) refuses equal keys and anything malformed.
  const lock = grantLock(card);
  const lockScript = dealLockScript(lock);
  return { card, lock, lockScript, groupAfter: BigInt(card.groupTotal) + BigInt(card.tokens) };
}

export async function cardSignatureValid(card: GrantCard, signer = BCORP_IDENTITY_KEY): Promise<boolean> {
  if (!/^[0-9a-f]{16,200}$/.test(card.sig)) return false;
  try {
    const { sig: _sig, ...body } = card;
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(canonicalCard(body), 'utf8'),
      signature: Utils.toArray(card.sig, 'hex'),
      protocolID: GRANT_CARD_PROTOCOL,
      keyID: card.ref,
      counterparty: signer,
    });
    return valid === true;
  } catch {
    return false;
  }
}

// ── the grant transaction ───────────────────────────────────────────────────

/** What sendBsv21 is given: the bare lock (it adds the BSV-21 envelope) and the expected full script. */
export function grantSendParts(v: VerifiedGrant) {
  return {
    tokenId: SCAMMERS_TOKEN_ID,
    amount: v.lock.amt,
    destinationHex: dealLockSuffix(v.lock).toHex(),
    expectedLockHex: v.lockScript.toHex(),
    beaconHex: v.card.beaconKey ? dealBeaconScript(v.card.beaconKey).toHex() : null,
  };
}

/**
 * Why a grant's outputs (as the wallet is about to sign them) are not the grant that was reviewed, or null: exactly
 * one 1-sat output carrying the reviewed deal lock, and (when the card has one) exactly one 1-sat beacon. Other
 * outputs are left to the token-send guard (token change at 1 sat, the confirmed indexer fee, BSV change).
 */
export function grantOutputProblem(
  outputs: readonly { lockingScript: string; satoshis: number }[],
  expectedLockHex: string,
  beaconHex: string | null,
): string | null {
  const locks = outputs.filter((o) => o.lockingScript === expectedLockHex);
  if (locks.length !== 1 || locks[0].satoshis !== 1) return 'The grant lock is not exactly the one you reviewed.';
  const stray = outputs.filter((o) => o.lockingScript !== expectedLockHex && isDealLockHex(o.lockingScript));
  if (stray.length) return 'The grant has another deal lock in it.';
  if (beaconHex) {
    const b = outputs.filter((o) => o.lockingScript === beaconHex);
    if (b.length !== 1 || b[0].satoshis !== 1) return "The member's beacon output is missing.";
  }
  return null;
}

const isDealLockHex = (hex: string) => {
  try {
    return parseDealLock(LockingScript.fromHex(hex)) !== null;
  } catch {
    return false;
  }
};

/** The register row for a broadcast grant (docs/deals/royalty-register.DRAFT.sql, royalty_register). */
export function registerEntry(v: VerifiedGrant, txid: string, vout: number) {
  if (!HEX64.test(txid) || !Number.isSafeInteger(vout) || vout < 0) fail('txid/vout malformed');
  const c = v.card;
  return {
    kind: 'royalty' as const,
    outpoint: `${txid}.${vout}`,
    token_id: SCAMMERS_TOKEN_ID,
    tokens: c.tokens,
    licence_doc_id: c.docId,
    licence_hash: c.licenceHash,
    member_handle: c.memberHandle,
    member_identity_key: c.memberKey,
    ref: c.ref,
    seq: c.seq,
    holder_lock_key: c.holderKey,
    company_lock_key: c.companyLockKey,
    successor_lock_keys: [c.successorKey],
    successor_identity_keys: [c.successorIdentityKey],
    beacon_key: c.beaconKey,
    test: c.test,
    card: c,
  };
}

// ── withdrawal return (Licence 4.2) ─────────────────────────────────────────

/**
 * The co-signed return of a grant lock to scammers@: input 0 the lock, input 1 a P2PKH fee input (whoever pays the
 * miner, normally bcorp@), output 0 the full amount as a plain BSV-21 transfer to scammers@'s token address, then
 * the token's indexer fee (when it charges one) and the fee payer's change.
 */
export function royaltyReturnPlan(p: {
  sourceTx: Transaction;
  vout: number;
  scammersTokenAddress: string;
  fee: { sourceTx: Transaction; vout: number; pubKey: string };
  overlayFee?: { address: string; sats: number } | null;
  change?: { address: string; sats: number } | null;
}): CoSpendPlan {
  const lock = parseDealLock(p.sourceTx.outputs[p.vout]?.lockingScript ?? fail('no such output'));
  if (!lock || lock.tokenId !== SCAMMERS_TOKEN_ID) return fail('that output is not a $SCAMMERS grant lock');
  const outputs = [
    {
      lockingScript: BSV21.transfer(SCAMMERS_TOKEN_ID, lock.amt).lock(new P2PKH().lock(p.scammersTokenAddress)),
      satoshis: 1,
    },
  ];
  if (p.overlayFee && p.overlayFee.sats > 0)
    outputs.push({ lockingScript: new P2PKH().lock(p.overlayFee.address), satoshis: p.overlayFee.sats });
  if (p.change && p.change.sats > 0)
    outputs.push({ lockingScript: new P2PKH().lock(p.change.address), satoshis: p.change.sats });
  return { sourceTx: p.sourceTx, vout: p.vout, outputs, fee: p.fee };
}

/**
 * What bcorp@ (or $boase) checks before co-signing a return, or null when it's a clean Licence 4.2 return: the lock
 * is a live (not void) $SCAMMERS grant, output 0 sends ALL of it to scammers@'s token address, and nothing else
 * carries tokens. `voidOutpoints` comes from the register (Holder Terms 7.3: bCorp never co-signs a void outpoint).
 */
export function returnProblem(
  p: DealCoSpend,
  scammersTokenAddress: string,
  voidOutpoints: ReadonlySet<string> = new Set(),
): string | null {
  const tx = proposalTx(p);
  const input = tx.inputs[0];
  const outpoint = `${input.sourceTXID ?? input.sourceTransaction?.id('hex')}.${input.sourceOutputIndex}`;
  if (voidOutpoints.has(outpoint)) return 'That outpoint is void on the register. bCorp never co-signs it.';
  if (p.lock.tokenId !== SCAMMERS_TOKEN_ID) return 'That lock is not $SCAMMERS.';
  const want = BSV21.transfer(SCAMMERS_TOKEN_ID, p.lock.amt).lock(new P2PKH().lock(scammersTokenAddress)).toHex();
  const out0 = tx.outputs[0];
  if (!out0 || out0.lockingScript.toHex() !== want || out0.satoshis !== 1)
    return 'Output 0 must return every token to scammers@.';
  for (let i = 1; i < tx.outputs.length; i++) {
    const o = tx.outputs[i];
    if (BSV21.decode(o.lockingScript)) return 'Another output carries tokens.';
    if (parseDealLock(o.lockingScript)) return 'Another output is a lock.';
  }
  return null;
}

/** Which identity key each signer uses as BRC-42 counterparty when signing a grant lock (dealSignArgs). */
export const grantSignerCounterparty = (
  role: 'member' | 'bcorp' | 'successor',
  memberKey: string,
  keys: GrantKeys = GRANT_KEYS,
) => (role === 'bcorp' ? memberKey.toLowerCase() : keys.company);
