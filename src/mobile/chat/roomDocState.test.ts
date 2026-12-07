import { describe, expect, test } from 'bun:test';
import type { ChatMessage } from './messages';
import {
  NOT_SEALED_YET_LABEL,
  NOT_SIGNED_PREFIX,
  REVIEW_SIGN_LABEL,
  SHORT_LINE_MAX,
  STATUS_ERROR_LABEL,
  VIEWER_EMPTY_TEXT,
  VIEW_SIGNED_COPY_LABEL,
  cardAction,
  cardDocIds,
  cleanFileName,
  docCardState,
  docInfoFromHtml,
  docParties,
  docTitle,
  eventLine,
  firstPreparedIds,
  notSignedLine,
  parseRoomSeals,
  parseSealStatus,
  roomSealFor,
  viewerBody,
  type DocInfo,
  type SealStatusView,
} from './roomDocState';
import { signableDocs } from './signableDocs';
import { openPendingForLink, type RoomReq, type RoomRes } from './nativeSealSource';

const TX = '4a299302' + 'ab'.repeat(26) + '5f1e';
const CERT = '1ca36fba-6fed-4d20-b8f4-cc4b10ba2ef1';
const SEALED_COPY = '7271a817-0000-4000-8000-000000000000';
const MEDIA = 'afc3f691-c3c2-46e1-a3ce-a40f8e77c0c5';

/** Share Certificate 012 (BCORPBOARD): one required block, the Sole Director. */
const certInfo: DocInfo = {
  title: 'Share Certificate 012 — Bailey Connor',
  ref: 'BCORP-CERT-012',
  fields: [
    { id: 'director', name: 'Richard William Boase', role: 'Sole Director', signerHandle: 'boase', required: true },
  ],
};
const twoParty: DocInfo = {
  title: 'Board Minute',
  ref: 'BM-1',
  fields: [
    { id: 'a', name: 'Alice', role: 'Director', signerHandle: 'alice', required: true },
    { id: 'b', name: 'Bob', role: 'Director', signerHandle: 'bob', required: true },
    { id: 'w', name: 'Witness', role: 'Witness', signerHandle: '', required: false },
  ],
};
const status = (o: Partial<SealStatusView> = {}): SealStatusView => ({
  documentId: CERT,
  showSigned: false,
  complete: false,
  signedByYou: false,
  sealed: null,
  ...o,
});
const seal = (by = 'boase', txid = TX) => ({ sealedId: SEALED_COPY, by, at: '2026-12-01T18:40:00Z', txid });

const ev = (o: Partial<ChatMessage> & { event_type: string }): ChatMessage => ({
  id: o.id ?? Math.random().toString(36).slice(2),
  author_handle: null,
  kind: 'event',
  body: o.body ?? '',
  created_at: o.created_at ?? '2026-12-01T12:00:00Z',
  ...o,
});

describe('docCardState: one state per card', () => {
  test('not signed → Review & sign', () => {
    const s = docCardState({ status: status(), info: certInfo, me: ['boase'] });
    expect(s).toEqual({ kind: 'sign', label: REVIEW_SIGN_LABEL });
    expect(cardAction(s)).toBe(REVIEW_SIGN_LABEL);
  });

  test('sealed (Share Certificate 012) → "Sealed · 1 Dec 2026", the tx, View signed copy', () => {
    const s = docCardState({
      status: status({ complete: true, showSigned: true, sealed: seal() }),
      info: certInfo,
      me: ['boase'],
    });
    expect(s).toMatchObject({ kind: 'sealed', label: 'Sealed · 1 Dec 2026', txid: TX, sealedId: SEALED_COPY });
    expect(cardAction(s)).toBe(VIEW_SIGNED_COPY_LABEL);
  });

  test('one of two required blocks sealed → "1 of 2 sealed"; the other signer is asked, the first is not', () => {
    const st = status({ sealed: seal('alice'), sealedFields: ['a'] });
    const bob = docCardState({ status: st, info: twoParty, me: ['bob'] });
    expect(bob).toMatchObject({ kind: 'waiting', label: '1 of 2 sealed', youSign: true });
    expect(cardAction(bob)).toBe(REVIEW_SIGN_LABEL);
    const alice = docCardState({ status: { ...st, signedByYou: true }, info: twoParty, me: ['alice'] });
    expect(alice).toMatchObject({ kind: 'waiting', label: '1 of 2 sealed', youSign: false });
    expect(cardAction(alice)).toBe('Open');
  });

  test('sealed only when EVERY required block is sealed (the optional witness does not count)', () => {
    const s = docCardState({
      status: status({ sealed: seal('bob'), sealedFields: ['a', 'b'] }),
      info: twoParty,
      me: [],
    });
    expect(s.kind).toBe('sealed');
    const partial = docCardState({
      status: status({ complete: false, sealed: seal('bob'), sealedFields: ['b', 'w'] }),
      info: twoParty,
      me: [],
    });
    expect(partial).toMatchObject({ kind: 'waiting', label: '1 of 2 sealed' });
  });

  test('a seal with no real txid is not a signature', () => {
    const s = docCardState({
      status: status({ complete: true, sealed: seal('boase', 'pending-mumq8gta') }),
      info: certInfo,
      me: ['boase'],
    });
    expect(s.kind).toBe('sign');
  });

  test('the status read failed → error, with the document still openable', () => {
    const s = docCardState({ status: null, statusError: 'Network down', info: certInfo, me: ['boase'] });
    expect(s).toEqual({ kind: 'error', label: STATUS_ERROR_LABEL });
    expect(cardAction(s)).toBe('Open');
    expect(docCardState({ status: null, info: null, me: [] }).kind).toBe('loading');
  });

  test('legacy signed, no tx → "Not sealed yet: seal it now"; the main button opens it (Seal it now is its own)', () => {
    const fromEvent = docCardState({ status: status(), info: certInfo, me: ['boase'], signedNoTx: true });
    expect(fromEvent).toEqual({ kind: 'unsealed', label: NOT_SEALED_YET_LABEL });
    // "Seal it now" comes from the hash lookup (sealNow.ts sealNowView), never from the card state alone.
    expect(cardAction(fromEvent)).toBe('Open');
    const fromRecord = docCardState({ status: status({ unsealed: true }), info: certInfo, me: ['boase'] });
    expect(fromRecord.kind).toBe('unsealed');
  });

  test('a non-signer of an unsigned document sees "0 of N sealed", not a Sign button', () => {
    const s = docCardState({ status: status(), info: twoParty, me: ['carol'] });
    expect(s).toMatchObject({ kind: 'waiting', label: '0 of 2 sealed', youSign: false });
  });

  test('seal-status body is parsed (and junk is not a status)', () => {
    const v = parseSealStatus({
      status: {
        documentId: CERT,
        complete: true,
        showSigned: true,
        signedByYou: true,
        sealed: { ...seal(), href: '/x' },
      },
    });
    expect(v).toMatchObject({ complete: true, sealed: { txid: TX, by: 'boase', href: '/x' } });
    expect(parseSealStatus({ error: 'nope' })).toBeNull();
    expect(parseSealStatus(null)).toBeNull();
  });
});

describe('room doc_seals (bit-sign #852)', () => {
  const body = {
    room: {},
    doc_seals: {
      [CERT]: {
        documentId: CERT,
        mediaId: MEDIA,
        docState: 'sealed',
        title: certInfo.title,
        ref: certInfo.ref,
        complete: true,
        signedCount: 1,
        requiredCount: 1,
        signedFields: ['director'],
        fields: [
          {
            id: 'director',
            role: 'Sole Director',
            name: 'Richard William Boase',
            signerHandle: 'boase',
            required: true,
            signed: true,
            by: 'boase',
            at: '2026-12-01T18:40:00Z',
          },
        ],
        latest: { sealedId: SEALED_COPY, by: 'boase', at: '2026-12-01T18:40:00Z', txid: TX },
        line: 'Signed and sealed by $boase on 1 Dec 2026, 18:40',
        view: { complete: true, showSigned: true, signedByYou: true, sealed: { sealedId: SEALED_COPY, href: '' } },
      },
      stamped: {
        documentId: 'stamped',
        mediaId: null,
        docState: 'not_signed',
        title: 'Minute 002',
        ref: '',
        complete: false,
        signedFields: [],
        fields: [],
        latest: { sealedId: 'x', by: 'boase', at: '2026-11-01T00:00:00Z', txid: null },
        line: NOT_SEALED_YET_LABEL,
        view: {},
      },
    },
  };

  test('a sealed record → the sealed card, its title, ref and signer from the record', () => {
    const seals = parseRoomSeals(body)!;
    const s = seals.get(CERT)!;
    expect(s.info.title).toBe('Share Certificate 012 — Bailey Connor');
    expect(docParties(s.info)).toEqual(['Richard William Boase (Sole Director)']);
    const st = docCardState({ status: s.status, info: s.info, me: ['bcorp'] });
    expect(st).toMatchObject({ kind: 'sealed', label: 'Sealed · 1 Dec 2026', txid: TX, href: '' });
  });

  test('stamped with no tx → Not sealed yet', () => {
    const s = parseRoomSeals(body)!.get('stamped')!;
    expect(docCardState({ status: s.status, info: s.info, me: ['boase'] }).kind).toBe('unsealed');
  });

  test('found by the upload it was made from; an older server sends none', () => {
    const seals = parseRoomSeals(body);
    expect(roomSealFor(seals, { documentId: 'other', mediaId: MEDIA })?.documentId).toBe(CERT);
    expect(roomSealFor(seals, { documentId: 'other', mediaId: 'nope' })).toBeNull();
    expect(parseRoomSeals({ room: {} })).toBeNull();
  });

  test('signableDocs marks a document sealed from the record, with no contract_sealed event', () => {
    const msgs = [
      ev({
        event_type: 'contract_prepared',
        event_payload: {
          documentId: CERT,
          media_id: MEDIA,
          from_upload: 'Share_Certificate_012_Connor_2026-12-01_NDS.html',
        },
      }),
    ];
    expect(signableDocs(msgs, 'boase').byId.get(CERT)?.state).toBe('sign');
    expect(signableDocs(msgs, 'boase', parseRoomSeals(body)).byId.get(CERT)?.state).toBe('sealed');
  });
});

describe('system lines', () => {
  const cards = cardDocIds([CERT], parseRoomSeals({ doc_seals: {} }));

  test('a document state line whose document has a card is hidden; the card shows it', () => {
    const lines = [
      ev({ event_type: 'contract_prepared', body: '“x.html” ready to sign.', event_payload: { documentId: CERT } }),
      ev({ event_type: 'contract_sealed', body: '$boase signed and sealed', event_payload: { documentId: CERT } }),
      ev({ event_type: 'contract_sealed', body: '✅ $bcorp sealed the contract', event_payload: { by: 'bcorp' } }),
      ev({
        event_type: 'document_pinned',
        body: 'Signed document added to the room.',
        event_payload: { documentId: SEALED_COPY },
      }),
    ];
    for (const m of lines)
      expect(eventLine(m, { isDocCard: false, cardIds: cards, hasCards: true })).toEqual({ kind: 'hide' });
  });

  test('a sealed copy is known by the room record → its line hides even with no cards here', () => {
    const seals = parseRoomSeals({
      doc_seals: {
        [CERT]: { documentId: CERT, docState: 'sealed', latest: { sealedId: SEALED_COPY, txid: TX }, fields: [] },
      },
    });
    const ids = cardDocIds([], seals);
    const m = ev({ event_type: 'contract_sealed', body: 'sealed', event_payload: { documentId: SEALED_COPY } });
    expect(eventLine(m, { isDocCard: false, cardIds: ids, hasCards: false })).toEqual({ kind: 'hide' });
  });

  test('a state line for a document with no card here stays, as one short line', () => {
    const m = ev({
      event_type: 'contract_sealed',
      body: '$x sealed it\nmore',
      event_payload: { documentId: 'elsewhere' },
    });
    expect(eventLine(m, { isDocCard: false, cardIds: cards, hasCards: true })).toEqual({
      kind: 'line',
      text: '$x sealed it',
    });
  });

  test('the first "ready to sign" note with no file card IS the card', () => {
    const m = ev({ event_type: 'contract_prepared', event_payload: { documentId: CERT } });
    expect(eventLine(m, { isDocCard: true, cardIds: cards, hasCards: true })).toEqual({ kind: 'card' });
    const later = ev({
      id: 'b',
      event_type: 'contract_prepared',
      created_at: '2026-12-02T00:00:00Z',
      event_payload: { documentId: CERT },
    });
    const first = ev({
      id: 'a',
      event_type: 'contract_prepared',
      created_at: '2026-12-01T00:00:00Z',
      event_payload: { documentId: CERT },
    });
    expect([...firstPreparedIds([later, first])]).toEqual(['a']);
  });

  test('joined / left are one short line', () => {
    expect(
      eventLine(ev({ event_type: 'member_joined', body: 'long words', event_payload: { handle: '$Bails' } }), {
        isDocCard: false,
      }),
    ).toEqual({
      kind: 'line',
      text: '$bails joined',
    });
    expect(eventLine(ev({ event_type: 'member_left', body: '$bcorp left the room' }), { isDocCard: false })).toEqual({
      kind: 'line',
      text: '$bcorp left',
    });
  });

  test('anything else collapses to one short line; nothing is ever blank', () => {
    const long = ev({ event_type: 'room_created_via_api', body: 'word '.repeat(60) });
    const l = eventLine(long, { isDocCard: false });
    expect(l.kind).toBe('line');
    expect(l.kind === 'line' && l.text.length).toBeLessThanOrEqual(SHORT_LINE_MAX);
    expect(l.kind === 'line' && l.text.endsWith('…')).toBe(true);
    expect(eventLine(ev({ event_type: 'x', body: '' }), { isDocCard: false })).toEqual({
      kind: 'line',
      text: 'Room update',
    });
  });
});

describe('titles', () => {
  test('the manifest title first, then the cleaned file name', () => {
    const html =
      '<html><head><script type="application/npg-sig-manifest+json">' +
      JSON.stringify({ documentTitle: certInfo.title, documentRef: certInfo.ref, signatureFields: [] }) +
      '</script></head></html>';
    expect(docTitle(docInfoFromHtml(html), 'whatever.html')).toBe('Share Certificate 012 — Bailey Connor');
    expect(docInfoFromHtml(html)?.ref).toBe('BCORP-CERT-012');
    expect(docTitle(null, 'Share_Certificate_012_Connor_2026-12-01_NDS.html')).toBe(
      'Share Certificate 012 Connor 2026-12-01',
    );
    expect(cleanFileName('Minute 017 — signed by $boase.html')).toBe('Minute 017');
    expect(docTitle(null, null)).toBe('Document');
  });
});

describe('the open document is never blank', () => {
  test('content, loading, error, and nothing at all', () => {
    expect(viewerBody({ loading: false, content: { text: '<p>Hi</p>', mime: 'text/html' } }).kind).toBe('html');
    expect(viewerBody({ loading: false, content: { text: '# Hi', mime: 'text/markdown' } })).toEqual({
      kind: 'text',
      text: '# Hi',
    });
    expect(viewerBody({ loading: true })).toEqual({ kind: 'loading' });
    expect(viewerBody({ loading: false, error: 'Could not load the document (500)' })).toEqual({
      kind: 'error',
      text: 'Could not load the document (500)',
    });
    expect(viewerBody({ loading: false, content: { text: '  ', mime: 'text/html' } })).toEqual({
      kind: 'error',
      text: VIEWER_EMPTY_TEXT,
    });
  });

  test('a seal that did not go through reads "Not signed"', () => {
    expect(notSignedLine('Your wallet declined. Nothing was paid.')).toBe(
      `${NOT_SIGNED_PREFIX} Your wallet declined. Nothing was paid.`,
    );
    expect(notSignedLine(`${NOT_SIGNED_PREFIX} Nothing was saved.`)).toBe(`${NOT_SIGNED_PREFIX} Nothing was saved.`);
    expect(notSignedLine('Paid; being recorded.')).toBe('Paid; being recorded.');
  });
});

describe('the signing screen on a sealed document (the blank page)', () => {
  const T = 'BCORPBOARD';
  const reqFor =
    (routes: Record<string, RoomRes>): RoomReq =>
    async (_m, path) =>
      Object.entries(routes).find(([k]) => path.endsWith(k))?.[1] ?? { ok: false, status: 404, body: {} };

  test('Review & sign on a sealed document (no QR hash) → "Signed and sealed on 1 Dec 2026 · tx …", not a bare error', async () => {
    const req = reqFor({
      '/prepare-doc': { ok: true, status: 200, body: { pending: null } },
      '/seal-status': {
        ok: true,
        status: 200,
        body: { status: { complete: true, sealed: { ...seal(), href: '/contracts/mine?openDoc=x' } } },
      },
    });
    const out = await openPendingForLink(req, T, CERT, null);
    expect(out).toMatchObject({
      ok: false,
      text: 'Signed and sealed on 1 Dec 2026 · tx 4a299302…5f1e',
      sealed: { txid: TX },
    });
  });

  test('not sealed and not pending → the plain words', async () => {
    const req = reqFor({
      '/prepare-doc': { ok: true, status: 200, body: { pending: null } },
      '/seal-status': { ok: true, status: 200, body: { status: { complete: false, sealed: null } } },
    });
    expect(await openPendingForLink(req, T, CERT, null)).toMatchObject({ ok: false });
    expect((await openPendingForLink(req, T, CERT, null)) as { sealed?: unknown }).not.toHaveProperty('sealed');
  });

  test('a scanned QR on a sealed document: make-signable 409 carries the seal → date, tx, and View for a party', async () => {
    const req = reqFor({
      '/prepare-doc': { ok: true, status: 200, body: { pending: null } },
      '/make-signable': {
        ok: false,
        status: 409,
        body: {
          alreadySigned: true,
          docState: 'sealed',
          sealed: {
            docState: 'sealed',
            title: 'Minute 017',
            ref: 'BM-017',
            sealedId: SEALED_COPY,
            by: 'boase',
            at: '2026-12-01T18:40:00Z',
            txid: TX,
            href: '',
          },
        },
      },
    });
    const out = await openPendingForLink(req, T, MEDIA, 'a'.repeat(64));
    expect(out).toMatchObject({
      ok: false,
      text: 'Signed and sealed on 1 Dec 2026 · tx 4a299302…5f1e',
      sealed: { href: '', title: 'Minute 017' },
    });
  });
});
