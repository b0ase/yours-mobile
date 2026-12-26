import { Hash, ProtoWallet, Script, Transaction, Utils, type WalletInterface } from '@bsv/sdk';
import type { DocContent } from './api';
import { signatureSha256 } from '../signature/signature';

/**
 * Bureau agreements: a document that travels inside a bMail envelope (bmail/envelope.ts `Sealed.agreement`),
 * so it is BRC-2 encrypted to each party and posted with bMail's normal postage. Nothing here needs a server.
 *
 *   doc   the terms: plain text, HTML or a small PDF (base64), with the sha256 of its bytes
 *   sigs  one per party: the drawn signature (the card signature, signature/signature.ts) + an identity-key
 *         signature over a record. From 26 Dec 2026 the record binds the document, the drawing and what was shown with
 *         them (title, file type, author, every party); before that, only the document and the drawing
 *   seal  an on-chain receipt: a 0-sat OP_FALSE OP_RETURN carrying hashes only (no content), paid by the sealer. In a
 *         copy it is only a claim, until sealProof.ts finds it on chain
 *
 * Copies of one agreement are put together (mergeParts), then every signature is checked against its signer's identity
 * key and the best one each party made is kept (settleSigs). A copy with other terms is its own entry, never mixed in.
 */
export const AGREEMENT_PROTOCOL: [2, string] = [2, 'bwallet agreement'];
export const SEAL_TAG = 'bwallet.agreement.seal';
/** Document content cap (characters of text, HTML or base64): keeps the whole bMail envelope under its limit. */
export const CONTENT_MAX = 30_000;
const KEY_RE = /^0[23][0-9a-f]{64}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;

export type DocMime = 'text/plain' | 'text/html' | 'application/pdf';
export type AgreementDoc = {
  v: 1;
  id: string;
  title: string;
  mime: DocMime;
  /** Text / HTML as is; PDF as base64. */
  content: string;
  /** sha256 (hex) of the document bytes. */
  sha256: string;
  author: string;
  /** Identity keys expected to sign (author included). */
  parties: string[];
  createdAt: number;
};
export type AgreementSig = { key: string; svgSha256: string; svgPath: string; at: number; sig: string };
export type AgreementSeal = { txid: string; at: number; by: string };
export type AgreementPart = { doc: AgreementDoc; sigs: AgreementSig[]; seal?: AgreementSeal };
/** A seal as a copy claims it, with the signatures that copy carried (what it would have sealed). Not checked. */
export type SealClaim = { seal: AgreementSeal; sigs: AgreementSig[] };
/** The copies of one agreement put together. It never has a `seal`: only sealProof.ts turns a claim into one. */
export type MergedPart = Omit<AgreementPart, 'seal'> & { seal?: undefined; claims: SealClaim[] };

const sha256Hex = (bytes: number[]) => Utils.toHex(Hash.sha256(bytes));
export const docBytes = (d: Pick<AgreementDoc, 'mime' | 'content'>): number[] =>
  d.mime === 'application/pdf' ? Utils.toArray(d.content, 'base64') : Utils.toArray(d.content, 'utf8');

export const makeDoc = (a: Omit<AgreementDoc, 'v' | 'sha256'>): AgreementDoc => {
  if (!a.title.trim()) throw new Error('Give the agreement a title.');
  if (!a.content) throw new Error('The agreement is empty.');
  if (a.content.length > CONTENT_MAX) throw new Error('This document is too large to send by bMail yet (about 22 KB).');
  const doc = { ...a, v: 1 as const, title: a.title.trim().slice(0, 120), sha256: '' };
  doc.sha256 = sha256Hex(docBytes(doc));
  doc.parties = [...new Set([a.author, ...a.parties])];
  return doc;
};

/** What signatures made before 26 Dec 2026 signed. Kept so they can still be checked; nothing new is signed with it. */
export const signRecordOld = (doc: Pick<AgreementDoc, 'id' | 'sha256'>, svgSha256: string, at: number) =>
  `bwallet agreement|v1|id=${doc.id}|doc=${doc.sha256}|sig=${svgSha256}|at=${at}`;

/**
 * Everything the signer was shown besides the document's bytes, as one hash. The order of `parties` doesn't matter.
 * Never change the shape: signatures already made would stop verifying.
 */
export const termsSha256 = (doc: Pick<AgreementDoc, 'title' | 'mime' | 'author' | 'parties' | 'createdAt'>) =>
  sha256Hex(
    Utils.toArray(
      JSON.stringify([doc.title, doc.mime, doc.author, [...new Set(doc.parties)].sort(), doc.createdAt]),
      'utf8',
    ),
  );

/**
 * The exact text the identity key signs. The version is inside the signed text, so which kind a signature is follows
 * from what it verifies against: no field in the copy says so, and none can be taken out to make it the older kind.
 */
export const signRecord = (doc: AgreementDoc, svgSha256: string, at: number) =>
  `bwallet agreement|v2|id=${doc.id}|doc=${doc.sha256}|terms=${termsSha256(doc)}|sig=${svgSha256}|at=${at}`;

const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** Parse an untrusted part (from a decrypted envelope). Null unless every field is well formed and the hash matches. */
export const parsePart = (raw: unknown): AgreementPart | null => {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const d = r.doc as Record<string, unknown> | undefined;
  if (!d || d.v !== 1) return null;
  const mime = d.mime === 'text/plain' || d.mime === 'text/html' || d.mime === 'application/pdf' ? d.mime : null;
  const id = str(d.id, 64);
  const title = str(d.title, 120);
  const content = str(d.content, CONTENT_MAX);
  const sha = str(d.sha256, 64);
  const author = str(d.author, 66);
  const createdAt = num(d.createdAt);
  const parties = Array.isArray(d.parties) ? d.parties.filter((p): p is string => typeof p === 'string') : [];
  if (!mime || !id || !/^[0-9a-f]{8,64}$/i.test(id) || !title || !content || !sha || !HEX64.test(sha)) return null;
  if (!author || !KEY_RE.test(author) || createdAt === null || !parties.every((p) => KEY_RE.test(p))) return null;
  if (parties.length === 0 || parties.length > 20) return null;
  const doc: AgreementDoc = { v: 1, id, title, mime, content, sha256: sha.toLowerCase(), author, parties, createdAt };
  try {
    if (sha256Hex(docBytes(doc)) !== doc.sha256) return null;
  } catch {
    return null;
  }
  const sigs: AgreementSig[] = (Array.isArray(r.sigs) ? r.sigs : []).flatMap((x) => {
    const s = x as Record<string, unknown>;
    const key = str(s?.key, 66);
    const svgSha256 = str(s?.svgSha256, 64);
    const svgPath = str(s?.svgPath, 9000);
    const at = num(s?.at);
    const sig = str(s?.sig, 200);
    return key && KEY_RE.test(key) && svgSha256 && HEX64.test(svgSha256) && svgPath && at !== null && sig
      ? [{ key, svgSha256, svgPath, at, sig }]
      : [];
  });
  const sl = r.seal as Record<string, unknown> | undefined;
  const txid = str(sl?.txid, 64);
  const by = str(sl?.by, 66);
  const sealAt = num(sl?.at);
  const seal =
    txid && HEX64.test(txid) && by && KEY_RE.test(by) && sealAt !== null ? { txid, at: sealAt, by } : undefined;
  return { doc, sigs, ...(seal ? { seal } : {}) };
};

const signedBy = async (doc: AgreementDoc, key: string, record: string, sig: string): Promise<boolean> => {
  const { valid } = await new ProtoWallet('anyone').verifySignature({
    data: Utils.toArray(record, 'utf8'),
    signature: Utils.toArray(sig, 'hex'),
    protocolID: AGREEMENT_PROTOCOL,
    keyID: doc.id,
    counterparty: key,
  });
  return valid;
};

/**
 * What a signature proves. 'terms': its signer signed this document with this title, file type, author and list of
 * parties. 'document': an older signature, which proves only that they signed the document's own contents.
 */
export type SigCover = 'terms' | 'document';

/** What this signature proves for this document and drawing, or null when it doesn't verify for its signer. */
export const verifySig = async (doc: AgreementDoc, s: AgreementSig): Promise<SigCover | null> => {
  try {
    if (!doc.parties.includes(s.key) || signatureSha256(s.svgPath) !== s.svgSha256.toLowerCase()) return null;
    const holds = (record: string) => signedBy(doc, s.key, record, s.sig).catch(() => false);
    if (await holds(signRecord(doc, s.svgSha256, s.at))) return 'terms';
    return (await holds(signRecordOld(doc, s.svgSha256, s.at))) ? 'document' : null;
  } catch {
    return null;
  }
};

export const OLDER_SIGNATURE_NOTE =
  'Older signature: it covers the document itself, not the title or the list of signers shown here.';

/** One agreement as shown: its id, its document and its terms. Two copies that differ in any of them are two entries. */
export const partKey = (p: Pick<AgreementPart, 'doc'>): string => `${p.doc.id}:${p.doc.sha256}:${termsSha256(p.doc)}`;

/**
 * Put the copies of each agreement together. Nothing is checked yet, so nothing is chosen: every different signature is
 * kept, and settleSigs picks among them once they are verified. Every different seal is kept as a claim (sealProof.ts).
 */
export const mergeParts = (parts: AgreementPart[]): MergedPart[] => {
  const byKey = new Map<string, MergedPart>();
  const seen = new Set<string>();
  for (const p of parts) {
    const key = partKey(p);
    let cur = byKey.get(key);
    if (!cur) byKey.set(key, (cur = { doc: p.doc, sigs: [], claims: [] }));
    for (const s of p.sigs) {
      const same = `${key} ${JSON.stringify([s.key, s.svgSha256, s.svgPath, s.at, s.sig])}`;
      if (seen.has(same)) continue;
      seen.add(same);
      cur.sigs.push(s);
    }
    if (p.seal) {
      const claim = `${key} ${p.seal.txid.toLowerCase()} ${sealScriptHex(p)}`;
      if (!seen.has(claim)) {
        seen.add(claim);
        cur.claims.push({ seal: p.seal, sigs: p.sigs });
      }
    }
  }
  return [...byKey.values()];
};

/**
 * Check every signature, then keep the best verified one per party: one that covers the terms before an older one, then
 * the earliest. The rest are dropped. `signed` covers the terms; `older` covers only the document.
 */
export const settleSigs = async (
  p: AgreementPart,
): Promise<{ part: AgreementPart; signed: string[]; older: string[] }> => {
  const covers = await Promise.all(p.sigs.map((s) => verifySig(p.doc, s)));
  const best = new Map<string, { s: AgreementSig; cover: SigCover }>();
  p.sigs.forEach((s, i) => {
    const cover = covers[i];
    if (!cover) return;
    const cur = best.get(s.key);
    if (!cur || (cover === cur.cover ? s.at < cur.s.at : cover === 'terms')) best.set(s.key, { s, cover });
  });
  const kept = [...best.values()];
  const keys = (c: SigCover) => kept.filter((x) => x.cover === c).map((x) => x.s.key);
  return { part: { ...p, sigs: kept.map((x) => x.s) }, signed: keys('terms'), older: keys('document') };
};

/** Sign with the identity key (no server). `svgPath` is the card signature or one drawn now. */
export const signAgreement = async (
  wallet: Pick<WalletInterface, 'createSignature'>,
  me: string,
  doc: AgreementDoc,
  svgPath: string,
  svgSha256: string,
  at = Date.now(),
): Promise<AgreementSig> => {
  if (!doc.parties.includes(me)) throw new Error('You are not a party to this agreement.');
  const { signature } = await wallet.createSignature({
    data: Utils.toArray(signRecord(doc, svgSha256, at), 'utf8'),
    protocolID: AGREEMENT_PROTOCOL,
    keyID: doc.id,
    counterparty: 'anyone',
  });
  return { key: me, svgSha256, svgPath, at, sig: Utils.toHex(signature) };
};

/** The seal's OP_RETURN: tag, document hash, and a hash over the sorted signatures. Hashes only, no content. */
export const sealScriptHex = (p: AgreementPart): string => {
  const sigsHash = sha256Hex(
    Utils.toArray(
      [...p.sigs]
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((s) => `${s.key}:${s.sig}`)
        .join('|'),
      'utf8',
    ),
  );
  return new Script()
    .writeOpCode(0) // OP_FALSE
    .writeOpCode(0x6a) // OP_RETURN
    .writeBin(Utils.toArray(SEAL_TAG, 'utf8'))
    .writeBin(Utils.toArray(p.doc.id, 'utf8'))
    .writeBin(Utils.toArray(p.doc.sha256, 'hex'))
    .writeBin(Utils.toArray(sigsHash, 'hex'))
    .toHex();
};

/** Put the seal receipt on chain from this wallet (one 0-sat output; the wallet pays the network fee). */
export const sealOnChain = async (
  wallet: Pick<WalletInterface, 'createAction'>,
  me: string,
  p: AgreementPart,
  at = Date.now(),
  /** The transaction as this wallet sent it, for the check that follows (sealProof.ts). */
  sent: (txid: string, rawTx: number[]) => void = () => undefined,
): Promise<AgreementSeal> => {
  const r = await wallet.createAction({
    description: 'Seal an agreement (hashes only)',
    outputs: [{ satoshis: 0, lockingScript: sealScriptHex(p), outputDescription: 'Agreement seal' }],
    options: { randomizeOutputs: false, acceptDelayedBroadcast: false },
  });
  if (!r.txid) throw new Error('The wallet did not return a transaction, so nothing was sealed.');
  try {
    const tx = r.tx ? Transaction.fromAtomicBEEF(r.tx) : null;
    if (tx && tx.id('hex') === r.txid.toLowerCase()) sent(r.txid.toLowerCase(), tx.toBinary());
  } catch {
    // no readable copy: the seal is looked up on chain like any other
  }
  return { txid: r.txid.toLowerCase(), at, by: me };
};

/** An agreement's document as viewer content. */
export const docContent = (d: AgreementDoc): DocContent =>
  d.mime === 'application/pdf'
    ? { kind: 'pdf', bytes: new Uint8Array(Utils.toArray(d.content, 'base64')) }
    : d.mime === 'text/html'
      ? { kind: 'html', html: d.content }
      : { kind: 'text', text: d.content };
