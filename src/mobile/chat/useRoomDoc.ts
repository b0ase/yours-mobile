import { useCallback, useEffect, useMemo, useState } from 'react';
import type { BchatClient } from './api';
import type { ChatMessage } from './messages';
import {
  DOC_STATE_EVENTS,
  docInfoFromHtml,
  parseRoomSeals,
  parseSealStatus,
  type DocInfo,
  type RoomSeal,
  type SealStatusView,
} from './roomDocState';

/**
 * Room document cards' data (RoomDocCard.tsx).
 *
 *   - useRoomSeals: the room's seal records (room GET `doc_seals`, bit-sign #852), read once when the room opens and
 *     again whenever a document event arrives. `undefined` while reading; `null` when the server sends none.
 *   - useRoomDoc: one card's title, ref and blocks, and its seal status. The room's seal record wins; a card the
 *     record doesn't cover (nothing signed, or an older server) reads bit-sign seal-status for itself.
 *
 * Cached for the session: an upload never changes, a complete seal is final, anything else is read again after
 * STATUS_TTL_MS. At most MAX_IN_FLIGHT reads at once, so a room with many documents doesn't flood the server when it
 * opens. The card reads the upload, never the signature row: reading that is a "view" in the document's access log,
 * and only opening the document (RoomDocViewer.tsx) is one.
 */

export type RoomDocRef = {
  /** The signable document's id (bit-sign signature row). */
  id: string;
  fileName: string | null;
  /** The upload it was made from, when known (its bytes carry the manifest). */
  mediaId: string | null;
  mime?: string | null;
};

const STATUS_TTL_MS = 20_000;
const MAX_IN_FLIGHT = 3;

const infos = new Map<string, DocInfo | null>();
const statuses = new Map<string, { at: number; view: SealStatusView }>();

let running = 0;
const waiting: Array<() => void> = [];
const limited = async <T>(job: () => Promise<T>): Promise<T> => {
  if (running >= MAX_IN_FLIGHT) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await job();
  } finally {
    running--;
    waiting.shift()?.();
  }
};

/** Forget a document's cached status (after signing, or on Retry). */
export const forgetDocStatus = (id: string) => void statuses.delete(id);

const cachedStatus = (id: string): SealStatusView | null => {
  const c = statuses.get(id);
  if (!c) return null;
  if (c.view.complete && c.view.sealed) return c.view;
  return Date.now() - c.at < STATUS_TTL_MS ? c.view : null;
};

export const loadDocStatus = async (client: BchatClient, id: string): Promise<SealStatusView> => {
  const hit = cachedStatus(id);
  if (hit) return hit;
  const view = parseSealStatus(await limited(() => client.sealStatus(id)));
  if (!view) throw new Error('The seal status could not be read.');
  statuses.set(id, { at: Date.now(), view });
  return view;
};

/** The uploads' bytes, by media id: read once for both the card's manifest and "Seal it now" (the few newest kept). */
const MAX_BYTES_KEPT = 8;
const bytesCache = new Map<string, Promise<Uint8Array>>();

/** An upload's raw bytes, read at most once while kept (a failed read is forgotten, so Retry reads again). */
export const loadDocBytes = (client: BchatClient, ticker: string, doc: RoomDocRef): Promise<Uint8Array> | null => {
  const id = doc.mediaId;
  if (!id) return null;
  const hit = bytesCache.get(id);
  if (hit) {
    bytesCache.delete(id);
    bytesCache.set(id, hit);
    return hit;
  }
  const p = limited(() => client.mediaBlob(ticker, id, doc.mime || 'text/html'))
    .then(async (b) => new Uint8Array(await b.arrayBuffer()))
    .catch((e: unknown) => {
      bytesCache.delete(id);
      throw e;
    });
  bytesCache.set(id, p);
  while (bytesCache.size > MAX_BYTES_KEPT) bytesCache.delete(bytesCache.keys().next().value as string);
  return p;
};

export const loadDocInfo = async (client: BchatClient, ticker: string, doc: RoomDocRef): Promise<DocInfo | null> => {
  if (!doc.mediaId) return null;
  if (infos.has(doc.mediaId)) return infos.get(doc.mediaId) ?? null;
  const bytes = await loadDocBytes(client, ticker, doc)!;
  // Blob.text()'s reading: UTF-8, a BOM dropped, bad bytes replaced.
  const info = docInfoFromHtml(new TextDecoder().decode(bytes));
  infos.set(doc.mediaId, info);
  return info;
};

/** A key that changes whenever a document event (ready to sign, signed, sealed, signed copy added) arrives. */
const docEventKey = (messages: readonly ChatMessage[]) =>
  messages
    .filter((m) => m.kind === 'event' && DOC_STATE_EVENTS.has(m.event_type || ''))
    .map((m) => m.id)
    .join(',');

/** The room's seal records. `undefined` = reading; `null` = none (older server, or the read failed). */
export const useRoomSeals = (
  client: BchatClient,
  ticker: string,
  messages: readonly ChatMessage[],
): ReadonlyMap<string, RoomSeal> | null | undefined => {
  const key = useMemo(() => docEventKey(messages), [messages]);
  const [seals, setSeals] = useState<{ ticker: string; map: ReadonlyMap<string, RoomSeal> | null } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    client
      .roomBody(ticker)
      .then((b) => live && setSeals({ ticker, map: parseRoomSeals(b) }))
      .catch(() => live && setSeals({ ticker, map: null }));
    return () => {
      live = false;
    };
  }, [client, ticker, key]);
  // No document events in the room: no cards, nothing to read.
  if (!key) return null;
  return seals?.ticker === ticker ? seals.map : undefined;
};

export type RoomDocData = {
  info: DocInfo | null;
  status: SealStatusView | null;
  statusError: string | null;
  retry: () => void;
};

/**
 * One card's data. `seal`: this card's room seal record (roomSealFor); `undefined` while the room's records are being
 * read (nothing else is asked meanwhile); null when the records don't cover it.
 */
export const useRoomDoc = (
  client: BchatClient,
  ticker: string,
  doc: RoomDocRef,
  seal: RoomSeal | null | undefined,
): RoomDocData => {
  const [info, setInfo] = useState<DocInfo | null>(() => (doc.mediaId ? (infos.get(doc.mediaId) ?? null) : null));
  const [status, setStatus] = useState<SealStatusView | null>(() => cachedStatus(doc.id));
  const [statusError, setStatusError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const fromRecord = !!seal;

  useEffect(() => {
    // The seal record names the title, ref and blocks: no need to read the upload.
    if (fromRecord && seal?.info.fields.length) return;
    let live = true;
    loadDocInfo(client, ticker, doc)
      .then((i) => live && setInfo(i))
      .catch(() => undefined /* no manifest: the card shows the file's name */);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, ticker, doc.mediaId, fromRecord]);

  useEffect(() => {
    if (seal !== null) return; // the room's record answers it, or is still being read
    let live = true;
    setStatusError(null);
    loadDocStatus(client, doc.id)
      .then((s) => live && setStatus(s))
      .catch((e: unknown) => {
        if (live) setStatusError(e instanceof Error && e.message ? e.message : 'The seal status could not be read.');
      });
    return () => {
      live = false;
    };
  }, [client, doc.id, tick, seal]);

  const retry = useCallback(() => {
    forgetDocStatus(doc.id);
    setTick((n) => n + 1);
  }, [doc.id]);

  if (seal) {
    const own = seal.info;
    const merged: DocInfo = {
      title: own.title || info?.title || '',
      ref: own.ref || info?.ref || '',
      fields: own.fields.length ? own.fields : (info?.fields ?? []),
    };
    return { info: merged, status: seal.status, statusError: null, retry };
  }
  return { info, status, statusError, retry };
};
