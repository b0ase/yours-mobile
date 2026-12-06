/**
 * Which document the native Review & sign screen opens for a scanned QR (CEO, 3 Nov 2026: the owner signs ONLY on his
 * phone, so scanning the card's QR must be the whole flow).
 *
 * A bChatX card's QR names either the room's pending CONTRACT (id + the sha256 of the html the room serves) or, when
 * no contract is pending yet, the UPLOAD it will be built from (media id + the upload's sha256). The Massey s561 offer
 * was the second kind and this screen refused it: "This document is not waiting for your signature".
 *
 *   1. The room's pending contract is the QR's document → open it (unchanged).
 *   2. Otherwise, with the QR's hash in hand, ask the room to build that contract from the upload: the SAME call the
 *      desktop's "Sign here" makes (POST rooms/<T>/make-signable { mediaId }), plus `expectedSha256` (the server
 *      refuses unless the stored upload hashes to the QR's sha256, so the phone never signs a different file) and
 *      `keepPending` (the server refuses rather than displace a DIFFERENT pending contract). It also refuses when this
 *      session has no signature block on the result. bit-sign: lib/phone-build-guard.ts.
 *      The server echoes the source hash it checked (`sourceSha256`); without that echo nothing is signed. A DIFFERENT
 *      pending contract is refused here too, before the build is asked for.
 *   3. Re-read the pending contract; it must now be the one just built. Then the normal flow continues.
 *
 * A document that is no longer waiting because it is already SIGNED AND SEALED says so, with its date and tx and (for
 * a party) a way to view the signed copy, never a bare "already signed" (owner, 6 Dec 2026: Share Certificate 012's
 * "Review & sign" opened a page with only an error line). The seal comes from make-signable's 409 (`sealed`, bit-sign
 * #852) or, with no QR hash, from bit-sign seal-status for the document named.
 *
 * Nothing here signs. PURE apart from the injected request (nativeSealSource.test.ts).
 */
import { sealedDate, shortTxid } from './roomDocState';

export type RoomRes = { ok: boolean; status: number; body: Record<string, unknown> };
export type RoomReq = (method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<RoomRes>;

export type PendingDoc = {
  documentId: string;
  html: string;
  manifest: ({ documentTitle?: string; signatureFields?: unknown[] } & Record<string, unknown>) | null;
};

/** An already-sealed document, as the phone shows it. `href` is '' when this viewer is not a party to it. */
export type SealedNote = { sealedId: string; at: string; txid: string; href: string; title: string; ref: string };

export type OpenOutcome =
  | { ok: true; pending: PendingDoc; built: boolean }
  | { ok: false; text: string; sealed?: SealedNote };

export const NOT_WAITING = 'This document is not waiting for your signature (it may already be signed and sealed).';
export const OTHER_PENDING =
  'Another document is already waiting for signature in this room. Sign or withdraw that one first; nothing was changed.';
export const MISMATCH = 'This QR does not match the document in the room, so nothing was signed. Scan the card again.';
export const NOT_SIGNER = 'You are not a signer of this document.';
export const ALREADY_SIGNED = 'This document is already signed.';
export const NOT_BUILT = 'The document could not be put up for signature. Try again.';

const HASH_RE = /^[0-9a-f]{64}$/;
const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * A sealed record (make-signable 409 `sealed`, or seal-status `status.sealed`) → the note, or null unless it is
 * COMPLETE and on chain (a real txid): signing is sealing.
 */
export const sealedNoteFrom = (raw: unknown, complete: boolean): SealedNote | null => {
  if (!complete || !raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const txid = str(r.txid, 64).toLowerCase();
  if (!HASH_RE.test(txid)) return null;
  return {
    sealedId: str(r.sealedId, 64),
    at: str(r.at, 40),
    txid,
    href: str(r.href),
    title: str(r.title),
    ref: str(r.ref, 120),
  };
};

/** "Signed and sealed on 1 Dec 2026 · tx 4a299302…5f1e". */
export const sealedText = (n: SealedNote): string => {
  const when = sealedDate(n.at);
  return `Signed and sealed${when ? ` on ${when}` : ''} · tx ${shortTxid(n.txid)}`;
};

/** make-signable's 409 for a document already signed and sealed → its note (bit-sign #852), or null. */
const refusalSeal = (r: RoomRes): SealedNote | null => {
  const b = r.body || {};
  if (b.alreadySigned !== true) return null;
  const sealed = b.sealed as Record<string, unknown> | null | undefined;
  const state = str(b.docState) || str(sealed?.docState);
  return sealedNoteFrom(sealed, state === 'sealed' || sealed?.complete === true);
};

const pendingOf = (r: RoomRes): PendingDoc | null => {
  if (!r.ok) return null;
  const p = r.body?.pending as Partial<PendingDoc> | null | undefined;
  if (!p || typeof p.documentId !== 'string' || !p.documentId || typeof p.html !== 'string') return null;
  return { documentId: p.documentId, html: p.html, manifest: (p.manifest as PendingDoc['manifest']) ?? null };
};

/** The plain sentence for a refused build (the server's flags first, its own words second). */
export const buildRefusal = (r: RoomRes): string => {
  const b = r.body || {};
  if (b.otherPending === true) return OTHER_PENDING;
  if (b.hashMismatch === true) return MISMATCH;
  if (b.notASigner === true) return NOT_SIGNER;
  if (b.alreadySigned === true) {
    const sealed = refusalSeal(r);
    return sealed ? sealedText(sealed) : ALREADY_SIGNED;
  }
  if (r.status === 404) return NOT_WAITING;
  return typeof b.error === 'string' && b.error ? b.error : NOT_BUILT;
};

export async function openPendingForLink(
  req: RoomReq,
  ticker: string,
  docId: string,
  hash: string | null | undefined,
): Promise<OpenOutcome> {
  const room = `/api/bitsign/rooms/${encodeURIComponent(ticker)}`;
  const first = pendingOf(await req('GET', `${room}/prepare-doc`));
  if (first && (!docId || first.documentId === docId)) return { ok: true, pending: first, built: false };
  // No hash, no build: a banner / button that names a document which is no longer pending (or a bad QR). Sealed
  // already? Say so, with the date and tx (the room's card offered signing on a sealed document, 6 Dec 2026).
  const h = (hash || '').toLowerCase();
  if (!docId || !HASH_RE.test(h)) return docId ? notWaiting(req, docId) : { ok: false, text: NOT_WAITING };
  // ⚠ Another contract is pending: refuse HERE as well, before asking for anything. The server refuses too
  // (keepPending), but a server from before that guard would displace it.
  if (first) return { ok: false, text: OTHER_PENDING };

  const built = await req('POST', `${room}/make-signable`, { mediaId: docId, expectedSha256: h, keepPending: true });
  if (!built.ok) {
    const sealed = refusalSeal(built);
    return sealed ? { ok: false, text: sealedText(sealed), sealed } : { ok: false, text: buildRefusal(built) };
  }
  const id = typeof built.body?.documentId === 'string' ? built.body.documentId : '';
  if (!id) return { ok: false, text: NOT_BUILT };
  // ⚠ The server must say it checked THIS file's hash. A server from before the guard ignores expectedSha256 and
  // does not echo it, and then nothing is signed.
  if (String(built.body?.sourceSha256 || '').toLowerCase() !== h) return { ok: false, text: MISMATCH };

  const again = pendingOf(await req('GET', `${room}/prepare-doc`));
  if (!again || again.documentId !== id) return { ok: false, text: NOT_BUILT };
  return { ok: true, pending: again, built: true };
}

/** A named document that is not pending: sealed (with its note), else NOT_WAITING. Never throws. */
async function notWaiting(req: RoomReq, docId: string): Promise<OpenOutcome> {
  try {
    const r = await req('GET', `/api/bitsign/signatures/${encodeURIComponent(docId)}/seal-status`);
    const st = (r.ok ? r.body?.status : null) as Record<string, unknown> | null | undefined;
    const sealed = sealedNoteFrom(st?.sealed, st?.complete === true);
    if (sealed) return { ok: false, text: sealedText(sealed), sealed };
  } catch {
    /* the plain words below */
  }
  return { ok: false, text: NOT_WAITING };
}
