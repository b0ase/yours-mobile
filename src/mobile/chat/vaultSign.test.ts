/**
 * Room Review & sign → the bChatX vault (owner, 1 Dec 2026: "go on a and c"). chat/vaultSign.ts + its wiring.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Hash, Utils } from '@bsv/sdk';
import type { ChatMessage } from './messages';
import { MISMATCH, OTHER_PENDING, type RoomReq, type RoomRes } from './nativeSealSource';
import { cardFileNames, docForMessage, signableDocs } from './signableDocs';
import { heldSealRefFor, heldSealStateFor } from './sealStore';
import type { PendingSeal, PendingSealStore } from './nativeSeal';
import { NATIVE_SEAL_ENABLED, NATIVE_SEAL_NEW_ENABLED } from '../storeBuild';
import {
  VAULT_SIGN_FAILURE_PREFIX,
  followSignWhere,
  isVaultSignUrl,
  nativeSealPath,
  reportVaultSignFailure,
  resetVaultSignReports,
  resolveQrForVault,
  roomSignWhere,
  sealScreenRedirect,
  vaultSignFailureText,
  vaultSignRoute,
  vaultSignUrl,
  type SignFlags,
} from './vaultSign';

const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

// Share Certificate 012 shape: a vault signature id (UUID) in room BCORPBOARD.
const T = 'BCORPBOARD';
const CERT = '0c1d2e3f-4a5b-4c6d-8e7f-901234567890';
const MEDIA = '63987066-b0f5-46fc-8b54-cd1c067cacf1';
const BUILT = '86b11d9a-a4f4-408a-8b42-c5b1ed4acefe';
const HTML = '<html><body>Share Certificate 012</body></html>';
const SHA = Utils.toHex(Hash.sha256(Utils.toArray(HTML, 'utf8')));
const UPLOAD_SHA = 'd2695232' + '0'.repeat(56);

const BWX = { nativeBuilt: true, nativeNew: false };
const STORE = { nativeBuilt: false, nativeNew: false };

/** The vault URL inside a frame route (/m/bapp/bchatx?to=<path+query>). */
const framed = (route: string | null) => {
  expect(route).toStartWith('/m/bapp/bchatx?to=');
  const to = new URLSearchParams(route!.split('?')[1]).get('to')!;
  return new URL(to, 'https://www.bchatx.com');
};

describe('the vault URL', () => {
  test('contracts/mine?openDoc=<signature id> on www.bchatx.com', () => {
    expect(vaultSignUrl(CERT)).toBe(`https://www.bchatx.com/contracts/mine?openDoc=${CERT}`);
    expect(isVaultSignUrl(vaultSignUrl(CERT))).toBe(true);
    expect(isVaultSignUrl(`https://www.bchatx.com/room/${T}?doc=${CERT}`)).toBe(false);
    expect(isVaultSignUrl(`https://evil.example/contracts/mine?openDoc=${CERT}`)).toBe(false);
  });
  test('anything that is not a plain id never reaches the URL', () => {
    for (const bad of ['', ' ', '../x', 'a b', 'x?y=1', 'a&openDoc=b', 'x'.repeat(129), null, undefined])
      expect(vaultSignUrl(bad)).toBeNull();
  });
  test('the in-app route opens it in the bChatX frame with the same id', () => {
    const u = framed(vaultSignRoute(CERT));
    expect(u.pathname).toBe('/contracts/mine');
    expect(u.searchParams.get('openDoc')).toBe(CERT);
  });
});

describe('Review & sign on a room document', () => {
  test('bWalletX: opens the vault on that document, in the frame (no new native seal)', () => {
    const w = roomSignWhere({ ticker: T, docId: CERT, held: false, flags: BWX });
    expect(w?.kind).toBe('frame');
    if (w?.kind !== 'frame') return;
    expect(w.url).toBe(vaultSignUrl(CERT)!);
    expect(framed(w.route).searchParams.get('openDoc')).toBe(CERT);
  });

  test('a card for an uploaded file maps to its contract id, and that id is what the vault opens (Massey s561)', () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 18, 0, s)).toISOString();
    const msgs: ChatMessage[] = [
      {
        id: 'm1',
        author_handle: 'boase',
        kind: 'media',
        body: 'Share_Certificate_012.html',
        event_payload: { media_id: MEDIA, filename: 'Share_Certificate_012.html', mime: 'text/html' },
        created_at: at(1),
      },
      {
        id: 'e1',
        author_handle: null,
        kind: 'event',
        event_type: 'contract_prepared',
        body: 'to sign',
        event_payload: { documentId: CERT, from_upload: 'Share_Certificate_012.html' },
        created_at: at(2),
      },
    ];
    const doc = docForMessage(signableDocs(msgs, 'boase'), msgs[0], cardFileNames(msgs));
    expect(doc?.id).toBe(CERT);
    const w = roomSignWhere({ ticker: T, docId: doc!.id, held: false, flags: BWX });
    expect(w?.kind === 'frame' && framed(w.route).searchParams.get('openDoc')).toBe(CERT);
    expect(w?.kind === 'frame' && w.url.includes(MEDIA)).toBe(false);
  });

  test('a seal held on this device still goes to the native screen to finish (never signed twice)', () => {
    expect(roomSignWhere({ ticker: T, docId: CERT, held: true, flags: BWX })).toEqual({
      kind: 'native',
      route: `/m/seal/${T}/${CERT}`,
    });
  });

  test('VITE_NATIVE_SEAL_NEW=1 brings the native screen back for new seals', () => {
    const w = roomSignWhere({ ticker: T, docId: CERT, held: false, flags: { nativeBuilt: true, nativeNew: true } });
    expect(w).toEqual({ kind: 'native', route: `/m/seal/${T}/${CERT}` });
  });

  test('a store build is unchanged: the room page in the frame, never the native screen or the vault', () => {
    const w = roomSignWhere({ ticker: T, docId: CERT, held: true, flags: STORE });
    expect(w?.kind).toBe('frame');
    if (w?.kind !== 'frame') return;
    expect(w.url).toBe(`https://www.bchatx.com/room/${T}?doc=${CERT}`);
  });

  test('a bad id goes nowhere', () => {
    expect(roomSignWhere({ ticker: T, docId: '../x', held: false, flags: BWX })).toBeNull();
  });

  test('this build (tests run as bWalletX) has the native screen built and new native seals OFF', () => {
    expect(NATIVE_SEAL_ENABLED).toBe(true);
    expect(NATIVE_SEAL_NEW_ENABLED).toBe(false);
  });

  test('native route rules match nativeSeal.nativeSealRoute', () => {
    expect(nativeSealPath('$bcorpboard', CERT)).toBe(`/m/seal/${T}/${CERT}`);
    expect(nativeSealPath('bad ticker', CERT)).toBeNull();
    expect(nativeSealPath(T, 'a_b')).toBeNull();
  });
});

/** A room: answers prepare-doc with `pending`, make-signable with `build`. */
const room = (pendingDoc: { id: string; html: string } | null, build?: RoomRes, after?: { id: string }) => {
  let cur = pendingDoc;
  const calls: string[] = [];
  const req: RoomReq = async (method, path) => {
    calls.push(`${method} ${path}`);
    if (path.endsWith('/prepare-doc'))
      return {
        ok: true,
        status: 200,
        body: { pending: cur ? { documentId: cur.id, html: cur.html, manifest: null } : null },
      };
    if (path.endsWith('/make-signable') && build) {
      if (build.ok && after) cur = { id: after.id, html: '<html>built</html>' };
      return build;
    }
    return { ok: false, status: 404, body: { error: 'nope' } };
  };
  return { req, calls };
};

describe('the phone QR (bwalletx://sign/<T>?sign=<id>&h=<sha>) → the vault, after the hash check', () => {
  test('the pending contract hashes to the QR: the vault opens on it', async () => {
    const { req, calls } = room({ id: CERT, html: HTML });
    const out = await resolveQrForVault(req, { ticker: T, docId: CERT, hash: SHA });
    expect(out).toEqual({ ok: true, documentId: CERT, built: false });
    expect(calls.some((c) => c.includes('make-signable'))).toBe(false);
    expect(framed(vaultSignRoute(out.ok ? out.documentId : '')).searchParams.get('openDoc')).toBe(CERT);
  });

  test('a different hash: refused, nothing opens', async () => {
    const { req } = room({ id: CERT, html: HTML + ' ' });
    expect(await resolveQrForVault(req, { ticker: T, docId: CERT, hash: SHA })).toEqual({ ok: false, text: MISMATCH });
  });

  test('a malformed hash is refused before any request', async () => {
    const { req, calls } = room({ id: CERT, html: HTML });
    expect((await resolveQrForVault(req, { ticker: T, docId: CERT, hash: 'abc' })).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test('an upload QR (media id): the room builds the contract (server checks the sha), the vault opens the CONTRACT', async () => {
    const { req, calls } = room(
      null,
      { ok: true, status: 200, body: { documentId: BUILT, sourceSha256: UPLOAD_SHA } },
      { id: BUILT },
    );
    const out = await resolveQrForVault(req, { ticker: T, docId: MEDIA, hash: UPLOAD_SHA });
    expect(out).toEqual({ ok: true, documentId: BUILT, built: true });
    expect(calls).toContain(`POST /api/bitsign/rooms/${T}/make-signable`);
  });

  test('an upload QR whose server does not echo the sha: refused', async () => {
    const { req } = room(null, { ok: true, status: 200, body: { documentId: BUILT } }, { id: BUILT });
    expect(await resolveQrForVault(req, { ticker: T, docId: MEDIA, hash: UPLOAD_SHA })).toEqual({
      ok: false,
      text: MISMATCH,
    });
  });

  test('another contract pending: refused, nothing built', async () => {
    const { req, calls } = room({ id: BUILT, html: HTML });
    expect(await resolveQrForVault(req, { ticker: T, docId: MEDIA, hash: UPLOAD_SHA })).toEqual({
      ok: false,
      text: OTHER_PENDING,
    });
    expect(calls.some((c) => c.includes('make-signable'))).toBe(false);
  });

  test('wiring: useSignLinks sends a bWalletX QR to the vault unless a seal is held (or new native seals are on)', () => {
    const s = src('./useSignLinks.ts');
    expect(s).toMatch(/if \(NATIVE_SEAL_ENABLED && s\.docId\) \{/);
    expect(s).toMatch(
      /NATIVE_SEAL_NEW_ENABLED \|\| heldHere\(s\.docId\) \? nativeSealPath\(s\.ticker, s\.docId\) : null/,
    );
    expect(s).toContain('return void toVault(s);');
    expect(s).toContain('await resolveQrForVault(roomRequester(apiContext), s)');
    expect(s).toContain('const route = vaultSignRoute(id);');
    // Store builds keep the room's page in the frame.
    expect(s).toMatch(/\n\s+roomPage\(s\);\n\s+\};/);
  });
});

describe('held native seals still recover', () => {
  const held = (documentId: string): PendingSeal =>
    ({ nonce: 'N1', documentId, identityKey: '02ab', savedAt: Date.now() }) as unknown as PendingSeal;
  const store = (list: PendingSeal[]) => ({ list: () => list }) as unknown as PendingSealStore;

  test('a held record makes the card and banner finish it natively', () => {
    const s = store([held(CERT)]);
    expect(heldSealStateFor(CERT, s)).toBe('finishing');
    expect(roomSignWhere({ ticker: T, docId: CERT, held: heldSealStateFor(CERT, s) !== null, flags: BWX })?.kind).toBe(
      'native',
    );
    expect(heldSealStateFor(BUILT, s)).toBeNull();
  });

  test('the native screen shows for a held seal; with nothing held it sends the document to the vault', () => {
    expect(sealScreenRedirect(CERT, { held: true, nativeNew: false })).toBeNull();
    expect(sealScreenRedirect(CERT, { held: false, nativeNew: true })).toBeNull();
    expect(framed(sealScreenRedirect(CERT, { held: false, nativeNew: false })).searchParams.get('openDoc')).toBe(CERT);
  });

  test('wiring: the screen still recovers on open, and only redirects when nothing is held', () => {
    const page = src('./NativeSealPage.tsx');
    expect(page).toContain('recovery.current = recoverNativeSeals(');
    expect(page).toMatch(
      /sealScreenRedirect\(docId, \{ held: heldSealStateFor\(docId\) !== null, nativeNew: NATIVE_SEAL_NEW_ENABLED \}\)/,
    );
    expect(page).toContain('return <NativeSealScreen />;');
  });

  test("wiring: the Signed screen's Finish is untouched; waiting rows go through the same hook", () => {
    const page = src('../signed/SignedPage.tsx');
    expect(page).toContain('finishHeld(apiContext, documentId, identityKey, identityAddress)');
    expect(page).toContain("openSign(room, r.signatureId, 'signed'");
    expect(page).not.toContain('nativeSealRoute');
  });

  test('wiring: the card and the banner open through useRoomSign, never nativeSealRoute directly', () => {
    const card = src('./DocSignButton.tsx');
    expect(card).toContain("if (sign) return void openSign(ticker, doc.id, 'card'");
    expect(card).not.toContain('navigate(native)');
    const banner = src('./PendingDocBanner.tsx');
    expect(banner).toContain("openSign(room.ticker, doc, 'banner'");
    expect(banner).not.toContain('navigate(native)');
    const hook = src('./useRoomSign.ts');
    expect(hook).toContain('held: heldHere(docId)');
    expect(hook).toContain('nativeNew: NATIVE_SEAL_NEW_ENABLED');
  });
});

describe('a held seal is finished natively, room or not (never sealed, and paid, twice)', () => {
  const rec = (documentId: string, ticker?: string) =>
    ({ nonce: `N-${documentId}`, documentId, identityKey: '02ab', savedAt: 1, ticker }) as unknown as PendingSeal;
  const store = (list: PendingSeal[]) => ({ list: () => list }) as unknown as PendingSealStore;

  /** The hook's own steps (useRoomSign), with every effect recorded. */
  const open = (o: { ticker: string; docId: string; otherIds?: string[]; held: PendingSeal[]; flags?: SignFlags }) => {
    const heldRef = (o.flags ?? BWX).nativeBuilt
      ? heldSealRefFor([o.docId, ...(o.otherIds ?? [])], store(o.held))
      : null;
    const where = roomSignWhere({
      ticker: o.ticker,
      docId: o.docId,
      held: heldRef !== null,
      heldRef,
      flags: o.flags ?? BWX,
    });
    const went: string[] = [];
    const browsed: string[] = [];
    let reports = 0;
    const opened = followSignWhere(where, {
      navigate: (r) => void went.push(r),
      browse: (u) => void browsed.push(u),
      noRoute: () => void reports++,
    });
    return { where, opened, went, browsed, reports };
  };

  test('held + no room: native, in the room the held record names', () => {
    const r = open({ ticker: '', docId: CERT, held: [rec(CERT, T)] });
    expect(r).toMatchObject({ opened: true, went: [`/m/seal/${T}/${CERT}`], browsed: [], reports: 0 });
  });

  test('held + room: native', () => {
    const r = open({ ticker: T, docId: CERT, held: [rec(CERT, T)] });
    expect(r).toMatchObject({ opened: true, went: [`/m/seal/${T}/${CERT}`], reports: 0 });
  });

  test('held record without a room: the row room is used', () => {
    expect(open({ ticker: T, docId: CERT, held: [rec(CERT)] }).went).toEqual([`/m/seal/${T}/${CERT}`]);
  });

  test("the held record's room wins over the row's", () => {
    expect(open({ ticker: 'OTHER', docId: CERT, held: [rec(CERT, T)] }).went).toEqual([`/m/seal/${T}/${CERT}`]);
  });

  test('another record of the same document supplies the room', () => {
    const held = [rec(CERT), { ...rec(CERT, T), nonce: 'N2' }];
    expect(open({ ticker: '', docId: CERT, held }).went).toEqual([`/m/seal/${T}/${CERT}`]);
  });

  test('held and no room anywhere: nothing opens, never the vault, no report', () => {
    const r = open({ ticker: '', docId: CERT, held: [rec(CERT)] });
    expect(r).toMatchObject({ where: { kind: 'held' }, opened: false, went: [], browsed: [], reports: 0 });
  });

  test("held under the row's other document id: that held document is finished", () => {
    const r = open({ ticker: '', docId: BUILT, otherIds: [CERT], held: [rec(CERT, T)] });
    expect(r).toMatchObject({ went: [`/m/seal/${T}/${CERT}`], reports: 0 });
  });

  test("the row's own id wins over its other id", () => {
    const r = open({ ticker: '', docId: BUILT, otherIds: [CERT], held: [rec(CERT, T), rec(BUILT, T)] });
    expect(r.went).toEqual([`/m/seal/${T}/${BUILT}`]);
  });

  test('not held + no room: the vault, no report', () => {
    const r = open({ ticker: '', docId: CERT, held: [rec(BUILT, T)] });
    expect(r).toMatchObject({ opened: true, reports: 0 });
    expect(framed(r.went[0]).searchParams.get('openDoc')).toBe(CERT);
  });

  test('a store build with no room: the page shows the document itself, no report', () => {
    const r = open({ ticker: '', docId: CERT, held: [], flags: STORE });
    expect(r).toMatchObject({ where: { kind: 'needs-room' }, opened: false, went: [], reports: 0 });
  });

  test('a real dead end is still reported', () => {
    expect(open({ ticker: '', docId: '../x', held: [], flags: STORE }).reports).toBe(1);
    expect(open({ ticker: T, docId: '../x', held: [] }).reports).toBe(1);
    expect(open({ ticker: 'bad ticker', docId: CERT, held: [], flags: STORE }).reports).toBe(1);
  });

  test('unreadable storage reads as nothing held', () => {
    const broken = {
      list: () => {
        throw new Error('blocked');
      },
    } as unknown as PendingSealStore;
    expect(heldSealRefFor([CERT], broken)).toBeNull();
    expect(heldSealRefFor([''], store([rec('')]))).toBeNull();
  });

  test('wiring: the hook looks up the held record, and Signed passes both ids and never says "sign it" when held', () => {
    const hook = src('./useRoomSign.ts');
    expect(hook).toContain('const heldRef = heldRefHere(docId, ...otherIds);');
    expect(hook).toContain('return followSignWhere(where, {');
    const page = src('../signed/SignedPage.tsx');
    expect(page).toContain("openSign(room, r.signatureId, 'signed', hash, [r.documentId])");
    expect(page).toContain('heldRefHere(open.signatureId, open.documentId)');
    expect(page).toContain('heldRowNote(heldDocs.has(openHeld.documentId))');
  });
});

describe('failures on the vault path are reported with the raw message', () => {
  afterEach(() => resetVaultSignReports());

  test('report text carries the step, the document and the raw message', () => {
    const t = vaultSignFailureText(
      { step: 'qr', error: new TypeError('Load failed'), ticker: T, docId: CERT, from: 'qr' },
      { version: '5.2.60', channel: 'ios' },
    );
    expect(t).toContain('failed at step qr from qr');
    expect(t).toContain(`room ${T} ${CERT}`);
    expect(t).toContain('Message: TypeError: Load failed');
    expect(t).toContain('Version: 5.2.60 · Platform: ios');
    // Store bundle: no blocklisted words in what useSignLinks pulls in (docs/STORE-AUDIT.md).
    expect(t).not.toContain('Review & sign');
  });

  test('sent once through the report path and logged with the prefix; a repeat is not re-sent', async () => {
    const sent: string[] = [];
    const warned: unknown[][] = [];
    const deps = { send: (x: string) => void sent.push(x), warn: (...a: unknown[]) => void warned.push(a), ctx: {} };
    const f = { step: 'qr_request' as const, error: new Error('401 Please sign in again'), ticker: T, docId: CERT };
    reportVaultSignFailure(f, deps);
    reportVaultSignFailure(f, deps);
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Message: 401 Please sign in again');
    expect(warned[0][0]).toBe(VAULT_SIGN_FAILURE_PREFIX);
  });

  test('a send that throws never escapes', () => {
    expect(() =>
      reportVaultSignFailure(
        { step: 'frame', error: 'x' },
        {
          send: () => {
            throw new Error('offline');
          },
          warn: () => undefined,
        },
      ),
    ).not.toThrow();
  });

  test('wiring: every failure branch on the new path reports', () => {
    const links = src('./useSignLinks.ts');
    expect(links).toContain("fail('qr_request', e);");
    expect(links).toContain("fail('qr', out.text);");
    expect(links).toContain("fail('browser', e, id)");
    const hook = src('./useRoomSign.ts');
    expect(hook).toContain("step: 'route'");
    expect(hook).toContain("step: 'browser'");
    expect(hook).toContain('sendOrQueueReport(');
    expect(src('../bappFrame/BappLinkPage.tsx')).toMatch(/isVaultSignUrl\(link\.url\)\)\s*reportVaultSign\(/);
  });

  test('store bundle: the modules the QR handler imports carry no blocklisted words in strings', () => {
    for (const f of ['./vaultSign.ts', './useRoomSign.ts']) {
      const code = src(f)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(/Review & sign|Seal & pay|Sign & seal ·|Tap Sign & seal again|SealPasses/);
      expect(code).not.toContain("from './nativeSeal';");
    }
  });
});
