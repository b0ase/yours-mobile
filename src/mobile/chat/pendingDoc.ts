/**
 * A document waiting for signature in a bChatX room (bit-sign pins it as room metadata.pending_doc when a file is
 * made signable). PURE: pendingDoc.test.ts imports it directly.
 *
 * The wallet has no signing panel for room documents yet, so "Review & sign" opens the room's bChatX page on that
 * document (www.bchatx.com/room/<TICKER>?doc=<id>), which reads it, signs with the wallet and seals. The URL is
 * always rebuilt here from the ticker and id; nothing a server or push sent is ever opened as a URL.
 */
import type { ChatRoom } from './messages';

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const TICKER_RE = /^[A-Z0-9_.-]{1,64}$/;

export type PendingDoc = { id: string; sentBy: string | null; sentAt: string | null };

export const pendingDocOf = (room: Pick<ChatRoom, 'metadata'> | null | undefined): PendingDoc | null => {
  const p = (room?.metadata as { pending_doc?: unknown } | null | undefined)?.pending_doc as
    | { id?: unknown; sent_by?: unknown; sent_at?: unknown }
    | null
    | undefined;
  if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !ID_RE.test(p.id)) return null;
  return {
    id: p.id,
    sentBy: typeof p.sent_by === 'string' ? p.sent_by : null,
    sentAt: typeof p.sent_at === 'string' ? p.sent_at : null,
  };
};

/**
 * The bChatX room page opened on one document, or null for anything that isn't a plain ticker + id. With the
 * document's sha256 (from a scanned "Sign on your phone" QR, chat/signLink.ts) it is bChatX's phone-sign page
 * (?sign=&h=), which recomputes the hash and refuses on a mismatch before offering to sign.
 */
export const signDocUrl = (ticker: string, docId: string, hash?: string | null): string | null => {
  const t = (ticker || '').trim().replace(/^\$/, '').toUpperCase();
  if (!TICKER_RE.test(t) || !ID_RE.test(docId || '')) return null;
  const base = `https://www.bchatx.com/room/${encodeURIComponent(t)}`;
  const h = (hash || '').toLowerCase();
  if (/^[0-9a-f]{64}$/.test(h)) return `${base}?sign=${encodeURIComponent(docId)}&h=${h}`;
  return `${base}?doc=${encodeURIComponent(docId)}`;
};

/**
 * Which document the room's banner offers: the one a tapped notification named (it may be newer than the room row the
 * list holds), else the room's pinned pending_doc.
 */
export const docToOffer = (room: Pick<ChatRoom, 'metadata'>, fromPush: string | null): string | null => {
  if (fromPush && ID_RE.test(fromPush)) return fromPush;
  return pendingDocOf(room)?.id ?? null;
};

/** Store builds (no Review & sign in rooms): the room's bChatX page for its pending document, or null (StoreSignNotice.tsx). */
export const storeSignLink = (room: Pick<ChatRoom, 'ticker' | 'metadata'>): string | null => {
  const doc = pendingDocOf(room);
  return doc ? signDocUrl(room.ticker, doc.id) : null;
};

/**
 * Offer-first room contracts (bit-sign room-offer-server.ts mirrors the state onto metadata.pending_doc.offer). The
 * banner words an offer or an agreed draft; every other state keeps the plain "waiting for signature" banner. Nothing
 * here moves money or signs: each action only names which existing door the banner opens.
 */
export type PendingOffer = {
  status: string;
  from: string | null;
  to: string[];
  roles: Record<string, string>;
};

const norm = (h: unknown) => (typeof h === 'string' ? h.trim().replace(/^\$/, '').toLowerCase().slice(0, 64) : '');

const rawPendingDoc = (room: Pick<ChatRoom, 'metadata'>) =>
  (room.metadata as { pending_doc?: Record<string, unknown> | null } | null | undefined)?.pending_doc;

const rawOffer = (room: Pick<ChatRoom, 'metadata'>) => {
  const o = rawPendingDoc(room)?.offer;
  return o && typeof o === 'object' ? (o as Record<string, unknown>) : null;
};

export const pendingOfferOf = (room: Pick<ChatRoom, 'metadata'>): PendingOffer | null => {
  const o = rawOffer(room);
  if (!o || typeof o.status !== 'string') return null;
  const roles: Record<string, string> = {};
  if (o.roles && typeof o.roles === 'object') {
    for (const [k, v] of Object.entries(o.roles as Record<string, unknown>)) {
      if (norm(k) && typeof v === 'string') roles[norm(k)] = v.slice(0, 40);
    }
  }
  return {
    status: o.status,
    from: norm(o.from) || null,
    to: Array.isArray(o.to) ? o.to.map(norm).filter(Boolean) : [],
    roles,
  };
};

/**
 * The contract ref of an open sale offer (bit-sign prepare-doc mirrors trade { ref, terms, … } onto the offer), or
 * null. The seller's banner offers Withdraw only when this device holds that ref (background PRIVATE_OFFER_HELD).
 */
export const pendingOfferRef = (room: Pick<ChatRoom, 'metadata'>): string | null => {
  const t = rawOffer(room)?.trade;
  const ref = t && typeof t === 'object' ? (t as { ref?: unknown }).ref : undefined;
  return typeof ref === 'string' && /^[\w.:-]{1,100}$/.test(ref) ? ref : null;
};

/** bit-sign's agreedDraft mark, on the pending document or its offer: any value but empty / false counts. */
const isAgreedDraft = (room: Pick<ChatRoom, 'metadata'>) =>
  !!(rawOffer(room)?.agreedDraft || rawPendingDoc(room)?.agreedDraft);

/** `review`: today's Review & sign path (native seal, else bChatX). `page`: bChatX's page on the document. */
export type BannerAction = { label: string; opens: 'review' | 'page' };
export type BannerView = {
  kind: 'offer' | 'agreed' | 'plain';
  title: string;
  line: string;
  youAre: string | null;
  actions: BannerAction[];
};

export const PLAIN_BANNER: BannerView = {
  kind: 'plain',
  title: 'Document waiting for signature',
  line: 'Read it, sign your block and seal on bChatX.',
  youAre: null,
  actions: [{ label: 'Review & sign', opens: 'review' }],
};

const who = (h: string, roles: Record<string, string>) =>
  roles[h] && roles[h] !== 'Party' ? `$${h} (${roles[h]})` : `$${h}`;
const names = (hs: string[], roles: Record<string, string>) => {
  const xs = hs.map((h) => who(h, roles));
  return xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
};

/** What the banner says to this viewer about document `docId`. */
export const bannerViewFor = (room: Pick<ChatRoom, 'metadata'>, docId: string, viewer: string): BannerView => {
  // The offer state describes the pinned document only: a tapped notification may name another one.
  if (pendingDocOf(room)?.id !== docId) return PLAIN_BANNER;
  const o = pendingOfferOf(room);
  const me = norm(viewer);
  const role = o?.roles[me];
  const youAre = role && role !== 'Party' ? `You are the ${role}` : null;

  if (o && (o.status === 'offered' || o.status === 'accepting')) {
    if (!o.from || !o.to.length) return PLAIN_BANNER;
    const open: BannerAction[] = [{ label: 'Open', opens: 'page' }];
    if (me === o.from) {
      return {
        kind: 'offer',
        title: `Offer sent to ${names(o.to, o.roles)}`,
        line: `Waiting for ${o.to.length > 1 ? 'their signatures' : 'their signature'}.`,
        youAre,
        actions: open,
      };
    }
    const mine = o.status === 'offered' && o.to.includes(me);
    return {
      kind: 'offer',
      title: `Offer from ${who(o.from, o.roles)}`,
      line: mine ? 'Read it, then accept or counter.' : `Waiting for ${names(o.to, o.roles)}.`,
      youAre,
      actions: mine
        ? [
            { label: 'Accept', opens: 'review' },
            // The wallet's own sign screen can only sign: a counter-offer is written on bChatX.
            { label: 'Counter', opens: 'page' },
          ]
        : open,
    };
  }

  if (isAgreedDraft(room) && (!o || o.status === 'draft' || o.status === 'offering')) {
    return { ...PLAIN_BANNER, kind: 'agreed', title: 'Agreed draft, ready to sign', youAre };
  }
  return PLAIN_BANNER;
};
