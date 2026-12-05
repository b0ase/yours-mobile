// Private token deals: the DEAL LOCK primitives (deal plan, Milestone 1). Pure: no DOM, no network, no keys held.
//
// A deal settles in one atomic transaction (plan "Transaction (atomic, v2 deal)"). Its out1 is the bought tokens,
// locked so that every later move needs the holder AND the issuer (or one of the issuer's successors):
//
//   OP_FALSE OP_IF "ord" OP_1 "application/bsv-20" OP_0 {"p":"bsv-20","op":"transfer","id":…,"amt":…} OP_ENDIF
//   <holderKey> OP_CHECKSIGVERIFY
//   OP_1 <issuerKey> <successor…> OP_n OP_CHECKMULTISIG
//   OP_RETURN "bwx-deal" <ref> <termsHash>
//
// - The envelope is the same BSV-21 transfer inscription tokenEscrow.ts and tokenLocks.ts put in front of their
//   scripts; it is a no-op when the script runs, and the overlay admits a transfer output whatever follows it.
// - There is no holder-alone branch, no timelock branch and no bCorp key. Holder + issuer, or holder + successor.
// - OP_RETURN (after Genesis, outside a branch) ends the script with the CHECKMULTISIG result on the stack, so the
//   pushes after it are data: they bind the output to one deal (ref) and its TRADE TERMS (termsHash).
// - Successor keys are sorted, so the same deal always gives the same script.
//
// Unlocking (CHECKSIGVERIFY takes the top item, CHECKMULTISIG the rest): OP_0 <issuerOrSuccessorSig> <holderSig>.
//
// Keys (dealPubKeys below): BRC-42 under DEAL_PROTOCOL [2, 'bwx deal'], keyID = ref. Each party derives its own lock
// key from its identity key with the other party's identity key as counterparty, and can compute the other
// party's public lock key from public data. Successor keys are whatever the issuer named at mint.
//
// The beacon: the lock is not an address, so the deal also pays 1 sat (P2PKH) to a holder key the holder can
// re-derive from the seed alone: DEAL_BEACON_PROTOCOL [2, 'bwx deal beacon'], counterparty self, keyID = slot
// number (0, 1, 2…), found with a gap-limit scan like bTrust (btrust/derive.ts). keyID = ref would not work for a
// seed-only scan: the seed does not know the refs.
//
// Both protocols are wallet-only (services/reservedProtocolList.ts): no site may get the wallet to sign with them.
//
// Spending: SIGHASH_ALL|FORKID over the final transaction, the same engine Partnership shares and token escrow use
// (placement/partnership/multisig.ts). finalizeDealCoSpend refuses without the holder and exactly one co-signer and
// runs every input through the script interpreter before it returns a hex.
//
// KEEP IN STEP with bit-sign's deal lock matcher (Milestone 2): dealLockScript, templateHash and termsHash.
// Tests: dealLock.test.ts.
import { BSV21 } from '@1sat/templates';
import {
  BigNumber,
  Hash,
  KeyDeriver,
  LockingScript,
  OP,
  P2PKH,
  PublicKey,
  Script,
  Spend,
  Transaction,
  UnlockingScript,
  Utils,
  type PrivateKey,
  type WalletInterface,
  type WalletProtocol,
} from '@bsv/sdk';
import type { ChainReader } from '../btrust/derive';
import { proposalTx, sighash, sigValid } from '../placement/partnership/multisig';

export { sighash as dealSighash, toChecksig } from '../placement/partnership/multisig';

export const DEAL_TAG = 'bwx-deal';
/** BRC-43 protocol of every deal lock key (keyID = ref, counterparty = the other party's identity key). */
export const DEAL_PROTOCOL: WalletProtocol = [2, 'bwx deal'];
/** BRC-43 protocol of the holder's seed-only beacon keys (keyID = slot number, counterparty self). */
export const DEAL_BEACON_PROTOCOL: WalletProtocol = [2, 'bwx deal beacon'];
export const DEAL_LOCK_SATS = 1;
export const DEAL_BEACON_SATS = 1;
/** OP_1 … OP_16: the issuer plus at most 15 successors. */
export const MAX_SUCCESSORS = 15;
export const DEAL_GAP_LIMIT = 5;
export const DEAL_MAX_SLOTS = 200;

const PUB_RE = /^0[23][0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REF_RE = /^[\w.:-]{1,100}$/;
const TOKEN_RE = /^[0-9a-f]{64}_\d+$/;
const ZERO_HASH = '00'.repeat(32);

const fail = (reason: string): never => {
  throw new Error(`Deal lock: ${reason}`);
};

export const isDealRef = (ref: unknown): ref is string => typeof ref === 'string' && REF_RE.test(ref);
/** keyID for the deal lock keys: the deal reference itself. */
export const dealKeyId = (ref: string) => (isDealRef(ref) ? ref : fail('the deal reference is malformed'));
/** keyID for beacon slot `slot`. */
export const dealBeaconKeyId = (slot: number) =>
  Number.isInteger(slot) && slot >= 0 && slot < DEAL_MAX_SLOTS ? String(slot) : fail('beacon slot out of range');

/** "txid_vout" (or "txid.vout"), lower case. */
export const normTokenId = (id: string) => id.trim().toLowerCase().replace('.', '_');

export type DealLock = {
  tokenId: string;
  /** Token amount in base units. */
  amt: bigint;
  holderKey: string;
  issuerKey: string;
  successorKeys: string[];
  ref: string;
  /** sha256 hex of the TRADE TERMS (termsHash below). */
  termsHash: string;
};

/** Checks and normalises a lock's fields (lower-case hex, sorted successors). Throws on anything off. */
export function normaliseDealLock(d: DealLock): DealLock {
  const tokenId = normTokenId(String(d.tokenId ?? ''));
  if (!TOKEN_RE.test(tokenId)) fail('the token id must be txid_vout');
  if (typeof d.amt !== 'bigint' || d.amt <= 0n || d.amt >= 2n ** 64n) fail('the amount must be 1 to 2^64-1');
  const holderKey = String(d.holderKey ?? '').toLowerCase();
  const issuerKey = String(d.issuerKey ?? '').toLowerCase();
  const successorKeys = (Array.isArray(d.successorKeys) ? d.successorKeys : []).map((k) => String(k).toLowerCase());
  if (!Array.isArray(d.successorKeys) || successorKeys.length < 1 || successorKeys.length > MAX_SUCCESSORS)
    fail(`name 1 to ${MAX_SUCCESSORS} successor keys`);
  const all = [holderKey, issuerKey, ...successorKeys];
  if (!all.every((k) => PUB_RE.test(k))) fail('every key must be a compressed public key');
  if (new Set(all).size !== all.length) fail('the holder, issuer and successor keys must all differ');
  const termsHash = String(d.termsHash ?? '').toLowerCase();
  if (!HEX64.test(termsHash)) fail('termsHash must be 32 bytes of hex');
  return {
    tokenId,
    amt: d.amt,
    holderKey,
    issuerKey,
    successorKeys: successorKeys.sort(),
    ref: dealKeyId(d.ref),
    termsHash,
  };
}

const bin = (s: Script, hex: string) => s.writeBin(Utils.toArray(hex, 'hex'));

/** The script after the inscription envelope. */
function dealBody(d: DealLock): Script {
  const s = bin(new Script(), d.holderKey).writeOpCode(OP.OP_CHECKSIGVERIFY).writeOpCode(OP.OP_1);
  bin(s, d.issuerKey);
  for (const k of d.successorKeys) bin(s, k);
  return s
    .writeOpCode(OP.OP_1 + d.successorKeys.length)
    .writeOpCode(OP.OP_CHECKMULTISIG)
    .writeOpCode(OP.OP_RETURN)
    .writeBin(Utils.toArray(DEAL_TAG, 'utf8'))
    .writeBin(Utils.toArray(d.ref, 'utf8'))
    .writeBin(Utils.toArray(d.termsHash, 'hex'));
}

/** out1's locking script: the BSV-21 transfer of {tokenId, amt} under the deal lock. */
export function dealLockScript(lock: DealLock): LockingScript {
  const d = normaliseDealLock(lock);
  const s = BSV21.transfer(d.tokenId, d.amt).lock(new LockingScript(dealBody(d).chunks));
  // Re-read from bytes so the chunks are the canonical parse (OP_RETURN carries the trailing data).
  return LockingScript.fromBinary(s.toBinary());
}

/**
 * The lock WITHOUT the inscription envelope, for @1sat/actions sendBsv21: it wraps a `lockingScript` destination in
 * BSV21.transfer(id, amt).lock(…) itself, so passing dealLockScript there would inscribe twice and the strict parser
 * would no longer read the output. BSV21.transfer(tokenId, amt).lock(dealLockSuffix(lock)) === dealLockScript(lock).
 */
export const dealLockSuffix = (lock: DealLock): LockingScript =>
  new LockingScript(dealBody(normaliseDealLock(lock)).chunks);

/** The same lock with termsHash blanked (32 zero bytes): what templateHash commits to. */
export const dealLockTemplate = (lock: Omit<DealLock, 'termsHash'>) =>
  dealLockScript({ ...lock, termsHash: ZERO_HASH });

const small = (op: number | undefined) => (op !== undefined && op >= OP.OP_1 && op <= OP.OP_16 ? op - OP.OP_1 + 1 : -1);

/**
 * Reads a deal lock back, or null when the script is not exactly one. Strict: the result is only returned when
 * dealLockScript(result) rebuilds the same bytes (so no extra envelope fields, prefixes, keys or data).
 */
export function parseDealLock(script: Script): DealLock | null {
  try {
    const c = Script.fromBinary(script.toBinary()).chunks;
    const L = c.length;
    const ret = c[L - 1];
    if (ret?.op !== OP.OP_RETURN || !ret.data) return null;
    const data = Script.fromBinary(ret.data).chunks;
    if (data.length !== 3 || data.some((x) => !x.data || x.op > OP.OP_PUSHDATA4)) return null;
    if (Utils.toUTF8(data[0].data!) !== DEAL_TAG || data[2].data!.length !== 32) return null;
    const ref = Utils.toUTF8(data[1].data!);
    if (!isDealRef(ref)) return null;
    if (c[L - 2]?.op !== OP.OP_CHECKMULTISIG) return null;
    const n = small(c[L - 3]?.op);
    if (n < 2) return null;
    const keys: string[] = [];
    for (let k = L - 3 - n; k < L - 3; k++) {
      const d = c[k]?.data;
      if (!d || d.length !== 33) return null;
      keys.push(Utils.toHex(d));
    }
    if (c[L - 4 - n]?.op !== OP.OP_1 || c[L - 5 - n]?.op !== OP.OP_CHECKSIGVERIFY) return null;
    const holder = c[L - 6 - n]?.data;
    if (!holder || holder.length !== 33) return null;
    const token = BSV21.decode(script);
    const tokenId = token?.getTokenId();
    if (!token || token.getOperation() !== 'transfer' || !tokenId) return null;
    const lock: DealLock = {
      tokenId: normTokenId(tokenId),
      amt: token.getAmount(),
      holderKey: Utils.toHex(holder),
      issuerKey: keys[0],
      successorKeys: keys.slice(1),
      ref,
      termsHash: Utils.toHex(data[2].data!),
    };
    return dealLockScript(lock).toHex() === script.toHex() ? lock : null;
  } catch {
    return null;
  }
}
export const isDealLocked = (script: Script) => parseDealLock(script) !== null;

// ── keys ─────────────────────────────────────────────────────────────────────

const pubHex = (k: PublicKey | string) => (typeof k === 'string' ? k.toLowerCase() : k.toString());

/**
 * BRC-42 deal lock PUBLIC keys from a root key (KeyDeriver). `counterparty` is the OTHER party's identity key:
 * ownPub = this party's lock key, theirsPub = the other party's lock key for the same deal. The other party's own
 * derivation with this party as counterparty gives exactly `theirsPub`. Public keys only: a child private key plus
 * the tweak (which the counterparty knows) gives the root, so the private side lives in src/testing/childKeys.ts.
 */
export function dealPubKeys(root: PrivateKey, ref: string, counterparty: PublicKey | string) {
  const d = new KeyDeriver(root);
  const keyID = dealKeyId(ref);
  const cp = pubHex(counterparty);
  return {
    ownPub: d.derivePublicKey(DEAL_PROTOCOL, keyID, cp, true).toString(),
    theirsPub: d.derivePublicKey(DEAL_PROTOCOL, keyID, cp, false).toString(),
  };
}

/** The same two public keys through the wallet (getPublicKey; the wallet keeps the private key). */
export async function walletDealKeys(
  wallet: Pick<WalletInterface, 'getPublicKey'>,
  ref: string,
  counterparty: PublicKey | string,
): Promise<{ ownPub: string; theirsPub: string }> {
  const base = { protocolID: DEAL_PROTOCOL, keyID: dealKeyId(ref), counterparty: pubHex(counterparty) };
  const [own, theirs] = await Promise.all([
    wallet.getPublicKey({ ...base, forSelf: true }),
    wallet.getPublicKey({ ...base, forSelf: false }),
  ]);
  return { ownPub: own.publicKey.toLowerCase(), theirsPub: theirs.publicKey.toLowerCase() };
}

/** createSignature args for this party's deal lock key over a sighash digest (wallet-only protocol). */
export const dealSignArgs = (ref: string, counterparty: PublicKey | string, digest: number[]) => ({
  protocolID: DEAL_PROTOCOL,
  keyID: dealKeyId(ref),
  counterparty: pubHex(counterparty),
  hashToDirectlySign: digest,
});

/**
 * Which identity key a lock key was derived against (seed-only recovery: the beacon finds the lock, the script
 * gives holderKey but not the issuer's identity key, so try the candidates the wallet knows). null if none.
 */
export function dealCounterpartyOf(
  root: PrivateKey,
  ref: string,
  ownLockKey: string,
  candidates: (PublicKey | string)[],
): string | null {
  for (const c of candidates) {
    try {
      if (dealPubKeys(root, ref, c).ownPub === ownLockKey.toLowerCase()) return pubHex(c);
    } catch {
      /* not a key */
    }
  }
  return null;
}

// ── beacon ───────────────────────────────────────────────────────────────────

/** Beacon public key for `slot`, from a root key (seed only, counterparty self). */
export const dealBeaconPubKey = (root: PrivateKey, slot: number) =>
  new KeyDeriver(root).derivePrivateKey(DEAL_BEACON_PROTOCOL, dealBeaconKeyId(slot), 'self').toPublicKey().toString();

/** getPublicKey args for beacon `slot` through the wallet. */
export const dealBeaconKeyArgs = (slot: number) => ({
  protocolID: DEAL_BEACON_PROTOCOL,
  keyID: dealBeaconKeyId(slot),
  counterparty: 'self' as const,
});

export const dealBeaconAddress = (beaconPubKey: string) => PublicKey.fromString(beaconPubKey).toAddress();
/** out3: 1 sat P2PKH to the holder's beacon address. */
export const dealBeaconScript = (beaconPubKey: string): LockingScript =>
  new P2PKH().lock(dealBeaconAddress(beaconPubKey));

/** Deal lock outputs in a transaction. */
export function dealLocksInTx(tx: Transaction): { vout: number; lock: DealLock }[] {
  const out: { vout: number; lock: DealLock }[] = [];
  tx.outputs.forEach((o, vout) => {
    const lock = parseDealLock(o.lockingScript);
    if (lock) out.push({ vout, lock });
  });
  return out;
}

export type FoundDeal = { slot: number; txid: string; vout: number; lock: DealLock; spent: boolean; tx: Transaction };

/**
 * Seed-only scan (implemented in Milestone 6): derive beacon slots 0, 1, 2…, read each address's history through
 * `chain`, return every deal lock in those transactions, stop after `gapLimit` empty slots. `nextSlot` is the
 * first unused slot, for the next deal's beacon.
 */
export type FindDealBeacons = (
  beaconKey: (slot: number) => Promise<string>,
  chain: ChainReader,
  opts?: { gapLimit?: number; maxSlots?: number },
) => Promise<{ deals: FoundDeal[]; nextSlot: number }>;

// ── TRADE TERMS ──────────────────────────────────────────────────────────────

type Out = { satoshis: number; lockingScript: Script };

const outputBytes = (o: Out) => {
  if (!Number.isSafeInteger(o.satoshis) || o.satoshis < 0) fail('output satoshis must be a whole number');
  const script = o.lockingScript.toBinary();
  const w = new Utils.Writer();
  w.writeUInt64LEBn(new BigNumber(o.satoshis));
  w.writeVarIntNum(script.length);
  w.write(script);
  return w.toArray();
};

/**
 * templateHash = sha256( ser(out0) ‖ ser(out1 template) ), lower-case hex, where ser(o) is the transaction output
 * serialisation (8-byte little-endian satoshis, varint script length, script) and the out1 template is out1 with
 * its termsHash blanked to 32 zero bytes. Blanking breaks the cycle: termsHash covers templateHash and out1
 * carries termsHash. out1 must be a deal lock.
 */
export function templateHash(out0: Out, out1: Out): string {
  const lock = parseDealLock(out1.lockingScript);
  if (!lock) return fail('out1 is not a deal lock');
  const tmpl = { satoshis: out1.satoshis, lockingScript: dealLockTemplate(lock) };
  return Utils.toHex(Hash.sha256([...outputBytes(out0), ...outputBytes(tmpl)]));
}

/** The TRADE TERMS block fields termsHash covers. */
export type DealTerms = {
  /** Token amount in base units, decimal string. */
  amount: string;
  /** Price in sats, fixed when the seller signs. */
  sats: number;
  /** USD per BSV used to fix the price, where it came from, and when (ms since epoch). Recorded, never recalculated. */
  rate: number;
  source: string;
  rateAt: number;
  /** When the signed offer stops being acceptable, ms since epoch. */
  expiry: number;
  holderKey: string;
  issuerKey: string;
  successorKeys: string[];
  tokenId: string;
  ref: string;
  templateHash: string;
};

const TERMS_FIELDS = [
  'amount',
  'sats',
  'rate',
  'source',
  'rateAt',
  'expiry',
  'holderKey',
  'issuerKey',
  'successorKeys',
  'tokenId',
  'ref',
  'templateHash',
] as const;

const posInt = (n: unknown, what: string) =>
  Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : fail(`${what} must be a positive whole number`);

/**
 * Canonical TRADE TERMS JSON (KEEP IN STEP with bit-sign):
 * 1. Exactly the 12 DealTerms fields; a missing or extra field throws.
 * 2. Values normalised: amount a decimal string without leading zeros (1 to 2^64-1); sats, rateAt, expiry positive
 *    safe integers; rate a finite number > 0; source 1-100 chars; holderKey, issuerKey, successorKeys compressed
 *    public keys in lower-case hex, successorKeys sorted ascending (1 to 15, all keys distinct); tokenId
 *    "txid_vout" lower case; ref as dealKeyId; templateHash 64 lower-case hex.
 * 3. Object keys sorted by UTF-16 code units (Array.prototype.sort), no whitespace, values written by
 *    JSON.stringify (numbers in ECMAScript shortest round-trip form, strings with JSON escapes).
 * termsHash = sha256 of the UTF-8 bytes of that string, lower-case hex.
 */
export function canonicalTerms(t: DealTerms): string {
  const o = t as unknown as Record<string, unknown>;
  if (!o || typeof o !== 'object') fail('no terms');
  const keys = Object.keys(o).sort();
  if (keys.join() !== [...TERMS_FIELDS].sort().join()) fail(`the terms must have exactly: ${TERMS_FIELDS.join(', ')}`);
  if (typeof t.amount !== 'string' || !/^[1-9]\d{0,19}$/.test(t.amount) || BigInt(t.amount) >= 2n ** 64n)
    fail('amount must be a whole number of base units');
  if (typeof t.rate !== 'number' || !Number.isFinite(t.rate) || t.rate <= 0) fail('rate must be a number above 0');
  if (typeof t.source !== 'string' || t.source.length < 1 || t.source.length > 100) fail('rate source is missing');
  const th = String(t.templateHash ?? '').toLowerCase();
  if (!HEX64.test(th)) fail('templateHash must be 32 bytes of hex');
  // Keys, token and ref go through the lock's own checks.
  const lock = normaliseDealLock({
    tokenId: t.tokenId,
    amt: BigInt(t.amount),
    holderKey: t.holderKey,
    issuerKey: t.issuerKey,
    successorKeys: t.successorKeys,
    ref: t.ref,
    termsHash: ZERO_HASH,
  });
  const norm: Record<string, unknown> = {
    amount: t.amount,
    sats: posInt(t.sats, 'sats'),
    rate: t.rate,
    source: t.source,
    rateAt: posInt(t.rateAt, 'rateAt'),
    expiry: posInt(t.expiry, 'expiry'),
    holderKey: lock.holderKey,
    issuerKey: lock.issuerKey,
    successorKeys: lock.successorKeys,
    tokenId: lock.tokenId,
    ref: lock.ref,
    templateHash: th,
  };
  return `{${Object.keys(norm)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${JSON.stringify(norm[k])}`)
    .join(',')}}`;
}

export const termsHash = (t: DealTerms) => Utils.toHex(Hash.sha256(Utils.toArray(canonicalTerms(t), 'utf8')));

// ── the 2-signature co-spend ────────────────────────────────────────────────

export type DealCoSpend = {
  v: 1;
  /** Extended-format tx (source amounts + scripts), unlocking scripts empty. */
  txEF: string;
  /** Input holding the deal lock (always 0). */
  index: 0;
  lock: DealLock;
  /** Optional P2PKH fee input, already signed SIGHASH_ALL|FORKID by its owner (the lock's 1 sat can't pay). */
  fee?: { index: number; pubKey: string; sig: string };
  /** The holder's checksig signature on input 0, and the one co-signer's (issuer or a successor). */
  holderSig?: string;
  co?: { pubKey: string; sig: string };
};

export type CoSpendPlan = {
  /** Transaction holding the deal lock, and its output index. */
  sourceTx: Transaction;
  vout: number;
  /** New outputs, in order (e.g. the tokens on under a new deal lock or to a P2PKH, plus change). */
  outputs: { lockingScript: LockingScript; satoshis: number }[];
  /** Fee input: its source, and the P2PKH key that signs it. */
  fee?: { sourceTx: Transaction; vout: number; pubKey: string };
  lockTime?: number;
};

/**
 * Builds a spend of a deal lock (input 0) and, when there is a fee input, signs it with `signFee` (digest →
 * checksig signature, e.g. wallet createSignature + toChecksig). The holder and one co-signer then sign
 * dealSighash(proposalTx(p), 0) and add their signatures with addDealSignature.
 */
export async function buildDealCoSpend(
  plan: CoSpendPlan,
  signFee?: (digest: number[]) => Promise<number[]>,
): Promise<DealCoSpend> {
  const src = plan.sourceTx.outputs[plan.vout];
  const lock = src ? parseDealLock(src.lockingScript) : null;
  if (!lock) return fail('that output is not a deal lock');
  if (!plan.outputs.length) fail('the spend needs outputs');
  const tx = new Transaction();
  tx.addInput({ sourceTransaction: plan.sourceTx, sourceOutputIndex: plan.vout, sequence: 0xffffffff });
  if (plan.fee) {
    const f = plan.fee.sourceTx.outputs[plan.fee.vout];
    const want = new P2PKH().lock(PublicKey.fromString(plan.fee.pubKey).toAddress()).toHex();
    if (!f || f.lockingScript.toHex() !== want) fail('the fee input does not belong to the fee key');
    if (!signFee) fail('the fee input needs a signer');
    tx.addInput({ sourceTransaction: plan.fee.sourceTx, sourceOutputIndex: plan.fee.vout, sequence: 0xffffffff });
  }
  for (const o of plan.outputs) tx.addOutput({ lockingScript: o.lockingScript, satoshis: o.satoshis });
  tx.lockTime = plan.lockTime ?? 0;
  for (const i of tx.inputs) i.unlockingScript = new UnlockingScript();
  const p: DealCoSpend = { v: 1, txEF: tx.toHexEF(), index: 0, lock };
  if (plan.fee && signFee) {
    const sig = Utils.toHex(await signFee(sighash(tx, 1)));
    const pubKey = plan.fee.pubKey.toLowerCase();
    if (!sigValid(tx, 1, pubKey, sig)) fail('the fee signature does not match');
    p.fee = { index: 1, pubKey, sig };
  }
  return p;
}

/**
 * Adds the holder's or a co-signer's signature on input 0 (checked against the transaction and the lock).
 * Only one co-signer is kept: a second one replaces nothing and throws.
 */
export function addDealSignature(p: DealCoSpend, pubKey: string, sig: string): DealCoSpend {
  const key = pubKey.toLowerCase();
  const tx = proposalTx(p);
  if (!sigValid(tx, p.index, key, sig)) fail('that signature does not match this transaction');
  const s = sig.toLowerCase();
  if (key === p.lock.holderKey) return { ...p, holderSig: s };
  if (key !== p.lock.issuerKey && !p.lock.successorKeys.includes(key)) fail('that key is not on this deal lock');
  if (p.co && p.co.pubKey !== key) fail('another co-signer has already signed');
  return { ...p, co: { pubKey: key, sig: s } };
}

/** Unlocking script for a deal lock: OP_0 <issuerOrSuccessorSig> <holderSig>. */
export const dealUnlockingScript = (coSig: string, holderSig: string) =>
  new UnlockingScript(
    new Script().writeOpCode(OP.OP_0).writeBin(Utils.toArray(coSig, 'hex')).writeBin(Utils.toArray(holderSig, 'hex'))
      .chunks,
  );

/** Runs input i of tx through the interpreter. */
export function inputRuns(tx: Transaction, i: number): boolean {
  const input = tx.inputs[i];
  const out = input?.sourceTransaction?.outputs[input.sourceOutputIndex];
  if (!out || !input.unlockingScript) return false;
  try {
    return new Spend({
      sourceTXID: input.sourceTXID ?? input.sourceTransaction!.id('hex'),
      sourceOutputIndex: input.sourceOutputIndex,
      sourceSatoshis: out.satoshis ?? 0,
      lockingScript: out.lockingScript,
      transactionVersion: tx.version,
      otherInputs: tx.inputs.filter((_, j) => j !== i),
      outputs: tx.outputs,
      inputIndex: i,
      unlockingScript: input.unlockingScript,
      inputSequence: input.sequence ?? 0xffffffff,
      lockTime: tx.lockTime,
    }).validate();
  } catch {
    return false;
  }
}

/** The broadcastable spend. Refuses without the holder and one co-signer; checks every input locally. */
export function finalizeDealCoSpend(p: DealCoSpend): { rawTx: string; txid: string } {
  const tx = proposalTx(p);
  const holderOk = !!p.holderSig && sigValid(tx, p.index, p.lock.holderKey, p.holderSig);
  const coOk =
    !!p.co &&
    (p.co.pubKey === p.lock.issuerKey || p.lock.successorKeys.includes(p.co.pubKey)) &&
    sigValid(tx, p.index, p.co.pubKey, p.co.sig);
  if (!holderOk || !coOk)
    fail(
      `it needs the holder and the issuer (or a successor): ${holderOk ? '' : 'holder '}${coOk ? '' : 'co-signer '}missing. Nothing was broadcast.`,
    );
  tx.inputs[p.index].unlockingScript = dealUnlockingScript(p.co!.sig, p.holderSig!);
  if (p.fee) {
    if (!sigValid(tx, p.fee.index, p.fee.pubKey, p.fee.sig)) fail('the fee signature does not match');
    tx.inputs[p.fee.index].unlockingScript = new UnlockingScript(
      new Script().writeBin(Utils.toArray(p.fee.sig, 'hex')).writeBin(Utils.toArray(p.fee.pubKey, 'hex')).chunks,
    );
  }
  for (let i = 0; i < tx.inputs.length; i++)
    if (!inputRuns(tx, i)) fail(`input ${i} failed the local script check. Nothing was broadcast.`);
  return { rawTx: tx.toHex(), txid: tx.id('hex') };
}
