import { Hash, ProtoWallet, Script, Utils, type WalletInterface } from '@bsv/sdk';
import type { DocContent } from './api';
import { signatureSha256 } from '../signature/signature';

/**
 * Bureau agreements: a document that travels inside a bMail envelope (bmail/envelope.ts `Sealed.agreement`),
 * so it is BRC-2 encrypted to each party and posted with bMail's normal postage. Nothing here needs a server.
 *
 *   doc   the terms: plain text, HTML or a small PDF (base64), with the sha256 of its bytes
 *   sigs  one per party: the drawn signature (the card signature, signature/signature.ts) + an identity-key
 *         signature over a record binding the document hash and the drawing's hash, and (`sig2`, from 26 Dec 2026) a
 *         second one that also binds what was shown with it: the title, the file type, the author and every party
 *   seal  an on-chain receipt: a 0-sat OP_FALSE OP_RETURN carrying hashes only (no content), paid by the sealer
 *
 * Each party's copy is merged by agreement id (mergeParts); a part whose document hash differs is ignored, and a
 * signature counts only if it verifies against the signer's identity key.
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
export type AgreementSig = { key: string; svgSha256: string; svgPath: string; at: number; sig: string; sig2?: string };
export type AgreementSeal = { txid: string; at: number; by: string };
export type AgreementPart = { doc: AgreementDoc; sigs: AgreementSig[]; seal?: AgreementSeal };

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

/** The exact text the identity key signs. */
export const signRecord = (doc: Pick<AgreementDoc, 'id' | 'sha256'>, svgSha256: string, at: number) =>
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

/** The text `sig2` signs. `signRecord` stays as it was, so older versions of the app can still check a new signature. */
export const signRecord2 = (doc: AgreementDoc, svgSha256: string, at: number) =>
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
    const sig2 = str(s?.sig2, 200);
    return key && KEY_RE.test(key) && svgSha256 && HEX64.test(svgSha256) && svgPath && at !== null && sig
      ? [{ key, svgSha256, svgPath, at, sig, ...(sig2 ? { sig2 } : {}) }]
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
 * Does this signature verify against its signer's identity key, for this document, with this drawing? One that says it
 * also covers the title and parties (`sig2`) must verify for those too. `coversTerms` tells the two kinds apart.
 */
export const verifySig = async (doc: AgreementDoc, s: AgreementSig): Promise<boolean> => {
  try {
    if (!doc.parties.includes(s.key) || signatureSha256(s.svgPath) !== s.svgSha256.toLowerCase()) return false;
    if (!(await signedBy(doc, s.key, signRecord(doc, s.svgSha256, s.at), s.sig))) return false;
    return s.sig2 === undefined || (await signedBy(doc, s.key, signRecord2(doc, s.svgSha256, s.at), s.sig2));
  } catch {
    return false;
  }
};

/** A verified signature made before `sig2` proves who signed the document's text, not its title or who else signs. */
export const coversTerms = (s: Pick<AgreementSig, 'sig2'>): boolean => s.sig2 !== undefined;
export const OLDER_SIGNATURE_NOTE =
  'Older signature: it covers the document itself, not the title or the list of signers shown here.';

/** Merge every copy of each agreement (by id). Copies whose document, title or parties differ from the first are dropped. */
export const mergeParts = (parts: AgreementPart[]): AgreementPart[] => {
  const byId = new Map<string, AgreementPart>();
  for (const p of parts) {
    const cur = byId.get(p.doc.id);
    if (!cur) {
      byId.set(p.doc.id, { doc: p.doc, sigs: [...p.sigs], ...(p.seal ? { seal: p.seal } : {}) });
      continue;
    }
    if (cur.doc.sha256 !== p.doc.sha256 || termsSha256(cur.doc) !== termsSha256(p.doc)) continue;
    for (const s of p.sigs) {
      const i = cur.sigs.findIndex((x) => x.key === s.key);
      if (i < 0) cur.sigs.push(s);
      // The same signature, passed on by an app that doesn't keep `sig2`: keep the fuller copy.
      else if (s.sig2 && !cur.sigs[i].sig2 && cur.sigs[i].sig === s.sig) cur.sigs[i] = s;
    }
    if (p.seal && (!cur.seal || p.seal.at < cur.seal.at)) cur.seal = p.seal;
  }
  return [...byId.values()];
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
  const sign = async (record: string) => {
    const { signature } = await wallet.createSignature({
      data: Utils.toArray(record, 'utf8'),
      protocolID: AGREEMENT_PROTOCOL,
      keyID: doc.id,
      counterparty: 'anyone',
    });
    return Utils.toHex(signature);
  };
  const sig = await sign(signRecord(doc, svgSha256, at));
  const sig2 = await sign(signRecord2(doc, svgSha256, at));
  return { key: me, svgSha256, svgPath, at, sig, sig2 };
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
): Promise<AgreementSeal> => {
  const r = await wallet.createAction({
    description: 'Seal an agreement (hashes only)',
    outputs: [{ satoshis: 0, lockingScript: sealScriptHex(p), outputDescription: 'Agreement seal' }],
    options: { randomizeOutputs: false, acceptDelayedBroadcast: false },
  });
  if (!r.txid) throw new Error('The wallet did not return a transaction, so nothing was sealed.');
  return { txid: r.txid.toLowerCase(), at, by: me };
};

/** An agreement's document as viewer content. */
export const docContent = (d: AgreementDoc): DocContent =>
  d.mime === 'application/pdf'
    ? { kind: 'pdf', bytes: new Uint8Array(Utils.toArray(d.content, 'base64')) }
    : d.mime === 'text/html'
      ? { kind: 'html', html: d.content }
      : { kind: 'text', text: d.content };
