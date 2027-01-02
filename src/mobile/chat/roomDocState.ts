/**
 * What a signable document's card in a room says, and which room system lines it replaces (owner, 6 Dec 2026, the
 * BCORPBOARD room: "Chatrooms usually have chat messages with only like xxx joined or yyy left. They aren't full of
 * text junk", and "we want to know what is being signed").
 *
 * SIGNING IS SEALING. A signature counts only once it is sealed on chain with a payment (owner: "a 'seal' is the
 * digital signature part"). So a card shows exactly one of:
 *   - Not signed:        "Review & sign"
 *   - Waiting for others "1 of 2 sealed"
 *   - Sealed:            "Sealed · 1 Dec 2026", the tx and "View signed copy"
 *   - Error:             the document is still shown, with a retry
 * and, for a legacy "signed, no tx" document, "Not sealed yet: seal it now" (with a "Seal it now" button when the
 * viewer's own record can be sealed: sealNow.ts). There is no "signed but not sealed" end state.
 *
 * WHERE "SEALED" COMES FROM. Sealing a room document writes a NEW row (the sealed copy) and leaves the room's row
 * untouched; the seal session links the two (bit-sign lib/doc-seal-status.ts). Share Certificate 012 (1ca36fba) and
 * Minute 017 (f529f092) were sealed on 1 Dec (4a299302…, b4b1de30…) and their cards still said "Review & sign"
 * because the room's events never named them. The card now reads bit-sign GET /api/bitsign/signatures/[id]/seal-status
 * (the same lookup bChatX's vault reads) and counts a document sealed only when every REQUIRED block of its
 * ndsManifest is sealed, with a real txid.
 *
 * Display only: nothing here deletes, signs or pays. PURE (roomDocState.test.ts).
 */
import { fetchNothing } from './docFrame';
import type { ChatMessage } from './messages';

const norm = (h: unknown) =>
  typeof h === 'string'
    ? h
        .trim()
        .replace(/^[$@]+/, '')
        .toLowerCase()
    : '';
const TXID_RE = /^[0-9a-f]{64}$/i;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

// ─── The document: title, ref, parties ─────────────────────────────────────────────────────────────────────────────

export type DocField = { id: string; name: string; role: string; signerHandle: string; required: boolean };
export type DocInfo = { title: string; ref: string; fields: DocField[] };

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** An NDS manifest object (as embedded in the document, or as bit-sign stores it) → title, ref and blocks. */
export const docInfoFrom = (raw: unknown): DocInfo | null => {
  let obj = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const m = obj as Record<string, unknown>;
  if (!Array.isArray(m.signatureFields)) return null;
  const fields: DocField[] = [];
  for (const f of m.signatureFields.slice(0, 50)) {
    if (!f || typeof f !== 'object') continue;
    const x = f as Record<string, unknown>;
    const id = str(x.id, 100);
    if (!id) continue;
    fields.push({
      id,
      name: str(x.name, 120),
      role: str(x.role, 80) || str(x.capacity, 80),
      signerHandle: norm(x.signerHandle),
      // NDS: a block is required unless it says otherwise.
      required: x.required !== false,
    });
  }
  return { title: str(m.documentTitle), ref: str(m.documentRef, 120), fields };
};

const MANIFEST_RE = /<script[^>]*type=["']application\/npg-sig-manifest\+json["'][^>]*>([\s\S]*?)<\/script>/i;

/** The manifest embedded in a document's HTML (bit-sign lib/nds.ts parseNdsManifestFromHtml), or null. */
export const docInfoFromHtml = (html: string | null | undefined): DocInfo | null => {
  if (!html || !html.includes('npg-sig-manifest')) return null;
  const m = MANIFEST_RE.exec(html);
  return m ? docInfoFrom(m[1]) : null;
};

/**
 * A file name people can read: "Share_Certificate_012_Connor_2026-12-01_NDS.html" → "Share Certificate 012 Connor
 * 2026-12-01". Drops the extension, the _NDS tag and bit-sign's " — signed by $x" / " — draft" endings.
 */
export const cleanFileName = (name: string | null | undefined): string => {
  let s = (name || '').trim();
  s = s.replace(/\.(html?|md|markdown|txt|pdf)$/i, '');
  s = s.replace(/\s+[—–-]\s+(signed by \$?[\w.-]+|draft)$/i, '');
  s = s.replace(/[_\s]+NDS$/i, '');
  s = s.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  return s;
};

/** The card's title: the document's own title (ndsManifest.documentTitle), else its cleaned file name. */
export const docTitle = (info: Pick<DocInfo, 'title'> | null | undefined, fileName: string | null | undefined) =>
  info?.title || cleanFileName(fileName) || 'Document';

/** Who signs, in order: "Richard William Boase (Sole Director)", "$boase (Party 1)". Required blocks only. */
export const docParties = (info: Pick<DocInfo, 'fields'> | null | undefined): string[] => {
  const out: string[] = [];
  for (const f of info?.fields ?? []) {
    if (!f.required) continue;
    const who = f.name || (f.signerHandle ? `$${f.signerHandle}` : '');
    if (!who) continue;
    const role = f.role && f.role !== who && f.role !== 'Party' ? ` (${f.role})` : '';
    const line = `${who}${role}`;
    if (!out.includes(line)) out.push(line);
  }
  return out;
};

// ─── Seal status ───────────────────────────────────────────────────────────────────────────────────────────────────

/** bit-sign GET /api/bitsign/signatures/[id]/seal-status → `status` (lib/doc-seal-status-rules.ts DocSealView). */
export type SealStatusView = {
  documentId: string;
  showSigned: boolean;
  complete: boolean;
  signedByYou: boolean;
  /** `href`: where a party opens the signed copy (bChatX vault path); '' for someone who is not a party. */
  sealed: { sealedId: string; by: string; at: string; txid: string; href?: string } | null;
  /** The blocks sealed so far, when bit-sign says (a newer server); else worked out from the rest. */
  sealedFields?: string[];
  /** A signature was stamped with no transaction on record (room `doc_seals` docState not_signed): not sealed. */
  unsealed?: boolean;
};

/** The response body → the status, or null for anything that isn't one. */
export const parseSealStatus = (body: unknown): SealStatusView | null => {
  const s = (body as { status?: unknown } | null)?.status as Record<string, unknown> | null | undefined;
  if (!s || typeof s !== 'object') return null;
  const sealedRaw = s.sealed as Record<string, unknown> | null | undefined;
  const sealed =
    sealedRaw && typeof sealedRaw === 'object'
      ? {
          sealedId: str(sealedRaw.sealedId, 64),
          by: norm(sealedRaw.by),
          at: str(sealedRaw.at, 40),
          txid: str(sealedRaw.txid, 64).toLowerCase(),
          ...(typeof sealedRaw.href === 'string' ? { href: str(sealedRaw.href, 300) } : {}),
        }
      : null;
  const fieldsRaw = s.sealedFields ?? s.sealed_fields;
  return {
    documentId: str(s.documentId, 64),
    showSigned: s.showSigned === true,
    complete: s.complete === true,
    signedByYou: s.signedByYou === true,
    sealed,
    ...(Array.isArray(fieldsRaw) ? { sealedFields: fieldsRaw.map((f) => str(f, 100)).filter(Boolean) } : {}),
  };
};

/**
 * bit-sign room GET (`/api/bitsign/rooms/<T>`, #852) `doc_seals`: each card's state from its seal record, keyed by the
 * card's document id, with the upload it came from (`mediaId`). `docState`: not_signed | waiting | sealed | error.
 * A card with nothing signed is left out; a `not_signed` entry means a signature was stamped with no transaction.
 */
export type RoomSeal = { documentId: string; mediaId: string | null; info: DocInfo; status: SealStatusView };
const DOC_STATES = new Set(['not_signed', 'waiting', 'sealed', 'error']);

const roomSealFrom = (id: string, raw: unknown): RoomSeal | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const docState = str(e.docState, 20);
  if (!DOC_STATES.has(docState) || docState === 'error') return null;
  const documentId = str(e.documentId, 64) || id;
  const fields: DocField[] = [];
  for (const f of Array.isArray(e.fields) ? e.fields.slice(0, 50) : []) {
    if (!f || typeof f !== 'object') continue;
    const x = f as Record<string, unknown>;
    const fid = str(x.id, 100);
    if (!fid) continue;
    fields.push({
      id: fid,
      name: str(x.name, 120),
      role: str(x.role, 80),
      signerHandle: norm(x.signerHandle),
      required: x.required !== false,
    });
  }
  const latest = (e.latest && typeof e.latest === 'object' ? e.latest : {}) as Record<string, unknown>;
  const view = (e.view && typeof e.view === 'object' ? e.view : {}) as Record<string, unknown>;
  const viewSealed = (view.sealed && typeof view.sealed === 'object' ? view.sealed : null) as Record<
    string,
    unknown
  > | null;
  const txid = str(latest.txid, 64).toLowerCase();
  const complete = docState === 'sealed';
  const signedFields = Array.isArray(e.signedFields) ? e.signedFields.map((f) => str(f, 100)).filter(Boolean) : [];
  return {
    documentId,
    mediaId: str(e.mediaId, 64) || null,
    info: { title: str(e.title), ref: str(e.ref, 120), fields },
    status: {
      documentId,
      complete,
      showSigned: complete || view.showSigned === true,
      signedByYou: view.signedByYou === true,
      sealed: TXID_RE.test(txid)
        ? {
            sealedId: str(latest.sealedId, 64),
            by: norm(latest.by),
            at: str(latest.at, 40),
            txid,
            href: viewSealed ? str(viewSealed.href, 300) : '',
          }
        : null,
      sealedFields: docState === 'not_signed' ? [] : signedFields,
      ...(docState === 'not_signed' ? { unsealed: true } : {}),
    },
  };
};

/** The room GET body → its `doc_seals` by document id, or null when the server sends none (older bit-sign). */
export const parseRoomSeals = (body: unknown): Map<string, RoomSeal> | null => {
  const raw = (body as { doc_seals?: unknown } | null)?.doc_seals;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = new Map<string, RoomSeal>();
  for (const [id, v] of Object.entries(raw as Record<string, unknown>).slice(0, 500)) {
    const s = roomSealFrom(id, v);
    if (s) out.set(id, s);
  }
  return out;
};

/** A card's seal record: by its document id, else (an upload card) by the upload, the most finished then newest. */
export const roomSealFor = (
  seals: ReadonlyMap<string, RoomSeal> | null | undefined,
  ids: { documentId?: string | null; mediaId?: string | null },
): RoomSeal | null => {
  if (!seals) return null;
  if (ids.documentId && seals.has(ids.documentId)) return seals.get(ids.documentId)!;
  if (!ids.mediaId) return null;
  const rank = (s: RoomSeal) => (s.status.complete ? 3 : s.status.sealed ? 2 : 1);
  const hits = [...seals.values()].filter((s) => s.mediaId === ids.mediaId);
  hits.sort(
    (a, b) =>
      rank(b) - rank(a) || (Date.parse(b.status.sealed?.at || '') || 0) - (Date.parse(a.status.sealed?.at || '') || 0),
  );
  return hits[0] ?? null;
};

export const REVIEW_SIGN_LABEL = 'Review & sign';
export const NOT_SEALED_YET_LABEL = 'Not sealed yet: seal it now';
export const VIEW_SIGNED_COPY_LABEL = 'View signed copy';
export const STATUS_ERROR_LABEL = "Couldn't check the seal";

export type CardState =
  | { kind: 'loading'; label: string }
  | { kind: 'sign'; label: string }
  | { kind: 'waiting'; label: string; sealed: number; required: number | null; youSign: boolean }
  | { kind: 'sealed'; label: string; at: string; txid: string; sealedId: string; href?: string }
  | { kind: 'unsealed'; label: string }
  | { kind: 'error'; label: string };

/** "1 Dec 2026" in London time, or '' for a bad date. */
export const sealedDate = (iso: string | null | undefined): string => {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(d);
};

export const sealedLabel = (iso: string | null | undefined) => {
  const when = sealedDate(iso);
  return when ? `Sealed · ${when}` : 'Sealed';
};

/**
 * The card's one state. `status` null = not read yet; `statusError` = the read failed. `info` null = the blocks are
 * not known (no manifest read). `me`: every handle that is this viewer. `signedNoTx`: a legacy document this viewer
 * signed (the room's "sent" event) with no seal on chain.
 */
export const docCardState = (o: {
  status: SealStatusView | null;
  statusError?: string | null;
  info: Pick<DocInfo, 'fields'> | null;
  me: readonly string[];
  signedNoTx?: boolean;
}): CardState => {
  const { status } = o;
  if (!status) return o.statusError ? { kind: 'error', label: STATUS_ERROR_LABEL } : { kind: 'loading', label: '…' };
  const mine = new Set(o.me.map(norm).filter(Boolean));
  const required = o.info ? o.info.fields.filter((f) => f.required) : null;
  // A seal counts only with a real transaction behind it.
  const seal = status.sealed && TXID_RE.test(status.sealed.txid) ? status.sealed : null;

  const sealedIds = new Set<string>();
  if (seal) {
    if (status.sealedFields) status.sealedFields.forEach((f) => sealedIds.add(f));
    else if (status.complete) required?.forEach((f) => sealedIds.add(f.id));
    else
      required
        ?.filter(
          (f) => f.signerHandle && (f.signerHandle === seal.by || (status.signedByYou && mine.has(f.signerHandle))),
        )
        .forEach((f) => sealedIds.add(f.id));
  }

  const allSealed =
    !!seal &&
    (required && required.length && status.sealedFields
      ? required.every((f) => sealedIds.has(f.id))
      : status.complete || (!!required && required.length > 0 && required.every((f) => sealedIds.has(f.id))));
  if (allSealed && seal)
    return {
      kind: 'sealed',
      label: sealedLabel(seal.at),
      at: seal.at,
      txid: seal.txid,
      sealedId: seal.sealedId,
      ...(seal.href !== undefined ? { href: seal.href } : {}),
    };

  const youSign = required
    ? required.some((f) => f.signerHandle && mine.has(f.signerHandle) && !sealedIds.has(f.id))
    : !(seal && status.signedByYou);
  const count = required ? required.filter((f) => sealedIds.has(f.id)).length : seal ? 1 : 0;

  if (count > 0 || seal) {
    return {
      kind: 'waiting',
      label: required ? `${count} of ${required.length} sealed` : 'Sealed by you · waiting for others',
      sealed: count,
      required: required ? required.length : null,
      youSign,
    };
  }
  if (o.signedNoTx || status.unsealed) return { kind: 'unsealed', label: NOT_SEALED_YET_LABEL };
  if (youSign || !required) return { kind: 'sign', label: REVIEW_SIGN_LABEL };
  return {
    kind: 'waiting',
    label: `0 of ${required.length} sealed`,
    sealed: 0,
    required: required.length,
    youSign: false,
  };
};

/**
 * The card's main button for a state. An unsealed document's stays 'Open': its seal button is a separate one, "Seal it
 * now" (SealItNow.tsx), shown only after the hash lookup (bit-sign POST /api/bitsign/seal-now, #855) finds the
 * viewer's own record to seal through bit-sign's re-seal route (signatures/[id]/reinscribe). While it shows, the card
 * drops this button and tapping the card itself opens the document.
 */
export const cardAction = (s: CardState): string =>
  s.kind === 'sealed'
    ? VIEW_SIGNED_COPY_LABEL
    : s.kind === 'sign' || (s.kind === 'waiting' && s.youSign)
      ? REVIEW_SIGN_LABEL
      : 'Open';

/** The chain record of a seal (outside the app). */
export const sealTxUrl = (txid: string) => (TXID_RE.test(txid) ? `https://whatsonchain.com/tx/${txid}` : null);
export const shortTxid = (txid: string) => (txid.length > 12 ? `${txid.slice(0, 8)}…${txid.slice(-4)}` : txid);

// ─── Room system lines ─────────────────────────────────────────────────────────────────────────────────────────────

/** Events whose whole content is a document's state, which its card already shows. */
export const DOC_STATE_EVENTS: ReadonlySet<string> = new Set([
  'contract_prepared',
  'contract_signed',
  'contract_sealed',
  'document_pinned',
]);
const JOIN_EVENTS: ReadonlySet<string> = new Set(['member_joined', 'member_entered']);
const LEAVE_EVENTS: ReadonlySet<string> = new Set(['member_left']);
/** A collapsed system line is never longer than this. */
export const SHORT_LINE_MAX = 80;

export type EventLine = { kind: 'hide' } | { kind: 'card' } | { kind: 'line'; text: string };

const handleOf = (m: ChatMessage): string => {
  const p = (m.event_payload ?? {}) as { handle?: unknown; member?: unknown };
  const h = norm(p.handle) || norm(p.member);
  if (h) return h;
  const b = /^\s*\$([A-Za-z0-9_.-]{1,64})/.exec(m.body || '');
  return b ? b[1].toLowerCase() : '';
};

/** One short line: the first line of the text, whitespace collapsed, cut at SHORT_LINE_MAX with "…". */
export const shortLine = (text: string | null | undefined): string => {
  const one = (text || '').split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  return one.length > SHORT_LINE_MAX ? `${one.slice(0, SHORT_LINE_MAX - 1).trimEnd()}…` : one;
};

/** The document ids a room event names (the card's id, or a sealed copy's). */
const eventDocIds = (m: ChatMessage): string[] => {
  const p = (m.event_payload ?? {}) as Record<string, unknown>;
  return [p.documentId, p.rootId, p.sealed_id].filter((v): v is string => typeof v === 'string' && ID_RE.test(v));
};

/**
 * How a room event is drawn. Display only: nothing is deleted.
 *   - a document's state (ready to sign, signed, sealed, signed copy added) → hidden when that document has a card,
 *     which shows the state: it names a card (or a card's sealed copy, `cardIds`), or names no document while the
 *     room shows cards (`hasCards`; old events carry no id). A "signed copy added" line names only the copy, so it
 *     hides whenever the room shows cards. A "ready to sign" note whose document has no file card of its own BECOMES
 *     the card (`isDocCard`). A state line for a document with no card here stays, as one short line;
 *   - joined / left → "$x joined" / "$x left";
 *   - anything else → one short line.
 */
export const eventLine = (
  m: ChatMessage,
  o: { isDocCard: boolean; cardIds?: ReadonlySet<string>; hasCards?: boolean },
): EventLine => {
  const t = m.event_type || '';
  if (t === 'contract_prepared' && o.isDocCard) return { kind: 'card' };
  if (DOC_STATE_EVENTS.has(t)) {
    const ids = eventDocIds(m);
    const hasCard =
      t === 'document_pinned' || !ids.length
        ? !!o.hasCards || ids.some((id) => o.cardIds?.has(id))
        : ids.some((id) => o.cardIds?.has(id));
    if (hasCard) return { kind: 'hide' };
  }
  const who = handleOf(m);
  if (JOIN_EVENTS.has(t) && who) return { kind: 'line', text: `$${who} joined` };
  if (LEAVE_EVENTS.has(t) && who) return { kind: 'line', text: `$${who} left` };
  const text = shortLine(m.body);
  return text ? { kind: 'line', text } : { kind: 'line', text: 'Room update' };
};

/** Every id that stands for a card here: the cards' document ids and their sealed copies' ids. */
export const cardDocIds = (
  docIds: Iterable<string>,
  seals: ReadonlyMap<string, RoomSeal> | null | undefined,
): Set<string> => {
  const out = new Set(docIds);
  for (const s of seals?.values() ?? []) {
    out.add(s.documentId);
    if (s.status.sealed?.sealedId) out.add(s.status.sealed.sealedId);
  }
  return out;
};

// ─── Legacy "signed, no tx" ────────────────────────────────────────────────────────────────────────────────────────

/**
 * Documents this viewer signed through the room's old "sent" step (prepare-doc send posts `contract_prepared` with
 * `sent_by` = the signer), by id. Used only as "Not sealed yet" when the seal status finds no seal.
 */
export const signedNoTxIds = (messages: readonly ChatMessage[], me: string): Set<string> => {
  const out = new Set<string>();
  const mine = norm(me);
  if (!mine) return out;
  for (const m of messages) {
    if (m.kind !== 'event' || m.event_type !== 'contract_prepared') continue;
    const p = (m.event_payload ?? {}) as { documentId?: unknown; sent_by?: unknown };
    if (typeof p.documentId === 'string' && ID_RE.test(p.documentId) && norm(p.sent_by) === mine) out.add(p.documentId);
  }
  return out;
};

/** The upload a prepared document was made from (its contract_prepared `media_id`), by document id. */
export const docMediaIds = (messages: readonly ChatMessage[]): Map<string, string> => {
  const out = new Map<string, string>();
  for (const m of messages) {
    if (m.kind !== 'event' || m.event_type !== 'contract_prepared') continue;
    const p = (m.event_payload ?? {}) as { documentId?: unknown; media_id?: unknown };
    if (typeof p.documentId === 'string' && typeof p.media_id === 'string' && ID_RE.test(p.media_id))
      out.set(p.documentId, p.media_id);
  }
  return out;
};

/**
 * The one "ready to sign" note per document that may stand in for its card (the earliest): the room posts the note
 * again each time someone signs, and the card is drawn once.
 */
export const firstPreparedIds = (messages: readonly ChatMessage[]): Set<string> => {
  const seen = new Map<string, { id: string; at: number }>();
  for (const m of messages) {
    if (m.kind !== 'event' || m.event_type !== 'contract_prepared') continue;
    const doc = (m.event_payload as { documentId?: unknown } | null)?.documentId;
    if (typeof doc !== 'string') continue;
    const at = Date.parse(m.created_at) || 0;
    const prev = seen.get(doc);
    if (!prev || at < prev.at) seen.set(doc, { id: m.id, at });
  }
  return new Set([...seen.values()].map((v) => v.id));
};

// ─── The open document: never blank ────────────────────────────────────────────────────────────────────────────────

export type ViewerBody =
  | { kind: 'loading' }
  | { kind: 'html'; html: string }
  | { kind: 'text'; text: string }
  | { kind: 'error'; text: string };

export const VIEWER_EMPTY_TEXT = 'This document could not be shown.';

/**
 * What the document viewer shows. Never blank: no bytes and no error is an error too. The title, ref, status and a
 * retry are drawn around this whatever it is (RoomDocViewer.tsx).
 */
export const viewerBody = (o: {
  loading: boolean;
  content?: { text: string; mime: string } | null;
  error?: string | null;
}): ViewerBody => {
  if (o.content && o.content.text.trim()) {
    return /html|xml/i.test(o.content.mime) || /^\s*</.test(o.content.text)
      ? { kind: 'html', html: o.content.text }
      : { kind: 'text', text: o.content.text };
  }
  if (o.loading) return { kind: 'loading' };
  return { kind: 'error', text: o.error?.trim() || VIEWER_EMPTY_TEXT };
};

/**
 * A document's HTML made to fit a phone screen (display only; the bytes that are signed are never touched): a
 * viewport line and wrapping. It is drawn in a sandboxed frame with no scripts.
 */
export const fitHtml = (html: string): string => {
  const head =
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>html,body{max-width:100%;overflow-wrap:anywhere}img,svg,table{max-width:100%;height:auto}</style>';
  return fetchNothing(
    /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (h) => `${h}${head}`) : `${head}${html}`,
  );
};

/** A seal that did not go through means the document is NOT signed (owner, 6 Dec 2026). */
export const NOT_SIGNED_PREFIX = "Not signed: the seal didn't go through.";
/** The seal screen's failure words, led by NOT_SIGNED_PREFIX whenever nothing went out. Paid-but-held words unchanged. */
export const notSignedLine = (text: string): string =>
  /nothing was (paid|sent|signed)/i.test(text) && !text.startsWith(NOT_SIGNED_PREFIX)
    ? `${NOT_SIGNED_PREFIX} ${text}`
    : text;
